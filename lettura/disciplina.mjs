// Dati stagionali. Una sola riga coerente per giocatore, squadra e lega.
function disciplineStats(s){
  const count=v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null;
  return {mins:count(s.games?.minutes),games:count(s.games?.appearences??s.games?.appearances),
    fouls:count(s.fouls?.committed),drawn:count(s.fouls?.drawn),tackles:count(s.tackles?.total),
    dribbles:count(s.dribbles?.attempts),role:String(s.games?.position||''),yc:count(s.cards?.yellow)};
}
function mergeTeamPlayers(target,entries){
  for(const [id,p] of entries||[]){
    const old=target.get(id);
    if(!old||p.yellow>old.yellow||(p.yellow===old.yellow&&(p.disc?.mins??-1)>(old.disc?.mins??-1)))target.set(id,{...p,red:Math.max(p.red,old?.red??0)});
    else old.red=Math.max(old.red,p.red);
  }
  return target;
}
function finalizeTeamPlayers(byId,leagueId){
  const list=[...byId.values()].sort((a,b)=>b.yellow-a.yellow||b.red-a.red||a.name.localeCompare(b.name,'it'));
  const players=list.filter(p=>p.yellow||p.red).slice(0,TEAM_CARDS_TOP_N).map(p=>({...p,atRisk:isOneAwayFromBan(p.yellow,leagueId)}));
  if(players.length)Object.assign(players[0],{opponents:list.filter(p=>p.disc?.mins>=450&&p.disc.drawn>0)
    .sort((a,b)=>b.disc.drawn/b.disc.mins-a.disc.drawn/a.disc.mins).slice(0,3).map(p=>({name:p.name,disc:p.disc}))});
  return players;
}
// Browser
function disciplinePanel(g){
  const tc=g.analysis?.cards?.teamCards;
  if(!tc)return '';
  const n=(v,d=2)=>Number.isFinite(v)?v.toFixed(d).replace('.',','):'—';
  const per=(v,m)=>m>0&&Number.isFinite(v)?90*v/m:null;
  const role=r=>({Defender:'Difesa',Midfielder:'Centrocampo',Attacker:'Attacco',Goalkeeper:'Porta'})[r]||'';
  const team=(side,other)=>{
    const ps=tc[side]?.players||[],opp=tc[other]?.players?.[0]?.opponents||[];
    const title='<h4>'+esc(g[side]?.name)+'</h4>';
    const profile=p=>{
      const s=p.disc;
      const label='<strong>'+esc(p.name)+'</strong> · '+n(p.yellow,0)+' gialli'+(p.atRisk?' · possibile diffida':'');
      if(!s)return '<div class="dplayer">'+label+'<p class="small">Dettaglio falli e minuti assente.</p></div>';
      const f=per(s.fouls,s.mins),y=per(s.yc,s.mins);
      const ratio=s.fouls>0&&Number.isFinite(s.yc)?10*s.yc/s.fouls:null;
      const note=!(s.mins>=450&&s.fouls>=10&&y!=null)?'Dati insufficienti per il confronto':
        f>=1.5&&y>=.3?'Falli e gialli frequenti':f>=1.5?'Falli frequenti':y>=.3?'Gialli frequenti':'Entrambe le medie sotto soglia';
      return '<div class="dplayer">'+label+'<p class="small">'+[role(s.role),n(s.mins,0)+' min',n(s.games,0)+' presenze',n(s.games>0&&s.mins!=null?s.mins/s.games:null,0)+' min/presenza'].filter(Boolean).join(' · ')+'</p>'+
        '<div class="dnums">'+[['Falli / 90′',n(f)],['Gialli / 90′',n(y)],['Gialli ogni 10 falli',n(ratio,1)]].map(([k,v])=>'<span>'+k+'<b>'+v+'</b></span>').join('')+'</div>'+
        '<p>'+note+'</p><p class="small">'+n(s.fouls,0)+' falli totali · '+n(per(s.tackles,s.mins))+' contrasti / 90′'+(s.fouls>0&&s.fouls<10?' · Rapporto instabile con meno di 10 falli':'')+'</p></div>';
    };
    return title+(ps.length?ps.map(profile).join(''):'<p class="small">'+(tc[side]?.status==='ok'?'Nessun cartellino segnalato.':'Statistiche individuali non disponibili.')+'</p>')+
      (opp.length?'<p><b>'+esc(g[other]?.name)+' · chi subisce più falli per 90′</b></p>'+opp.map(p=>'<p class="small">'+esc(p.name)+' · '+n(per(p.disc.drawn,p.disc.mins))+' falli subiti · '+n(per(p.disc.dribbles,p.disc.mins))+' dribbling tentati / 90′</p>').join(''):'');
  };
  const ready=['home','away'].some(k=>tc[k]?.players?.some(p=>p.disc));
  return '<details class="discipline"><summary>Falli e rischio cartellino</summary>'+
    (ready?'<p class="small">Stagione in campionato · fino a tre giocatori per squadra per numero di gialli. Le medie descrivono il passato. I gialli includono anche proteste e altre infrazioni.</p>':'<p>Falli e minuti assenti nella copia disponibile. Le medie restano sospese.</p>')+
    team('home','away')+team('away','home')+
    '<p class="small">Soglie esplorative per 90 minuti · 1,50 falli e 0,30 gialli, con almeno 450 minuti e 10 falli. Gialli ogni 10 falli = 10 × gialli totali / falli commessi. Il rapporto non misura la probabilità di giallo sul singolo fallo. Il trattino indica un dato assente o non calcolabile.</p>'+
    '<p class="small">Avversari con almeno 450 minuti, senza conferma del duello diretto. Verifica titolari e diffide. Arbitro e diffida restano separati dalle frequenze.</p></details>';
}
// CSS
const disciplineStyle='<style>.discipline{margin:12px 0;padding:12px;border:1px solid #36506b;border-radius:12px;overflow-wrap:anywhere}.discipline summary{color:#8edcf0;cursor:pointer;font-weight:650}.discipline h4{margin:18px 0 6px;color:#94e7cf}.dplayer{border-top:1px solid #36506b;padding:12px 0 6px}.dplayer p{margin:5px 0}.dnums{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;margin:10px 0}.dnums span{display:flex;flex-direction:column;justify-content:space-between;font-size:12px;background:#0d192b;border-radius:8px;padding:7px;color:#bdcfe3}.dnums b{display:block;color:white;font-size:17px;margin-top:4px;font-variant-numeric:tabular-nums}</style>';
