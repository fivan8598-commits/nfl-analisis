// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
import {confirmedFuture,kickoffMs,parseAmerican,parsePropLine,boundedText} from './primitives.mjs';
import {espnPropUrl,freshPropTimestamp,oddsLivePropUrl} from './market-source.mjs';
import {leerLineasESPN} from './lineas-espn.mjs';
import {consultarLineasPba} from './lineas-pba.mjs';

const markets={'Passing yards':'pass','Rushing yards':'rush','Receiving yards':'rec','Receptions':'receptions',
  'Passing touchdowns':'passTD','Passing attempts':'passAtt','Passing completions':'comp','Rushing attempts':'rushAtt',
  'Rushing touchdowns':'rushTD','Receiving touchdowns':'recTD'};
const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const plain=html=>html.replace(/<!--[\s\S]*?-->|<[^>]+>/g,' ').replaceAll('&#x27;',"'").replaceAll('&#39;',"'")
  .replaceAll('&amp;','&').replaceAll('&nbsp;',' ').replace(/\s+/g,' ').trim();
export {oddsLivePropUrl as urlLineas};
function publishedAt(label,game) {
  const match=label.match(/Props updated\s+(\w{3}) (\d{1,2}), (\d{1,2}):(\d\d) (AM|PM) (EST|EDT)\b/i);
  if (!match) return null;
  const [,month,day,hour,minute,meridian,zone]=match, m=months.indexOf(month);
  if (m<0 || +day<1 || +day>31 || +hour<1 || +hour>12 || +minute>59) return null;
  const ref=new Date(kickoffMs(game)),year=ref.getUTCFullYear()-(ref.getUTCMonth()===0 && m===11?1:0);
  if(+day>new Date(Date.UTC(year,m+1,0)).getUTCDate())return null;
  return Date.UTC(year,m,+day,(+hour%12)+(meridian.toUpperCase()==='PM'?12:0)+(zone.toUpperCase()==='EDT'?4:5),+minute);
}
function price(cell) {
  const m=cell.match(/^(?:Best\s*)?([+−-]\d+)\s+(.{1,60})$/);
  const odds=m && parseAmerican(m[1]);
  return odds?{odds,book:m[2]}:null;
}
export function leerLineas(html,game,now) {
  const url=oddsLivePropUrl(game);
  if (!url || !html.includes('rel="canonical" href="'+url+'"')) return null;
  const marker=html.indexOf('Props updated');
  if (marker<0) return null;
  const section=html.slice(marker).split(/<\/section>|<script\b/i)[0];
  const published=publishedAt(plain(section.slice(0,190)),game);
  if (!published) return null;
  const asOf=new Date(published).toISOString();
  if (!freshPropTimestamp(game,asOf,now)) return null;
  const offers=[];
  for (const block of section.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>\s*<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const heading=plain(block[1]),market=markets[heading];
    const anytime=heading==='Anytime touchdown'&&/<th\b[^>]*>\s*Scores a TD\s*<\/th>/iu.test(block[2]);
    if (!market&&!anytime) continue;
    for (const row of block[2].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells=[...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(cell=>plain(cell[1]));
      if (anytime) {
        const over=cells.length===2?price(cells[1]):null;
        if(cells[0]&&over)offers.push({player:cells[0],market:'scoredTD',line:.5,format:'min',displayLine:1,over,under:null});
        continue;
      }
      if (cells.length!==4) continue;
      const line=parsePropLine(cells[1].replace(/\s*\*$/,''));
      const over=price(cells[2]),under=price(cells[3]);
      if (line!==null && cells[0] && (over||under)) offers.push({player:cells[0],market,line,over,under});
    }
  }
  return offers.length?{gameId:String(game.id),kickoff:game.kickoff,url,asOf,source:'OddsLive',timeLabel:'publicado',offers}:null;
}

const sources=[{url:oddsLivePropUrl,parse:leerLineas,limit:850_000},
  {url:espnPropUrl,parse:leerLineasESPN,limit:2_500_000}];
const caches=new WeakMap();
async function readSource({url,parse,limit},game,now,transport,clock,previous) {
  const address=url(game);
  if(!address)return null;
  const signal=AbortSignal.timeout(3500);
  try {
    const response=await transport(address,{signal,redirect:'manual',headers:{accept:'text/html'}});
    const html=await boundedText(response,limit,signal);
    if(html&&(!response.url||response.url===address))return parse(html,game,Math.max(now,clock()));
    if(response.status<500)return null;
  } catch { /* Only keep the last still-fresh observation after a transport failure. */ }
  return previous&&freshPropTimestamp(game,previous.asOf,Math.max(now,clock()))?previous:null;
}

function combine(game,boards,now) {
  const fresh=boards.filter(board=>board&&freshPropTimestamp(game,board.asOf,now))
    .sort((a,b)=>Date.parse(b.asOf)-Date.parse(a.asOf));
  if(!fresh.length)return null;
  return {...fresh[0],offers:fresh.flatMap(({url,asOf,source,timeLabel,offers})=>
    offers.map(offer=>({...offer,url,asOf,source,timeLabel})))};
}

export async function consultarLineas(game,now,{transport=fetch,clock=Date.now}={}) {
  if(!confirmedFuture(game,now))return null;
  let cache=caches.get(transport);
  if(!cache){cache=new Map();caches.set(transport,cache);}
  const key=[game.id,game.home,game.away,game.kickoff].join('|');
  let entry=cache.get(key);
  if(entry?.pending)return entry.pending;
  if(entry?.boards&&now>=entry.checked&&now-entry.checked<5*60_000)return combine(game,entry.boards,now);
  const previous=entry?.boards||[];
  if(cache.size>=48)cache.delete(cache.keys().next().value);
  entry={};
  entry.pending=Promise.all([...sources.map((item,i)=>readSource(item,game,now,transport,clock,previous[i])),
    consultarLineasPba(game,now,{transport,clock}).catch(()=>null)]).then(boards=>{
    entry.boards=boards;
    entry.checked=Math.max(now,clock());
    entry.pending=null;
    return combine(game,boards,entry.checked);
  });
  cache.set(key,entry);
  return entry.pending;
}
