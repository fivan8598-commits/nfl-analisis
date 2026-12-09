import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {createBoardWriter,MAX_BOARD_BATCH_BYTES,MAX_BOARD_BATCH_ITEMS,nflTeams} from './feed-http.mjs';
import {consultarLineas} from './vendor/niftl-odds/lineas-jornada.mjs';
import {propBoardOffers} from './vendor/niftl-odds/market-lines.mjs';
import {boundedText,kickoffMs} from './vendor/niftl-odds/primitives.mjs';

const scoreboard='https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
const hour=3_600_000,day=24*hour,windowMs=48*hour;
const providerDay=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const canonicalTeam=value=>({WSH:'WAS',JAC:'JAX',LA:'LAR'})[value]||value;
const canonicalId=/^[1-9]\d{5,11}$/u;

function scoreboardDates(now) {
  const first=Date.parse(providerDay.format(new Date(now))+'T00:00:00Z');
  const last=Date.parse(providerDay.format(new Date(now+windowMs))+'T00:00:00Z');
  const dates=[];
  for (let stamp=first;stamp<=last;stamp+=day) dates.push(new Date(stamp).toISOString().slice(0,10).replaceAll('-',''));
  return dates;
}

function eventFixture(event,now) {
  const id=String(event?.id??'');
  if (!canonicalId.test(id) || event.competitions?.length!==1) return null;
  const competition=event.competitions[0],status=competition.status?.type||event.status?.type;
  if (String(competition.id)!==id || status?.name!=='STATUS_SCHEDULED'||status.state!=='pre'||status.completed ||
      competition.timeValid!==true || competition.tbd===true || event.tbd===true) return null;
  if (event.status?.type?.name && event.status.type.name!==status.name) return null;
  const start=Date.parse(competition.date);
  if (!(start>now && start<=now+windowMs)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(competition.date)||
      Date.parse(event.date)!==start || competition.startDate&&Date.parse(competition.startDate)!==start) return null;
  const {competitors}=competition;
  if (competitors?.length!==2) return null;
  const home=canonicalTeam(competitors.find(entry=>entry.homeAway==='home')?.team?.abbreviation);
  const away=canonicalTeam(competitors.find(entry=>entry.homeAway==='away')?.team?.abbreviation);
  if (!nflTeams.includes(home)||!nflTeams.includes(away)||home===away) return null;
  return {id,home,away,kickoff:new Date(start).toISOString(),scheduleStatus:'confirmed',status:'scheduled'};
}

export async function upcomingFixtures(now,{transport=fetch}={}) {
  const dates=scoreboardDates(now),days=await Promise.allSettled(dates.map(async date=>{
    const address=new URL(scoreboard);
    address.search=new URLSearchParams({dates:date,limit:100});
    const signal=AbortSignal.timeout(8000);
    const reply=await transport(address,{signal,redirect:'error',headers:{Accept:'application/json'}});
    const raw=await boundedText(reply,3_500_000,signal);
    const data=raw?JSON.parse(raw):null;
    if (!Array.isArray(data?.events)) throw Error('El calendario ESPN no devolvió juegos comprobables.');
    return data.events;
  }));
  const games=new Map(),verified=days.filter(result=>result.status==='fulfilled');
  for (const result of verified) for (const event of result.value) {
    const game=eventFixture(event,now);
    if (!game) continue;
    if (!games.has(game.id)) games.set(game.id,game);
    else {
      const seen=games.get(game.id);
      if (seen&&(seen.kickoff!==game.kickoff||seen.home!==game.home||seen.away!==game.away)) games.set(game.id,null);
    }
  }
  const ordered=[...games.values()].filter(Boolean).sort((a,b)=>kickoffMs(a)-kickoffMs(b)||a.id.localeCompare(b.id));
  return {games:ordered,reviews:verified.length,requested:dates.length};
}

export function checkedBoard(game,board,now) {
  return boardFromOffers(game,propBoardOffers(board,game,now));
}

function boardFromOffers(game,offers) {
  if (!offers.length) return null;
  const recent=offers.reduce((latest,offer)=>Date.parse(offer.asOf)>Date.parse(latest.asOf)?offer:latest);
  const {url,asOf,source,timeLabel}=recent;
  return {gameId:String(game.id),kickoff:game.kickoff,url,asOf,source,...(timeLabel?{timeLabel}:{}),offers};
}

export async function readSnapshot(game) {
  if (!canonicalId.test(String(game?.id??''))) return null;
  try {
    const content=await readFile(new URL(`./snapshots/lineas/${game.id}.json`,import.meta.url),'utf8');
    return JSON.parse(content)?.board??null;
  } catch {
    return null;
  }
}

export function preferredBoard(game,direct,snapshot,now) {
  const providers=new Map();
  for (const [channel,board] of [['direct',direct],['snapshot',snapshot]]) {
    for (const offer of propBoardOffers(board,game,now)) {
      const latest=providers.get(offer.source),cut=Date.parse(offer.asOf);
      if (!latest||cut>latest.cut) providers.set(offer.source,{channel,cut,offers:[offer]});
      else if (cut===latest.cut&&channel===latest.channel) latest.offers.push(offer);
    }
  }
  const selected=[...providers.values()].sort((a,b)=>b.cut-a.cut).flatMap(({channel,offers})=>offers.map(offer=>({channel,offer}))).slice(0,400);
  return {board:boardFromOffers(game,selected.map(row=>row.offer)),snapshotOffers:selected.filter(row=>row.channel==='snapshot').length};
}

const payloadBytes=boards=>Buffer.byteLength(JSON.stringify({boards}));
export function boardBatches(boards) {
  const batches=[];
  let batch=[];
  for (const board of boards) {
    if (payloadBytes([board])>MAX_BOARD_BATCH_BYTES) throw new RangeError('Un tablero supera el límite de 500 KB.');
    const proposed=[...batch,board];
    if (proposed.length>MAX_BOARD_BATCH_ITEMS||payloadBytes(proposed)>MAX_BOARD_BATCH_BYTES) {
      batches.push(batch);
      batch=[board];
    } else batch=proposed;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function publicTransport(transport) {
  const results={};
  async function request(url,options) {
    const host=new URL(url).host,group=results[host]??=(Object.create(null));
    try {
      const response=await transport(url,options);
      group[response.status]=(group[response.status]||0)+1;
      return response;
    } catch (error) {
      group.network=(group.network||0)+1;
      throw error;
    }
  }
  return {request,results};
}

export async function refreshLines({transport=fetch,clock=Date.now,write,writers,dryRun=false,
  discover=upcomingFixtures,collect=consultarLineas,saved=readSnapshot}={}) {
  const started=clock();
  const timing=publicTransport(transport);
  const window=await discover(started,{transport:timing.request});
  if (!window.reviews) return {ok:false,reason:'calendar',publicHttp:timing.results};
  const {games}=window,boards=[];
  let snapshotBoards=0,snapshotOffers=0;
  for (let offset=0;offset<games.length;offset+=4) {
    const batch=games.slice(offset,offset+4);
    const results=await Promise.all(batch.map(async game=>{
      const [direct,snapshot]=await Promise.allSettled([collect(game,clock(),{transport:timing.request,clock}),saved(game)]);
      return preferredBoard(game,direct.value,snapshot.value,clock());
    }));
    for (const result of results) {
      if (result.board) boards.push(result.board);
      if (result.snapshotOffers) {snapshotBoards++;snapshotOffers+=result.snapshotOffers;}
    }
  }
  const offersBySource={};
  for (const board of boards) for (const offer of board.offers) offersBySource[offer.source]=(offersBySource[offer.source]||0)+1;
  const offerCount=Object.values(offersBySource).reduce((sum,count)=>sum+count,0);
  const batches=boardBatches(boards);
  const uploads=[];
  const counts={games:games.length,boards:boards.length,offers:offerCount,offersBySource,snapshotBoards,snapshotOffers,publicHttp:timing.results,
    calendar:{reviewed:window.reviews,requested:window.requested},uploads};
  if (!boards.length||dryRun) {
    return {ok:true,...counts,reason:dryRun?'dry-run':!games.length?'no-games':'no-offers',
      planned:batches.map(batch=>({boards:batch.length,bytes:payloadBytes(batch)}))};
  }
  const destinations=writers?Object.entries(writers):[[null,write||createBoardWriter()]];
  for (const batch of batches) {
    const available=batch.map(board=>checkedBoard(games.find(game=>game.id===board.gameId),board,clock())).filter(Boolean);
    if (!available.length) continue;
    const bytes=payloadBytes(available);
    const results=await Promise.all(destinations.map(async([target,send])=>{
      const metrics={...(target?{target}:{}),boards:available.length,bytes};
      try {return {...metrics,...await send(available)};}
      catch {return {...metrics,ok:false,status:null};}
    }));
    uploads.push(...results);
  }
  const accepted=entry=>entry.ok&&!entry.invalid&&!entry.retry&&!entry.rejected&&entry.accepted!==0;
  const ok=uploads.length>0&&destinations.every(([target])=>uploads.some(entry=>(entry.target??null)===target))
    &&uploads.every(accepted);
  return {ok,...counts,reason:ok?'published':uploads.length?'publish-failed':'expired'};
}

function report(result) {
  if (result.calendar) console.log(`Cartelera pública ESPN: ${result.calendar.reviewed}/${result.calendar.requested} días, ${result.games} partidos confirmados en las próximas 48 h.`);
  console.log('HTTP de fuentes públicas: '+JSON.stringify(result.publicHttp));
  if (result.boards!==undefined) console.log(`Tableros admitidos: ${result.boards}. Ofertas: ${result.offers}. Por fuente: ${JSON.stringify(result.offersBySource)}.`);
  if (result.snapshotOffers) console.log(`Respaldo vigente: ${result.snapshotOffers} ofertas en ${result.snapshotBoards} tableros. Se conservaron los cortes de cada fuente.`);
  for (const item of result.uploads||[]) {
    const totals=Object.entries({aceptados:item.accepted,guardados:item.stored,sin_cambios:item.ignored,
      inválidos:item.invalid,reintentos:item.retry,rechazados:item.rejected,encolados:item.queued})
      .filter(([,count])=>Number.isInteger(count)).map(([label,count])=>` · ${count} ${label.replaceAll('_',' ')}`).join('');
    console.log(`POST de líneas: ${item.target?item.target+' · ':''}${item.status??'sin respuesta HTTP'} · ${item.boards} tableros · ${item.bytes} bytes${totals}.`);
  }
  if (result.reason==='no-offers') console.log('Sin ofertas verificables. Se conserva el último corte del sitio.');
  if (result.reason==='dry-run') console.log('Validación local. Lotes calculados: '+JSON.stringify(result.planned)+'. POST omitido.');
  if (result.calendar&&result.calendar.reviewed<result.calendar.requested) console.log('::warning::Calendario parcial. Se usaron solo los días verificados.');
  if (!result.ok) console.error('::error::'+({calendar:'El calendario público no se pudo verificar.',
    expired:'Las ofertas caducaron antes de la publicación.', 'publish-failed':'Algún lote no quedó aceptado por NIFTL.'}[result.reason]||'La carga de líneas no se pudo completar.'));
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const targets=Array.from(new Set((process.env.NIFTL_TARGETS||process.env.NIFTL_TARGET||'tribuna').split(',')));
    const writers=Object.fromEntries(targets.map(target=>[target,createBoardWriter({env:{...process.env,NIFTL_TARGET:target}})]));
    const result=await refreshLines({writers,dryRun:process.argv.includes('--dry-run')});
    report(result);
    if (!result.ok) process.exitCode=1;
  } catch {
    console.error('::error::Falló la actualización de líneas antes de finalizar.');
    process.exitCode=1;
  }
}
