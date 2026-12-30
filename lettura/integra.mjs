// Estensione del Worker attivo. Non sostituire l'archivio o i gestori esistenti.
export function parseGames(csv, div, season) {
  const [header,...lines]=csv.trim().split(/\r?\n/);
  const fields=header.split(',');
  const out=new Map();
  for(const line of lines){
    const row=line.split(',');
    const get=k=>row[fields.indexOf(k)]?.trim();
    if(get('Div')!==div || !/^\d{2}\/\d{2}\/\d{4}$/.test(get('Date')))continue;
    const day=get('Date').split('/').reverse().join('-');
    if(day<season+'-07-01'||day>=(season+1)+'-07-01'||!Number.isFinite(Date.parse(day)))continue;
    const teams=[get('HomeTeam'),get('AwayTeam')];
    if(!teams.every(Boolean)||teams[0]===teams[1])continue;
    const stats=['FTHG','FTAG','HxG','AxG','HS','AS','HST','AST'].map(get);
    if(!stats.every((s,i)=>(i===2||i===3?/^\d+(\.\d+)?$/:/^\d+$/).test(s)&&Number(s)<=100))continue;
    const n=stats.map(Number);
    if(n[6]>n[4]||n[7]>n[5])continue;
    out.set(teams.join('|'),{day,teams,n});
  }
  return [...out.values()].sort((a,b)=>b.day.localeCompare(a.day));
}
export function profiles(g,rows,now){
  const limit=new Date(Math.min(now,Date.parse(g.date))).toISOString().slice(0,10);
  const names=new Map([['Como 1907','Como'],['Venezia FC','Venezia'],['Hull City','Hull'],['Manchester City','Man City'],['Manchester United','Man United'],['Nottingham Forest',"Nott'm Forest"]]);
  return [g.home,g.away].map(({name},side)=>{
    const team=names.get(name)||name;
    const games=rows.filter(r=>r.day<limit&&r.teams.includes(team));
    const venue=games.filter(r=>r.teams[side]===team).slice(0,10);
    const avg=k=>venue.reduce((s,r)=>s+r.n[k^side],0)/venue.length;
    return {last:games[0]?.day,count:venue.length,values:venue.length>=4?[2,3,4,5,6,7].map(avg):null,
      gaps:[5,10].map(size=>{
        if(games.length<size)return null;
        const totals=[0,0,0,0];
        for(const r of games.slice(0,size)){
          const i=r.teams.indexOf(team);
          totals.forEach((v,k)=>totals[k]=v+r.n[k^i]);
        }
        return [totals[0]-totals[2],totals[1]-totals[3]];
      })};
  });
}
async function supplement(j){
  const div=({135:'I1',39:'E0'})[j.meta.leagueId];
  const year=Number(j.meta.season);
  if(!div||!Number.isInteger(year)||year<2025||year>2098||!j.matches.length)return;
  j.meta.extra={count:0};
  try{
    const url='https://www.football-data.co.uk/mmz4281/'+(year%100)+((year+1)%100)+'/'+div+'.csv';
    const response=await fetch(url,{signal:AbortSignal.timeout(4500),cf:{cacheTtl:1800,cacheEverything:true}});
    if(!response.ok)return;
    const rows=parseGames(await response.text(),div,year);
    const now=Date.now();
    const past=rows.filter(r=>r.day<new Date(now).toISOString().slice(0,10));
    for(const g of j.matches)if(g.status==='NS'&&Date.parse(g.date)>now)g.extra=profiles(g,past,now);
    j.meta.extra={count:past.length,last:past[0]?.day};
  }catch{/* La scheda originale rimane disponibile. */}
}
export function insights(g,now,stale){
  const names=[g.home.name,g.away.name],lines=[],notes=[];
  const fmt=n=>n.toFixed(2).replace('.',',');
  const signed=n=>(n>=0.005?'+':'')+fmt(Math.abs(n)<0.005?0:n);
  const a=g.analysis, probs=[a.p1,a.px,a.p2];
  const data=g.extra;
  if(data){
    notes.push('Fonte supplementare Football-Data.co.uk · gare complete disponibili, fino a 10 per sede.');
    for(const [i,t] of data.entries()){
      notes.push(names[i]+' · '+(t.last?'ultima gara disponibile '+t.last.split('-').reverse().join('/'):'dati assenti'));
      t.gaps.forEach((d,k)=>notes.push((k?10:5)+' gare · '+(d?'gol − xG '+signed(d[0])+' · subiti − xGA '+signed(d[1]):'campione incompleto')));
    }
    notes.push('Scarti complessivi, casa e trasferta insieme. Valori negativi indicano meno gol fatti o subiti del previsto. Nessun recupero è dovuto.');
    for(const i of [0,1]){
      const att=data[i].gaps,def=data[1-i].gaps;
      if(att.every((x,k)=>x&&def[k]&&x[0]<=-1*(k+1)&&def[k][1]<=-1*(k+1)))
        lines.push(names[i]+' segna meno degli xG e '+names[1-i]+' subisce meno degli xGA in entrambe le finestre. Verifica finalizzazione e parate.');
    }
  }
  let fav=probs[0]>probs[2]?0:1,source='modello';
  if(Math.max(probs[0],probs[2])<=probs[1]||probs[0]===probs[2])fav=-1;
  const book=!stale&&Date.parse(g.date)>now&&g.priceHistory?.find(s=>s.book&&Number.isFinite(s.seen)&&s.seen===g.priceCheck&&s.seen<=now&&now-s.seen<=21600000&&s.points?.length&&s.points.every((p,i)=> (!i||p.at>=s.points[i-1].at)&&!p.sites&&Number.isFinite(p.at)&&p.at<=s.seen&&p.q?.length===3&&p.q.every(x=>Number.isFinite(x)&&x>1)));
  if(book){
    const fair=q=>q.map(v=>1/v/q.reduce((s,x)=>s+1/x,0));
    const start=fair(book.points[0].q),end=fair(book.points.at(-1).q);
    fav=end[0]===end[2]||Math.max(end[0],end[2])<=end[1]?-1:Number(end[2]>end[0]);
    source=book.book;
    const signal=(arr,limit,label)=>{
      const i=arr.map(Math.abs).indexOf(Math.max(...arr.map(Math.abs)));
      if(Math.abs(arr[i])>=limit-1e-8)lines.push(source+' · '+label+' sul segno '+['1','X','2'][i]+' di '+signed(arr[i]*100)+' punti percentuali.');
    };
    signal(end.map((v,i)=>probs[i]-v),.10,'scarto modello − mercato');
    signal(end.map((v,i)=>v-start[i]),.05,'variazione dalla prima rilevazione');
  }
  if(data?.every(t=>t.values)){
    const [h,v]=data.map(t=>t.values);
    const metrics=['xG','tiri','tiri in porta'];
    const risks=[];
    for(const [k,i] of [2,4,0].entries()){
      const delta=(h[i]+v[i+1]-v[i]-h[i+1])/2;
      if(fav>=0&&delta*(fav?1:-1)>=[2,.75,.25][k]-1e-8)risks.push(metrics[i/2]);
    }
    lines.unshift('Casa / trasferta · '+data[0].count+' / '+data[1].count+' gare. Tiri '+fmt(h[2])+' / '+fmt(v[2])+' · in porta '+fmt(h[4])+' / '+fmt(v[4])+'.');
    if(fav>=0){
      const diff=(h[2]-v[2])*(fav?1:-1);
      if(diff>=2)lines.push(names[1-fav]+' tira in media '+fmt(diff)+' volte in più della favorita di '+source+'.');
      if(risks.length)lines.push('Rischio per '+names[fav]+' ('+source+'). Incrociando produzione e concessioni, '+names[1-fav]+' è avanti per '+risks.join(', ')+'.');
    }
    for(const [i,t] of data.entries())notes.push(names[i]+' · medie fatte / concesse · '+metrics.map((m,k)=>m+' '+fmt(t.values[2*k])+' / '+fmt(t.values[2*k+1])).join(' · '));
  }else if(data)notes.push('Meno di quattro gare complete per lato. Confronto di sede sospeso.');
  if(lines.length||notes.length)notes.push('Soglie indicative · 10 punti modello/mercato, 5 di movimento, 2 tiri, 0,75 in porta, 0,25 xG. Scarti sotto attese da 1 e 2 gol su 5 e 10 gare. Le probabilità restano invariate.');
  return {lines,notes};
}
function extraHTML(g){
  const {lines,notes}=insights(g,Date.now(),currentStale);
  if(!notes.length)return '';
  const paragraphs=items=>items.map(t=>'<p>'+esc(t)+'</p>').join('');
  return '<h3>Segnali da verificare</h3>'+paragraphs(lines)+'<details><summary>Dati e criteri del confronto</summary>'+paragraphs(notes)+'</details>';
}
export function enhance(html){
  if(!html.includes('function readingPanel(g)')||!html.includes('function priceBox(g)')||!html.includes('const m=j.meta;')||html.includes('function extraHTML('))return html;
  return html.replace('</head>','<style>.controls>*,.filters>*,select{min-width:0;max-width:100%}.read{overflow-wrap:anywhere}</style></head>')
    .replace('function readingPanel(g)',()=>insights.toString()+'\n'+extraHTML.toString()+'\nfunction readingPanel(g)')
    .replace('readingHTML(reading(g))','extraHTML(g)+readingHTML(reading(g))')
    .replace('function setDates()',`const baseShow=showPayload;
showPayload=function(j){
  baseShow(j);
  const x=j.meta.extra;
  if(x)$('#status').textContent+=x.count?' · Confronto Football-Data.co.uk · '+x.count+' gare complete fino al '+x.last.split('-').reverse().join('/')+'.':' · Fonte aggiuntiva temporaneamente non disponibile.';
};
function setDates()`)
    .replace('Casa / ospite · media tra produzione propria','Modello di base · ordine casa / ospite, medie recenti tra produzione propria');
}
export function extend(original){
  return {...original,async fetch(req,env,ctx){
    const res=await original.fetch(req,env,ctx);
    if(req.method!=='GET'||res.status!==200)return res;
    const path=new URL(req.url).pathname;
    const headers=new Headers(res.headers);
    for(const k of ['content-length','content-encoding','etag','last-modified'])headers.delete(k);
    if((path==='/'||path==='/index.html')&&headers.get('content-type')?.includes('text/html'))
      return new Response(enhance(await res.text()),{headers});
    if(path!=='/api/analyze'||!headers.get('content-type')?.includes('json'))return res;
    const j=await res.clone().json().catch(()=>null);
    if(!j?.ok||!j.meta||!Array.isArray(j.matches))return res;
    await supplement(j);
    return Response.json(j,{headers});
  }};
}
