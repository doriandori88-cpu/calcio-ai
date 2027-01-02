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
    const cards=['HR','AR'].map(get);
    const red=cards.every(x=>/^\d+$/.test(x))?cards.some(x=>Number(x)>0):null;
    out.set(teams.join('|'),{day,teams,n,red});
  }
  return [...out.values()].sort((a,b)=>b.day.localeCompare(a.day));
}
export function profiles(g,rows,now){
  const limit=new Date(Math.min(now,Date.parse(g.date))).toISOString().slice(0,10);
  const names=new Map([['Como 1907','Como'],['Venezia FC','Venezia'],['Hull City','Hull'],['Manchester City','Man City'],['Manchester United','Man United'],['Nottingham Forest',"Nott'm Forest"]]);
  const pair=[g.home,g.away].map(({name},side)=>{
    const team=names.get(name)||name;
    const games=rows.filter(r=>r.day<limit&&r.teams.includes(team));
    const venue=games.filter(r=>r.teams[side]===team).slice(0,10);
    const avg=(sample,k)=>sample.reduce((s,r)=>s+r.n[k^side],0)/sample.length;
    const means=sample=>sample.length>=4?[2,3,4,5,6,7].map(k=>avg(sample,k)):null;
    const clean=venue.filter(r=>r.red===false);
    const blocks=[games.slice(0,5),games.slice(5,10)].map(group=>{
      if(group.length<5)return null;
      const valid=group.filter(r=>r.red===false);
      const total=k=>valid.reduce((sum,r)=>sum+r.n[k^r.teams.indexOf(team)],0);
      return {n:valid.length,gf:total(0),xg:total(2),shots:total(4),ga:total(1),xga:total(3)};
    });
    return {last:games[0]?.day,count:venue.length,values:means(venue),all:means(venue),clean:means(clean),blocks,
      filtered:false,cleanCount:clean.length,reds:venue.filter(r=>r.red===true).length,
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
  const clean=pair.every(t=>t.clean);
  for(const t of pair){t.filtered=clean;if(clean)t.values=t.clean;}
  return pair;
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
    notes.push('Scarti complessivi con tutte le gare, inclusi i rossi. Valori negativi indicano meno gol fatti o subiti del previsto. Nessun recupero è dovuto.');
    for(const i of [0,1]){
      const att=data[i].gaps,def=data[1-i].gaps;
      if(data[i].blocks && ![0,1].every(k=>{
        const f=data[i].blocks[k],b=data[1-i].blocks[k];
        return f?.n>=4&&b?.n>=4&&f.gf<f.xg&&b.ga<b.xga;
      }))continue;
      if(att.every((x,k)=>x&&def[k]&&x[0]<=-1*(k+1)&&def[k][1]<=-1*(k+1)))
        lines.push(names[i]+' segna meno degli xG e '+names[1-i]+' subisce meno degli xGA in entrambe le finestre. Il divario resta anche nei due blocchi separati senza rossi.');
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
    const counts=data.map(t=>t.filtered?t.cleanCount:t.count);
    lines.unshift('Casa / trasferta · '+(data[0].filtered?'senza rossi · ':'tutte · ')+counts[0]+' / '+counts[1]+' gare. Tiri '+fmt(h[2])+' / '+fmt(v[2])+' · in porta '+fmt(h[4])+' / '+fmt(v[4])+'.');
    if(fav>=0){
      const diff=(h[2]-v[2])*(fav?1:-1);
      if(diff>=2)lines.push(names[1-fav]+' tira in media '+fmt(diff)+' volte in più della favorita ('+source+')'+'.');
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
  const data=g.extra;
  let quality='';
  if(data?.every(t=>t.blocks)){
    const names=[g.home.name,g.away.name].map(esc);
    const n=(v,d=2)=>Number.isFinite(v)?v.toFixed(d).replace('.',','):'—';
    const ratio=(x,y)=>y>0?x/y:null;
    const row=(label,fn)=>'<div class="qrow"><span>'+label+'</span>'+data.map((t,i)=>'<strong>'+fn(t,i)+'</strong>').join('')+'</div>';
    const values=fn=>(t,i)=>t.values?fn(t.values,i):'—';
    const clean=data.every(t=>t.filtered);
    const heading=row('Sede',(_,i)=>names[i]);
    const q=values(v=>n(ratio(v[0],v[2]),3));
    const cross=(key,d=2)=>values((v,i)=>data[1-i].values?n((v[key]+data[1-i].values[key+1])/2,d):'—');
    const cardInfo=data.map((t,i)=>names[i]+' · '+t.cleanCount+' su '+t.count+' senza rossi, '+t.reds+' con rossi, '+(t.count-t.cleanCount-t.reds)+' senza dato').join('<br>');
    let summary='';
    if(data.every(t=>t.values)){
      for(const [i,t] of data.entries()){
        const v=t.values,b=data[1-i].values;
        if(v[4]-b[5]>=1)summary+='<p>'+names[i]+' centra la porta '+n(v[4])+' volte a gara. '+names[1-i]+' concede solo '+n(b[5])+'. Il dato offensivo da solo può sovrastimare le conclusioni nello specchio.</p>';
        const x=ratio(v[0],v[2]),y=ratio(b[0],b[2]);
        if(x!==null&&y!==null&&v[2]>=b[2]+2&&x+.02<=y)summary+='<p>'+names[i]+' tira più spesso, ma '+names[1-i]+' crea occasioni di qualità media superiore.</p>';
      }
    }
    const form=data.map((t,i)=>{
      const usable=t.blocks.every(b=>b?.n>=4);
      const signs=usable?t.blocks.map(b=>(b.gf-b.xg)/b.n):[];
      const note=!usable?'Servono almeno 4 gare senza rossi per blocco.':signs.every(x=>x<=-.2)?'Sotto gli xG in entrambi i periodi. Verifica se pesa la finalizzazione.':signs.every(x=>x>=.2)?'Sopra gli xG in entrambi i periodi.':'Nessuno scarto persistente oltre la soglia.';
      return '<p><b>'+names[i]+'</b> · '+note+'</p>'+t.blocks.map((b,k)=>'<p class="small">'+(k?'5 precedenti':'Ultime 5')+' · '+(b?.n?b.n+'/5 gare · '+b.gf+' gol su '+n(b.xg)+' xG · '+n(ratio(b.xg,b.shots),3)+' xG/tiro':'campione insufficiente')+'</p>').join('');
    }).join('');
    quality='<div class="quality"><h3>Qualità dei tiri e difesa</h3>'+heading+row('xG per tiro',q)+row('xG per tiro concesso',values(v=>n(ratio(v[1],v[3]),3)))+row('In porta concessi',values(v=>n(v[5])))+summary+
      '<details><summary>Attacco contro difesa</summary><p class="small">Media tra produzione e concessioni avversarie nella sede indicata. Confronto separato dal modello 1X2.</p>'+heading+row('Tiri',cross(2))+row('In porta',cross(4))+row('xG',cross(0))+'<p class="small">xG per tiro = somma xG / tiri totali. La fonte non separa i rigori. Avviso se il divario è di almeno un tiro in porta oppure di 2 tiri e 0,02 xG per tiro in direzioni opposte.</p></details>'+
      '<details><summary>Finalizzazione · 5 + 5 gare</summary><p class="small">Due periodi distinti, casa e trasferta insieme. Escluse le gare con rossi o dato mancante. Soglia indicativa di 0,20 gol per gara in ciascun periodo. Nessun recupero automatico.</p>'+form+'</details>'+
      '<details><summary>Espulsioni · '+(clean?'gare filtrate':'tutte le gare')+'</summary><p class="small">'+cardInfo+'</p><p>Il confronto per sede esclude le partite intere con rossi o dato mancante se restano almeno 4 gare per lato. Altrimenti usa tutte le gare. Minuti dei cartellini non disponibili.</p>'+heading+row('Tiri · tutte',t=>n(t.all?.[2]))+row('Tiri · senza rossi',t=>n(t.clean?.[2]))+row('xG · tutte',t=>n(t.all?.[0]))+row('xG · senza rossi',t=>n(t.clean?.[0]))+'</details></div>';
  }
  const paragraphs=items=>items.map(t=>'<p>'+esc(t)+'</p>').join('');
  return '<h3>Segnali da verificare</h3>'+paragraphs(lines)+quality+'<details><summary>Dati e criteri del confronto</summary>'+paragraphs(notes)+'</details>';
}
export function enhance(html){
  if(!html.includes('function readingPanel(g)')||!html.includes('function priceBox(g)')||!html.includes('const m=j.meta;')||html.includes('function extraHTML('))return html;
  return html.replace('</head>','<style>.quality{margin:1rem 0}.qrow{display:grid;grid-template-columns:1.35fr 1fr 1fr;gap:6px;align-items:center;font-size:.92em;padding:.6em 0;border-bottom:1px solid #ffffff26}.qrow strong{text-align:right;font-variant-numeric:tabular-nums}.quality details{padding:.35rem 0}.quality summary{cursor:pointer}.controls>*,.filters>*,select{min-width:0;max-width:100%}.read{overflow-wrap:anywhere}</style></head>')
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
