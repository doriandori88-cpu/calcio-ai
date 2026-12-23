/* Calcio AI 1.5 — Serie A, API-Football. Secret: API_FOOTBALL_KEY.
 * Nessuna chiave nel browser. Modello euristico, non ancora validato.
 * Solo stagione corrente; xG storici del provider, stime future del modello.
 * Archivio Durable Object persistente e richieste coordinate per chiave.
 */
const VERSION='1.7.0-af';
const DATA_REVISION='archive-context-3';
const API='https://v3.football.api-sports.io';
const LEAGUES={135:{name:'Serie A',type:'domestic'},39:{name:'Premier League',type:'domestic'},78:{name:'Bundesliga',type:'domestic'},140:{name:'La Liga',type:'domestic'},61:{name:'Ligue 1',type:'domestic'},2:{name:'Champions League',type:'europe'}};
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const blend=(a,b,w)=>a*(1-w)+b*w;
const finite=x=>typeof x==='number'&&Number.isFinite(x);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const iso=()=>new Date().toISOString();
class AppError extends Error{constructor(code,message,status=502){super(message);this.code=code;this.status=status;}}
class Preparing extends AppError{constructor(){super('PREPARING','Preparazione degli xG in corso. I dati già scaricati restano in cache.',202);}}
const queues=new Map();
async function digest(s){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))).map(x=>x.toString(16).padStart(2,'0')).join('');}
function ttlFor(path,data){
  if(path.startsWith('/leagues'))return 21600;
  if(path.startsWith('/fixtures?league=')&&!path.startsWith('/fixtures?league=135&'))return 3600;
  if(path.startsWith('/fixtures/statistics'))return data.response?.some(t=>t.statistics?.some(s=>s.type==='expected_goals'&&parseXG(s.value)!==null))?86400:900;
  if(path.startsWith('/fixtures?ids='))return data.response?.every(f=>f.fixture?.status?.short==='FT')?(data.response.every(f=>pairXG(f,f.statistics))?21600:900):120;
  return 600;
}
function providerError(status,errors){
  const keys=Object.keys(errors||{}).join(' ').toLowerCase(),reason=Object.values(errors||{}).join(' ').toLowerCase();
  if(status===401||/token|key|authentication/.test(keys)||/invalid.*(?:key|token)|missing.*key/.test(reason))return new AppError('AUTH','Chiave API-Football non valida. Controlla il secret API_FOOTBALL_KEY.',401);
  if(status===429||/ratelimit/.test(keys)||/too many requests|quota|request.*limit|limit.*request/.test(reason))return new AppError('QUOTA','API-Football limita temporaneamente le richieste. Riprova dopo la pausa indicata.',429);
  if(/subscription|subscribe|free plan|access.*season|plan.*access/.test(reason))return new AppError('PLAN','API-Football segnala una restrizione del piano o della stagione. Controlla il piano associato alla chiave.',403);
  if(status===403||/access|subscription|plan/.test(keys))return new AppError('PLAN','Il piano API-Football non consente questa richiesta. Controlla che Pro sia attivo.',403);
  return new AppError('UPSTREAM','API-Football non ha restituito dati validi. Riprova più tardi.');
}
// Only allowlisted numeric rate metadata is retained; never credentials or raw headers.
function rateHeaders(headers,now=Date.now()){
  const number=name=>{const v=headers.get(name);return v!==null&&/^\d+$/.test(v.trim())&&Number.isSafeInteger(Number(v))?Number(v):null;};
  const raw=headers.get('retry-after');let retryAfterSeconds=null;
  if(raw){const n=Number(raw),at=Date.parse(raw);if(Number.isFinite(n)&&n>=0)retryAfterSeconds=Math.ceil(n);else if(Number.isFinite(at))retryAfterSeconds=Math.max(0,Math.ceil((at-now)/1000));}
  return {dailyLimit:number('x-ratelimit-requests-limit'),dailyRemaining:number('x-ratelimit-requests-remaining'),minuteLimit:number('x-ratelimit-limit'),minuteRemaining:number('x-ratelimit-remaining'),retryAfterSeconds};
}
function applyRate(throttle,rate,status,quota,endpoint,now=Date.now()){
  if(rate.minuteLimit>0)throttle.intervalMs=Math.max(2500,Math.ceil(65000/rate.minuteLimit));
  if(quota){throttle.failures=Math.min(5,(throttle.failures||0)+1);throttle.blockedUntil=Math.max(throttle.blockedUntil||0,now+1000*Math.max(rate.retryAfterSeconds||0,Math.min(900,65*2**(throttle.failures-1))));}
  else if(status>=200&&status<300){throttle.failures=0;if(rate.minuteRemaining===0||rate.dailyRemaining===0)throttle.blockedUntil=Math.max(throttle.blockedUntil||0,now+1000*Math.max(65,rate.retryAfterSeconds||0));}
  const sample={at:new Date(now).toISOString(),endpoint: endpoint.split('?')[0],status,quota,...rate};
  throttle.diagnostics=[...(throttle.diagnostics||[]),sample].slice(-10);
  return sample;
}
function quotaPause(throttle){const e=new AppError('QUOTA','Pausa API: i dati archiviati restano disponibili.',429);e.retryAfterSeconds=Math.max(1,Math.ceil(((throttle.blockedUntil||0)-Date.now())/1000));return e;}
async function makeClient(request,env,storage=null,options={}){
  const key=env.API_FOOTBALL_KEY||env.API_KEY;
  if(!key)throw new AppError('CONFIG','Aggiungi il secret API_FOOTBALL_KEY in Cloudflare.',503);
  const fingerprint=(await digest(key)).slice(0,24),origin=new URL(request.url).origin;
  let q=queues.get(fingerprint);if(!q){q={tail:Promise.resolve(),last:0,blockedUntil:0};queues.set(fingerprint,q);}
  const deadline=Date.now()+22000,memo=new Map();
  const stats={upstreamCalls:0,cacheHits:0,requestsRemaining:null,sourceUpdatedAt:null,persistentArchive:!!storage,staleSource:false};
  function record(entry,cached){if(cached)stats.cacheHits++;if(!stats.sourceUpdatedAt||entry.fetchedAt<stats.sourceUpdatedAt)stats.sourceUpdatedAt=entry.fetchedAt;return entry.data;}
  async function read(path){
    const ck=new Request(origin+'/__internal_cache/'+VERSION+'/'+fingerprint+path),sk='api:'+path;
    async function cached(){
      if(storage)return await archiveGet(storage,sk);
      const r=await caches.default.match(ck);if(!r)return null;try{return await r.json();}catch{return null;}
    }
    let entry=await cached();if(entry?.data&&(!entry.expiresAt||entry.expiresAt>Date.now()))return record(entry,true);
    const task=async()=>{
      entry=await cached();if(entry?.data&&(!entry.expiresAt||entry.expiresAt>Date.now()))return record(entry,true);
      try{
        const throttle=storage?(await storage.get('throttle')||{}):q;
        if((throttle.blockedUntil||0)>Date.now()){stats.retryAfterSeconds=quotaPause(throttle).retryAfterSeconds;throw quotaPause(throttle);}
        const wait=Math.max(0,(throttle.intervalMs||2500)-(Date.now()-(throttle.last||0)));
        if(stats.upstreamCalls>=(options.maxUpstreamCalls??5)&&storage||Date.now()+wait+4000>deadline)throw new Preparing();
        if(wait)await sleep(wait);
        throttle.last=Date.now();q.last=throttle.last;if(storage)await storage.put('throttle',throttle);
        stats.upstreamCalls++;
        const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),Math.min(12000,deadline-Date.now()));
        let r,data;
        try{r=await fetch(API+path,{headers:{'x-apisports-key':key},signal:ctl.signal});data=await r.json();}
        catch(e){throw new AppError('NETWORK',e.name==='AbortError'?'API-Football non ha risposto in tempo.':'Connessione ad API-Football non riuscita.');}
        finally{clearTimeout(timer);}
        const rate=rateHeaders(r.headers),failed=!r.ok||data?.errors&&Object.keys(data.errors).length;
        const error=failed?providerError(r.status,data?.errors):null;
        stats.requestsRemaining=rate.dailyRemaining;
        stats.rateLimit=applyRate(throttle,rate,r.status,error?.code==='QUOTA',path);
        q.blockedUntil=throttle.blockedUntil||0;
        if(storage)await storage.put('throttle',throttle);
        stats.retryAfterSeconds=Math.max(0,Math.ceil(((throttle.blockedUntil||0)-Date.now())/1000));
        if(error){
          const reason=Object.values(data?.errors||{}).map(String).join(' ').split(key).join('[chiave rimossa]').replace(/[A-Za-z0-9_+=\/-]{24,}/g,'[rimosso]').slice(0,240);error.message+=' ['+path.split('?')[0]+']'+(reason?' '+reason:'');
          if(error.code==='QUOTA')error.retryAfterSeconds=stats.retryAfterSeconds;
          throw error;
        }
        if(!Array.isArray(data?.response))throw new AppError('SCHEMA','Risposta API-Football inattesa.');
        if(data.paging?.total>1)throw new AppError('PAGINATION','Risposta incompleta: più pagine non gestite.');
        if(data.results!=null&&Number(data.results)!==data.response.length)throw new AppError('SCHEMA','Conteggio risultati API-Football incoerente.');
        const fresh={data,fetchedAt:iso(),expiresAt:Date.now()+ttlFor(path,data)*1000};
        if(storage)await archivePut(storage,sk,fresh);
        else try{await caches.default.put(ck,new Response(JSON.stringify(fresh),{headers:{'Content-Type':'application/json','Cache-Control':'public, max-age='+ttlFor(path,data)}}));}catch{}
        return record(fresh,false);
      }catch(e){
        // Only calendar/season metadata may be used stale; its original timestamp remains visible.
        if(['QUOTA','PREPARING','NETWORK'].includes(e.code)&&entry?.data&&Date.now()-Date.parse(entry.fetchedAt)<86400000&&(path.startsWith('/leagues?')||path.startsWith('/fixtures?league='))){stats.staleSource=true;return record(entry,true);}
        throw e;
      }
    };
    const run=q.tail.then(task,task);q.tail=run.catch(()=>{});return run;
  }
  return {stats,storage,async get(path){if(!memo.has(path))memo.set(path,read(path));return memo.get(path);}};
}
function parseXG(value){
  if(typeof value!=='number'&&typeof value!=='string'||typeof value==='string'&&!value.trim())return null;
  const n=Number(value);return finite(n)&&n>=0&&n<=30?n:null;
}
function pairXG(f,statistics){
  if(!Array.isArray(statistics))return null;
  const one=id=>parseXG(statistics.find(t=>t.team?.id===id)?.statistics?.find(s=>s.type==='expected_goals')?.value);
  const home=one(f.teams.home.id),away=one(f.teams.away.id);
  return home===null||away===null?null:{home,away};
}
const DOMESTIC_LEAGUES={135:'Serie A',39:'Premier League',140:'La Liga',78:'Bundesliga',61:'Ligue 1',94:'Primeira Liga',88:'Eredivisie'};
const EURO_VERSION='1.7.0-af-ucl';
const optionalDataError=e=>['QUOTA','PREPARING','NETWORK'].includes(e.code);
async function competitionData(client,id,name){
  const metadata=await client.get('/leagues?id='+id+'&current=true');
  const item=metadata.response.find(x=>x.league?.id===id),seasons=item?.seasons?.filter(x=>x.current===true)||[];
  if(seasons.length!==1||!Number.isInteger(seasons[0].year))throw new AppError('SEASON','Stagione corrente non identificata per '+name+'.');
  const season=seasons[0].year,payload=await client.get('/fixtures?league='+id+'&season='+season),all=payload.response;
  if(!all.length)throw new AppError('SEASON','Nessuna partita della stagione corrente per '+name+'.');
  if(all.some(f=>f.league?.id!==id||f.league?.season!==season||!Number.isSafeInteger(f.fixture?.id)||!f.teams?.home?.id||!f.teams?.away?.id))throw new AppError('SCHEMA','Competizione, stagione o identificativi inattesi.');
  // Qualifying rounds are shown in the calendar but do not set the main UCL goal baseline.
  const cf=completed(all).filter(f=>id!==2||!/qualif|preliminary|play.off/i.test(f.league?.round||'')),pf=[];
  return {id,name,country:item.country?.name||null,season,all,cf,pf,curAvg:avg(cf),prevAvg:avg([]),curBase:leagueBase(cf),prevBase:leagueBase([]),elo:buildElo(cf)};
}
async function leagueData(client,id){
  const cfg=LEAGUES[id];if(!cfg)throw new AppError('INPUT','Competizione non supportata.',400);
  return competitionData(client,id,cfg.name);
}
// Fixed, reproducible prior: FINAL 2025 association ranking (2020/21–2024/25).
// Rank data: https://kassiesa.net/uefa/data/method5/crank2025.html
// UEFA methodology: https://www.uefa.com/nationalassociations/uefarankings/country/
// This is an explicit heuristic, NOT a fitted calibration or a club rating.
const ASSOCIATION_PRIOR={year:2025,validFrom:'2025-07-01',validUntil:'2027-07-01',source:'https://kassiesa.net/uefa/data/method5/crank2025.html',countries:
  'England|Italy|Spain|Germany|France|Netherlands|Portugal|Belgium|Czechia|Türkiye|Norway|Greece|Austria|Scotland|Poland|Denmark|Switzerland|Israel|Cyprus|Sweden|Croatia|Serbia|Ukraine|Hungary|Romania|Russia|Slovakia|Slovenia|Bulgaria|Azerbaijan|Ireland|Moldova|Iceland|Bosnia-Herzegovina|Armenia|Latvia|Kosovo|Finland|Kazakhstan|Faroe Islands|Malta|Northern Ireland|Lithuania|Liechtenstein|Estonia|Albania|Montenegro|Luxembourg|Wales|Georgia|North Macedonia|Belarus|Andorra|Gibraltar|San Marino'.split('|')};
function associationRank(country){
  const aliases={'Czech Republic':'Czechia','Turkey':'Türkiye','Bosnia and Herzegovina':'Bosnia-Herzegovina','FYR Macedonia':'North Macedonia','Republic of Ireland':'Ireland'};
  const rank=ASSOCIATION_PRIOR.countries.indexOf(aliases[country]||country)+1;return rank||null;
}
function leagueComparison(hd,ad,kickoff){
  if(hd.id===ad.id)return {available:true,ratio:1,sameLeague:true};
  const homeRank=associationRank(hd.country),awayRank=associationRank(ad.country),date=Date.parse(kickoff);
  if(!homeRank||!awayRank||!finite(date)||date<Date.parse(ASSOCIATION_PRIOR.validFrom)||date>=Date.parse(ASSOCIATION_PRIOR.validUntil))return {available:false};
  return {available:true,ratio:clamp(Math.exp(.025*(awayRank-homeRank)),1/2.2,2.2),homeRank,awayRank,homeCountry:hd.country,awayCountry:ad.country,year:ASSOCIATION_PRIOR.year,source:ASSOCIATION_PRIOR.source};
}
function europeanPrediction(f,hd,ad,euro){
  if(!hd||!ad)return pack(f,{insufficient:true,reason:'Campionato corrente di almeno una squadra ancora da recuperare o non identificato in modo univoco. Nessuna percentuale generata.'});
  const hid=f.teams.home.id,aid=f.teams.away.id,h=side(hd,hid,true),v=side(ad,aid,false);
  if(h.s.n<4||v.s.n<4)return pack(f,{insufficient:true,reason:'Meno di 4 gare nel campionato corrente per almeno una squadra. Nessuna percentuale generata.'});
  const comparison=leagueComparison(hd,ad,f.fixture.date);
  if(!comparison.available)return pack(f,{insufficient:true,reason:'Riferimento fra campionati non disponibile o scaduto: dati domestici visibili, ma nessuna percentuale Champions generata.'});
  const nh=euro.elo.games.get(hid)||0,na=euro.elo.games.get(aid)||0;
  // Compress domestic dominance BEFORE comparison; apply the association prior
  // AFTER both goal and xG branches so xG cannot silently undo the correction.
  const hp=h.power**.35*blend(1,eloPower(hid,euro.elo),.20*Math.min(1,nh/10));
  const ap=v.power**.35*blend(1,eloPower(aid,euro.elo),.20*Math.min(1,na/10));
  const base=euro.curAvg,cert=Math.min(h.s.n,v.s.n,12)/12;
  let lh=blend(base.home,base.home*clamp(hp/ap,.80,1.25)*(h.attack*v.defense)**.35*(1+h.res*.03),.35+.65*cert);
  let la=blend(base.away,base.away*clamp(ap/hp,.80,1.25)*(v.attack*h.defense)**.35*(1+v.res*.03),.35+.65*cert);
  const hx=xgProfile(hd,hid,true),ax=xgProfile(ad,aid,false),min=Math.min(hx.matches,ax.matches),coverage=Math.min(hx.coverage,ax.coverage);
  const w=min>=4?.35*min/(min+4)*coverage:0;
  lh=blend(lh,base.home*(hx.attack*ax.defense)**.35,w);la=blend(la,base.away*(ax.attack*hx.defense)**.35,w);
  lh=clamp(lh*comparison.ratio,.30,4);la=clamp(la/comparison.ratio,.30,4);
  const a={...model(lh,la),leagueComparison:comparison,homePower:hp,awayPower:ap,homeStructural:h.struct,awayStructural:v.struct,homeElo:Math.round(hd.elo.elo.get(hid)||1500),awayElo:Math.round(ad.elo.elo.get(aid)||1500),homeForm:h.res,awayForm:v.res,
    observed:{home:observedTeam(h.s,h.v),away:observedTeam(v.s,v.v)},sample:Math.min(h.s.n,v.s.n),confidence:'bassa',stage:'preliminary',xg:{home:hx,away:ax,applied:w>0,weight:w},
    h2h:h2hStats(completed([...hd.cf,...ad.cf,...euro.cf]),hid,aid),
    explain:[`${f.teams.home.name}: ${hd.name}, stagione ${hd.season}, ${h.s.n} gare.`,`${f.teams.away.name}: ${ad.name}, stagione ${ad.season}, ${v.s.n} gare.`,`Campioni Champions correnti: ${nh} e ${na} gare; contributo Elo europeo limitato dal campione.`,
      comparison.sameLeague?'Stesso campionato: nessuna correzione fra federazioni.':`Riferimento storico fra federazioni: classifica finale ${comparison.year}, ${comparison.homeCountry} n. ${comparison.homeRank} / ${comparison.awayCountry} n. ${comparison.awayRank}. Moltiplicatore gol casa ${comparison.ratio.toFixed(2)}, ospite ${(1/comparison.ratio).toFixed(2)}.`,
      'Dominio domestico attenuato; correzione fra federazioni applicata anche alla componente xG. Trasformazione euristica, non calibrazione statistica validata; non misura la forza del singolo club.',
      'xG, forma e medie di tiri/corner provengono esclusivamente dal campionato corrente di ciascuna squadra; non mescoliamo coppe e campionato.',
      w?`Contributo xG domestici: ${(w*100).toFixed(0)}%, regolarizzato e corretto con Elo avversario precedente alla gara.`:'Campione inferiore a 4 gare con xG per almeno una squadra: contributo xG disattivato.',
      'Baseline gol Champions regolarizzata; qualificazioni, preliminari e play-off esclusi dalla baseline. Statistiche di squadra della stagione corrente; riferimento fra federazioni storico e H2H pluriennali separati.',
      'Pronostico sui 90 minuti: supplementari, rigori e qualificazione non inclusi. Assenze e formazioni non incluse.'],
    method:'Riferimento storico fra federazioni + rendimento domestico attenuato + xG corretti sulla stessa scala + Elo Champions prudente. Poisson indipendente; pesi euristici.',note:'Modello Champions sperimentale distinto dalla Serie A, non ancora validato.'};
  a.reading=reading(f,a);return pack(f,a);
}
async function analyzeEurope(client){
  const main=await leagueData(client,2),fixtures=upcoming(main.all),teams=new Map(fixtures.flatMap(f=>[[f.teams.home.id,f.teams.home],[f.teams.away.id,f.teams.away]]));
  const loaded=new Map(),mapped=new Map(),warnings=[],unavailable=new Map();let pending=false;
  const turn=(await client.storage?.get('uclRecoveryTurn'))||0;if(client.storage)await client.storage.put('uclRecoveryTurn',turn+1);
  // Alternate discovery and statistics; both passes accept calendar fallback for <24h.
  // A stricter cache-only cutoff made already loaded teams disappear on every other pass.
  const calendarClient=turn%2&&client.storage?{...client,get:async path=>{const entry=await archiveGet(client.storage,'api:'+path);if(!entry?.data||Date.now()-Date.parse(entry.fetchedAt)>=86400000)throw new Preparing();if(client.stats){client.stats.cacheHits++;if(entry.expiresAt<Date.now())client.stats.staleSource=true;if(!client.stats.sourceUpdatedAt||entry.fetchedAt<client.stats.sourceUpdatedAt)client.stats.sourceUpdatedAt=entry.fetchedAt;}return entry.data;}}:client;
  if(fixtures.length){
    for(const [key,name] of [135,39,140,78,61,94,88].map(id=>[id,DOMESTIC_LEAGUES[id]])){
      try{const d=await competitionData(calendarClient,Number(key),name);loaded.set(d.id,d);for(const id of teams.keys())if(d.all.some(f=>f.teams.home.id===id||f.teams.away.id===id))mapped.set(id,d);}
      catch(e){if(optionalDataError(e)){pending=true;continue;}if(['PLAN','SEASON'].includes(e.code)){warnings.push(name+': '+e.message);continue;}throw e;}
    }
    // Resolve remaining clubs by exact provider team ID, never by a guessed club name/country.
    for(const [id,team] of teams){
      if(mapped.has(id))continue;
      try{
        const p=await calendarClient.get('/leagues?team='+id+'&current=true');
        const candidates=p.response.filter(x=>x.league?.type==='League'&&x.country?.name!=='World'&&x.seasons?.some(s=>s.current===true));
        if(candidates.length!==1){const reason=candidates.length?'Più campionati correnti restituiti dal provider.':'Nessun campionato corrente restituito dal provider.';unavailable.set(id,reason);warnings.push(team.name+': '+reason);continue;}
        const c=candidates[0],lid=c.league.id;
        const d=loaded.get(lid)||await competitionData(calendarClient,lid,c.league.name);
        if(!d.all.some(f=>f.teams.home.id===id||f.teams.away.id===id)){unavailable.set(id,'Squadra assente dal calendario restituito dal provider.');warnings.push(team.name+': squadra non trovata nel calendario domestico.');continue;}
        loaded.set(lid,d);for(const other of teams.keys())if(d.all.some(f=>f.teams.home.id===other||f.teams.away.id===other))mapped.set(other,d);
      }catch(e){if(optionalDataError(e)){pending=true;continue;}if(['PLAN','SEASON'].includes(e.code)){unavailable.set(id,e.message);warnings.push(team.name+': '+e.message);continue;}throw e;}
    }
  }
  const priority=d=>Math.min(...fixtures.filter(f=>mapped.get(f.teams.home.id)===d||mapped.get(f.teams.away.id)===d).map(f=>Date.parse(f.fixture.date)));
  const datasets=[...loaded.values()].filter(d=>[...mapped.values()].some(x=>x===d)).sort((a,b)=>priority(a)-priority(b));
  // Once calendars are present, progressively fill only the last domestic games of participating clubs.
  for(const d of datasets){
    const games=fixtures.filter(f=>mapped.get(f.teams.home.id)===d||mapped.get(f.teams.away.id)===d);
    await attachXG(client,d,games);if(d.statisticsDeferred)pending=true;
  }
  // Restore already archived per-fixture statistics even while upstream calendars are still preparing.
  if(pending)for(const d of datasets)if(!d.coverage){
    const restore={storage:client.storage,stats:null,get:async()=>{throw new Preparing();}};
    await attachXG(restore,d,fixtures.filter(f=>mapped.get(f.teams.home.id)===d||mapped.get(f.teams.away.id)===d));
  }
  const sum=k=>datasets.reduce((n,d)=>n+(d[k]||0),0),missing=[...teams.keys()].filter(id=>!mapped.has(id));
  return {matches:fixtures.map(f=>{
    const hd=mapped.get(f.teams.home.id),ad=mapped.get(f.teams.away.id),p=europeanPrediction(f,hd,ad,main);
    if(p.analysis.insufficient&&(!hd||!ad)){const absent=[f.teams.home,f.teams.away].filter(t=>!mapped.has(t.id)),blocked=absent.filter(t=>unavailable.has(t.id));p.analysis.sourceState=blocked.length?'unavailable':'loading';p.analysis.reason=blocked.length?blocked.map(t=>t.name+': '+unavailable.get(t.id)).join(' ')+' Nessuna percentuale generata.':'Caricamento del campionato corrente in corso per '+absent.map(t=>t.name).join(' e ')+'. La scheda si completa automaticamente.';}
    p.analysis.sourceStatus={home:hd?'ready':unavailable.has(f.teams.home.id)?'unavailable':'loading',away:ad?'ready':unavailable.has(f.teams.away.id)?'unavailable':'loading'};
    p.analysis.production={home:hd?productionProfile(hd,f.teams.home.id,true,f.fixture.date):null,away:ad?productionProfile(ad,f.teams.away.id,false,f.fixture.date):null};
    p.analysis.domestic={home:hd?{name:hd.name,season:hd.season}:null,away:ad?{name:ad.name,season:ad.season}:null};return p;
  }),coverage:datasets.flatMap(d=>(d.coverage||[]).map(f=>({...f,competition:d.name,season:d.season}))),
    meta:{leagueId:2,leagueName:'Champions League',season:main.season,modelVersion:EURO_VERSION,domesticTeams:teams.size-missing.length,totalTeams:teams.size,domesticPending:missing.filter(id=>!unavailable.has(id)).length,domesticUnavailable:unavailable.size,warnings,
      xgChecked:sum('xgChecked'),xgAvailable:sum('xgAvailable'),productionAvailable:sum('productionAvailable'),statisticsPending:sum('statisticsPending'),statisticsUnavailable:sum('statisticsUnavailable'),statisticsDeferred:pending}};
}

const PRODUCTION_TYPES={shots:'Total Shots',onTarget:'Shots on Goal',corners:'Corner Kicks'};
function parseCount(value){
  if(typeof value!=='number'&&typeof value!=='string'||typeof value==='string'&&!value.trim())return null;
  const n=Number(value);return Number.isSafeInteger(n)&&n>=0?n:null;
}
function productionPair(f,statistics,previous){
  const side=(id,old)=>Object.fromEntries(Object.entries(PRODUCTION_TYPES).map(([key,type])=>{
    const value=parseCount(statistics?.find(t=>t.team?.id===id)?.statistics?.find(s=>s.type===type)?.value);
    return [key,value??old?.[key]??null];
  }));
  return {home:side(f.teams.home.id,previous?.home),away:side(f.teams.away.id,previous?.away)};
}
function productionProfile(data,id,isHome,kickoff){
  const rows=data.cf.filter(f=>Date.parse(f.fixture.date)<Date.parse(kickoff)&&(f.teams.home.id===id||f.teams.away.id===id)).sort((a,b)=>Date.parse(b.fixture.date)-Date.parse(a.fixture.date)).slice(0,8);
  const summarize=fs=>({considered:fs.length,metrics:Object.fromEntries(Object.keys(PRODUCTION_TYPES).map(key=>{
    let n=0,made=0,conceded=0;
    for(const f of fs){const home=f.teams.home.id===id,own=f.production?.[home?'home':'away']?.[key],opp=f.production?.[home?'away':'home']?.[key];
      if(!finite(own)||!finite(opp))continue;n++;made+=own;conceded+=opp;
    }
    return [key,{matches:n,for:n?made/n:null,against:n?conceded/n:null}];
  }))});
  return {overall:summarize(rows),venue:summarize(rows.filter(f=>(f.teams.home.id===id)===isHome)),venueName:isHome?'in casa':'in trasferta'};
}
function completeStats(f){return !!f.xg&&Object.keys(PRODUCTION_TYPES).every(k=>finite(f.production?.home?.[k])&&finite(f.production?.away?.[k]));}
function recordKey(f){return 'fixture:'+f.league.season+':'+f.fixture.id;}
function mergeStatistics(f,statistics,previous={}){
  return {...previous,id:f.fixture.id,season:f.league.season,homeId:f.teams.home.id,awayId:f.teams.away.id,
    xg:pairXG(f,statistics)||previous.xg||null,production:productionPair(f,statistics,previous.production),updatedAt:iso()};
}
async function attachXG(client,data,fixtures){
  const ids=new Set(fixtures.flatMap(f=>[f.teams.home.id,f.teams.away.id])),recent=new Map();
  for(const id of ids)for(const f of data.cf.filter(f=>f.teams.home.id===id||f.teams.away.id===id).sort((a,b)=>Date.parse(b.fixture.date)-Date.parse(a.fixture.date)).slice(0,8))recent.set(f.fixture.id,f);
  const selected=[...recent.values()].sort((a,b)=>a.fixture.id-b.fixture.id),records=new Map();
  for(const f of selected){
    const r=await client.storage?.get(recordKey(f));
    if(r&&r.id===f.fixture.id&&r.season===f.league.season&&r.homeId===f.teams.home.id&&r.awayId===f.teams.away.id){records.set(f.fixture.id,r);f.xg=r.xg;f.production=r.production;if(client.stats&&r.updatedAt&&(!client.stats.sourceUpdatedAt||r.updatedAt<client.stats.sourceUpdatedAt))client.stats.sourceUpdatedAt=r.updatedAt;}
  }
  const optionalFailure=e=>['QUOTA','PREPARING','NETWORK'].includes(e.code);
  const save=async(f,r)=>{records.set(f.fixture.id,r);f.xg=r.xg;f.production=r.production;if(client.storage)await client.storage.put(recordKey(f),r);};
  const pending=selected.filter(f=>!completeStats(f)&&!(records.get(f.fixture.id)?.checkedUntil>Date.now()));
  // Query only fixtures not already archived, using stable per-fixture records thereafter.
  const batches=pending.filter(f=>!records.get(f.fixture.id)?.batchAt);
  let deferred=false;
  for(let i=0;i<batches.length;i+=10){
    const group=batches.slice(i,i+10);let p;
    try{p=await client.get('/fixtures?ids='+group.map(f=>f.fixture.id).join('-'));}
    catch(e){if(!optionalFailure(e))throw e;if(client.stats)client.stats.recoveryError={code:e.code,message:e.message};deferred=true;break;}
    for(const f of group){
      const full=p.response.find(x=>x.fixture?.id===f.fixture.id);
      if(full?.fixture?.status?.short!=='FT'||full.league?.season!==f.league.season||full.teams?.home?.id!==f.teams.home.id||full.teams?.away?.id!==f.teams.away.id)continue;
      await save(f,{...mergeStatistics(f,full.statistics,records.get(f.fixture.id)),batchAt:iso()});
    }
  }
  if(!deferred)for(const f of selected.filter(f=>!completeStats(f)&&!(records.get(f.fixture.id)?.checkedUntil>Date.now()))){
    try{
      const extra=(await client.get('/fixtures/statistics?fixture='+f.fixture.id)).response;
      const r=mergeStatistics(f,extra,records.get(f.fixture.id));
      // A successful dedicated response without a value is provider-unavailable, never zero.
      await save(f,{...r,checkedUntil:Date.now()+86400000});
    }catch(e){if(!optionalFailure(e))throw e;if(client.stats)client.stats.recoveryError={code:e.code,message:e.message};deferred=true;break;}
  }
  const pairs=selected.filter(f=>f.xg),k=30;
  data.xgBase={home:(pairs.reduce((s,f)=>s+f.xg.home,0)+data.curAvg.home*k)/(pairs.length+k),away:(pairs.reduce((s,f)=>s+f.xg.away,0)+data.curAvg.away*k)/(pairs.length+k)};
  data.xgChecked=selected.length;data.xgAvailable=pairs.length;
  data.productionAvailable=selected.filter(f=>Object.keys(PRODUCTION_TYPES).every(k=>finite(f.production?.home?.[k])&&finite(f.production?.away?.[k]))).length;
  data.statisticsPending=selected.filter(f=>!completeStats(f)&&!(records.get(f.fixture.id)?.checkedUntil>Date.now())).length;
  data.statisticsUnavailable=selected.filter(f=>!completeStats(f)&&(records.get(f.fixture.id)?.checkedUntil>Date.now())).length;
  data.statisticsDeferred=data.statisticsPending>0;
  data.coverage=selected.map(f=>({id:f.fixture.id,date:f.fixture.date,home:f.teams.home.name,away:f.teams.away.name,xg:!!f.xg,
    ...Object.fromEntries(Object.keys(PRODUCTION_TYPES).map(k=>[k,finite(f.production?.home?.[k])&&finite(f.production?.away?.[k])])),
    state:completeStats(f)?'complete':records.get(f.fixture.id)?.checkedUntil>Date.now()?'provider_missing':'pending'}));
}
function xgProfile(data,id,isHome){
  const rows=data.cf.filter(f=>f.teams.home.id===id||f.teams.away.id===id).sort((a,b)=>Date.parse(b.fixture.date)-Date.parse(a.fixture.date)).slice(0,8);
  const base=data.xgBase||data.curAvg;let n=0,weight=0,forSum=0,againstSum=0,att=0,def=0;
  for(let i=0;i<rows.length;i++){
    const f=rows[i];if(!f.xg)continue;const home=f.teams.home.id===id,opp=home?f.teams.away.id:f.teams.home.id;
    const gf=home?f.xg.home:f.xg.away,ga=home?f.xg.away:f.xg.home;
    const w=.82**i*(home===isHome?1.25:.75),power=clamp(10**(((data.elo.before.get(f.fixture.id)?.[opp]??1500)-1500)/800),.85,1.18);
    n++;weight+=w;forSum+=gf*w;againstSum+=ga*w;
    att+=gf/(home?base.home:base.away)*power*w;def+=ga/(home?base.away:base.home)/power*w;
  }
  const shrink=n/(n+5);
  return {lastMatch:rows.find(f=>f.xg)?.fixture.date??null,matches:n,considered:rows.length,coverage:rows.length?n/rows.length:0,for:weight?forSum/weight:null,against:weight?againstSum/weight:null,attack:weight?clamp(blend(1,att/weight,shrink),.6,1.65):1,defense:weight?clamp(blend(1,def/weight,shrink),.6,1.65):1};
}
function reading(f,a){
  const home=f.teams.home.name,away=f.teams.away.name,d=a.p1-a.p2;
  const side=Math.abs(d)<.10?'Equilibrio fra le due squadre; nessun vantaggio netto.':`${d>0?home:away} parte ${Math.abs(d)>.25?'con un vantaggio marcato':'con un vantaggio moderato'} nel modello.`;
  const goals=a.over>.60?'La stima propende per almeno tre gol complessivi.':a.under>.60?'La stima propende per meno di tre gol complessivi.':'Lo scenario dei gol resta incerto.';
  const data=a.xg.applied?`xG utilizzati: ${a.xg.home.matches}/${a.xg.home.considered} gare per ${home} e ${a.xg.away.matches}/${a.xg.away.considered} per ${away}.`:'Campione xG insufficiente: la stima usa risultati, Elo e rendimento casa/trasferta.';
  return `${side} ${goals} ${data}`;
}
function predictXG(f,data){
  const packed=predict(f,data,data),a=packed.analysis;if(a.insufficient)return packed;
  const h=xgProfile(data,f.teams.home.id,true),v=xgProfile(data,f.teams.away.id,false);
  const min=Math.min(h.matches,v.matches),coverage=Math.min(h.coverage,v.coverage);
  const w=min>=4?.55*min/(min+4)*coverage:0,base=data.xgBase||data.curAvg;
  const lh=blend(a.lh,clamp(base.home*h.attack*v.defense,.35,4),w),la=blend(a.la,clamp(base.away*v.attack*h.defense,.30,4),w);
  const xg={home:h,away:v,applied:w>0,weight:w};
  const explain=[...a.explain,`xG del provider: ultime 8 gare di campionato, peso maggiore alle recenti e alla sede corretta. Disponibilità: ${h.matches}/${h.considered} e ${v.matches}/${v.considered}.`,w?`Contributo xG alla stima: ${(w*100).toFixed(0)}%; regolarizzato e corretto con Elo avversario precedente alla gara.`:'Meno di 4 gare con xG per almeno una squadra: contributo xG disattivato.','I dati mancanti non sono zeri; solo gare con xG validi per entrambe le squadre entrano nelle medie.'];
  const result={...a,...model(lh,la),xg,explain,method:'Elo e risultati correnti + casa/trasferta + xG recenti ponderati. Poisson indipendente; pesi euristici.',note:'Gli xG osservati provengono da API-Football. I gol attesi della prossima gara sono stime del modello. Assenze, quote e formazioni non entrano nel calcolo. Modello non ancora validato.'};
  result.reading=reading(f,result);return pack(f,result);
}
async function analyze(client,league){
  if(Number(league)===2)return analyzeEurope(client);
  const data=await leagueData(client,Number(league)),fixtures=upcoming(data.all);
  if(fixtures.length)await attachXG(client,data,fixtures);
  return {coverage:data.coverage||[],matches:fixtures.map(f=>{const p=predictXG(f,data);p.analysis.production={home:productionProfile(data,f.teams.home.id,true,f.fixture.date),away:productionProfile(data,f.teams.away.id,false,f.fixture.date)};return p;}),meta:{leagueId:data.id,leagueName:data.name,season:data.season,xgChecked:data.xgChecked||0,xgAvailable:data.xgAvailable||0,statisticsDeferred:!!data.statisticsDeferred,statisticsPending:data.statisticsPending||0,statisticsUnavailable:data.statisticsUnavailable||0,productionAvailable:data.productionAvailable||0,provider:'API-Football'}};
}
async function results(client,ids){
  const p=await client.get('/fixtures?ids='+ids.join('-'));
  return {results:p.response.filter(f=>ids.includes(String(f.fixture?.id))).map(f=>({id:f.fixture.id,date:f.fixture.date,status:f.fixture.status.short,score:regulationScore(f)}))};
}

function regulationScore(f){
  const status=f.fixture?.status?.short;
  if(!['FT','AET','PEN'].includes(status))return null;
  const ft=f.score?.fulltime;
  if(finite(ft?.home)&&finite(ft?.away))return {home:ft.home,away:ft.away};
  return status==='FT'&&finite(f.goals?.home)&&finite(f.goals?.away)?{home:f.goals.home,away:f.goals.away}:null;
}
function completed(rows,cutoff=Date.now()){
  const seen=new Set();
  return (rows||[]).flatMap(f=>{
    const score=regulationScore(f),id=f.fixture?.id;
    if(!id||seen.has(id)||!score||Date.parse(f.fixture.date)>=cutoff||!finite(Date.parse(f.fixture.date)))return [];
    seen.add(id);return [{...f,goals:score}];
  });
}
function upcoming(rows,now=Date.now()){
  return rows.filter(f=>f.fixture?.status?.short==='NS'&&Date.parse(f.fixture.date)>now&&Date.parse(f.fixture.date)<=now+14*864e5).sort((a,b)=>Date.parse(a.fixture.date)-Date.parse(b.fixture.date));
}
function avg(rows,prior={home:1.45,away:1.20}){
  const k=30;return {home:(rows.reduce((s,f)=>s+f.goals.home,0)+prior.home*k)/(rows.length+k),away:(rows.reduce((s,f)=>s+f.goals.away,0)+prior.away*k)/(rows.length+k)};
}
function teamStats(rows,id,venue=null){
  let n=0,gf=0,ga=0,pts=0;
  for(const f of rows){const h=f.teams.home.id===id,a=f.teams.away.id===id;if(!h&&!a||venue===true&&!h||venue===false&&!a)continue;
    const g=h?f.goals.home:f.goals.away,z=h?f.goals.away:f.goals.home;n++;gf+=g;ga+=z;pts+=g>z?3:g===z?1:0;
  }return {n,gf,ga,pts};
}
function leagueBase(rows){const ids=[...new Set(rows.flatMap(f=>[f.teams.home.id,f.teams.away.id]))];const ts=ids.map(id=>teamStats(rows,id));return {ppg:ts.length?ts.reduce((s,t)=>s+t.pts/t.n,0)/ts.length:1.35};}
function structuralPower(s,base){return !s.n?1:clamp(1+.17*(s.pts/s.n-base.ppg)+.10*(s.gf-s.ga)/s.n,.72,1.40);}
function currentWeight(n){return n/(n+10);}
function structure(cur,prev,curBase,prevBase){
  const p=prev.n?structuralPower(prev,prevBase):1;
  return blend(p,structuralPower(cur,curBase),currentWeight(cur.n));
}
function venueFactor(cur,prev,mean,oldMean,type){
  const total=s=>type==='attack'?s.gf:s.ga;
  const prior=prev.n?clamp((total(prev)/prev.n)/oldMean,.65,1.50):1;
  return clamp((total(cur)/mean+8*prior)/(cur.n+8),.80,1.25);
}
function buildElo(rows){
  const elo=new Map(),games=new Map(),form=new Map(),before=new Map();
  for(const f of [...rows].sort((a,b)=>Date.parse(a.fixture.date)-Date.parse(b.fixture.date))){
    const h=f.teams.home.id,a=f.teams.away.id,rh=elo.get(h)??1500,ra=elo.get(a)??1500;
    before.set(f.fixture.id,{[h]:rh,[a]:ra});
    const expected=1/(1+10**((ra-rh-55)/400)),score=f.goals.home>f.goals.away?1:f.goals.home===f.goals.away?.5:0;
    const k=22*(1+Math.min(1.2,Math.abs(f.goals.home-f.goals.away)*.15));
    for(const [id,delta] of [[h,score-expected],[a,expected-score]]){
      const list=form.get(id)||[];list.push({date:f.fixture.date,delta});form.set(id,list.slice(-8));games.set(id,(games.get(id)||0)+1);
    }
    elo.set(h,rh+k*(score-expected));elo.set(a,ra-k*(score-expected));
  }return {elo,games,form,before};
}
function eloPower(id,e){return clamp(10**(((e.elo.get(id)??1500)-1500)/600),.72,1.40);}
function formResidual(id,e){const rows=e.form.get(id)||[];if(!rows.length)return 0;let num=0,den=0;rows.forEach((x,i)=>{const w=.85**(rows.length-1-i);num+=x.delta*w;den+=w;});return num/den;}
function h2hStats(rows,h,a,cutoff=Date.now()){
  const since=new Date(cutoff);since.setUTCFullYear(since.getUTCFullYear()-5);
  const fs=completed(rows,cutoff).filter(f=>Date.parse(f.fixture.date)>=since.getTime()&&f.teams?.home?.id!==f.teams?.away?.id&&[h,a].includes(f.teams?.home?.id)&&[h,a].includes(f.teams?.away?.id)&&!/friendly|friendlies|amichevol/i.test(f.league?.name||'')).sort((x,y)=>Date.parse(y.fixture.date)-Date.parse(x.fixture.date)).slice(0,10);
  let hw=0,aw=0,d=0,hg=0,ag=0;
  for(const f of fs){const x=f.teams.home.id===h?f.goals.home:f.goals.away,y=f.teams.home.id===h?f.goals.away:f.goals.home;hg+=x;ag+=y;if(x>y)hw++;else if(x<y)aw++;else d++;}
  return {n:fs.length,homeWins:hw,awayWins:aw,draws:d,homeGoals:hg,awayGoals:ag,matches:fs.map(f=>({id:f.fixture.id,date:f.fixture.date,competition:f.league?.name||null,home:f.teams.home.name,away:f.teams.away.name,score:f.goals})),descriptiveOnly:true};
}
function observedTeam(s,v){return {matches:s.n,ppg:s.n?s.pts/s.n:null,gfPerMatch:s.n?s.gf/s.n:null,gaPerMatch:s.n?s.ga/s.n:null,venueMatches:v.n,venueGF:v.n?v.gf/v.n:null,venueGA:v.n?v.ga/v.n:null};}
function dataQuality(n){return n<4?'molto bassa':n<8?'bassa':n<15?'media':'buona';}
function model(lh,la,extra={}){
  if(!finite(lh)||!finite(la)||lh<=0||la<=0||lh>8||la>8)throw new AppError('MODEL','Parametri del modello non validi.',500);
  const ph=[Math.exp(-lh)],pa=[Math.exp(-la)];for(let k=1;k<=30;k++){ph[k]=ph[k-1]*lh/k;pa[k]=pa[k-1]*la/k;}
  let w=0,d=0,l=0,o15=0,o25=0,o35=0,b=0;const cells=[];
  for(let h=0;h<=30;h++)for(let a=0;a<=30;a++){const p=ph[h]*pa[a];if(h>a)w+=p;else if(h===a)d+=p;else l+=p;if(h+a>1)o15+=p;if(h+a>2)o25+=p;if(h+a>3)o35+=p;if(h&&a)b+=p;cells.push({score:h+'-'+a,p});}
  const z=w+d+l,p1=w/z,px=d/z,p2=l/z;
  return {p1,px,p2,lh,la,over15:o15/z,under15:1-o15/z,over:o25/z,under:1-o25/z,over35:o35/z,under35:1-o35/z,btts:b/z,noBtts:1-b/z,dc1x:p1+px,dc12:p1+p2,dcx2:px+p2,dnb1:p1/(p1+p2),dnb2:p2/(p1+p2),scores:cells.sort((a,b)=>b.p-a.p).slice(0,3).map(s=>({...s,p:s.p/z})),...extra};
}

function side(data,id,isHome){
  const s=teamStats(data.cf,id),p=teamStats(data.pf,id),v=teamStats(data.cf,id,isHome),vp=teamStats(data.pf,id,isHome);
  const struct=structure(s,p,data.curBase,data.prevBase),ep=eloPower(id,data.elo),res=formResidual(id,data.elo);
  return {s,p,v,struct,ep,res,power:clamp(.58*ep+.42*struct,.72,1.4),
    attack:venueFactor(v,vp,isHome?data.curAvg.home:data.curAvg.away,isHome?data.prevAvg.home:data.prevAvg.away,'attack'),
    defense:venueFactor(v,vp,isHome?data.curAvg.away:data.curAvg.home,isHome?data.prevAvg.away:data.prevAvg.home,'defense')};
}
function pack(f,analysis){return {id:f.fixture.id,date:f.fixture.date,status:f.fixture.status.short,home:f.teams.home,away:f.teams.away,analysis};}
function predict(f,hd,ad,euro=null){
  const hid=f.teams.home.id,aid=f.teams.away.id,h=side(hd,hid,true),a=side(ad,aid,false);
  if(h.s.n+h.p.n<4||a.s.n+a.p.n<4)return pack(f,{insufficient:true,reason:'Meno di 4 partite domestiche della stagione corrente disponibili per almeno una squadra. Nessuna percentuale generata.'});
  let hp=h.power,ap=a.power,base=hd.curAvg;
  const explain=[`Stagione corrente: ${h.s.n} e ${a.s.n} gare di ${hd.name||'campionato'}.`,`Casa/trasferta correnti: ${h.v.n} e ${a.v.n} gare.`,`Forma: rendimento rispetto all'attesa Elo prima di ciascuna partita; influenza limitata.`];

  let lh=base.home*clamp(hp/ap,.72,1.40)*h.attack*a.defense*(1+h.res*.06);
  let la=base.away*clamp(ap/hp,.72,1.40)*a.attack*h.defense*(1+a.res*.06);
  const sample=Math.min(h.s.n,a.s.n),cert=Math.min(1,sample/12);
  lh=clamp(blend(base.home,lh,.35+.65*cert),.45,3.50);la=clamp(blend(base.away,la,.35+.65*cert),.40,3.25);
  const rows=completed([...hd.pf,...hd.cf,...ad.pf,...ad.cf,...(euro?[...euro.pf,...euro.cf]:[])]);
  const h2h=h2hStats(rows,hid,aid),quality=euro&&sample>=8?'media':dataQuality(sample);
  explain.push('Gli H2H sono descrittivi: non correggono il pronostico.','Assenze e formazioni non sono incluse nel calcolo.');
  if(hd.warning||ad.warning)explain.push(hd.warning||ad.warning);
  return pack(f,model(lh,la,{homePower:hp,awayPower:ap,homeStructural:h.struct,awayStructural:a.struct,homeElo:Math.round(hd.elo.elo.get(hid)??1500),awayElo:Math.round(ad.elo.elo.get(aid)??1500),homeForm:h.res,awayForm:a.res,h2h,sample,confidence:quality,observed:{home:observedTeam(h.s,h.v),away:observedTeam(a.s,a.v)},stage:'preliminary',explain,method:'Elo + struttura + casa/trasferta regolarizzati + forma residua. Poisson indipendente; parametri euristici.',note:'Previsione preliminare sui 90 minuti. Gol attesi stimati, non xG ufficiali. Qualità dati ≠ probabilità di successo. Modello non ancora validato.'}));
}

async function edgeSeed(origin,fingerprint){
  const rows=[];
  const read=async path=>{
    try{const r=await caches.default.match(new Request(origin+'/__internal_cache/'+VERSION+'/'+fingerprint+path));if(!r)return null;
      const e=await r.json();if(!e?.data?.response||Date.now()-Date.parse(e.fetchedAt)>86400000)return null;
      rows.push({path,entry:{...e,expiresAt:Date.parse(e.fetchedAt)+ttlFor(path,e.data)*1000}});return e.data;
    }catch{return null;}
  };
  const metadata=await read('/leagues?id=135&current=true');
  const seasons=metadata?.response?.find(x=>x.league?.id===135)?.seasons?.filter(s=>s.current);
  if(seasons?.length!==1||!Number.isInteger(seasons[0].year))return rows;
  const calendar=await read('/fixtures?league=135&season='+seasons[0].year);if(!calendar)return rows;
  const finished=completed(calendar.response),teams=new Set(upcoming(calendar.response).flatMap(f=>[f.teams.home.id,f.teams.away.id])),selected=new Map();
  for(const id of teams)for(const f of finished.filter(f=>f.teams.home.id===id||f.teams.away.id===id).sort((a,b)=>Date.parse(b.fixture.date)-Date.parse(a.fixture.date)).slice(0,8))selected.set(f.fixture.id,f);
  const fs=[...selected.values()].sort((a,b)=>a.fixture.id-b.fixture.id);
  for(let i=0;i<fs.length;i+=20)await read('/fixtures?ids='+fs.slice(i,i+20).map(f=>f.fixture.id).join('-'));
  return rows;
}

// Chunk large calendars/snapshots below the Durable Object KV per-value limit.
async function archivePut(storage,key,value){
  const encoded=JSON.stringify(value);
  if(encoded.length<=24000)return storage.put(key,value);
  const values={},n=Math.ceil(encoded.length/24000);
  for(let i=0;i<n;i++)values[key+':chunk:'+i]=encoded.slice(i*24000,(i+1)*24000);
  values[key]={__archiveChunks:n};await storage.put(values);
}
async function archiveGet(storage,key){
  const value=await storage.get(key);if(!value?.__archiveChunks)return value;
  const keys=Array.from({length:value.__archiveChunks},(_,i)=>key+':chunk:'+i),parts=await storage.get(keys);
  return JSON.parse(keys.map(k=>parts.get(k)).join(''));
}
function json(body,status=200){return new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...([202,429].includes(status)?{'Retry-After':String(body.retryAfterSeconds||65)}:{})}});}
function validateApi(url){
  if(!['/api/analyze','/api/results','/api/coverage'].includes(url.pathname))throw new AppError('INPUT','Percorso non disponibile.',404);
  if(['/api/analyze','/api/coverage'].includes(url.pathname)&&!LEAGUES[url.searchParams.get('league')||'135'])throw new AppError('INPUT','Campionato non supportato.',400);
  const ids=(url.searchParams.get('ids')||'').split(',');
  if(url.pathname==='/api/results'&&(ids.length>20||!ids.every(x=>/^[1-9]\d{0,9}$/.test(x))))throw new AppError('INPUT','Massimo 20 ID partita validi.',400);
}
async function handleApi(request,env,storage=null,options={}){
  let client;
  try{
    const url=new URL(request.url);validateApi(url);
    client=await makeClient(request,env,storage,options);
    const ids=(url.searchParams.get('ids')||'').split(',');
    const body=url.pathname==='/api/analyze'?await analyze(client,url.searchParams.get('league')||'135'):await results(client,[...new Set(ids)]);
    return json({ok:true,...body,meta:{...body.meta,...client.stats,version:body.meta?.modelVersion||VERSION,dataRevision:DATA_REVISION,generatedAt:iso(),timeZone:'Europe/Rome',validated:false}});
  }catch(e){return json({ok:false,code:e.code||'INTERNAL',retryAfterSeconds:e.retryAfterSeconds||null,message:e instanceof AppError?e.message:'Errore interno. Riprova.',meta:client?.stats||{}},e instanceof AppError?e.status:500);}
}
function scopedArchive(storage,league){
  const local=new Set(['snapshot','recovery','lastAttempt']);
  const key=k=>league===135?k:local.has(k.split(':chunk:')[0])?k.replace(/^(snapshot|recovery|lastAttempt)/,'$1:'+league):k;
  return {get:async k=>{if(Array.isArray(k)){const v=await storage.get(k.map(key));return new Map(k.filter(x=>v.has(key(x))).map(x=>[x,v.get(key(x))]));}return storage.get(key(k));},
    put:async(k,v)=>typeof k==='string'?storage.put(key(k),v):storage.put(Object.fromEntries(Object.entries(k).map(([k,v])=>[key(k),v]))),
    delete:async k=>storage.delete(key(k)),getAlarm:()=>storage.getAlarm(),setAlarm:t=>storage.setAlarm(t),deleteAlarm:()=>storage.deleteAlarm()};
}
// Serve only still-future fixtures from a bounded, matching model snapshot.
function archivedForecast(snapshot,league,retryAfterSeconds=65){
  const age=Date.now()-Date.parse(snapshot?.meta?.generatedAt);
  if(!snapshot?.ok||snapshot.meta.dataRevision!==DATA_REVISION||Number(snapshot.meta.leagueId)!==Number(league)||!Number.isFinite(age)||age<0||age>7*864e5||!Array.isArray(snapshot.matches))return null;
  const matches=snapshot.matches.filter(f=>Date.parse(f.date)>Date.now()&&Date.parse(f.date)<=Date.now()+14*864e5);
  if(!matches.length)return null;
  return {...snapshot,coverage:undefined,matches,meta:{...snapshot.meta,staleSource:true,refreshing:true,retryAfterSeconds:Math.max(65,Number(retryAfterSeconds)||0)}};
}
const STRIKER_DAY = 86400000;
function strikerSeason() {
  const today = new Date();
  return today.getUTCFullYear() - (today.getUTCMonth() < 6 ? 1 : 0);
}

async function refreshStriker(storage, key, season) {
  const name = 'striker:' + season;
  const state = await storage.get(name) || {games: [], rows: {}, checked: {}, next: 0};
  const now = Date.now();
  // Freeze this one-time import to the already discovered December fixtures.
  if (!state.backfillDecember && season === 2026 && now < Date.UTC(2026, 11, 13) &&
      state.status === 'ok' && state.games.length) {
    state.backfillDecember = {ids:[...new Set(state.games)].filter(id => !state.rows[id]).slice(0,60), calls:0, next:0};
    await storage.put(name,state);
  }
  const batch = state.backfillDecember;
  const queued = batch?.ids.filter(id => !state.rows[id] && !(state.checked[id] > now)) || [];
  const accelerate = state.status === 'ok' && queued.length && batch.calls < 60 && now >= batch.next;
  // Retry the pre-fix failure once; persist the marker before any provider call.
  const retryAfterFix = state.status === 'provider_redirect' && !state.redirectFixAttempted;
  async function call(tool, args, cost) {
    // Reserve credits before sending a request, including requests that time out.
    const ledger = (await storage.get('striker:credits') || []).filter(e => e.at > now - 31 * STRIKER_DAY);
    if (ledger.reduce((n, e) => n + e.cost, 0) + cost > 490) throw Error('budget');
    ledger.push({at: now, cost});
    await storage.put('striker:credits', ledger);
    const token=key.trim();
    if (!/^[\x21-\x7e]+$/.test(token)) throw Error('key_format');
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),20000);
    let r;
    try { r = await fetch('https://mcp.strikerapi.com/v1/' + tool, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: {'Content-Type': 'application/json', 'x-api-key': token},
      body: JSON.stringify({...args, league: 'seriea'})
    }); } finally {clearTimeout(timeout);}
    if (!r.ok) throw Error('HTTP_' + r.status);
    const payload = await r.json();
    if (!payload.data) throw Error('response');
    return payload.data;
  }
  if (!(state.profileNext > now)) {
    state.profileNext = now + 6 * 3600000;
    await storage.put(name, state);
    try {
      const result = await call('get_team_stats', {season, last:8}, 5);
      if (Number(result.season) === season && Array.isArray(result.teams) && result.teams.length === 20) {
        const metrics = ['xg_for','xg_against','shots_for','shots_against','shots_on_target_for','shots_on_target_against'];
        state.profiles = result.teams.map(t => ({
          name:t.display_name, games:t.games,
          ...Object.fromEntries(metrics.map(k => [k, Number.isFinite(t[k]) && t[k]>=0 ? t[k] : null]))
        })).filter(t => typeof t.name==='string' && Number.isInteger(t.games) && t.games>0 && t.games<=8);
        state.profileAt = now;
        state.profileNext = now + 3 * STRIKER_DAY;
      }
    } catch { /* The individual match archive can still supply predictions. */ }
    await storage.put(name, state);
  }
  if (state.next > now && !accelerate && !retryAfterFix && !['unavailable','provider_request_failed'].includes(state.status)) return state;
  if (retryAfterFix) state.redirectFixAttempted = true;
  state.next = now + 3600000;
  await storage.put(name, state);
  try {
    if (!state.listAt || now - state.listAt >= STRIKER_DAY) {
      const data = await call('list_games', {season, status: 'final', limit: 80}, 2);
      if (!Array.isArray(data.games)) throw Error('schema');
      state.games = data.games.filter(g => Number(g.season) === season && g.status === 'final' &&
        Date.parse(g.starts_at) < now && /^\d+$/.test(g.game_id)).map(g => String(g.game_id));
      state.listAt = now;
    }
    const pending = state.games.filter(id => !state.rows[id] && !(state.checked[id] > now));
    const selected = accelerate ? queued.slice(0,Math.min(4,60-batch.calls)) : pending.slice(0,4);
    if (accelerate) batch.next = now + 31000;
    for (const id of selected) {
      if (accelerate) {
        batch.calls++;
        await storage.put(name,state);
      }
      const data = await call('get_game', {game_id: id}, 5);
      const g = data.game;
      const stats = data.team_stats || [];
      const pair = ['home', 'away'].map(side => stats.find(s => s.home === (side === 'home') &&
        String(s.team_id) === String(g?.[side]?.team_id)));
      if (String(g?.game_id) === id && Number(g.season) === season && g.status === 'final' &&
          Date.parse(g.starts_at) < now && pair.every(s => Number.isFinite(s?.xg) && s.xg >= 0 && s.xg < 30) &&
          [g.home, g.away].every(t => typeof t?.name === 'string' && Number.isInteger(t.score))) {
        state.rows[id] = {date:g.starts_at, home:g.home.name, away:g.away.name, hg:g.home.score,
          ag:g.away.score, hx:pair[0].xg, ax:pair[1].xg, at:new Date(now).toISOString()};
      } else state.checked[id] = now + 2 * STRIKER_DAY;
      await storage.put(name, state);
    }
    state.status = 'ok';
  } catch (e) {
    state.status = /^(budget|response|schema|key_format|HTTP_\d+)$/.test(e.message) ? e.message :
      ['AbortError','TimeoutError'].includes(e.name) ? 'provider_timeout' :
      e.name === 'SyntaxError' ? 'provider_response_format' :
      /redirect/i.test(e.message) ? 'provider_redirect' : /header|ByteString/i.test(e.message) ? 'key_format' : 'provider_network_or_runtime';
    state.next = now + 6 * 3600000;
  }
  await storage.put(name, state);
  return state;
}

function strikerArchive(env, season, readOnly=false) {
  const stub = env.DATA_ARCHIVE.get(env.DATA_ARCHIVE.idFromName('striker-serie-a'));
  return stub.fetch(new Request('https://archive.internal/internal/striker?season=' + season + (readOnly?'&read=1':'')));
}

function strikerName(n) {
  const aliases = {internazionale:'inter', 'fc internazionale milano':'inter', 'hellas verona':'verona', 'as roma':'roma', 'ac monza':'monza', 'ac milan':'milan'};
  return aliases[fdName(n)] || fdName(n);
}
function applyStriker(fixtures, rows) {
  const norm = strikerName;
  const day = date => fdRomeDate.format(new Date(date));
  let count = 0, last = null, newestRead = null;
  for (const f of fixtures) {
    const hits = rows.filter(r => day(r.date) === day(f.fixture.date) &&
      f.names.home.some(n => n && norm(n) === norm(r.home)) && f.names.away.some(n => n && norm(n) === norm(r.away)) &&
      r.hg === f.goals.home && r.ag === f.goals.away);
    if (hits.length !== 1) continue;
    const r = hits[0];
    f.xg = {home:r.hx, away:r.ax};
    count++;
    if (!last || Date.parse(r.date) > Date.parse(last.date)) last = r;
    if (!newestRead || r.at > newestRead) newestRead = r.at;
  }
  return {count, last, newestRead};
}

export class CalcioArchive {
  constructor(ctx,env){this.ctx=ctx;this.env=env;this.busy=false;}
  async fetch(request){
    const url=new URL(request.url);
    if(url.pathname==='/internal/striker'){
      const season=Number(url.searchParams.get('season'));
      if (!this.env.STRIKER_API_KEY || !Number.isInteger(season)) return json({status:'configuration',rows:[]});
      if(url.searchParams.has('read'))return json({rows:Object.values((await this.ctx.storage.get('striker:'+season))?.rows||{})});
      if (!this.strikerJob) this.strikerJob = refreshStriker(this.ctx.storage,this.env.STRIKER_API_KEY,season)
        .finally(()=>{this.strikerJob=null;});
      const state=await this.strikerJob;
      return json({status:state.status,backfillCalls:state.backfillDecember?.calls,rows:Object.values(state.rows),profiles:state.profiles||[],profileAt:state.profileAt});
    }
    if(request.method==='POST'&&url.pathname==='/internal/seed'){
      const rows=await request.json();if(!Array.isArray(rows)||rows.length>12)return new Response('Invalid seed',{status:400});
      for(const {path,entry} of rows){
        if(!/^\/(?:leagues\?id=135&current=true|fixtures\?(?:league=135&season=\d{4}|ids=\d+(?:-\d+)*))$/.test(path)||!Array.isArray(entry?.data?.response))continue;
        if(!await archiveGet(this.ctx.storage,'api:'+path))await archivePut(this.ctx.storage,'api:'+path,entry);
        if(path.startsWith('/fixtures?ids='))for(const f of entry.data.response){
          if(f.league?.id!==135||!Number.isInteger(f.league.season)||!Number.isSafeInteger(f.fixture?.id)||f.fixture.status?.short!=='FT'||!f.teams?.home?.id||!f.teams?.away?.id)continue;
          const old=await this.ctx.storage.get(recordKey(f));await this.ctx.storage.put(recordKey(f),{...mergeStatistics(f,f.statistics,old),batchAt:entry.fetchedAt,updatedAt:entry.fetchedAt});
        }
      }return new Response('Seeded');
    }
    if(request.method!=='GET')return new Response('Method Not Allowed',{status:405});
    try{validateApi(url);}catch(e){return json({ok:false,code:e.code,message:e.message},e.status);}
    const league=Number(url.searchParams.get('league')||135),storage=scopedArchive(this.ctx.storage,league);
    if(url.pathname==='/api/coverage'){
      const snapshot=await archiveGet(storage,'snapshot');return json({ok:true,meta:snapshot?.meta||{},fixtures:snapshot?.coverage||[],recovery:await storage.get('recovery'),lastAttempt:await storage.get('lastAttempt'),rateDiagnostics:(await this.ctx.storage.get('throttle'))?.diagnostics||[]});
    }
    if(url.pathname!=='/api/analyze')return handleApi(request,this.env,this.ctx.storage);
    const cached=await archiveGet(storage,'snapshot');
    const saved=cached?.meta?.dataRevision===DATA_REVISION?cached:null;
    if(this.busy||saved&&Date.now()-Date.parse(saved.meta.generatedAt)<30000){
      if(saved){const fallback=this.busy?archivedForecast(saved,league):null;if(fallback)return json(fallback);if(!this.busy)return json({...saved,coverage:undefined,meta:{...saved.meta,refreshing:false}});}
      return json({ok:false,code:'PREPARING',message:'Archivio della competizione in preparazione.',meta:{}},202);
    }
    this.busy=true;
    try{const job=await storage.get('recovery');if(!job||job.until<Date.now())await storage.put('recovery',{until:Date.now()+60*60000,attempts:0});return await this.run(request,league);}finally{this.busy=false;}
  }
  async run(request,league=Number(new URL(request.url).searchParams.get('league')||135)){
    this.busy=true;const storage=scopedArchive(this.ctx.storage,league);
    try{
      const firstLoad=!await archiveGet(storage,'snapshot');
      const response=await handleApi(request,this.env,storage,{maxUpstreamCalls:firstLoad&&league!==2?2:5}),body=await response.clone().json();
      const previous=await storage.get('lastAttempt'),calls=body.meta?.upstreamCalls||0;
      await storage.put('lastAttempt',{at:iso(),upstreamAt:calls?iso():previous?.upstreamAt||null,ok:body.ok,code:body.code||null,message:body.message||null,upstreamCalls:calls});
      const job=await storage.get('recovery')||{until:0,attempts:60};
      if(body.ok){await archivePut(storage,'snapshot',body);if(!body.meta.statisticsDeferred)await storage.delete('recovery');}
      const recover=body.ok?body.meta.statisticsDeferred:['QUOTA','PREPARING','NETWORK'].includes(body.code);
      if(recover&&job.until>Date.now()&&job.attempts<60)await storage.put('recovery',{...job,attempts:job.attempts+1});
      await this.schedule();
      if(!body.ok&&recover){const fallback=archivedForecast(await archiveGet(storage,'snapshot'),league,body.retryAfterSeconds);if(fallback)return json(fallback);}
      return response;
    }finally{this.busy=false;}
  }
  async jobs(){
    const jobs=[];
    for(const league of Object.keys(LEAGUES).map(Number)){
      const storage=scopedArchive(this.ctx.storage,league),job=await storage.get('recovery');
      if(job&&job.until>Date.now()&&job.attempts<60){
        const attempt=await storage.get('lastAttempt'),snapshot=await archiveGet(storage,'snapshot');
        jobs.push({league,at:Date.parse(attempt?.at||attempt?.upstreamAt)||0,missingCalendar:!snapshot});
      }
    }
    return jobs.sort((a,b)=>Number(b.missingCalendar)-Number(a.missingCalendar)||a.at-b.at);
  }
  async schedule(){if((await this.jobs()).length){const throttle=await this.ctx.storage.get('throttle')||{},next=Math.max(Date.now()+65000,(throttle.blockedUntil||0)+1000);const current=await this.ctx.storage.getAlarm();if(!current||current<(throttle.blockedUntil||0)+1000)await this.ctx.storage.setAlarm(next);}else await this.ctx.storage.deleteAlarm();}
  async alarm(){
    if(this.busy){await this.ctx.storage.setAlarm(Date.now()+65000);return;}
    this.busy=true;try{const job=(await this.jobs())[0];if(job)await this.run(new Request('https://archive.internal/api/analyze?league='+job.league),job.league);}finally{this.busy=false;}
  }
}

const FD_ID_OFFSET=8000000000;
function fdFixture(m,season){
  const team=t=>({id:t?.id,name:t?.shortName||t?.name,logo:t?.crest});
  const home=team(m.homeTeam),away=team(m.awayTeam);
  if(!Number.isSafeInteger(m.id)||m.id<=0||m.id>=1e9||!Number.isFinite(Date.parse(m.utcDate))||![home,away].every(t=>Number.isSafeInteger(t.id)&&typeof t.name==='string'))return null;
  const status={SCHEDULED:'NS',TIMED:'NS',FINISHED:'FT',POSTPONED:'PST',CANCELLED:'CANC',AWARDED:'AWD',SUSPENDED:'PST'}[m.status]||'LIVE';
  const score=m.score?.fullTime;
  return {fixture:{id:FD_ID_OFFSET+m.id,date:m.utcDate,status:{short:status}},teams:{home,away},names:{home:[m.homeTeam.name,m.homeTeam.shortName],away:[m.awayTeam.name,m.awayTeam.shortName]},goals:score,score:{fulltime:score},league:{id:135,season}};
}
const XG_TABLES_SOURCE='xGTables / Sportmonks';
const fdName=s=>{
  const n=String(s??'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  return {'como 1907':'como','venezia fc':'venezia'}[n]||n;
};
const fdRomeDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Rome',year:'numeric',month:'2-digit',day:'2-digit'});
function xgCsvFields(line){
  const fields=[];let pos=0;
  do{
    const m=/^(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/.exec(line.slice(pos));
    if(!m)return [];
    fields.push(m[1]==null?m[2]:m[1].replace(/""/g,'"'));
    pos+=m[0].length;if(!m[3])break;
  }while(pos<=line.length);
  return fields;
}
function applyAutomaticXg(csv,fixtures){
  const lines=csv.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  const columns=xgCsvFields(lines.shift()||'');
  const required=['kickoff_utc','status','home','away','home_goals_90','away_goals_90','home_xg','away_xg','team_xg_source'];
  if(lines.length>400||!required.every(k=>columns.filter(c=>c===k).length===1))throw new Error('Unexpected xG feed schema');
  const ix=Object.fromEntries(required.map(k=>[k,columns.indexOf(k)]));
  const records=new Map(),key=(date,h,a)=>JSON.stringify([date,fdName(h),fdName(a)]);
  const num=v=>/^\d{1,2}(?:\.\d+)?$/.test(v||'')&&Number.isFinite(Number(v))?Number(v):null;
  for(const line of lines){
    const f=xgCsvFields(line),get=k=>f[ix[k]],at=Date.parse(get('kickoff_utc'));
    if(f.length!==columns.length||get('status')!=='full_time'||get('team_xg_source')!=='Sportmonks'||!Number.isFinite(at))continue;
    const k=key(fdRomeDate.format(new Date(at)),get('home'),get('away'));
    records.set(k,records.has(k)?null:{hg:num(get('home_goals_90')),ag:num(get('away_goals_90')),home:num(get('home_xg')),away:num(get('away_xg'))});
  }
  let matched=0;
  for(const f of fixtures){
    const day=fdRomeDate.format(new Date(f.fixture.date)),hits=new Set();
    for(const h of f.names.home.filter(Boolean))for(const a of f.names.away.filter(Boolean)){
      const row=records.get(key(day,h,a));if(row)hits.add(row);
    }
    if(hits.size!==1)continue;
    const [x]=hits;if(x.home===null||x.away===null||x.hg!==f.goals.home||x.ag!==f.goals.away)continue;
    f.xg={home:x.home,away:x.away};matched++;
  }
  return matched;
}
function validXgDate(at){const t=Date.parse(at);return Number.isFinite(t)&&t<=Date.now()+300000&&t>=Date.now()-7*86400000;}
async function fetchAutomaticXg(season,cache){
  const url='https://raw.githubusercontent.com/doriandori88-cpu/calcio-ai/main/data/serie-a-xg.json';
  const key=new Request('https://calcio-ai-11-05b5.doriandori88.workers.dev/cache/xgtables-sa-'+season+'-snapshot-v1');
  const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),8000);
  try{
    let hit=null;try{hit=await cache?.match(key);}catch{}
    if(hit){const at=hit.headers.get('X-Calcio-Source-At');if(validXgDate(at))return {csv:await hit.text(),at};}
    const r=await fetch(url,{headers:{Accept:'application/json'},redirect:'error',signal:ctl.signal});
    if(!r.ok||!r.body)throw new AppError('XG_HTTP_'+r.status,'xG feed unavailable');
    const reader=r.body.getReader(),decoder=new TextDecoder();let csv='',size=0;
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>524288){await reader.cancel();throw new Error('xG feed too large');}
      csv+=decoder.decode(value,{stream:true});
    }
    csv+=decoder.decode();
    // Validate before caching; only cache the public feed, never blended forecasts.
    let snapshot;try{snapshot=JSON.parse(csv);}catch{throw new AppError('XG_SNAPSHOT_SCHEMA','Copia xG non leggibile');}
    if(snapshot?.season!==season||snapshot.source!==XG_TABLES_SOURCE||typeof snapshot.csv!=='string'||!validXgDate(snapshot.updatedAt))throw new AppError('XG_SNAPSHOT_STALE','Copia xG scaduta o non valida');
    applyAutomaticXg(snapshot.csv,[]);
    const at=snapshot.updatedAt;
    try{await cache?.put(key,new Response(snapshot.csv,{headers:{'Content-Type':'text/csv','Cache-Control':'public, max-age=3600','X-Calcio-Source-At':at}}));}catch{}
    return {csv:snapshot.csv,at};
  }finally{clearTimeout(timer);}
}
const INITIAL_SERIE_A_XG={"season":2026,"source":"xGTables / Sportmonks","updatedAt":"2026-11-19T23:18:30+00:00","count":110,"csv":"kickoff_utc,status,home,away,home_goals_90,away_goals_90,home_xg,away_xg,team_xg_source\n2026-08-22T16:30:00Z,full_time,Udinese,Como,1,1,1.6323999999999999,1.8489,Sportmonks\n2026-08-22T18:45:00Z,full_time,Parma,Cagliari,0,1,0.8673,1.2511,Sportmonks\n2026-08-22T16:30:00Z,full_time,Inter,Monza,4,1,1.1974,1.1096,Sportmonks\n2026-08-22T18:45:00Z,full_time,Genoa,Napoli,0,2,0.6343,0.9238,Sportmonks\n2026-08-23T16:30:00Z,full_time,Venezia,Lecce,0,2,2.2093,1.9028999999999998,Sportmonks\n2026-08-23T18:45:00Z,full_time,Torino,AC Milan,1,2,1.1306,2.5434,Sportmonks\n2026-08-23T16:30:00Z,full_time,Frosinone,Juventus,0,1,0.5475,1.9586000000000001,Sportmonks\n2026-08-23T18:45:00Z,full_time,Atalanta,Sassuolo,2,1,0.9007000000000001,2.5441000000000003,Sportmonks\n2026-08-24T18:45:00Z,full_time,Roma,Fiorentina,4,0,3.101,0.3559,Sportmonks\n2026-08-24T16:30:00Z,full_time,Bologna,Lazio,0,1,2.3065,0.6405,Sportmonks\n2026-08-28T18:45:00Z,full_time,AC Milan,Venezia,2,0,2.4445,1.0314,Sportmonks\n2026-08-29T16:30:00Z,full_time,Sassuolo,Torino,2,1,2.1323,1.1157000000000001,Sportmonks\n2026-08-29T16:30:00Z,full_time,Monza,Udinese,2,3,1.6072000000000002,1.0993,Sportmonks\n2026-08-29T18:45:00Z,full_time,Juventus,Parma,2,0,1.6378,0.3159,Sportmonks\n2026-08-29T16:30:00Z,full_time,Fiorentina,Frosinone,0,3,2.2759,1.5839,Sportmonks\n2026-08-30T16:30:00Z,full_time,Napoli,Como,1,2,1.8821,1.1496,Sportmonks\n2026-08-30T18:45:00Z,full_time,Lazio,Genoa,1,0,1.1909,0.5851,Sportmonks\n2026-08-30T18:45:00Z,full_time,Cagliari,Inter,0,1,0.5748,3.2840999999999996,Sportmonks\n2026-08-31T16:30:00Z,full_time,Lecce,Roma,0,4,0.7695,2.5286,Sportmonks\n2026-08-31T18:45:00Z,full_time,Atalanta,Bologna,1,0,0.255,0.7908,Sportmonks\n2026-09-04T18:45:00Z,full_time,Genoa,Como,1,4,1.1337,1.8245,Sportmonks\n2026-09-05T18:45:00Z,full_time,Roma,Atalanta,2,1,3.2654,0.9736,Sportmonks\n2026-09-05T16:00:00Z,full_time,Inter,Napoli,3,2,4.3866,1.9087999999999998,Sportmonks\n2026-09-05T13:00:00Z,full_time,Fiorentina,Torino,1,2,1.4975,0.8389,Sportmonks\n2026-09-06T13:00:00Z,full_time,Parma,Monza,1,1,1.0875,1.387,Sportmonks\n2026-09-06T18:45:00Z,full_time,Juventus,AC Milan,1,1,1.3719999999999999,0.1078,Sportmonks\n2026-09-06T13:00:00Z,full_time,Frosinone,Venezia,3,2,1.4855,2.2175,Sportmonks\n2026-09-06T16:00:00Z,full_time,Bologna,Sassuolo,2,2,2.3409,1.4888000000000001,Sportmonks\n2026-09-07T18:45:00Z,full_time,Udinese,Lazio,1,2,0.9572,1.8592,Sportmonks\n2026-09-07T16:30:00Z,full_time,Cagliari,Lecce,1,0,1.3032,0.8668,Sportmonks\n2026-09-11T18:45:00Z,full_time,Venezia,Fiorentina,2,4,0.6354000000000001,2.9915,Sportmonks\n2026-09-12T16:00:00Z,full_time,Lazio,AC Milan,2,2,1.7139,1.4008,Sportmonks\n2026-09-12T13:00:00Z,full_time,Genoa,Frosinone,1,1,1.9498000000000004,1.8936,Sportmonks\n2026-09-12T18:45:00Z,full_time,Atalanta,Cagliari,1,2,1.5836000000000001,1.1242,Sportmonks\n2026-09-13T18:45:00Z,full_time,Sassuolo,Juventus,3,2,1.0803,1.2988,Sportmonks\n2026-09-13T16:00:00Z,full_time,Napoli,Bologna,1,0,1.2400000000000002,0.2713,Sportmonks\n2026-09-13T13:00:00Z,full_time,Lecce,Monza,3,2,1.214,2.8657000000000004,Sportmonks\n2026-09-14T16:30:00Z,full_time,Torino,Roma,0,2,0.7478,2.0239,Sportmonks\n2026-09-14T18:45:00Z,full_time,Inter,Udinese,5,3,2.8274,0.7601,Sportmonks\n2026-09-14T16:30:00Z,full_time,Como,Parma,2,1,2.7214,1.3147,Sportmonks\n2026-09-18T18:45:00Z,full_time,Monza,Sassuolo,2,1,1.696,1.8088,Sportmonks\n2026-09-19T18:45:00Z,full_time,Venezia,Lazio,0,2,1.8988,1.9303,Sportmonks\n2026-09-19T13:00:00Z,full_time,Udinese,Cagliari,0,1,2.0392,0.4639,Sportmonks\n2026-09-19T16:00:00Z,full_time,Roma,Inter,2,2,1.8329,2.4240000000000004,Sportmonks\n2026-09-19T13:00:00Z,full_time,Bologna,Torino,1,1,0.9852000000000001,0.8473,Sportmonks\n2026-09-20T13:00:00Z,full_time,Parma,Genoa,2,1,0.5038,0.4777,Sportmonks\n2026-09-20T18:45:00Z,full_time,AC Milan,Lecce,3,0,1.2867,0.3075,Sportmonks\n2026-09-20T16:00:00Z,full_time,Juventus,Atalanta,2,0,1.3581,0.9778,Sportmonks\n2026-09-20T13:00:00Z,full_time,Frosinone,Como,2,0,2.4545,1.9353,Sportmonks\n2026-09-20T10:30:00Z,full_time,Fiorentina,Napoli,1,1,1.5178,1.4712999999999998,Sportmonks\n2026-10-10T18:45:00Z,full_time,Napoli,Frosinone,3,0,3.1346,1.028,Sportmonks\n2026-10-10T16:00:00Z,full_time,Inter,Parma,3,0,2.7255000000000003,0.48240000000000005,Sportmonks\n2026-10-10T13:00:00Z,full_time,Genoa,Fiorentina,2,1,1.0205,1.1707,Sportmonks\n2026-10-11T16:00:00Z,full_time,Sassuolo,AC Milan,1,1,1.1384,1.2685000000000002,Sportmonks\n2026-10-11T13:00:00Z,full_time,Lecce,Bologna,1,2,1.2689,1.7754,Sportmonks\n2026-10-11T13:00:00Z,full_time,Lazio,Monza,3,1,1.7008999999999999,1.2844000000000002,Sportmonks\n2026-10-11T10:30:00Z,full_time,Como,Roma,0,0,1.457,0.7381,Sportmonks\n2026-10-11T18:45:00Z,full_time,Cagliari,Juventus,1,1,0.5359,2.0290999999999997,Sportmonks\n2026-10-12T18:45:00Z,full_time,Torino,Udinese,2,1,1.7427000000000001,0.7992,Sportmonks\n2026-10-12T16:30:00Z,full_time,Atalanta,Venezia,3,1,1.9653,2.1639,Sportmonks\n2026-10-16T18:45:00Z,full_time,Frosinone,Sassuolo,4,2,2.1013,1.5501,Sportmonks\n2026-10-17T13:00:00Z,full_time,Venezia,Napoli,1,0,1.0529,2.4221000000000004,Sportmonks\n2026-10-17T18:45:00Z,full_time,Roma,Genoa,2,0,1.6292,0.6063999999999999,Sportmonks\n2026-10-17T16:00:00Z,full_time,Bologna,Inter,1,3,1.052,2.6477,Sportmonks\n2026-10-18T10:30:00Z,full_time,Udinese,Lecce,0,3,0.43279999999999996,2.573,Sportmonks\n2026-10-18T16:00:00Z,full_time,AC Milan,Atalanta,3,2,2.7075,1.1031,Sportmonks\n2026-10-18T18:45:00Z,full_time,Juventus,Lazio,0,3,1.2496,0.5612,Sportmonks\n2026-10-18T13:00:00Z,full_time,Fiorentina,Como,1,3,1.8042,1.8014999999999999,Sportmonks\n2026-10-19T18:45:00Z,full_time,Parma,Torino,0,3,1.8376,1.2911000000000001,Sportmonks\n2026-10-19T16:30:00Z,full_time,Monza,Cagliari,4,0,1.3916,2.0513,Sportmonks\n2026-10-23T18:45:00Z,full_time,Torino,Monza,3,2,1.3909,0.3752,Sportmonks\n2026-10-24T16:00:00Z,full_time,Napoli,Roma,3,3,2.3364999999999996,1.8788999999999998,Sportmonks\n2026-10-24T18:45:00Z,full_time,Lazio,Parma,2,1,1.8856000000000002,0.7976000000000001,Sportmonks\n2026-10-24T13:00:00Z,full_time,Como,Sassuolo,2,0,1.9113,0.4573,Sportmonks\n2026-10-24T13:00:00Z,full_time,Cagliari,Bologna,0,2,0.6417999999999999,1.477,Sportmonks\n2026-10-25T19:45:00Z,full_time,Udinese,AC Milan,0,2,0.5415000000000001,3.0999999999999996,Sportmonks\n2026-10-25T17:00:00Z,full_time,Lecce,Juventus,0,2,1.065,0.7277,Sportmonks\n2026-10-25T11:30:00Z,full_time,Inter,Fiorentina,2,1,3.6536,0.35919999999999996,Sportmonks\n2026-10-25T14:00:00Z,full_time,Genoa,Venezia,1,0,0.38859999999999995,1.7062,Sportmonks\n2026-10-25T14:00:00Z,full_time,Atalanta,Frosinone,4,4,4.4241,1.6513,Sportmonks\n2026-10-27T19:45:00Z,full_time,Torino,Como,1,3,1.1317,2.0823,Sportmonks\n2026-10-27T17:30:00Z,full_time,Sassuolo,Lazio,2,6,0.6415,3.2596999999999996,Sportmonks\n2026-10-27T19:45:00Z,full_time,Roma,Cagliari,4,2,2.9085,2.2072000000000003,Sportmonks\n2026-10-28T17:30:00Z,full_time,Venezia,Inter,0,2,1.3234000000000001,2.1154,Sportmonks\n2026-10-28T17:30:00Z,full_time,Parma,Udinese,0,0,1.1851,1.6519,Sportmonks\n2026-10-28T19:45:00Z,full_time,Monza,Napoli,1,4,1.0184,1.8152,Sportmonks\n2026-10-28T17:30:00Z,full_time,AC Milan,Bologna,2,4,1.0812,1.26,Sportmonks\n2026-10-28T19:45:00Z,full_time,Genoa,Juventus,2,0,1.2932000000000001,1.5343,Sportmonks\n2026-10-29T17:30:00Z,full_time,Frosinone,Lecce,5,1,3.4374,1.4195,Sportmonks\n2026-10-29T19:45:00Z,full_time,Fiorentina,Atalanta,2,2,1.9476,1.1196000000000002,Sportmonks\n2026-10-31T17:00:00Z,full_time,Udinese,Roma,2,5,1.1915,2.2027,Sportmonks\n2026-10-31T19:45:00Z,full_time,AC Milan,Inter,3,1,0.5086999999999999,1.6090000000000002,Sportmonks\n2026-10-31T14:00:00Z,full_time,Bologna,Monza,2,1,2.222,1.8273000000000001,Sportmonks\n2026-11-01T17:00:00Z,full_time,Lecce,Genoa,1,2,1.3344,1.5043,Sportmonks\n2026-11-01T14:00:00Z,full_time,Lazio,Cagliari,2,1,1.3117999999999999,1.2656000000000003,Sportmonks\n2026-11-01T19:45:00Z,full_time,Juventus,Napoli,2,0,1.1040999999999999,0.7458999999999999,Sportmonks\n2026-11-01T14:00:00Z,full_time,Frosinone,Torino,2,0,2.4005,0.8933,Sportmonks\n2026-11-01T11:30:00Z,full_time,Como,Venezia,1,0,1.8089,0.235,Sportmonks\n2026-11-02T17:30:00Z,full_time,Sassuolo,Fiorentina,2,4,0.6546,2.0839,Sportmonks\n2026-11-02T19:45:00Z,full_time,Atalanta,Parma,0,3,2.8190999999999997,0.4577,Sportmonks\n2026-11-06T19:45:00Z,full_time,Venezia,Udinese,2,1,1.2761000000000002,1.0966,Sportmonks\n2026-11-07T14:00:00Z,full_time,Torino,Lecce,1,1,0.8888,0.2194,Sportmonks\n2026-11-07T19:45:00Z,full_time,Roma,Sassuolo,3,0,3.3613,0.44279999999999997,Sportmonks\n2026-11-07T17:00:00Z,full_time,Parma,Bologna,1,2,1.5451000000000001,3.4981999999999998,Sportmonks\n2026-11-07T14:00:00Z,full_time,Cagliari,Frosinone,1,0,1.4937,2.3156000000000003,Sportmonks\n2026-11-08T11:30:00Z,full_time,Napoli,Lazio,1,1,1.8057,1.2364000000000002,Sportmonks\n2026-11-08T14:00:00Z,full_time,Monza,Atalanta,0,1,2.0212999999999997,1.4386999999999999,Sportmonks\n2026-11-08T17:00:00Z,full_time,Inter,Como,2,0,1.8993,0.258,Sportmonks\n2026-11-08T14:00:00Z,full_time,Genoa,AC Milan,1,2,1.1394,0.6067,Sportmonks\n2026-11-08T19:45:00Z,full_time,Fiorentina,Juventus,2,2,2.8979,2.0678,Sportmonks\n"};

// Serie A: optional enrichment, never an input to the forecast.
async function readingFeed(season,finished){
  const years=String(season).slice(-2)+String(Number(season)+1).slice(-2);
  const path=finished?'mmz4281/'+years+'/I1.csv':'fixtures.csv';
  try{
    const res=await fetch('https://www.football-data.co.uk/'+path,{signal:AbortSignal.timeout(3500),cf:{cacheTtl:1800,cacheEverything:true}});
    if(!res.ok||Number(res.headers.get('content-length'))>2000000)return [];
    return readingRows(await res.text());
  }catch{return [];}
}
function readingRows(csv){
  if(csv.length>2000000)return [];
  const [head,...lines]=csv.trim().replace(/^\uFEFF/,'').split(/\r?\n/);
  const cols=xgCsvFields(head);
  return lines.filter(l=>l.startsWith('I1,')).map(l=>{
    const row=xgCsvFields(l);
    return Object.fromEntries(cols.map((k,i)=>[k,row[i]]));
  });
}
function readingData(f,rows,finished){
  const day=fdRomeDate.format(new Date(f.fixture.date)).split('-').reverse().join('/');
  const hits=rows.filter(r=>r.Date===day&&['home','away'].every(s=>{
    const n=r[s==='home'?'HomeTeam':'AwayTeam'];
    return n&&f.names[s].some(t=>t&&strikerName(t)===strikerName(n));
  }));
  if(hits.length!==1)return null;
  const r=hits[0];
  if(!finished){
    const q=[r.B365H,r.B365D,r.B365A].map(Number);
    return q.every(v=>Number.isFinite(v)&&v>1&&v<=1000)?q:null;
  }
  if(![r.FTHG,r.FTAG,r.HS,r.AS,r.HST,r.AST].every(v=>/^\d{1,2}$/.test(v))||
    +r.FTHG!==f.goals.home||+r.FTAG!==f.goals.away||+r.HST>+r.HS||+r.AST>+r.AS)return null;
  return {shots:[+r.HS,+r.AS],target:[+r.HST,+r.AST]};
}

async function fdSerieA(env,ids=null){
  if(!env.FOOTBALL_DATA_KEY)throw new AppError('FD_CONFIG','Chiave football-data.org non configurata.',503);
  const key=new Request('https://calcio-ai-11-05b5.doriandori88.workers.dev/cache/fd-sa-'+(await digest(env.FOOTBALL_DATA_KEY)).slice(0,24));
  const cache=globalThis.caches?.default;
  const hit=await cache?.match(key);
  let source=hit?await hit.json():null;
  if(!source){
    const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),12000);
    let r,payload;
    try{
      r=await fetch('https://api.football-data.org/v4/competitions/SA/matches',{headers:{'X-Auth-Token':env.FOOTBALL_DATA_KEY.trim(),Accept:'application/json'},redirect:'manual',signal:ctl.signal});
      if(r.ok)try{payload=await r.json();}catch(e){if(ctl.signal.aborted)throw e;throw new AppError('FD_SCHEMA','football-data.org ha risposto con dati non leggibili.',502);}
    }catch(e){
      if(e instanceof AppError)throw e;
      if(ctl.signal.aborted)throw new AppError('FD_TIMEOUT','football-data.org non ha risposto entro 12 secondi.',504);
      throw new AppError('FD_NETWORK','Cloudflare non riesce a collegarsi a football-data.org.',502);
    }finally{clearTimeout(timer);}
    if(r.status>=300&&r.status<400)throw new AppError('FD_REDIRECT','football-data.org ha reindirizzato la chiamata API.',502);
    if(!r.ok)throw new AppError('FD_UPSTREAM','football-data.org: '+([401,403].includes(r.status)?'chiave o accesso alla Serie A da verificare.':r.status===429?'limite richieste raggiunto.':'dati temporaneamente non disponibili.'),r.status===429?429:502);
    if(payload?.competition?.code!=='SA'||!Array.isArray(payload.matches)||!payload.matches.length)throw new AppError('FD_SCHEMA','Calendario Serie A non riconosciuto.',502);
    source={payload,at:iso()};
    try{await cache?.put(key,new Response(JSON.stringify(source),{headers:{'Cache-Control':'public, max-age=600'}}));}catch{}
  }
  const season=Number(source.payload.matches[0]?.season?.startDate?.slice(0,4));
  if(!Number.isInteger(season)||season<2000)throw new AppError('FD_SCHEMA','Stagione Serie A non riconosciuta.',502);
  const all=source.payload.matches.filter(m=>Number(m.season?.startDate?.slice(0,4))===season).map(m=>fdFixture(m,season)).filter(Boolean);
  if(!all.length)throw new AppError('FD_SCHEMA','Nessuna gara Serie A valida.',502);
  const meta={generatedAt:iso(),sourceUpdatedAt:source.at,provider:'football-data.org',leagueId:135,leagueName:'Serie A',season,version:'1.7.0-fd',dataRevision:'fd-serie-a-1',cacheHits:hit?1:0,upstreamCalls:hit?0:1};
  const feedJob=readingFeed(season,!!ids);
  const cf=completed(all);let xgAt=null,matched=0,xgStatus=null;
  let xgSource=XG_TABLES_SOURCE, lastXgMatch=null, backfillCalls=null, profiles=[], profileAt=null;
  if(cf.length && env.STRIKER_API_KEY){
    xgSource='StrikerAPI';
    try {
      const response=await strikerArchive(env,season,!!ids);
      if (!response.ok) throw Error('archive_http');
      const feed=await response.json();
      if (!Array.isArray(feed.rows)) throw Error('archive_schema');
      if (feed.profileAt && Date.now()-feed.profileAt < 7*STRIKER_DAY) { profiles=feed.profiles||[]; profileAt=feed.profileAt; }
      backfillCalls=feed.backfillCalls??null;
      const joined=applyStriker(cf,feed.rows);
      matched=joined.count; xgAt=joined.newestRead; lastXgMatch=joined.last; xgStatus=feed.status;
    } catch(e) { xgStatus=!env.DATA_ARCHIVE?'archive_binding_missing':['archive_http','archive_schema'].includes(e.message)?e.message:'archive_read_failed'; }
  } else if(cf.length)try{
    const feed=await fetchAutomaticXg(season,cache);
    matched=applyAutomaticXg(feed.csv,cf);xgAt=feed.at;xgStatus=matched?'ok':'no_matches';
  }catch(e){
    xgStatus=e instanceof AppError?e.code:e?.name==='AbortError'?'timeout':e?.message==='Unexpected xG feed schema'?'schema':'unavailable';
    if(INITIAL_SERIE_A_XG.season===season&&validXgDate(INITIAL_SERIE_A_XG.updatedAt)){
      matched=applyAutomaticXg(INITIAL_SERIE_A_XG.csv,cf);xgAt=INITIAL_SERIE_A_XG.updatedAt;
      if(matched)xgStatus='bundled_snapshot';
    }
  }
  const rows=await feedJob;
  meta.upstreamCalls++;
  if(ids)return json({ok:true,meta,results:all.filter(f=>ids.includes(String(f.fixture.id))).map(f=>{
    const done=cf.find(t=>t.fixture.id===f.fixture.id);
    return {id:f.fixture.id,date:f.fixture.date,status:f.fixture.status.short,score:regulationScore(f),
      stats:done?{...readingData(done,rows,true),xg:done.xg?[done.xg.home,done.xg.away]:null,source:xgSource}:null};
  })});
  const data={id:135,name:'Serie A',season,cf,pf:[],curAvg:avg(cf),prevAvg:avg([]),curBase:leagueBase(cf),prevBase:leagueBase([]),elo:buildElo(cf)};
  return json({ok:true,meta:{...meta,xgChecked:cf.length,xgAvailable:matched,xgSource,xgSourceUpdatedAt:xgAt,xgStatus,lastXgMatch,backfillCalls},matches:upcoming(all).map(f=>{
    const p=predictXG(f,data);
    p.market=readingData(f,rows,false);
    if (profiles.length) {
      const find = names => {const hits=profiles.filter(t=>names.some(n=>n && strikerName(n)===strikerName(t.name)));return hits.length===1?hits[0]:null;};
      p.analysis.recentProfile={home:find(f.names.home),away:find(f.names.away),at:profileAt};
    }
    if(p.analysis.explain)p.analysis.explain=p.analysis.explain.map(t=>t.replace('xG del provider:', 'xG '+xgSource+':'));
    p.analysis.note='Calendario e risultati: football-data.org. '+(matched?'xG storici da '+xgSource+'. ':'xG storici non disponibili. ')+'I gol attesi futuri sono stime del modello.';
    return p;
  })});
}

export default {
  async scheduled(event,env){
    if(env.STRIKER_API_KEY && env.DATA_ARCHIVE) await strikerArchive(env,strikerSeason());
  },
  async fetch(request,env){
    const url=new URL(request.url);
    if(request.method!=='GET')return new Response('Method Not Allowed',{status:405,headers:{Allow:'GET'}});
    if(url.pathname==='/'||url.pathname==='/index.html')return new Response(INDEX_HTML,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
    try{
      validateApi(url);
      const ids=(url.searchParams.get('ids')||'').split(',');
      if(url.pathname==='/api/results'&&ids.every(id=>Number(id)>FD_ID_OFFSET&&Number(id)<FD_ID_OFFSET+1e9))return await fdSerieA(env,ids);
      if(url.pathname==='/api/analyze'&&(url.searchParams.get('league')||'135')==='135'&&env.FOOTBALL_DATA_KEY){
        try{return await fdSerieA(env);}catch(e){if(e instanceof AppError)throw e;throw new AppError('FD_SCHEMA','Risposta di football-data.org non leggibile.',502);}
      }
      const key=env.API_FOOTBALL_KEY||env.API_KEY;
      if(!key)throw new AppError('CONFIG','Chiave API-Football non configurata.',503);
      if(!env.DATA_ARCHIVE)throw new AppError('CONFIG','Archivio persistente non collegato. Controlla il binding DATA_ARCHIVE.',503);
      const fingerprint=(await digest(key)).slice(0,24),name='serie-a-'+fingerprint;
      const stub=env.DATA_ARCHIVE.get(env.DATA_ARCHIVE.idFromName(name));
      if(url.pathname==='/api/analyze'&&(url.searchParams.get('league')||'135')==='135'){
        const rows=await edgeSeed(url.origin,fingerprint);
        if(rows.length)await stub.fetch(new Request('https://archive.internal/internal/seed',{method:'POST',body:JSON.stringify(rows)}));
      }
      return await stub.fetch(request);
    }catch(e){return json({ok:false,code:e.code||'INTERNAL',message:e instanceof AppError?e.message:'Archivio temporaneamente non disponibile.'},e instanceof AppError?e.status:502);}
  }
};

const INDEX_HTML = "<!doctype html>\n<html lang=\"it\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#07111f\"><title>Calcio AI 1.7 · Campionati europei e Champions + xG</title>\n<style>\n:root{color-scheme:dark;--bg:#07111f;--card:#111e30;--soft:#182b43;--line:#2b405b;--text:#f3f7fc;--muted:#afbdd0;--accent:#79d7ef;--warn:#ffd482}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,sans-serif}main{max-width:980px;margin:auto;padding:30px 18px 64px}h1{margin:0;font-size:clamp(30px,5vw,42px);letter-spacing:-1px}h2{font-size:21px;margin:0 0 12px}h3{font-size:16px;margin:16px 0 8px}.eyebrow{color:var(--accent);text-transform:uppercase;letter-spacing:2px;font-size:11px;font-weight:700}.muted,.small{color:var(--muted)}.small{font-size:13px}.intro{max-width:620px;margin:8px 0 22px}.controls,.filters,.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:end;margin:18px 0}label{display:grid;gap:5px;font-size:13px;color:var(--muted);flex:1;min-width:140px}select,input,button{font:inherit;padding:12px;border-radius:11px;border:1px solid var(--line);background:var(--soft);color:var(--text);min-height:44px;max-width:100%}button{cursor:pointer;font-weight:650}button.primary{background:var(--accent);color:#07384a;border-color:var(--accent)}button:disabled{opacity:.55;cursor:wait}button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid var(--accent);outline-offset:3px}.notice,#status,.match,.history{padding:16px;border:1px solid var(--line);border-radius:15px;background:var(--card);margin:14px 0}.notice{font-size:13px;color:var(--muted)}.warning{color:var(--warn)}.teams{display:flex;gap:12px;justify-content:space-between;align-items:center;margin:12px 0 20px;font-weight:750;font-size:20px}.team{display:flex;gap:9px;align-items:center;flex:1;min-width:0}.team:last-child{justify-content:end;text-align:right}.team img{width:32px;height:32px;object-fit:contain}.team span{overflow-wrap:anywhere}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px}.prob{padding:13px 6px;border-radius:12px;background:var(--soft);text-align:center}.prob strong{display:block;font-size:25px}.best{box-shadow:inset 0 0 0 1px var(--accent)}.badge{display:inline-block;font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:20px;padding:4px 9px;margin:8px 5px 0 0}.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin:12px 0}.metric{padding:12px;background:#0d1829;border-radius:10px}.metric b{display:block;color:var(--muted);font-size:12px;margin-bottom:4px}details{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}summary{cursor:pointer;color:var(--accent);min-height:36px}.tag{display:inline-block;background:var(--soft);border-radius:8px;padding:5px 8px;margin:4px 4px 0 0;font-size:13px}.explain{padding-left:22px;color:var(--muted);font-size:13px}.playerline{padding:5px 0;border-bottom:1px solid var(--line);font-size:14px}.tablewrap{overflow:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:10px 7px;border-bottom:1px solid var(--line);white-space:nowrap}.hidden,[hidden]{display:none!important}progress{width:100%;height:5px;accent-color:var(--accent)}.history{margin-top:26px}footer{margin-top:30px;color:var(--muted);font-size:12px}#storage-warning:empty{display:none}.filter-empty{text-align:center;padding:20px;color:var(--muted)}\n@media(max-width:560px){main{padding:22px 12px 50px}.teams{font-size:16px;gap:7px}.team{gap:6px}.team img{width:26px;height:26px}.metrics{grid-template-columns:1fr}.prob strong{font-size:22px}.controls button{flex:1}.match{padding:13px}.filters label{min-width:120px}}\n.read{margin:14px 0;padding:12px;background:#102338;color:#eef8ff;border-radius:12px;white-space:normal;line-height:1.45;overflow-wrap:anywhere}.read h3{margin:4px 0 10px;color:#75efcf}.read label{min-width:0}.read input{width:100%;min-width:0;font-size:16px}.read .grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}.read button{margin:12px 0}.read table{min-width:310px}.read td,.read th{padding:5px;font-size:13px}td .read{min-width:235px}</style></head><body><main>\n<div class=\"eyebrow\">Dati • probabilità • verifica</div><h1>Calcio AI <span class=\"muted\">1.7 · Campionati europei e Champions + xG</span></h1>\n<p class=\"intro muted\">Un quadro della partita, con probabilità, dati disponibili e motivi della stima.</p>\n<div class=\"controls\"><label>Competizione<select id=\"league\"><option value=\"135\">🇮🇹 Serie A</option><option value=\"39\">🏴 Premier League</option><option value=\"78\">🇩🇪 Bundesliga</option><option value=\"140\">🇪🇸 La Liga</option><option value=\"61\">🇫🇷 Ligue 1</option><option value=\"2\">🏆 Champions League</option></select></label><button id=\"refresh\" class=\"primary\">Aggiorna</button><button id=\"cancel\" hidden>Interrompi</button></div>\n<div id=\"status\" role=\"status\" aria-live=\"polite\">Pronto.</div>\n<div id=\"storage-warning\" class=\"notice warning\" role=\"status\"></div>\n<div class=\"filters\"><label>Cerca squadra<input id=\"search\" type=\"search\" placeholder=\"Nome squadra\" autocomplete=\"off\"></label><label>Giorno<select id=\"date\"><option value=\"\">Tutti i prossimi 14 giorni</option></select></label></div>\n<div class=\"notice\">Previsioni preliminari sui <b>90 minuti</b>. La stima usa gli xG recenti disponibili, Elo e dati casa/trasferta. Quote, assenze e formazioni non entrano nel calcolo. Qualità dei dati e probabilità dell’esito sono due cose diverse. Il modello è sperimentale e non ancora validato.</div>\n<div id=\"matches\"></div>\n<section class=\"history\"><h2>Come sta andando il modello?</h2><p class=\"small\">Il primo pronostico valido di ogni partita e versione viene salvato prima del calcio d’inizio, solo su questo browser. Aggiorna i risultati per confrontarlo con gli esiti reali. Non vengono ricostruiti pronostici dopo la partita.</p><div class=\"actions\"><button id=\"check-results\">Verifica risultati</button><button id=\"export-history\">Esporta storico</button><label>Ripristina un’esportazione<input id=\"import-history\" type=\"file\" accept=\"application/json,.json\"></label></div><div id=\"history-status\" role=\"status\" aria-live=\"polite\"></div><div id=\"history-summary\"></div><details><summary>Pronostici registrati</summary><div id=\"history-table\" class=\"tablewrap\"></div></details></section>\n<details><summary>Metodo e aggiornamento dei dati</summary><p class=\"small\">Serie A, Premier League, Bundesliga, La Liga, Ligue 1 e Champions League, stagioni correnti dichiarate dal provider. In Champions la base è il campionato corrente di ciascun club: gli abbinamenti usano gli ID esatti API-Football. Coppe e campionato restano separati; nessuna percentuale se manca il campionato o ci sono meno di 4 gare domestiche. Il contributo europeo è prudente e la forza fra leghe non è calibrata. Le previsioni riguardano soltanto i 90 minuti, non la qualificazione. Elo dinamico, risultati e rendimento casa/trasferta regolarizzati. xG delle ultime 8 gare per squadra: le gare recenti e la sede corretta pesano di più; correzione prudente per la forza Elo dell’avversario prima della gara. Il contributo xG si attiva da 4 gare valide per entrambe le squadre e si riduce quando mancano dati. Gli xG mancanti non sono zeri. Le medie xG mostrate sono ponderate; i gol futuri sono stime, non dati osservati.</p><p class=\"small\">Fonti: football-data.org per calendario e risultati di Serie A; xGTables / Sportmonks per gli xG storici di Serie A; API-Football per gli altri campionati. Le statistiche API-Football concluse recuperate sono conservate in un archivio persistente per partita. Il recupero dei dati mancanti prosegue automaticamente, anche a pagina chiusa, per un massimo di 60 minuti per sessione; i dati confermati assenti sono ricontrollati dopo 24 ore. Le statistiche non ancora recuperate restano escluse, non valgono zero. Elenco gare: cache 10 minuti per Serie A, 60 minuti per Champions e altri campionati; stagione: 6 ore; gare concluse con statistiche: 6 ore; statistiche richieste singolarmente: 24 ore (15 minuti se xG assenti); risultati non conclusi: 2 minuti. Aggiorna rispetta la cache. Non è un servizio live. Quote, assenze e formazioni non entrano nel modello. H2H solo descrittivi.</p><p class=\"small\">Poisson indipendente con pesi euristici, ancora da validare sullo storico. Lo storico 1.4 resta conservato nel browser ma separato, perché i provider usano ID diversi. Esportalo dalla vecchia versione prima della sostituzione. Il nuovo storico è locale e non certificato.</p></details>\n<footer>Calcio AI 1.7 · Campionati europei e Champions + xG · Nessuna probabilità garantisce un esito. Probabilità euristiche da verificare sullo storico delle partite.</footer>\n</main><script>\n'use strict';\nconst UI_VERSION='1.7.0-af', HISTORY_KEY='calcioai_history_af_v15';\nconst $=s=>document.querySelector(s);\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[m]));\nconst numeric=x=>((typeof x==='number'||typeof x==='string'&&x.trim()!=='')&&Number.isFinite(Number(x)))?Number(x):null;\nconst num=(x,d=2)=>numeric(x)===null?'—':Number(x).toFixed(d);\nconst pct=x=>numeric(x)===null?'—':(Number(x)*100).toFixed(1)+'%';\nconst fmt=x=>Number.isFinite(Date.parse(x))?new Date(x).toLocaleString('it-IT',{timeZone:'Europe/Rome',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}):'non disponibile';\nconst dateRome=x=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Rome',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(x));\nconst validProbs=a=>a&&[a.p1,a.px,a.p2].every(p=>typeof p==='number'&&Number.isFinite(p)&&p>=0&&p<=1)&&Math.abs(a.p1+a.px+a.p2-1)<1e-6;\nlet recoveryTimer=null,recoveryTries=0,active=null,loadSeq=0,current=null,currentStale=false,history=[],storageOK=true;\n\nfunction readStore(key){try{return JSON.parse(localStorage.getItem(key)||'null');}catch{return null;}}\nfunction writeStore(key,value){try{localStorage.setItem(key,JSON.stringify(value));return true;}catch{storageOK=false;$('#storage-warning').textContent='Salvataggio locale non disponibile o spazio esaurito. Esporta lo storico per conservarlo.';return false;}}\nfunction validRecord(r){return r&&Number.isSafeInteger(r.id)&&r.id>0&&typeof r.version==='string'&&r.version.length<30&&typeof r.home==='string'&&typeof r.away==='string'&&r.home.length<150&&r.away.length<150&&Number.isFinite(Date.parse(r.kickoff))&&Number.isFinite(Date.parse(r.savedAt))&&Number.isFinite(Date.parse(r.generatedAt))&&Date.parse(r.generatedAt)<=Date.parse(r.savedAt)&&Date.parse(r.savedAt)<Date.parse(r.kickoff)&&validProbs(r.probs);}\nfunction forecastInputs(meta,a){\n  const side=s=>({used:s?.matches??null,available:s?.considered??null,lastMatch:s?.lastMatch??null});\n  return {provider:meta.provider,sourceReadAt:meta.sourceUpdatedAt??null,\n    xgSource:meta.xgSource||(meta.provider==='API-Football'?'API-Football':null),\n    xgUpdatedAt:meta.xgSourceUpdatedAt??null,mode:a.xg?.applied?'base + xG':'base',\n    weight:a.xg?.weight??null,home:side(a.xg?.home),away:side(a.xg?.away),\n    expectedHome:a.lh,expectedAway:a.la};\n}\nfunction recentProfile(g){\n  const p=g.analysis?.recentProfile;\n  if (!p || (!p.home && !p.away)) return '';\n  const cell=v=>Number.isFinite(v)?v.toLocaleString('it-IT',{maximumFractionDigits:2}):'n/d';\n  const lines=[['xG creati','xg_for'],['xG concessi','xg_against'],['Tiri fatti','shots_for'],['Tiri concessi','shots_against'],['Tiri in porta fatti','shots_on_target_for'],['Tiri in porta concessi','shots_on_target_against']];\n  const header=(name,t)=>esc(name)+' ('+cell(t?.games)+' gare)';\n  return '<section><h3>Come arrivano alla partita</h3><div class=\"tablewrap\"><table><thead><tr><th>Media per gara</th><th>'+header(g.home.name,p.home)+'</th><th>'+header(g.away.name,p.away)+'</th></tr></thead><tbody>'+lines.map(([label,k])=>'<tr><td>'+label+'</td><td>'+cell(p.home?.[k])+'</td><td>'+cell(p.away?.[k])+'</td></tr>').join('')+'</tbody></table></div><p class=\"small\">StrikerAPI · ultime otto gare di Serie A, tutte le sedi · dati letti il '+esc(fmt(p.at))+'.</p></section>';\n}\nfunction inputSummary(meta,a){\n  if(Number(meta.leagueId)!==135)return '';\n  const d=forecastInputs(meta,a);\n  const recent=s=>s.lastMatch?fmt(s.lastMatch):'n/d';\n  return '<p class=\"small\">'+esc([\n    'Calendario e risultati: '+d.provider,'Modalità: '+d.mode,\n    'Fonte xG: '+(d.xgSource||'n/d'),'Peso xG: '+(d.weight==null?'n/d':pct(d.weight)),\n    'Ultima gara con xG nel campione casa / ospite: '+recent(d.home)+' / '+recent(d.away),\n    'Stima del '+fmt(meta.generatedAt)\n  ].join(' · '))+'</p>';\n}\nfunction cleanPlan(p){\n  if(!Array.isArray(p?.lines)||!Array.isArray(p?.signals)||JSON.stringify(p).length>4096||\n     !p.lines.every(l=>typeof l==='string')||!p.signals.every(s=>['shots','target','xg'].includes(s?.key)&&[-1,0,1].includes(s.side)&&typeof s.label==='string'&&Array.isArray(s.values)&&s.values.length===2&&s.values.every(Number.isFinite)))return null;\n  return p;\n}\nfunction cleanRecord(r){return {plan:cleanPlan(r.plan),...(r.inputs && typeof r.inputs===\"object\" && JSON.stringify(r.inputs).length<=2048?{inputs:r.inputs}:{}),id:r.id,version:r.version,league:String(r.league||''),home:r.home,away:r.away,kickoff:r.kickoff,savedAt:r.savedAt,generatedAt:r.generatedAt,probs:{p1:r.probs.p1,px:r.probs.px,p2:r.probs.p2}};}\nfunction readHistory(){const rows=readStore(HISTORY_KEY);history=Array.isArray(rows)?rows.filter(validRecord).slice(0,2000):[];}\nfunction saveHistory(){writeStore(HISTORY_KEY,history);renderHistory();}\nfunction capture(j){\n  const now=Date.now(),generated=Date.parse(j.meta?.generatedAt);\n  if(!Number.isFinite(generated)||generated>now||now-generated>20*60000)return;\n  let changed=false;\n  for(const g of j.matches){\n    if(g.status!=='NS'||Date.parse(g.date)<=now||!validProbs(g.analysis)||g.analysis.insufficient)continue;\n    const version=j.meta.provider==='football-data.org'&&g.analysis.xg?.applied?'1.7.0-fd-xg':j.meta.version;\n    const existing=history.find(r=>r.id===g.id&&r.version===version);\n    if(existing){\n      if(!existing.plan&&!existing.result&&!existing.excluded&&Date.parse(existing.kickoff)===Date.parse(g.date)){\n        existing.plan=reading(g);existing.plan.at=new Date(now).toISOString();changed=true;\n      }\n      continue;\n    }\n    if(history.length>=2000){$('#storage-warning').textContent='Storico pieno (2.000 pronostici). Esportalo; i record esistenti restano conservati.';break;}\n    history.push({plan:reading(g),...(Number(j.meta.leagueId)===135?{inputs:forecastInputs(j.meta,g.analysis)}:{}),id:g.id,version,league:j.meta.leagueName,home:g.home.name,away:g.away.name,kickoff:g.date,savedAt:new Date(now).toISOString(),generatedAt:j.meta.generatedAt,probs:{p1:g.analysis.p1,px:g.analysis.px,p2:g.analysis.p2}});changed=true;\n  }\n  if(changed)saveHistory();\n}\nfunction abortError(){return new DOMException('Operazione interrotta','AbortError');}\nfunction delay(ms,signal){return new Promise((resolve,reject)=>{if(signal?.aborted)return reject(abortError());const onAbort=()=>{clearTimeout(t);reject(abortError());};const t=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve();},ms);signal?.addEventListener('abort',onAbort,{once:true});});}\nasync function requestJSON(url,signal,onProgress,maxQuotaRetries=3){\n  let quotaRetries=0;\n  for(let attempt=1;attempt<=20;attempt++){\n    if(signal?.aborted)throw abortError();\n    const ctl=new AbortController(),abort=()=>ctl.abort();signal?.addEventListener('abort',abort,{once:true});\n    const timer=setTimeout(()=>ctl.abort(),30000);let res,j;\n    try{res=await fetch(url,{signal:ctl.signal,cache:'no-store'});j=await res.json();}\n    catch(e){if(signal?.aborted)throw abortError();throw new Error(e.name==='AbortError'?'Tempo di attesa scaduto. Riprova: i dati già preparati restano in cache.':'Impossibile leggere la risposta del server. Riprova.');}\n    finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}\n    if(res.status===202&&j.code==='PREPARING'){onProgress?.(attempt,j.meta);await delay(2000,signal);continue;}\n    if(res.status===429&&j.code==='QUOTA'&&quotaRetries<maxQuotaRetries){quotaRetries++;for(let left=Math.max(65,Number(j.retryAfterSeconds)||0);left>0;left--){onProgress?.(attempt,{...j.meta,retrySeconds:left});await delay(1000,signal);}continue;}\n    if(!res.ok||!j.ok)throw Object.assign(new Error(j.message||'Dati non disponibili.'),{code:j.code,retryAfterSeconds:j.retryAfterSeconds});\n    return j;\n  }\n  throw new Error('Preparazione ancora incompleta dopo 20 passaggi. Premi Aggiorna per riprendere.');\n}\nfunction validPayload(j,league){return j?.ok&&Array.isArray(j.matches)&&[UI_VERSION,'1.7.0-af-ucl','1.7.0-fd'].includes(j.meta?.version)&&(league==null||Number(j.meta?.leagueId)===Number(league));}\nasync function load(force=false){\n  clearTimeout(recoveryTimer);active?.abort();active=new AbortController();const ctl=active,seq=++loadSeq;\n  const league=$('#league').value,key='calcioai_af_v17_'+league,saved=readStore(key);\n  current=null;currentStale=false;$('#matches').innerHTML='';\n  $('#date').innerHTML='<option value=\"\">Tutti i prossimi 14 giorni</option>';\n  $('#refresh').disabled=true;$('#cancel').hidden=false;\n  const usable=validPayload(saved,league)&&Date.now()-Date.parse(saved.meta.generatedAt)<7*24*3600000;\n  if(usable){current=saved;currentStale=true;setDates();renderMatches();}\n  $('#status').textContent=usable?'Controllo aggiornamenti… Mostro intanto l’ultima copia salvata.':'Preparazione dei dati… Il primo caricamento può richiedere più passaggi.';\n  try{\n    if(!force&&usable&&saved.meta.dataRevision==='archive-context-3'&&!saved.meta.statisticsDeferred&&Date.now()-Date.parse(saved.meta.generatedAt)<60000){currentStale=false;showPayload(saved);return;}\n    let j=await requestJSON('/api/analyze?league='+encodeURIComponent(league),ctl.signal,(n,m)=>{if(seq!==loadSeq)return;$('#status').textContent=m?.retrySeconds?`Pausa richiesta da API-Football: ripresa automatica tra ${m.retrySeconds} secondi. I dati già scaricati restano conservati.`:`Preparazione, passaggio ${n}/20 · ${m?.cacheHits??0} risposte recuperate dalla cache in questo passaggio. Puoi interrompere o cambiare campionato.`;});\n    if(seq!==loadSeq)return;\n    if(!validPayload(j,league))throw new Error('Formato del pronostico non valido.');\n    writeStore(key,j);\n    currentStale=!!j.meta.staleSource;showPayload(j);if(!j.meta.statisticsDeferred&&!j.meta.staleSource)capture(j);if((j.meta.statisticsDeferred||j.meta.refreshing)&&recoveryTries<60){recoveryTries++;recoveryTimer=setTimeout(()=>load(true),Math.max(65,Number(j.meta.retryAfterSeconds)||0)*1000);}else if(!j.meta.statisticsDeferred)recoveryTries=0;\n  }catch(e){if(seq!==loadSeq)return;$('#status').textContent=(e.name==='AbortError'?'Caricamento interrotto.':e.message)+(current?' Mostro una copia precedente: non usarla come aggiornamento attuale.':'');currentStale=!!current;renderMatches();}\n  finally{if(seq===loadSeq){$('#refresh').disabled=false;$('#cancel').hidden=true;}}\n}\nfunction showPayload(j){current=j;setDates();renderMatches();const m=j.meta;$('#status').textContent=(m.staleSource?'API temporaneamente non disponibile: mostro previsioni archiviate, non aggiornate. Riprovo automaticamente. ':'')+`${j.matches.length} partite · ${'xG '+(m.xgAvailable??0)+'/'+(m.xgChecked??0)+' gare storiche'}${m.statisticsDeferred?' · Recupero automatico: '+(m.domesticPending?m.domesticPending+' squadre con campionato da caricare; ':'')+m.statisticsPending+' gare con statistiche da completare.':''} · Statistiche complete ${m.productionAvailable??0}/${m.xgChecked??0}${m.statisticsUnavailable?' · '+m.statisticsUnavailable+' gare con dati non forniti dal provider (ricontrollo fra 24 ore).':''} · ${m.provider==='football-data.org'?(m.xgAvailable?'xG storici: '+m.xgSource+' · aggiornamento della fonte '+fmt(m.xgSourceUpdatedAt):'xG storici al momento non disponibili · previsioni di base'):m.persistentArchive?'Archivio persistente':'Archivio non disponibile'}${m.totalTeams!=null?' · Campionati identificati: '+m.domesticTeams+'/'+m.totalTeams+' squadre':''} · ${m.leagueName} · stagione ${m.season} · stima ${fmt(m.generatedAt)}. Dati da ${m.provider||'API-Football'} (lettura più vecchia): ${fmt(m.sourceUpdatedAt)}. Richieste effettive in questo passaggio: ${m.upstreamCalls??0}; risposte in cache: ${m.cacheHits??0}.${m.requestsRemaining!=null?' Quota residua osservata: '+m.requestsRemaining+'.':''}`;}\nfunction setDates(){const prev=$('#date').value,ds=[...new Set((current?.matches||[]).map(g=>dateRome(g.date)))].sort();$('#date').innerHTML='<option value=\"\">Tutti i prossimi 14 giorni</option>'+ds.map(d=>`<option value=\"${esc(d)}\">${esc(d.split('-').reverse().join('/'))}</option>`).join('');if(ds.includes(prev))$('#date').value=prev;}\nfunction metric(label,a,b){return `<div class=\"metric\"><b>${esc(label)}</b>${num(a)} <span class=\"muted\">/</span> ${num(b)}</div>`;}\nfunction logo(url){try{const u=new URL(url);return u.protocol==='https:'?`<img src=\"${esc(u.href)}\" alt=\"\" loading=\"lazy\" referrerpolicy=\"no-referrer\">`:'';}catch{return '';}}\nfunction reading(g){\n  const a=g.analysis, names=[g.home.name,g.away.name], obs=[a.observed?.home,a.observed?.away];\n  const signals=[], lines=[];\n  const sides=['home','away'];\n  for(const [key,label,threshold] of [['shots','tiri',2],['target','tiri in porta',0.75],['xg','xG',0.25]]){\n    const metric={shots:'shots',target:'onTarget'}[key],field={shots:'shots',target:'shots_on_target',xg:'xg'}[key];\n    const sample=sides.map(s=>{\n      const r=a.recentProfile?.[s], m=key==='xg'?a.xg?.[s]:a.production?.[s]?.overall?.metrics?.[metric];\n      return r?.games>=4&&Number.isFinite(r[field+'_for'])&&Number.isFinite(r[field+'_against'])?[r[field+'_for'],r[field+'_against']]:m?.matches>=4?[m.for,m.against]:[null,null];\n    });\n    if(!sample.flat().every(Number.isFinite))continue;\n    const values=sample.map((p,i)=>(p[0]+sample[1-i][1])/2);\n    const delta=values[0]-values[1],side=Math.abs(delta)<threshold?-1:delta>0?0:1;\n    signals.push({key,label,side,values});\n  }\n  const vol=signals.find(s=>s.key==='shots'), quality=signals.find(s=>s.key==='xg');\n  if(vol?.side>=0&&quality?.side>=0&&vol.side!==quality.side)\n    lines.push(`${names[vol.side]} può tirare più spesso, ma ${names[quality.side]} potrebbe creare occasioni migliori. Controlla gli xG oltre al numero di conclusioni.`);\n  else if(vol?.side>=0)lines.push(`${names[vol.side]} potrebbe concludere più spesso. ${quality?.side===vol.side?'Anche il confronto sugli xG va nella stessa direzione.':'Il vantaggio nella qualità delle occasioni resta incerto.'}`);\n  else if(quality?.side>=0)lines.push(`Per qualità complessiva delle occasioni vedo avanti ${names[quality.side]}.`);\n  else lines.push(signals.length?'Nessun vantaggio netto emerge dai dati disponibili su volume e qualità.':'Campione incompleto. Mancano dati per prevedere chi creerà di più.');\n  const fav=a.p1>a.p2?0:1, other=1-fav;\n  if(a.p1!==a.p2 && [obs[fav]?.venueGA,obs[other]?.venueGF].every(Number.isFinite)){\n    const ga=obs[fav].venueGA,gf=obs[other].venueGF;\n    lines.push(`${names[fav]} ${fav?'in trasferta':'in casa'} subisce ${num(ga)} gol a gara. ${names[other]} ${other?'fuori casa':'in casa'} ne segna ${num(gf)}. `+\n      (ga>=1&&gf>=1?`Se ${names[other]} passa avanti, il rischio per ${names[fav]} è concedere altri spazi nel tentativo di recuperare.`:`Se ${names[fav]} passa avanti, verifica se ${names[other]} riesce comunque a creare occasioni.`));\n  }\n\n  if(a.p1!==a.p2){\n    const danger=signals.filter(s=>s.side===other);\n    if(danger.length)lines.push('Punto debole della squadra favorita dal modello · '+names[other]+' è avanti per '+danger.map(s=>s.label).join(' e ')+'.');\n    if(quality&&quality.side===fav&&vol?.side===fav)lines.push('Se '+names[fav]+' mantiene il vantaggio sia nei tiri sia negli xG, la pressione prevista avrà prodotto occasioni concrete.');\n  }\n  return {lines,signals};\n}\nfunction readingHTML(plan){\n  return plan.lines.map(l=>`<p>${esc(l)}</p>`).join('')+(plan.signals.length?`<p class=\"small\">Casa / ospite · media tra produzione propria e concessioni avversarie su almeno 4 gare per lato. Soglie indicative · 2 tiri, 0,75 tiri in porta o 0,25 xG di differenza.</p>`+plan.signals.map(s=>`<div>${esc(s.label)} · ${num(s.values[0])} / ${num(s.values[1])} · ${s.side<0?'equilibrio':s.side?'ospite avanti':'casa avanti'}</div>`).join(''):'');\n}\nfunction fair(q){\n  const sum=q.reduce((n,x)=>n+1/x,0);\n  return q.map(x=>1/x/sum);\n}\nfunction marketHTML(g,book,first,last){\n  const a=g.analysis,model=[a.p1,a.px,a.p2],m=fair(last),start=first&&fair(first);\n  const pts=n=>(n>0?'+':'')+(100*n).toFixed(1);\n  const fav=m[0]===m[2]?null:m[0]>m[2]?0:2;\n  const name=i=>[g.home.name,'Pareggio',g.away.name][i];\n  const top=m.indexOf(Math.max(...m)),gap=model[top]-m[top];\n  return `<h3>${esc(book)} · 90 minuti</h3><div class=\"tablewrap\"><table><tr><th>Esito</th><th>Quota</th><th>Mercato</th><th>AI</th><th>Δ punti</th></tr>${m.map((v,i)=>`<tr><td>${['1','X','2'][i]}</td><td>${first?num(first[i])+' → ':''}${num(last[i])}</td><td>${pct(v)}</td><td>${pct(model[i])}</td><td>${pts(model[i]-v)}</td></tr>`).join('')}</table></div>\n  <p>${esc(name(top))} è l’esito più probabile per il mercato. ${Math.abs(gap)<.03?'Il modello è vicino al mercato su questo esito.':'Il modello gli attribuisce '+pts(gap)+' punti rispetto al mercato.'}</p>\n  ${start?`<p class=\"small\">Movimento senza margine · ${m.map((v,i)=>['1','X','2'][i]+' '+pts(v-start[i])).join(' · ')} punti.</p>`:''}\n  ${fav!==null?`<p>${fav===0?'X2':'1X'} · mercato ${pct(1-m[fav])} · modello ${pct(1-model[fav])}.</p>`:''}\n  <p class=\"small\">Probabilità di mercato normalizzate. Lo scarto è indicativo e da solo non dimostra un vantaggio.</p>`;\n}\nfunction readingPanel(g){\n  const key='ca-market-'+g.id+'-'+Date.parse(g.date),old=readStore(key);\n  let auto='';\n  if(g.market?.length===3&&g.market.every(q=>Number.isFinite(q)&&q>1)){\n    let pair=old?.first?.length===3?old:{first:g.market,at:current.meta.generatedAt};\n    if(!currentStale&&Date.now()<Date.parse(g.date))writeStore(key,{...pair,last:g.market,lastAt:current.meta.generatedAt});\n    auto=marketHTML(g,'Bet365',pair.at===current.meta.generatedAt?null:pair.first,g.market)+`<p class=\"small\">Football-Data.co.uk · prima osservazione locale ${esc(fmt(pair.at))}, lettura ${esc(fmt(current.meta.generatedAt))}. Dati periodici, apertura ufficiale sconosciuta.</p>`;\n  }\n  const manual=readStore(key+'-manual');\n  return `<section class=\"read\"><h3>Lettura della partita</h3>${readingHTML(reading(g))}${auto||'<p class=\"small\">Quote automatiche assenti. Puoi inserire le quote 1X2 qui sotto.</p>'}\n  <details ${manual?'open':''}><summary>Confronta le quote del tuo bookmaker</summary><form data-game=\"${Number(g.id)}\" data-date=\"${Date.parse(g.date)}\">\n  <label>Bookmaker <input required maxlength=\"45\" name=\"book\" value=\"${esc(manual?.book||'')}\"></label>\n  ${['Prima rilevazione facoltativa','Ultime quote'].map((l,j)=>`<p class=\"small\">${l} · stesso bookmaker</p><div class=\"grid\">${['1','X','2'].map((x,i)=>`<label>${x}<input inputmode=\"decimal\" name=\"q${j}${i}\" ${j?'required':''} value=\"${esc(manual?.q?.[j]?.[i]??'')}\"></label>`).join('')}</div>`).join('')}\n  <button>Confronta e salva</button><div role=\"status\">${manual?.q?.[1]?.length===3?marketHTML(g,manual.book,...manual.q):''}</div></form></details></section>`;\n}\nfunction submitMarket(e){\n  const f=e.target;\n  if(!f.matches('form[data-game]'))return;\n  e.preventDefault();\n  const g=current.matches.find(x=>x.id===Number(f.dataset.game)),out=f.querySelector('[role=status]');\n  if(!g||!(Date.now()<Date.parse(g.date))||Date.parse(g.date)!==+f.dataset.date){out.textContent='Rilevazione chiusa.';return;}\n  const d=new FormData(f),book=d.get('book').trim();\n  const q=[0,1].map(j=>[0,1,2].map(i=>d.get('q'+j+i).trim().replace(',','.')));\n  if(q[0].every(x=>!x))q[0]=null;\n  if(!book||!q.filter(Boolean).flat().every(v=>/^\\d+(\\.\\d+)?$/.test(v)&&+v>1&&+v<=1000)){out.textContent='Indica il bookmaker e tre quote decimali superiori a 1 per ogni rilevazione.';return;}\n  const values=q.map(row=>row&&row.map(Number));\n  const saved=writeStore('ca-market-'+g.id+'-'+f.dataset.date+'-manual',{book,q:values,at:Date.now()});\n  out.innerHTML=marketHTML(g,book,...values)+(saved?'Salvato su questo dispositivo.':'Salvataggio non riuscito.');\n}\nfunction checkPlan(r){\n  if(!r.plan||r.excluded)return '';\n  const review=r.result&&r.id>8000000000?r.plan.signals.map(s=>{\n    const v=r.stats?.[s.key];\n    if(!v||!v.every(Number.isFinite))return `<p>${esc(s.label)} · dato assente</p>`;\n    const d=v[0]-v[1],actual=Math.abs(d)<({shots:2,target:.75,xg:.25})[s.key]?-1:d>0?0:1;\n    return `<p>${esc(s.label)} · ${num(v[0])} / ${num(v[1])} · ${actual===s.side?'conferma':'diverso dalla stima'}</p>`;\n  }).join(''):'';\n  return `<details class=\"read\"><summary>Lettura salvata</summary>${r.plan.at?esc(fmt(r.plan.at)):\"\"}${readingHTML(r.plan)}${review?'<h3>Verifica sul campo</h3>'+review+'<p class=\"small\">Tiri da Football-Data.co.uk · xG '+esc(r.stats?.source||'non disponibili')+'.</p>':''}</details>`;\n}\ndocument.addEventListener('submit',submitMarket);\nfunction renderMatches(){\n  const box=$('#matches');box.innerHTML='';if(!current)return;\n  const q=$('#search').value.trim().toLocaleLowerCase('it'),date=$('#date').value;\n  const rows=current.matches.filter(g=>(g.home.name+' '+g.away.name).toLocaleLowerCase('it').includes(q)&&(!date||dateRome(g.date)===date));\n  if(!rows.length){box.innerHTML='<div class=\"filter-empty\">'+(current.matches.length?'Nessuna partita corrisponde ai filtri.':'Nessuna partita non iniziata nei prossimi 14 giorni.')+'</div>';return;}\n  for(const g of rows){\n    const a=g.analysis||{},expired=Date.parse(g.date)<=Date.now(),id=Number(g.id);if(!Number.isSafeInteger(id))continue;\n    const valid=validProbs(a)&&!a.insufficient,mx=valid?Math.max(a.p1,a.px,a.p2):null;\n    const header=`<div class=\"small\">${esc(fmt(g.date))} · ora italiana</div><div class=\"teams\"><div class=\"team\">${logo(g.home.logo)}<span>${esc(g.home.name)}</span></div><span class=\"muted\">–</span><div class=\"team\"><span>${esc(g.away.name)}</span>${logo(g.away.logo)}</div></div>`;\n    const warnings=(currentStale?'<p class=\"warning small\">Copia precedente: aggiornamento non verificato.</p>':'')+(expired?'<p class=\"warning small\">Orario di inizio superato: questa è una previsione prepartita, non live.</p>':'');\n    let body=valid?`${inputSummary(current.meta,a)}${readingPanel(g)}${recentProfile(g)}<div class=\"grid\">${[['1',a.p1],['X',a.px],['2',a.p2]].map(([k,p])=>`<div class=\"prob ${p===mx?'best':''}\"><span>${k}</span><strong>${pct(p)}</strong></div>`).join('')}</div><span class=\"badge\">Qualità dati: ${esc(a.confidence||'non disponibile')}</span><span class=\"badge\">Preliminare · non validato</span><p class=\"notice\">${esc(a.reading||'')}</p><div class=\"metrics\">${metric('xG creati · media recente ponderata',a.xg?.home?.for,a.xg?.away?.for)}${metric('xG concessi · media recente ponderata',a.xg?.home?.against,a.xg?.away?.against)}</div><p class=\"small\">Copertura xG: ${esc(g.home.name)} ${a.xg?.home?.matches??0}/${a.xg?.home?.considered??0} gare · ${esc(g.away.name)} ${a.xg?.away?.matches??0}/${a.xg?.away?.considered??0} gare. ${a.xg?.applied?'Usati nella stima.':'Campione insufficiente: non usati nella stima.'}</p><div class=\"metrics\">${metric('Gol attesi dal modello · casa / ospite',a.lh,a.la)}<div class=\"metric\"><b>Gol / entrambe segnano</b>Over 2,5: ${pct(a.over)} · Goal: ${pct(a.btts)}</div></div>${renderSources(a.domestic,g,a.sourceStatus)}${renderComparison(a.leagueComparison)}${renderProduction(a.production,g)}<details><summary>Analisi completa e motivi</summary><p class=\"small\">Tutti i confronti: squadra di casa / squadra ospite.</p><h3>Dati osservati, stagione corrente</h3><div class=\"metrics\">${metric('Gol fatti per gara',a.observed?.home?.gfPerMatch,a.observed?.away?.gfPerMatch)}${metric('Gol subiti per gara',a.observed?.home?.gaPerMatch,a.observed?.away?.gaPerMatch)}${metric('Gol fatti in casa / trasferta',a.observed?.home?.venueGF,a.observed?.away?.venueGF)}${metric('Gol subiti in casa / trasferta',a.observed?.home?.venueGA,a.observed?.away?.venueGA)}${metric('Punti per gara',a.observed?.home?.ppg,a.observed?.away?.ppg)}${metric('Partite osservate',a.observed?.home?.matches,a.observed?.away?.matches)}</div><h3>Indicatori del modello</h3><div class=\"metrics\">${metric(a.domestic?'Elo nei rispettivi campionati · scale non confrontabili':'Elo domestico',a.homeElo,a.awayElo)}${metric('Forza strutturale · 1 = riferimento',a.homeStructural,a.awayStructural)}${metric('Forma residua · 0 = attesa Elo',a.homeForm,a.awayForm)}</div><p class=\"small\">${esc(a.method||'')}</p><ul class=\"explain\">${(a.explain||[]).map(t=>'<li>'+esc(t)+'</li>').join('')}</ul><p class=\"small\">${esc(a.note||'')}</p><h3>Altri esiti sui 90 minuti</h3>${[['Over 1,5',a.over15],['Under 1,5',a.under15],['Over 2,5',a.over],['Under 2,5',a.under],['Over 3,5',a.over35],['Under 3,5',a.under35],['Goal',a.btts],['No Goal',a.noBtts],['1X',a.dc1x],['12',a.dc12],['X2',a.dcx2]].map(([k,p])=>`<span class=\"tag\">${k} ${pct(p)}</span>`).join('')}<p class=\"small\">Draw No Bet, probabilità condizionate all’assenza di pareggio: casa ${pct(a.dnb1)}, ospite ${pct(a.dnb2)}. In caso di pareggio la puntata è rimborsata.</p><p class=\"small\">Risultati esatti più probabili: ${(a.scores||[]).map(s=>esc(s.score)+' '+pct(s.p)).join(' · ')}</p>${a.h2h?`<p class=\"small\">H2H nel solo campione già caricato: ${a.h2h.n}; vittorie casa / pareggi / ospite: ${a.h2h.homeWins} / ${a.h2h.draws} / ${a.h2h.awayWins}. Solo descrittivi.</p>`:''}</details>`:`<div class=\"notice warning\">${esc(a.reason||'Dati insufficienti o probabilità non valide. Nessuna stima mostrata.')}</div>${renderSources(a.domestic,g,a.sourceStatus)}${renderComparison(a.leagueComparison)}${renderProduction(a.production,g)}`;\n    box.insertAdjacentHTML('beforeend',`<article class=\"match\">${header}${warnings}${body}</article>`);\n  }\n}\nfunction renderSources(d,f,status){if(!d)return '';return '<p class=\"notice\">Base domestica · '+esc(f.home.name)+': '+esc(d.home?d.home.name+' '+d.home.season:(status?.home==='unavailable'?'non identificato dal provider':'caricamento in corso'))+' · '+esc(f.away.name)+': '+esc(d.away?d.away.name+' '+d.away.season:(status?.away==='unavailable'?'non identificato dal provider':'caricamento in corso'))+'. xG, tiri e corner di seguito si riferiscono a questi campionati.</p>';}\nfunction renderProduction(p,f){\n  if(!p)return '';\n  const labels={shots:'Tiri totali',onTarget:'Tiri in porta',corners:'Corner'};\n  const cell=(side,key)=>{const m=side?.metrics?.[key],n=m?.matches??0,total=side?.considered??0;return n?`${num(m.for,1)} / ${num(m.against,1)}<br><span class=\\\"small\\\">${n}/${total} gare con dati</span>`:`—<br><span class=\\\"small\\\">0/${total} gare con dati</span>`;};\n  const table=(title,h,a)=>`<h3>${title}</h3><div class=\\\"tablewrap\\\"><table><thead><tr><th>Media per gara<br>Fatti / concessi</th><th>${esc(f.home.name)}</th><th>${esc(f.away.name)}</th></tr></thead><tbody>${Object.entries(labels).map(([key,label])=>`<tr><th>${label}</th><td>${cell(h,key)}</td><td>${cell(a,key)}</td></tr>`).join('')}</tbody></table></div>`;\n  return `<details class=\\\"production\\\"><summary>Tiri, tiri in porta e corner</summary><p class=\\\"small\\\">Dati osservati da API-Football. Medie semplici delle ultime 8 gare disponibili della stagione corrente, o meno se non ancora disputate. Ogni riga usa solo gare con il dato valido per entrambe le squadre; i valori mancanti sono esclusi, gli zeri sono conteggiati.</p>${table('Ultime gare · tutte le sedi',p.home?.overall,p.away?.overall)}${table('Solo gare del campione sopra: in casa per '+esc(f.home.name)+' · trasferta per '+esc(f.away.name),p.home?.venue,p.away?.venue)}<p class=\\\"small\\\">Sono medie storiche, non statistiche previste. Non modificano le probabilità del modello.</p></details>`;\n}\nfunction renderComparison(c){\n  if(!c||c.sameLeague)return '';\n  return `<p class=\"notice\">Confronto fra campionati: riferimento storico ${esc(c.year)}, ${esc(c.homeCountry)} n. ${esc(c.homeRank)} / ${esc(c.awayCountry)} n. ${esc(c.awayRank)}. <a href=\"https://kassiesa.net/uefa/data/method5/crank2025.html\" target=\"_blank\" rel=\"noopener noreferrer\">Fonte della classifica 2025</a>. Non è il ranking attuale né un rating dei club. Il peso applicato è una scelta euristica del modello, da validare.</p>`;\n}\nfunction historyMetrics(rows){\n  const done=rows.filter(r=>!r.excluded&&r.result&&Number.isInteger(r.result.home)&&Number.isInteger(r.result.away)&&r.result.home>=0&&r.result.away>=0&&validProbs(r.probs));\n  if(!done.length)return null;\n  let brier=0,loss=0,hits=0;const bins=Array.from({length:10},()=>({n:0,p:0,y:0}));\n  for(const r of done){const p=[r.probs.p1,r.probs.px,r.probs.p2],y=r.result.home>r.result.away?0:r.result.home===r.result.away?1:2,max=Math.max(...p),best=p.indexOf(max);if(best===y)hits++;loss-=Math.log(Math.max(1e-15,p[y]));p.forEach((v,i)=>{brier+=(v-(i===y?1:0))**2;const bin=bins[Math.min(9,Math.floor(v*10))];bin.n++;bin.p+=v;bin.y+=i===y?1:0;});}\n  return {n:done.length,brier:brier/done.length,loss:loss/done.length,hits:hits/done.length,bins};\n}\nfunction renderHistory(){\n  const versions=[...new Set(history.map(r=>r.version))];\n  let html=`<p class=\"small\">${history.length} pronostici registrati · ${history.filter(r=>r.excluded).length} esclusi per rinvio/cambio data o stato.</p>`;\n  for(const v of versions){const m=historyMetrics(history.filter(r=>r.version===v));if(!m)continue;html+=`<h3>Versione ${esc(v)} · ${m.n} partite concluse</h3><div class=\"metrics\"><div class=\"metric\"><b>Brier 1X2 · scala 0–2, più basso è meglio</b>${num(m.brier,3)}</div><div class=\"metric\"><b>Log loss · più bassa è meglio</b>${num(m.loss,3)}</div><div class=\"metric\"><b>Esito più probabile indovinato</b>${pct(m.hits)}</div><div class=\"metric\"><b>Riferimento uniforme 33,3% · Brier / log loss</b>0,667 / 1,099</div></div><p class=\"small\">Campione personale, non un test indipendente. Le partite vengono registrate quando apri la pagina; orizzonti previsionali diversi non sono direttamente confrontabili.</p><details><summary>Calibrazione per fasce (esiti 1, X e 2 aggregati)</summary><div class=\"tablewrap\"><table><tr><th>Fascia</th><th>Eventi</th><th>Probabilità media</th><th>Frequenza reale</th></tr>${m.bins.map((b,i)=>b.n?`<tr><td>${i*10}–${(i+1)*10}%</td><td>${b.n}</td><td>${pct(b.p/b.n)}</td><td>${pct(b.y/b.n)}</td></tr>`:'').join('')}</table></div><p class=\"small\">Tre eventi correlati per partita. Fasce poco popolate non consentono conclusioni affidabili.</p></details>`;}\n  if(!versions.some(v=>historyMetrics(history.filter(r=>r.version===v))))html+='<p class=\"small\">Servono pronostici registrati e risultati verificati per mostrare le misure.</p>';\n  $('#history-summary').innerHTML=html;\n  $('#history-table').innerHTML='<table><thead><tr><th>Partita</th><th>Inizio</th><th>Registrato</th><th>1 / X / 2</th><th>Esito</th></tr></thead><tbody>'+[...history].reverse().slice(0,100).map(r=>`<tr><td>${esc(r.home)} – ${esc(r.away)}<br><span class=\"small\">${esc(r.version)}</span>${checkPlan(r)}</td><td>${esc(fmt(r.kickoff))}</td><td>${esc(fmt(r.savedAt))}</td><td>${pct(r.probs.p1)} / ${pct(r.probs.px)} / ${pct(r.probs.p2)}</td><td>${r.excluded?esc(r.excluded):r.result?esc(r.result.home+'–'+r.result.away):'Da verificare'}</td></tr>`).join('')+'</tbody></table><p class=\"small\">Mostrati gli ultimi 100; l’esportazione contiene tutti i record.</p>';\n}\nfunction needsStats(r){return r.id>8000000000&&Date.now()-Date.parse(r.kickoff)<10*86400000&&r.plan?.signals.some(s=>!r.stats?.[s.key]);}\nasync function checkResults(){\n  const button=$('#check-results'),st=$('#history-status');const ids=[...new Set(history.filter(r=>(!r.result||needsStats(r))&&!r.excluded&&Date.parse(r.kickoff)<Date.now()-2*3600000).sort((a,b)=>(Date.parse(a.lastCheckedAt)||0)-(Date.parse(b.lastCheckedAt)||0)).map(r=>r.id))].slice(0,20);\n  if(!ids.length){st.textContent='Nessun risultato da verificare. La verifica si attiva due ore dopo l’orario previsto.';return;}\n  button.disabled=true;st.textContent='Verifica di '+ids.length+' partite…';\n  try{const batches=[ids.filter(id=>id<=8000000000),ids.filter(id=>id>8000000000)].filter(b=>b.length);\n    const replies=[];for(const batch of batches){try{replies.push(await requestJSON('/api/results?ids='+batch.join(','),null));}catch(e){if(batches.length===1)throw e;}}\n    if(!replies.length)throw new Error('Risultati temporaneamente non disponibili.');\n    const j={meta:replies[0].meta,results:replies.flatMap(r=>r.results)};\n    for(const r of history)if(j.results.some(f=>f.id===r.id))r.lastCheckedAt=j.meta.generatedAt;\n    for(const f of j.results)for(const r of history.filter(r=>r.id===f.id&&(!r.result||needsStats(r))&&!r.excluded)){\n      if(Date.parse(f.date)!==Date.parse(r.kickoff)){r.excluded='Data modificata';continue;}\n      if(['CANC','PST','ABD','AWD','WO'].includes(f.status)){r.excluded='Stato '+f.status;continue;}\n      if(['FT','AET','PEN'].includes(f.status)&&f.score&&Number.isInteger(f.score.home)&&Number.isInteger(f.score.away)&&f.score.home>=0&&f.score.away>=0){r.result=f.score;if(f.stats)r.stats={...r.stats,...Object.fromEntries(Object.entries(f.stats).filter(([k,v])=>v!=null))};r.verifiedAt=j.meta.generatedAt;}\n    }saveHistory();st.textContent='Verifica completata. Per più di 20 partite, premi di nuovo Verifica risultati.';\n  }catch(e){st.textContent=e.message;}finally{button.disabled=false;}\n}\nfunction exportHistory(){const blob=new Blob([JSON.stringify({format:'calcioai-history',schema:1,exportedAt:new Date().toISOString(),records:history},null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='calcio-ai-storico-'+dateRome(new Date())+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}\nasync function importHistory(event){const file=event.target.files[0];if(!file)return;try{if(file.size>5e6)throw new Error('File troppo grande.');const j=JSON.parse(await file.text());if(j.format!=='calcioai-history'||j.schema!==1||!Array.isArray(j.records)||!j.records.every(r=>validRecord(r)&&['1.5.0-af','1.6.0-af-ucl','1.7.0-af','1.7.0-af-ucl','1.7.0-fd','1.7.0-fd-xg'].includes(r.version))||j.records.length>2000)throw new Error('Importa soltanto uno storico Calcio AI API-Football (versioni 1.5, 1.6 o 1.7). Lo storico 1.4 usa ID diversi e resta separato.');let added=0;for(const r of j.records){if(history.length>=2000)break;if(!history.some(x=>x.id===r.id&&x.version===r.version)){history.push(cleanRecord(r));added++;}}saveHistory();$('#history-status').textContent=added+' pronostici importati. I risultati importati sono ignorati: verificali nuovamente con il provider.';}catch(e){$('#history-status').textContent=e.message;}finally{event.target.value='';}}\n$('#refresh').addEventListener('click',()=>load(true));$('#league').addEventListener('change',()=>{recoveryTries=0;load();});$('#cancel').addEventListener('click',()=>{clearTimeout(recoveryTimer);active?.abort();});$('#search').addEventListener('input',renderMatches);$('#date').addEventListener('change',renderMatches);$('#check-results').addEventListener('click',checkResults);$('#export-history').addEventListener('click',exportHistory);$('#import-history').addEventListener('change',importHistory);\nreadHistory();renderHistory();load();\n</script></body></html>\n";
