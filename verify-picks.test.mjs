import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBoardWriter,createFeedReader,createPicksReporter} from './feed-http.mjs';
import {formatPicksReport,verifyProductionPicks,writePicksReport} from './verify-picks.mjs';

const origin='https://niftl-solo-nfl.lissomegardenia2.chatgpt.site';
const checkedAt='2026-12-08T22:03:00.000Z';
const now=Date.parse(checkedAt)+1000;
const env={NIFTL_TARGET:'solo-nfl',ACTIONS_ID_TOKEN_REQUEST_URL:'https://mock.actions.githubusercontent.com/token',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture'};
const jwt='e30.'+Buffer.from(JSON.stringify({exp:now/1000+300})).toString('base64url')+'.mock';
function report(changes={}) {
  return {status:200,body:{ok:true,checkedAt,
    summary:{published:3,acertado:1,fallado:1,nulo:1,pendiente:0,reconstructed:12,legacy:9,archiveDays:14,
      scheduleCheckedAt:checkedAt,scheduleStale:false,resultsCheckedAt:checkedAt,finalGames:100,individualBoxscores:87},
    examples:[{date:'2026-12-06',gameId:'401873106',provenance:'published',player:'Fixture Passer',market:'pass',side:'over',
      line:235.5,actual:258,state:'acertado',source:'https://example.test/fixture'}],...changes}};
}
const stub=(review,status)=>({review:async()=>review,status:async()=>status});

test('la revisión y su lectura de retorno usan el origen NFL exclusivo y un POST sin cuerpo',async()=>{
  const calls=[];
  const client=createPicksReporter({env,clock:()=>now,transport:async(url,options)=>{
    calls.push({url:url.href,method:options.method});
    assert.equal(options.redirect,'error');
    if(url.hostname==='mock.actions.githubusercontent.com'){
      assert.equal(url.searchParams.get('audience'),'niftl-feed-refresh');
      assert.equal(options.headers.Authorization,'Bearer fixture');
      return Response.json({value:jwt});
    }
    assert.equal(url.origin,origin);
    assert.equal(options.headers.Authorization,'Bearer '+jwt);
    assert.equal(options.body,undefined);
    assert.equal(options.headers['Content-Type'],undefined);
    return Response.json(report().body);
  }});
  const result=await verifyProductionPicks({client,clock:()=>now});
  assert.deepEqual(calls,[
    {url:env.ACTIONS_ID_TOKEN_REQUEST_URL+'?audience=niftl-feed-refresh',method:'GET'},
    {url:origin+'/api/interno/revisar-picks',method:'POST'},
    {url:origin+'/api/interno/estado-picks',method:'GET'}
  ]);
  assert.equal(result.checkedAt,Date.parse(checkedAt));
  const output=formatPicksReport(result);
  assert.match(output,/Finales 100 · actas individuales 87/);
  assert.match(output,/401873106 · Publicación · Fixture Passer · pass over 235\.5 · Resultado observado 258 · acertado/);
  assert.doesNotMatch(output,/https?:|Bearer|mock/);
});

test('el informe rechaza rutas caídas, HTML, recibos viejos o una lectura que no coincide',async()=>{
  const current=report(), older=report({checkedAt:new Date(Date.parse(checkedAt)-30_000).toISOString()});
  const tooOld=report({checkedAt:new Date(now-301_000).toISOString()});
  const difference=report({summary:{...current.body.summary,acertado:2}});
  for (const [review,read,error] of [
    [{status:503,body:null},current,/HTTP 503/],
    [{status:200,body:null},current,/informe JSON/],
    [tooOld,current,/ventana de vigencia/],
    [current,older,/informe anterior/],
    [current,difference,/difieren/]
  ]) await assert.rejects(verifyProductionPicks({client:stub(review,read),clock:()=>now}),error);
});

test('el informe resume campos deportivos y descarta anotaciones y etiquetas arbitrarias',async()=>{
  const verified=report();
  const bad={...verified.body.examples[0],player:'Alias\n::warning::Injected',actual:'https://example.test/'};
  const edited=report({examples:[bad,{...bad,market:'[falsa](https://example.test)'}]});
  const result=await verifyProductionPicks({client:stub(edited,edited),clock:()=>now});
  assert.equal(result.examples.length,1);
  assert.equal(result.examples[0].player,null);
  assert.equal(result.examples[0].actual,null);
  assert.equal(Object.hasOwn(result.examples[0],'source'),false);
  assert.doesNotMatch(formatPicksReport(result),/Injected|example\.test|::warning::|Alias/);
});

test('el destino se limita a los orígenes previstos y un HTML 200 no confirma publicación de líneas',async()=>{
  const calls=[];
  const transport=async(url,options)=>{
    if(url.hostname==='mock.actions.githubusercontent.com')return Response.json({value:jwt});
    calls.push(url.href);
    return options.method==='POST'?new Response('<html>Página</html>',{headers:{'Content-Type':'text/html'}}):Response.json({ok:true});
  };
  const options={env,clock:()=>now,transport};
  assert.throws(()=>createFeedReader({...options,env:{...env,NIFTL_TARGET:'https://example.test/'}}),/desconocido/);
  assert.throws(()=>createPicksReporter({...options,env:{...env,NIFTL_TARGET:'tribuna'}}),/requiere el destino solo NFL/);
  assert.equal((await createFeedReader(options)('cartelera')).status,200);
  assert.deepEqual(await createBoardWriter(options)([{gameId:'401873106'}]),{status:200,ok:false});
  assert.deepEqual(calls,[origin+'/api/cartelera',origin+'/api/interno/lineas']);
});

function evaluation({empty=false,asOf=checkedAt}={}) {
  return {version:1,asOf,
    window:{from:empty?null:'2026-12-06',through:empty?null:'2026-12-07',archiveDays:empty?0:2,hasEarlier:!empty},
    method:{edition:'first-published-per-prop-and-section',probability:'conditional-on-decision',minimumSample:30},
    coverage:{publishedEditions:empty?0:1,verifiedEditions:empty?0:1,excludedEditions:0,uniqueProps:empty?0:3,
      decided:empty?0:2,void:empty?0:1,pending:0,modelForecasts:empty?0:2,comparablePrices:empty?0:2,noVigPairs:0},
    groups:empty?[]:[{section:'verified',market:null,props:3,decided:2,win:1,loss:1,void:1,pending:0,hitRate:.5,
      status:'insufficient-sample',model:{n:2,mean:.61,brier:.25,status:'insufficient-sample'},
      price:{n:2,meanBreakEven:.54,hitRate:.5,edge:-.04,flatUnitRoi:-.05,status:'insufficient-sample'},
      noVig:{n:0,marketBrier:null,modelBrier:null,meanMarket:null,status:'insufficient-sample'}}]};
}

test('conserva el corte confirmado y los agregados en archivos de revisión sin propagar campos sensibles',async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'niftl-picks-report-'));
  t.after(()=>rm(scratch,{recursive:true,force:true}));
  const early='2026-12-09T02:03:00.000Z';
  const server=evaluation({asOf:early});
  server.raw={authorization:'Bearer fixture-secret'};
  server.rows=[{line:249.5,player:'Alias privado',src:'https://example.test/private'}];
  server.groups[0].model.token='fixture-private';
  const response=report({checkedAt:early,evaluation:server,credential:'fixture-oidc'});
  const confirmed=await verifyProductionPicks({client:stub(response,response),clock:()=>Date.parse(early)+1000});
  const paths={NIFTL_PICKS_REPORT:join(scratch,'report.json'),
    GITHUB_STEP_SUMMARY:join(scratch,'summary.md'),GITHUB_OUTPUT:join(scratch,'output')};
  const markdown=await writePicksReport(confirmed,paths);
  const artifactText=await readFile(paths.NIFTL_PICKS_REPORT,'utf8');
  const saved=JSON.parse(artifactText);
  assert.equal(saved.schema,1);
  assert.equal(saved.target,'solo-nfl');
  assert.equal(saved.date,'2026-12-08');
  assert.equal(saved.checkedAt,early);
  assert.equal(saved.evaluation.asOf,early);
  assert.equal(saved.evaluation.groups[0].price.flatUnitRoi,-.05);
  assert.equal(saved.evaluation.groups[0].noVig.marketBrier,null);
  assert.equal(Object.hasOwn(saved,'examples'),false);
  assert.doesNotMatch(artifactText,/Alias|https:|fixture-|Bearer|rows|authorization|249\.5/);
  assert.doesNotMatch(markdown,/Alias privado|https:|fixture-private|Bearer fixture-secret/);
  assert.match(markdown,/muestra insuficiente/i);
  assert.ok(markdown.includes("Brier mercado / modelo sin margen"));
  assert.equal(await readFile(paths.GITHUB_OUTPUT,'utf8'),'report_date=2026-12-08\n');
  assert.equal(await readFile(paths.GITHUB_STEP_SUMMARY,'utf8'),markdown);
});

test('sigue informando la fecha y el corte cuando todavía no hay partidos o selecciones evaluables',async()=>{
  const response=report({examples:[],evaluation:evaluation({empty:true})});
  const result=await verifyProductionPicks({client:stub(response,response),clock:()=>now});
  const markdown=formatPicksReport(result);
  assert.match(markdown,/Ventana del archivo sin días con registros/);
  assert.match(markdown,/Aún no hay una muestra de selecciones con resultado/);
  assert.ok(markdown.includes(checkedAt));
  assert.doesNotMatch(markdown,/\| Sección/);
});

test('la lectura de retorno comprueba la evaluación y rechaza tasas fuera de rango',async()=>{
  const response=report({evaluation:evaluation()});
  const newer=structuredClone(response);
  newer.body.evaluation.groups[0].model.brier=.54;
  await assert.rejects(verifyProductionPicks({client:stub(response,newer),clock:()=>now}),/difieren/);
  const malformed=structuredClone(response);
  malformed.body.evaluation.groups[0].price.meanBreakEven=1.1;
  await assert.rejects(verifyProductionPicks({client:stub(malformed,malformed),clock:()=>now}),/indicador inválido/);
});
