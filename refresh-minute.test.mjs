import assert from 'node:assert/strict';
import test from 'node:test';
import {createMinuteClient} from './feed-http.mjs';
import {runMinute} from './refresh-minute.mjs';

const start=Date.parse('2026-12-09T05:00:00Z');
const iso=stamp=>new Date(stamp).toISOString();
const ok=(body,status=200)=>({status,body});

function fixture({status,refresh}={}) {
  let time=start;
  const calls=[];
  const pauses=[];
  const notices=[];
  const state=(extra={})=>({checkedAt:iso(time),status:'completed',live:false,nextKickoff:null,needsRefresh:true,...extra});
  const client={
    status:async()=>{calls.push(['GET',time]);return status?status({time,client,state,calls}):ok(state());},
    refresh:async()=>{calls.push(['POST',time]);return refresh?refresh({time,client,state,calls,advance}):ok({ok:true,...state()});},
  };
  function advance(ms){time+=ms;}
  const options={client,clock:()=>time,pause:async ms=>{pauses.push(ms);advance(ms);},notice:message=>notices.push(message)};
  return {calls,pauses,notices,options};
}

test('GitHub-hosted hace una pasada incluso con partidos en vivo',async()=>{
  const run=fixture({status:({state})=>ok(state({live:true})),refresh:({state})=>ok({ok:true,...state({live:true})})});
  const result=await runMinute(run.options);
  assert.equal(result.completed,1);
  assert.equal(result.readbacks,1);
  assert.equal(result.live,true);
  assert.deepEqual(run.calls,[['GET',start],['POST',start],['GET',start]]);
  assert.deepEqual(run.pauses,[]);
});

test('el estado ya vigente evita un POST y la consulta inicial parcial lo solicita',async()=>{
  const fresh=fixture({status:({state})=>ok(state({needsRefresh:false}))});
  assert.equal((await runMinute(fresh.options)).requests,0);
  for(const status of ['uninitialized','partial']){
    const run=fixture({status:({state,calls})=>ok(calls.length===1?state({status,needsRefresh:false,checkedAt:null,live:null}):state())});
    assert.equal((await runMinute(run.options)).completed,1);
  }
});

test('el runner propio espera sólo dentro de la ventana y hace un POST conjunto por minuto',async()=>{
  const run=fixture({
    status:({time,state})=>ok(state({live:time===start+60_000,nextKickoff:time===start?iso(start+10*60_000):null})),
    refresh:({time,state})=>ok({ok:true,...state({live:time===start+60_000,nextKickoff:time===start?iso(start+10*60_000):null}),
      summary:{liveGames:time===start+60_000?4:0}}),
  });
  const result=await runMinute({...run.options,keepAlive:true});
  assert.equal(result.live,false);
  assert.equal(result.completed,3);
  assert.deepEqual(run.pauses,[60_000,60_000]);
  assert.deepEqual(run.calls.filter(([method])=>method==='POST').map(([,time])=>time),[start,start+60_000,start+120_000]);
});

test('sin partido activo ni inicio en diez minutos el runner propio vuelve sin esperar',async()=>{
  const run=fixture({refresh:({state})=>ok({ok:true,...state({nextKickoff:iso(start+10*60_000+1)})})});
  await runMinute({...run.options,keepAlive:true});
  assert.deepEqual(run.calls.map(([method])=>method),['GET','POST','GET']);
  assert.deepEqual(run.pauses,[]);
});

test('una consulta lenta salta el minuto perdido sin una ráfaga de compensación',async()=>{
  const run=fixture({
    status:({time,state})=>ok(state({live:time<start+125_000})),
    refresh:({time,state,advance})=>{
      if(time===start) advance(65_000);
      return ok({ok:true,...state({live:time===start})});
    },
  });
  await runMinute({...run.options,keepAlive:true});
  assert.deepEqual(run.pauses,[60_000]);
  assert.deepEqual(run.calls.filter(([method])=>method==='POST'),[['POST',start],['POST',start+125_000]]);
});

test('el runner propio termina tras 105 minutos aunque el cruce siga en vivo',async()=>{
  const run=fixture({status:({state})=>ok(state({live:true,needsRefresh:false}))});
  const result=await runMinute({...run.options,keepAlive:true});
  assert.equal(result.reads,105);
  assert.equal(result.requests,0);
  assert.equal(run.calls.at(-1)[1],start+104*60_000);
});

test('permite seguir tras errores transitorios sólo con ventana ya verificada',async()=>{
  const run=fixture({
    status:({time,state})=>time===start+60_000?ok(null,503):ok(state({live:time===start})),
    refresh:({time,state})=>ok({ok:true,...state({live:time===start})}),
  });
  assert.equal((await runMinute({...run.options,keepAlive:true})).completed,2);
  assert.ok(run.notices.some(message=>message.includes('transitoria')));
  const denied=fixture({status:()=>ok(null,403)});
  await assert.rejects(runMinute({...denied.options,keepAlive:true}),/403/);
  assert.equal(denied.pauses.length,0);
});

test('distingue parcial y refrescando de completado y rechaza una respuesta inválida',async()=>{
  const refreshing=fixture({refresh:({state})=>ok({ok:false,...state({status:'refreshing',checkedAt:null,live:null})},202)});
  assert.deepEqual((await runMinute(refreshing.options)).refreshing,1);
  const partial=fixture({refresh:({state})=>ok({ok:false,...state({status:'partial'})})});
  assert.deepEqual((await runMinute(partial.options)).partial,1);
  for(const patch of [{ok:false},{status:'unknown'},{status:'partial'},{checkedAt:iso(start+120_000)},{nextKickoff:'x'}]){
    const run=fixture({refresh:({state})=>ok({ok:true,...state(),...patch})});
    await assert.rejects(runMinute(run.options),/corte de Niftl inválido/);
  }
});

test('compara el corte del POST con el guardado y conserva sólo métricas deportivas escalares',async()=>{
  const summary={calendar:{checkedAt:iso(start),games:272,stale:false},active:[{debug:'interno'}],
    results:{checkedAt:iso(start),coverage:{finals:201,teamGames:201,individualGames:201}},
    news:{count:12,checkedAt:iso(start),sources:[{id:'espn',status:'ok',checkedAt:iso(start),raw:'interno'},
      {id:'::warning::',status:'invalid'}]},errors:['estadisticas','::warning::']};
  const run=fixture({status:({state})=>ok(state({summary}))});
  const result=await runMinute(run.options);
  assert.equal(result.readbacks,1);
  assert.equal(result.summary.calendar.games,272);
  assert.equal(result.summary.activeGames,1);
  assert.equal(result.summary.results.coverage.individualGames,201);
  assert.deepEqual(result.summary.news.sources,[{id:'espn',status:'ok',checkedAt:iso(start)}]);
  assert.deepEqual(result.summary.errors,['estadisticas']);
  const older=fixture({status:({state})=>ok(state({checkedAt:iso(start-60_000)}))});
  await assert.rejects(runMinute(older.options),/lectura de retorno conserva un corte anterior/);
});

test('el cliente reutiliza OIDC con ámbito fijo y envía GET y POST sin query ni cuerpo',async()=>{
  const target='https://niftl-solo-nfl.lissomegardenia2.chatgpt.site';
  const provider='https://runner.actions.githubusercontent.com/token';
  const runner='fixture-runner';
  const token='e30.'+Buffer.from(JSON.stringify({exp:(start+60_000)/1000})).toString('base64url')+'.fixture';
  const env={NIFTL_TARGET:'solo-nfl',ACTIONS_ID_TOKEN_REQUEST_URL:provider,ACTIONS_ID_TOKEN_REQUEST_TOKEN:runner};
  let issued=0;
  const calls=[];
  const client=createMinuteClient({env,clock:()=>start,transport:async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(url.origin===new URL(provider).origin){
      issued++;
      assert.equal(url.searchParams.get('audience'),'niftl-feed-refresh');
      assert.equal(options.headers.Authorization,'Bearer '+runner);
      return Response.json({value:token});
    }
    assert.equal(url.href,target+'/api/interno/minuto');
    assert.equal(options.headers.Authorization,'Bearer '+token);
    assert.equal(options.body,undefined);
    calls.push(options.method);
    return Response.json({ok:true});
  }});
  await client.status();
  await client.refresh();
  assert.deepEqual(calls,['GET','POST']);
  assert.equal(issued,1);
  assert.throws(()=>createMinuteClient({env:{...env,NIFTL_TARGET:'tribuna'}}),/solo NFL/);
});

test('un boxscore temporalmente atrasado mantiene el sondeo hasta el cierre verificado',async()=>{
  function quality(time){
    return time===start?{status:'partial',live:false,summary:{active:[{id:'401873109',state:'pending',stale:true}]}}:
      {status:'completed',live:false,summary:{active:[]}};
  }
  const run=fixture({status:({time,state})=>ok(state(quality(time))),
    refresh:({time,state})=>ok({ok:time!==start,...state(quality(time))})});
  const result=await runMinute({...run.options,keepAlive:true});
  assert.equal(result.partial,1);assert.equal(result.completed,1);assert.deepEqual(run.pauses,[60_000]);
});
