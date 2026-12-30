import {readFileSync,writeFileSync} from 'node:fs';
const raw=readFileSync(process.argv[2],'utf8');
if((raw.match(/^export default\s*\{/gm)||[]).length!==1||raw.includes('calcioOriginal'))throw Error('Verificare il formato del Worker attivo');
const plugin=readFileSync(new URL('./integra.mjs',import.meta.url),'utf8').replace(/^export /gm,'');
const browserCode=plugin.slice(plugin.indexOf('function insights('),plugin.indexOf('function enhance('));
const bundled=plugin.replace('insights.toString()+\x27\\n\x27+extraHTML.toString()',()=>JSON.stringify(browserCode));
const output=raw.replace(/^export default\s*\{/m,'const calcioOriginal = {')+'\nexport default (function(){\n'+bundled+'\nreturn extend(calcioOriginal);\n})();\n';
writeFileSync(process.argv[3],output,{flag:'wx'});
