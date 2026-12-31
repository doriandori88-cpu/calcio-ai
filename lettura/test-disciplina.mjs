import {readFileSync,writeFileSync} from 'node:fs';
import {patch} from './patch-disciplina.mjs';
import assert from 'node:assert/strict';
const code=readFileSync(new URL('./disciplina.mjs',import.meta.url),'utf8');
const fake=`function parseTeamPlayersResponse(data,teamId,leagueId){
    const byId=new Map(),matches=data,playerId=1,name="A",y=3,r=0;
    for(const entry of [1]){
    if(y===0&&r===0)continue;
    }
}
async function loadTeamPlayers(){}
function enhance(html){return html;}`;
const api=Function('parseCount','TEAM_CARDS_TOP_N','isOneAwayFromBan',patch(fake,code)+';return {parseTeamPlayersResponse,enhance,finalizeTeamPlayers,disciplineStats,mergeTeamPlayers}')(Number,3,()=>false);
const d={cards:{yellow:3},games:{minutes:900,appearences:12},fouls:{committed:20,drawn:19}};
const map=api.parseTeamPlayersResponse([d]);
api.mergeTeamPlayers(map,[[1,{id:1,name:'A',yellow:2,red:0,disc:null}]]);
map.set(2,{id:2,name:'B',yellow:0,red:0,disc:api.disciplineStats({...d,cards:{yellow:0}})});
const players=api.finalizeTeamPlayers(map,39);
assert.equal(players.length,1);
assert.equal(players[0].opponents.length,2);
assert.equal(players[0].disc.mins,900);
const panel=Function('esc',code+';return disciplinePanel')(String);
const render=()=>panel({analysis:{cards:{teamCards:{home:{players}}}}});
assert.match(render(),/1,5<\/b>/);
assert.match(render(),/Falli e gialli frequenti/);
players[0].disc.fouls=0;
assert.doesNotMatch(render(),/NaN|Infinity|1,5<\/b>/);
players[0].disc=null;
assert.match(render(),/assente/);
if(process.argv[2])writeFileSync('/tmp/qa.html',api.enhance(readFileSync(process.argv[2],'utf8')));
console.log('OK');
