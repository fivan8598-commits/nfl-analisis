// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
const ZONE = 'America/Cancun';
const dayKeyFormatter = new Intl.DateTimeFormat('en-CA', {timeZone:ZONE, year:'numeric', month:'2-digit', day:'2-digit'});
export const kickoffMs = game => game?.kickoff && Number.isFinite(Date.parse(game.kickoff)) ? Date.parse(game.kickoff) : null;

function asDate(value) {
  if (!value) return null;
  const d = new Date(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value+'T12:00:00-05:00' : value);
  return Number.isFinite(d.getTime()) ? d : null;
}
export function localDay(game) {
  const d = asDate(game?.kickoff || game?.date);
  return d ? dayKeyFormatter.format(d) : '';
}

export function confirmedFuture(game,now=Date.now()) {
  return game.status==='scheduled' && (!game.scheduleStatus || game.scheduleStatus==='confirmed')
    && /T\d{2}:\d{2}/.test(game.kickoff||'') && kickoffMs(game)>now;
}

const spanishMinus = /[−–]/g;
export function parseAmerican(input) {
  const raw = String(input ?? '').trim().replace(spanishMinus, '-');
  if (!/^[+-]?\d+$/.test(raw)) return null;
  // At even money either sign pays the same. For all other typed prices, ask
  // for the sign on the ticket instead of guessing the positive price.
  if (typeof input==='string' && !/^[+-]/.test(raw) && Number(raw)!==100) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && Math.abs(value) >= 100 ? value : null;
}
export function parsePropLine(raw) {
  const value=String(raw ?? '').trim().replace(spanishMinus, '-').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(value)) return null;
  const n=Number(value);
  return Number.isSafeInteger(2*n) ? n : null;
}

export async function boundedText(response,limit,signal) {
 if(response.status!==200||!response.body||Number(response.headers.get('content-length'))>limit){
  await response.body?.cancel();
  return null;
 }
 const decoder=new TextDecoder(),reader=response.body.getReader();
 const chunks=[];
 let bytes=0,done=false;
 try{
  while(!signal.aborted){
   const part=await reader.read();
   if(part.done){done=true;break}
   bytes+=part.value.byteLength;
   if(bytes>limit)return null;
   chunks.push(decoder.decode(part.value,{stream:true}));
  }
  return done?chunks.join('')+decoder.decode():null;
 }finally{
  if(!done)await reader.cancel().catch(()=>{});
  reader.releaseLock();
 }
}
