import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {createMinuteClient} from './feed-http.mjs';

const cadence=60_000;
const pregame=10*cadence;
const maximumWindow=105*cadence;
const timePattern=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u;
const results=new Set(['completed','unchanged','refreshing','partial']);
const verified=new Set(['completed','partial']);
const accepted=new Set(['completed','unchanged']);

function clockReading(value) {
  return typeof value==='string'&&timePattern.test(value)?Date.parse(value):NaN;
}

function readSnapshot(reply,now,refresh=false) {
  const name=refresh?'La revisión':'La lectura de estado';
  if (!(refresh?[200,202]:[200]).includes(reply?.status)) throw new Error(name+' devolvió HTTP '+reply?.status+'.');
  const data=reply.body;
  const status=data?.status;
  const first=status==='uninitialized';
  const permitted=refresh?results.has(status):first||verified.has(status);
  const checked=clockReading(data?.checkedAt);
  const kickoff=clockReading(data?.nextKickoff);
  const unknown=data?.live===null&&(first||['partial','refreshing'].includes(status));
  if (!permitted || (refresh?data.ok!==accepted.has(status):typeof data.needsRefresh!=='boolean') ||
      (typeof data.live!=='boolean'&&!unknown) ||
      (data.checkedAt===null?!(first||['partial','refreshing'].includes(status)):!Number.isFinite(checked)||checked>now+30_000) ||
      (data.nextKickoff!==null&&!Number.isFinite(kickoff))) {
    throw new Error(name+' devolvió un corte de Niftl inválido.');
  }
  return {...data,checked,kickoff};
}

function activeWindow(data,now) {
  const active=data?.summary?.active;
  const awaitingBoxscore=Array.isArray(active)&&active.some(game=>
    /^\d{6,12}$/.test(String(game?.id))&&['pending','suspended','live'].includes(game.state));
  return data?.live===true||awaitingBoxscore||(data?.kickoff>now&&data.kickoff-now<=pregame);
}

function refreshNeeded(data) {
  return data.needsRefresh||['uninitialized','partial'].includes(data.status);
}

const measured=value=>Number.isFinite(clockReading(value))?value:null;
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const safeName=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value)?value:null;

function compactSummary(summary) {
  if (!summary) return null;
  const {calendar,results:actas,news}=summary;
  return {
    calendar:calendar?{checkedAt:measured(calendar.checkedAt),games:count(calendar.games),stale:calendar.stale===true}:null,
    activeGames:Array.isArray(summary.active)?summary.active.length:null,
    results:actas?{checkedAt:measured(actas.checkedAt),coverage:{finals:count(actas.coverage?.finals),
      teamGames:count(actas.coverage?.teamGames),individualGames:count(actas.coverage?.individualGames)}}:null,
    news:news?{checkedAt:measured(news.checkedAt),count:count(news.count),
      sources:(Array.isArray(news.sources)?news.sources:[]).slice(0,20).flatMap(source=>{
        const id=safeName(source?.id),status=safeName(source?.status);
        return id&&status?[{id,status,checkedAt:measured(source.checkedAt)}]:[];
      })}:null,
    errors:(Array.isArray(summary.errors)?summary.errors:[]).map(safeName).filter(Boolean),
  };
}

export async function runMinute({client=createMinuteClient(),clock=Date.now,pause=wait,keepAlive=false,
  notice=()=>{}}={}) {
  const start=clock();
  const end=start+maximumWindow;
  let state,misses=0,reads=0,requests=0,readbacks=0;
  const outcomes={completed:0,unchanged:0,refreshing:0,partial:0};
  do {
    try {
      const current=readSnapshot(await client.status(),clock());
      reads++;
      state=current;
      if (refreshNeeded(current)) {
        requests++;
        const written=readSnapshot(await client.refresh(),clock(),true);
        state=written;
        if (verified.has(written.status)) {
          const confirmed=readSnapshot(await client.status(),clock());
          if (!Number.isFinite(confirmed.checked)||!Number.isFinite(written.checked)||confirmed.checked<written.checked) {
            throw new Error('La lectura de retorno conserva un corte anterior a la revisión.');
          }
          state=confirmed;
          readbacks++;
        }
        outcomes[written.status]++;
        notice(written.status+(written.checkedAt?' · '+written.checkedAt:''));
      }
      misses=0;
    } catch (error) {
      misses++;
      if (!keepAlive||!activeWindow(state,clock())||misses>=3) throw error;
      notice('Consulta transitoria fallida ('+misses+' de 3).');
    }
    const now=clock();
    if (!keepAlive||!activeWindow(state,now)) break;
    const scheduled=start+(Math.floor((now-start)/cadence)+1)*cadence;
    const next=Number.isFinite(state?.checked)?Math.max(scheduled,state.checked+cadence):scheduled;
    if (next>=end) break;
    await pause(next-now);
  } while (clock()<end);
  return {reads,requests,readbacks,...outcomes,checkedAt:state?.checkedAt??null,
    live:state?.live??null,nextKickoff:state?.nextKickoff??null,summary:compactSummary(state?.summary)};
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const run=await runMinute({keepAlive:process.argv.includes('--ventana-en-vivo'),notice:console.log});
    console.log('Pulso solo NFL · '+JSON.stringify(run));
    if (run.partial&&!run.completed) console.log('::warning::La revisión conservó un corte parcial.');
  } catch (error) {
    console.error('::error::'+(error instanceof Error?error.message:'Falló el pulso de Niftl.'));
    process.exitCode=1;
  }
}
