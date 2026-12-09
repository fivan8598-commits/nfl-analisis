import {appendFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createPicksReporter} from './feed-http.mjs';

const freshnessMs = 5 * 60_000;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const counts = ['published','acertado','fallado','nulo','pendiente','reconstructed','legacy','archiveDays'];
const coverage = ['finalGames','individualBoxscores'];
const cuts = ['scheduleCheckedAt','resultsCheckedAt'];
const provenanceLabels = {published:'Publicación',reconstructed:'Reconstrucción',legacy:'Edición previa'};
const count = value => Number.isSafeInteger(value) && value >= 0;
const localDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Cancun',year:'numeric',month:'2-digit',day:'2-digit'});
const evaluationCounts=['publishedEditions','verifiedEditions','excludedEditions','uniqueProps','decided','void','pending','modelForecasts','comparablePrices','noVigPairs'];
const auditCounts=['legacyEditions','legacyDigests','noPickEditions','duplicateProps','excludedProps','games'];
const groupCounts=['props','decided','win','loss','void','pending'];
const statuses=new Set(['descriptive','insufficient-sample']);
const sections={verified:'Verificados','higher-risk':'Mayor riesgo'};
const measures={
  model:{mean:[0,1],hitRate:[0,1],brier:[0,1]},
  price:{meanBreakEven:[0,1],hitRate:[0,1],edge:[-1,1],flatUnitRoi:[-1,Infinity]},
  noVig:{marketBrier:[0,1],modelBrier:[0,1],meanMarket:[0,1]},
};
const percent=new Intl.NumberFormat('es-MX',{style:'percent',maximumFractionDigits:1});
const brier=new Intl.NumberFormat('es-MX',{maximumFractionDigits:3});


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

function metricsOf(source,keys) {
  if(!source||keys.some(key=>!count(source[key])))throw new Error('El informe de evaluación trae una muestra incompleta.');
  return Object.fromEntries(keys.map(key=>[key,source[key]]));
}

function nullableMeasure(value,min,max) {
  if(value==null)return null;
  if(!Number.isFinite(value)||value<min||value>max)throw new Error('El informe de evaluación trae un indicador inválido.');
  return value;
}

function evaluationOf(value,checkedAt) {
  if(value==null)return null;
  const {version,asOf,window,method,groups}=value;
  const day=date=>date===null||typeof date==='string'&&Number.isFinite(asDate(date+'T00:00:00Z'));
  const stamp=asDate(asOf);
  if(version!==1||!Number.isFinite(stamp)||stamp>checkedAt+30_000||
    !window||!day(window.from)||!day(window.through)||(window.from&&window.through&&window.from>window.through)||
    !count(window.archiveDays)||typeof window.hasEarlier!=='boolean'||
    method?.edition!=='first-published-per-prop-and-section'||method.probability!=='conditional-on-decision'||
    !count(method.minimumSample)||method.minimumSample<1||!Array.isArray(groups)||groups.length>150)
    throw new Error('El informe de evaluación no tiene un formato compatible.');
  const extraCounts=auditCounts.filter(key=>Object.hasOwn(value.coverage||{},key));
  const methodDetails=Object.entries({
    price:'archived-same-condition',noVig:'same-book-line-and-snapshot',scope:'archive-window',inference:'descriptive-only',
  }).filter(([name,expected])=>method[name]===expected);
  return {version,asOf:new Date(stamp).toISOString(),window:{from:window.from,through:window.through,archiveDays:window.archiveDays,hasEarlier:window.hasEarlier},
    method:{edition:method.edition,probability:method.probability,minimumSample:method.minimumSample,...Object.fromEntries(methodDetails)},
    coverage:metricsOf(value.coverage,[...evaluationCounts,...extraCounts]),
    groups:groups.map(row=>{
      if(!row||!Object.hasOwn(sections,row.section)||!(row.market===null||typeof row.market==='string'&&/^[a-z][a-z0-9_]{0,29}$/i.test(row.market))||
        !statuses.has(row.status))throw new Error('El informe de evaluación trae un grupo inválido.');
      const reads=Object.keys(measures).map(key=>{
        const source=row[key];
        if(!source||!statuses.has(source.status))throw new Error('El informe de evaluación trae un indicador incompleto.');
        return [key,{...metricsOf(source,['n']),status:source.status,...Object.fromEntries(Object.entries(measures[key])
          .map(([name,[min,max]])=>[name,nullableMeasure(source[name],min,max)]))}];
      });
      return {section:row.section,market:row.market,...metricsOf(row,groupCounts),hitRate:nullableMeasure(row.hitRate,0,1),status:row.status,...Object.fromEntries(reads)};
    })};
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
    evaluation:evaluationOf(body.evaluation,checkedAt),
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

function evaluationLines(evaluation) {
  const heading=['','#### Evaluación de picks publicados',''];
  if (!evaluation) return [...heading,'No hay una evaluación disponible en el corte confirmado.'];
  const {coverage,window,method,asOf}=evaluation;
  const groups=evaluation.groups.filter(group=>group.props>0);
  const pct=value=>value==null?'—':percent.format(value);
  const decimal=value=>value==null?'—':brier.format(value);
  const lines=[...heading,
    '- Corte de la evaluación '+asOf+' (UTC).',
    '- Ventana del archivo '+(window.from&&window.through?window.from+' a '+window.through:'sin días con registros')+
      (window.hasEarlier?' · hay días anteriores fuera de esta revisión.':'.'),
    '- '+coverage.uniqueProps+' selecciones únicas'+(coverage.games!=null?' en '+coverage.games+' partidos':'')+' · '+coverage.decided+' con decisión · '+coverage.void+' nulas · '+coverage.pending+' pendientes.',
    '- '+coverage.modelForecasts+' con probabilidad del modelo · '+coverage.comparablePrices+' con cuota comparable · '+coverage.noVigPairs+' con ambos lados del mercado.',
    '- Umbral de lectura descriptiva, '+method.minimumSample+' observaciones por indicador. Los nulos quedan fuera de los porcentajes de acierto.'];
  if (!coverage.decided) lines.push('','Aún no hay una muestra de selecciones con resultado para evaluar. Se conserva el corte de la revisión.');
  else if (coverage.decided<method.minimumSample) lines.push('','Muestra insuficiente para extraer conclusiones. Se muestran las cifras observadas y su tamaño.');
  if (!groups.length) return lines;
  lines.push('','| Sección | Mercado | Aciertos / decididos | Acierto | Brier modelo | Equilibrio del precio | Retorno hipotético | Brier mercado / modelo sin margen |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for(const group of groups){
    const {section,market,win,decided,model,price,noVig,status}=group;
    const samplesFor=(result,n)=>result+' (n='+n+')';
    lines.push('| '+sections[section]+(status==='insufficient-sample'?' · muestra insuficiente':'')+' | '+(market||'Todos')+
      ' | '+win+' / '+decided+' | '+pct(group.hitRate)+' | '+samplesFor(decimal(model.brier),model.n)+
      ' | '+samplesFor(pct(price.meanBreakEven),price.n)+' | '+samplesFor(pct(price.flatUnitRoi),price.n)+
      ' | '+samplesFor(decimal(noVig.marketBrier)+' / '+decimal(noVig.modelBrier),noVig.n)+' |');
  }
  lines.push('','Un Brier menor indica menor error. El retorno supone una unidad por selección con cuota verificada.');
  return lines;
}

export async function writePicksReport(report,env=process.env) {
  const date=localDate.format(report.checkedAt);
  if(env.NIFTL_PICKS_REPORT) {
    const artifact={schema:1,target:'solo-nfl',date,checkedAt:new Date(report.checkedAt).toISOString(),
      summary:report.summary,evaluation:report.evaluation};
    await writeFile(env.NIFTL_PICKS_REPORT,JSON.stringify(artifact,null,2)+'\n',{mode:0o600});
  }
  if(env.GITHUB_OUTPUT)await appendFile(env.GITHUB_OUTPUT,'report_date='+date+'\n');
  const output=formatPicksReport(report);
  if(env.GITHUB_STEP_SUMMARY)await appendFile(env.GITHUB_STEP_SUMMARY,output);
  return output;
}

export function formatPicksReport({checkedAt,summary,examples,evaluation}) {
  const samples=examples.map(({date,gameId,provenance,player,market,side,line,actual,state})=>{
    const condition=[side,line].filter(value=>value!==null).join(' ');
    return '- '+[date,'Partido '+gameId,provenanceLabels[provenance],player,[market,condition].filter(Boolean).join(' '),
      actual===null?null:'Resultado observado '+actual,state].filter(Boolean).join(' · ');
  });
  return [
    '### Niftl solo NFL · producción autenticada',
    '',
    '- Revisión del '+localDate.format(checkedAt)+' en Cancún. Corte confirmado '+new Date(checkedAt).toISOString()+' (UTC).',
    '- Publicados '+summary.published+', acertados '+summary.acertado+', fallados '+summary.fallado+
      ', nulos '+summary.nulo+', pendientes '+summary.pendiente+'.',
    '- Reconstruidos '+summary.reconstructed+', previos '+summary.legacy+', días en archivo '+summary.archiveDays+
      ', ejemplos '+examples.length+'.',
    '- Cartelera '+(summary.scheduleCheckedAt||'sin corte')+(summary.scheduleStale?' · conserva un corte anterior.':'.'),
    '- Actas '+(summary.resultsCheckedAt||'sin corte')+'. Finales '+(summary.finalGames??'sin dato')+
      ' · actas individuales '+(summary.individualBoxscores??'sin dato')+'.',
    ...evaluationLines(evaluation),
    ...(samples.length?['','#### Ejemplos verificados',...samples]:[]),
    '',
  ].join('\n');
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const result=await verifyProductionPicks();
    const output=await writePicksReport(result);
    if (result.summary.scheduleStale) console.log('::warning::La cartelera conserva un corte anterior.');
    console.log(output);
  } catch (error) {
    console.error('::error::'+(error?.name==='Error'?error.message:'No se pudo comprobar el informe de producción.'));
    process.exitCode=1;
  }
}
