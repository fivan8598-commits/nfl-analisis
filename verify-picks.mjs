import {appendFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createPicksReporter} from './feed-http.mjs';

const freshnessMs = 5 * 60_000;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const counts = ['published','acertado','fallado','nulo','pendiente','reconstructed','legacy','archiveDays'];
const coverage = ['finalGames','individualBoxscores'];
const cuts = ['scheduleCheckedAt','resultsCheckedAt'];
const provenanceLabels = {published:'Publicación',reconstructed:'Reconstrucción',legacy:'Edición previa'};
const count = value => Number.isSafeInteger(value) && value >= 0;

function asDate(value) {
  if (typeof value !== 'string' || !utc.test(value)) return NaN;
  const stamp=Date.parse(value);
  return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===value.slice(0,10)?stamp:NaN;
}

function readExamples(input) {
  return input.slice(0,4).flatMap(example=>{
    if (!example || typeof example !== 'object') return [];
    const {date,gameId,provenance,player,market,side,line,actual,state} = example;
    if (typeof date !== 'string' || !Number.isFinite(asDate(date+'T00:00:00Z')) ||
        typeof gameId !== 'string' || !/^[1-9]\d{5,11}$/.test(gameId) ||
        typeof provenance !== 'string' || !Object.hasOwn(provenanceLabels,provenance) ||
        !['acertado','fallado','nulo','pendiente'].includes(state) ||
        typeof market !== 'string' || !/^[a-z][a-z0-9_-]{0,40}$/i.test(market)) return [];
    const playerName=typeof player==='string'&&/^[\p{L}\p{M}\p{N} .,'’()—-]{1,120}$/u.test(player)?player:null;
    const marketSide=typeof side==='string'&&/^[a-z][a-z0-9_-]{0,20}$/i.test(side)?side:null;
    return [{date,gameId,provenance,player:playerName,market,side:marketSide,
      line:Number.isFinite(line)?line:null,actual:Number.isFinite(actual)?actual:null,state}];
  });
}

function receipt(reply,stage,now) {
  if (reply.status !== 200) throw new Error(stage+' devolvió HTTP '+reply.status+'.');
  const body=reply.body, checkedAt=asDate(body?.checkedAt);
  const summary=body?.summary;
  if (body?.ok !== true || !Number.isFinite(checkedAt) || !summary || !Array.isArray(body.examples))
    throw new Error(stage+' no devolvió un informe JSON válido.');
  const age=now-checkedAt;
  if (age < -30_000 || age > freshnessMs) throw new Error(stage+' devolvió un informe fuera de la ventana de vigencia.');
  if (counts.some(key=>!count(summary[key])) ||
      coverage.some(key=>summary[key]!==null && !count(summary[key])) ||
      typeof summary.scheduleStale !== 'boolean' ||
      cuts.some(key=>summary[key]!==null && !Number.isFinite(asDate(summary[key]))))
    throw new Error(stage+' devolvió métricas incompletas.');
  return {
    checkedAt,
    summary:Object.fromEntries([...counts,...coverage,...cuts,'scheduleStale'].map(key=>[key,summary[key]])),
    examples:readExamples(body.examples),
  };
}

export async function verifyProductionPicks({client=createPicksReporter(),clock=Date.now}={}) {
  const produced=receipt(await client.review(),'Revisión de picks',clock());
  const confirmed=receipt(await client.status(),'Lectura de retorno',clock());
  if (confirmed.checkedAt < produced.checkedAt)
    throw new Error('La lectura de retorno conserva un informe anterior a la revisión.');
  if (confirmed.checkedAt === produced.checkedAt && JSON.stringify(confirmed) !== JSON.stringify(produced))
    throw new Error('Las métricas guardadas difieren del informe devuelto por la revisión.');
  return confirmed;
}

export function formatPicksReport({checkedAt,summary,examples}) {
  const samples=examples.map(({date,gameId,provenance,player,market,side,line,actual,state})=>{
    const condition=[side,line].filter(value=>value!==null).join(' ');
    return '- '+[date,'Partido '+gameId,provenanceLabels[provenance],player,[market,condition].filter(Boolean).join(' '),
      actual===null?null:'Resultado observado '+actual,state].filter(Boolean).join(' · ');
  });
  return [
    '### Niftl solo NFL · producción autenticada',
    '',
    '- Informe confirmado el '+new Date(checkedAt).toISOString()+' (UTC).',
    '- Publicados '+summary.published+', acertados '+summary.acertado+', fallados '+summary.fallado+
      ', nulos '+summary.nulo+', pendientes '+summary.pendiente+'.',
    '- Reconstruidos '+summary.reconstructed+', previos '+summary.legacy+', días en archivo '+summary.archiveDays+
      ', ejemplos '+examples.length+'.',
    '- Cartelera '+(summary.scheduleCheckedAt||'sin corte')+(summary.scheduleStale?' · conserva un corte anterior.':'.'),
    '- Actas '+(summary.resultsCheckedAt||'sin corte')+'. Finales '+(summary.finalGames??'sin dato')+
      ' · actas individuales '+(summary.individualBoxscores??'sin dato')+'.',
    ...(samples.length?['','#### Ejemplos verificados',...samples]:[]),
    '',
  ].join('\n');
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const result=await verifyProductionPicks();
    const output=formatPicksReport(result);
    if (result.summary.scheduleStale) console.log('::warning::La cartelera conserva un corte anterior.');
    console.log(output);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,output);
  } catch (error) {
    console.error('::error::'+(error?.name==='Error'?error.message:'No se pudo comprobar el informe de producción.'));
    process.exitCode=1;
  }
}
