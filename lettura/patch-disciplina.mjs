export function patch(source,file){
  const [server,rest]=file.split('// Browser\n');
  const [client,style]=rest.split('// CSS\n');
  const css=style.split("'")[1];
  if(!source.includes('function parseTeamPlayersResponse(')||!source.includes('function enhance(html)')||!css)throw Error('Formato inatteso');
  const start=source.indexOf('function parseTeamPlayersResponse(');
  const end=source.indexOf('async function loadTeamPlayers(',start);
  const head=source.slice(0,start);
  const tail=source.slice(end);
  const cut=source.includes("function disciplineStats(")?"    const selected=matches.filter(":"    if(y===0&&r===0)continue;";
  const parser=source.slice(start,source.indexOf(cut,start));
  if(end<start||parser.length>4000)throw Error('Parser inatteso');
  const middle=`    const selected=matches.filter(s=>parseCount(s?.cards?.yellow)===y).sort((a,b)=>(b.games?.minutes||0)-(a.games?.minutes||0))[0];
    const record={id:playerId,name,yellow:y,red:r,disc:selected?disciplineStats(selected):null};
    mergeTeamPlayers(byId,[[playerId,record]]);
  }
  return byId;
}
`;
  const inject=`function enhance(html){
  if(html.includes('function renderCards(a)')&&!html.includes('function disciplinePanel(')){
    html=html.replace('</head>',${JSON.stringify(css+'</head>')}).replace('function renderCards(a)',()=>${JSON.stringify(client+'\nfunction renderCards(a)')}).replaceAll('${'\u0024'}{renderCards(a)}','${'\u0024'}{renderCards(a)}${'\u0024'}{disciplinePanel(g)}').replaceAll('(in diffida)','(possibile diffida)');
  }`;
  return head+parser+middle+server+tail.replace('function enhance(html){',()=>inject);
}
