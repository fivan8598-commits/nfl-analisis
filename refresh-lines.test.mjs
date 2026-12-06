import assert from 'node:assert/strict';
import test from 'node:test';
import {MAX_BOARD_BATCH_BYTES,MAX_BOARD_BATCH_ITEMS} from './feed-http.mjs';
import {boardBatches,checkedBoard,refreshLines,upcomingFixtures} from './refresh-lines.mjs';
import {consultarLineas} from './vendor/niftl-odds/lineas-jornada.mjs';
import {espnPropUrl,oddsLivePropUrl} from './vendor/niftl-odds/market-source.mjs';

const now=Date.parse('2026-12-06T02:00:00Z'),asOf='2026-12-06T01:45:00.000Z';
const fixture=(id='401873095',kickoff='2026-12-06T18:00:00Z')=>({id,home:'NYG',away:'SF',kickoff,status:'scheduled',scheduleStatus:'confirmed'});
const event=(game,changes={})=>{
  const status={type:{name:'STATUS_SCHEDULED',state:'pre',completed:false}};
  return {id:game.id,date:game.kickoff,status,competitions:[{id:game.id,date:game.kickoff,startDate:game.kickoff,timeValid:true,status,
    competitors:[{homeAway:'away',team:{abbreviation:game.away}},{homeAway:'home',team:{abbreviation:game.home}}],...changes}]};
};
const boardFor=game=>({gameId:game.id,kickoff:game.kickoff,asOf,url:espnPropUrl(game),source:'ESPN',timeLabel:'consultado',offers:[{
  player:'Jugador de prueba',team:game.away,espnId:'4012001',market:'comp',line:21.5,displayLine:22,format:'min',
  over:{book:'DraftKings',odds:105},under:null,url:espnPropUrl(game),asOf,source:'ESPN',timeLabel:'consultado',
}]});

test('consulta días individuales y conserva el evento nocturno dentro de 48 horas UTC',async()=>{
  const game=fixture();
  const late={...fixture('401873999','2026-12-08T01:15:00Z'),away:'WSH',home:'JAC'};
  const outside=fixture('401873998','2026-12-08T02:00:00.001Z');
  const conflict=fixture('401873997','2026-12-06T21:11:00Z');
  const unconfirmed=fixture('401873996');
  const postponed=fixture('401873995');
  const requests=[];
  const {games,reviews,requested}=await upcomingFixtures(now,{transport:async(url,options)=>{
    assert.equal(url.hostname,'site.api.espn.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,undefined);
    const date=url.searchParams.get('dates');
    requests.push(date);
    if (date==='20261205') return new Response(null,{status:503});
    const events=date==='20261206'?[event(game),event(conflict),event(unconfirmed,{tbd:true}),event(fixture('401873994'),{timeValid:false}),
      event(postponed,{status:{type:{name:'STATUS_POSTPONED',state:'post',completed:false}}})]:
      [event(late),event(outside),event({...conflict,kickoff:'2026-12-07T23:00:00Z'}),{...event(game),date:'2026-12-06T19:00:00Z'}];
    return Response.json({events});
  }});
  assert.deepEqual(requests,['20261205','20261206','20261207']);
  assert.deepEqual(games,[{...game,kickoff:'2026-12-06T18:00:00.000Z'},
    {...late,home:'JAX',away:'WAS',kickoff:'2026-12-08T01:15:00.000Z'}]);
  assert.deepEqual([reviews,requested],[2,3]);
});

test('conserva un 22+ de ESPN y descarta fuentes ajenas, cortes vencidos o precios sin confirmar',()=>{
  const game=fixture(),board=boardFor(game),first=board.offers[0];
  board.offers.push({...first,url:'https://example.test/forged'},
    {...first,asOf:'2026-12-05T05:00:00Z'},{...first,over:{book:'DraftKings',odds:'105'}},
    {...first,displayLine:23},{...first,team:'LAR'});
  assert.deepEqual(checkedBoard(game,board,now),boardFor(game));
  assert.equal(checkedBoard(game,{...board,gameId:'401899999'},now),null);
  assert.equal(checkedBoard(game,{...board,offers:[]},now),null);
});

test('reutiliza el lector OddsLive ante dos fuentes caídas y respeta mercado de anotador y hora publicada',async()=>{
  const game=fixture(),url=oddsLivePropUrl(game);
  const html=`<link rel="canonical" href="${url}"><section><p>Props updated Dec 5, 8:45 PM EST</p>
    <h3>Anytime touchdown</h3><table><thead><th>Scores a TD</th></thead><tr><td>Jugador de prueba</td><td>Best +160 FanDuel</td></tr></table>
    <h3>Passing yards</h3><table><tr><td>Segundo jugador</td><td>220.5</td><td>-125 FanDuel</td><td>+115 Ca\u200besars</td></tr></table></section>`;
  const read=await consultarLineas(game,now,{clock:()=>now,transport:async(address,options)=>{
    assert.equal(options.redirect,'manual');
    assert.equal(options.headers.accept,'text/html');
    return address===url?new Response(html):new Response(null,{status:503});
  }});
  const board=checkedBoard(game,read,now);
  assert.equal(board.asOf,asOf);
  assert.equal(board.source,'OddsLive');
  assert.equal(board.timeLabel,'publicado');
  assert.deepEqual(board.offers[0],{player:'Jugador de prueba',market:'scoredTD',line:.5,over:{book:'FanDuel',odds:160},under:null,
    url,asOf,source:'OddsLive',format:'min',displayLine:1,timeLabel:'publicado'});
  assert.deepEqual(board.offers[1].over,{book:'FanDuel',odds:-125});
  assert.equal(board.offers[1].under,null);
});

test('lotes separados por cantidad y por bytes UTF-8, no por caracteres',()=>{
  const small=Array.from({length:9},(_,i)=>({gameId:i}));
  assert.deepEqual(boardBatches(small).map(batch=>batch.length),[4,4,1]);
  const large='é'.repeat(138000);
  const batches=boardBatches([{p:large},{p:large},...small.slice(0,2)]);
  assert.deepEqual(batches.map(batch=>batch.length),[1,3]);
  assert(batches.every(batch=>batch.length<=MAX_BOARD_BATCH_ITEMS && Buffer.byteLength(JSON.stringify({boards:batch}))<=MAX_BOARD_BATCH_BYTES));
  assert.throws(()=>boardBatches([{p:large+large}]),/500 KB/);
});

test('no hace un POST sin oferta o en simulación y sigue con los lotes restantes tras un fallo de red',async()=>{
  const games=Array.from({length:5},(_,i)=>fixture(String(401873095+i)));
  const discover=async()=>({games,reviews:3,requested:3});
  const calls=[];
  const write=async batch=>{
    calls.push(batch.map(board=>board.gameId));
    if (calls.length===1) throw new Error('Una causa de transporte que el productor no debe propagar al log.');
    return {ok:true,status:202,stored:batch.length};
  };
  const clock=()=>now;
  const none=await refreshLines({discover,write,clock,collect:async()=>null});
  assert.equal(none.reason,'no-offers');
  const local=await refreshLines({discover,write,clock,collect:async game=>boardFor(game),dryRun:true});
  assert.equal(local.reason,'dry-run');
  assert.equal(local.boards,5);
  assert.deepEqual(calls,[]);
  const sent=await refreshLines({discover,write,clock,collect:async game=>boardFor(game)});
  assert.deepEqual(calls,[games.slice(0,4).map(game=>game.id),[games[4].id]]);
  assert.deepEqual(sent.uploads.map(item=>[item.ok,item.status]),[[false,null],[true,202]]);
  assert.equal(sent.reason,'publish-failed');
});
