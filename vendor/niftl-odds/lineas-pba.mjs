// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
import {kickoffMs,localDay,parseAmerican,boundedText} from './primitives.mjs';
import {freshPropTimestamp,pbaPropUrl} from './market-source.mjs';

const source='https://www.probettorsacademy.com/picks/nfl/player-props';
const allowedBooks=new Set(['DraftKings','FanDuel','BetMGM','Caesars','Pinnacle','BetRivers','Hard Rock Bet','Fanatics','Circa']);
const markets={passing_yards:'pass',pass_completions:'comp',pass_attempts:'passAtt',passing_tds:'passTD',
  rushing_yards:'rush',rush_attempts:'rushAtt',receiving_yards:'rec',receptions:'receptions'};
const providerCaches=new WeakMap();

function articleCut(html) {
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const article=JSON.parse(match[1]);
      if (article['@type']==='Article' && article.url===source && Number.isFinite(Date.parse(article.dateModified))) return article.dateModified;
    } catch { /* Another structured item on the page may be unrelated. */ }
  }
  return null;
}

// The public page includes its rendered NFL table as JSON in React's stream.
// Read data records only; never execute source scripts or use editorial percentages.
function findTable(node) {
  if (!node || typeof node!=='object') return null;
  if (node.sport==='nfl' && Array.isArray(node.games) && node.games.some(game=>Array.isArray(game?.props))) return node.games;
  for (const child of Array.isArray(node)?node:Object.values(node)) {
    const table=findTable(child);
    if (table) return table;
  }
  return null;
}

function price(quote) {
  const odds=parseAmerican(quote?.price);
  return allowedBooks.has(quote?.book) && odds!==null?{book:quote.book,odds}:null;
}

function gameOffers(game) {
  const offers=[];
  for (const row of game.props||[]) {
    const market=markets[row.category],line=row.line;
    if (!market || !Number.isFinite(line) || line<0 || !Number.isSafeInteger(line*2) ||
        typeof row.player!=='string' || !row.player.trim()) continue;
    const teams=[game.home?.abbr,game.away?.abbr];
    if (!teams.includes(row.team)||!teams.includes(row.opponent)||row.team===row.opponent) continue;
    const over=price(row.bestOver),under=price(row.bestUnder);
    if (over||under) offers.push({player:row.player,team:row.team,market,line,over,under});
  }
  return offers;
}

export function leerTablaPba(html) {
  const asOf=articleCut(html);
  if (!asOf) return null;
  const chunks=[];
  for (const match of html.matchAll(/<script\b[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*;?\s*<\/script>/g)) {
    try {
      const chunk=JSON.parse(match[1]);
      if (chunk[0]===1 && typeof chunk[1]==='string') chunks.push(chunk[1]);
    } catch { /* Only complete stream records are accepted below. */ }
  }
  for (const line of chunks.join('').split('\n')) {
    if (!line.includes('"commenceTime"')||!line.includes('"games"')) continue;
    try {
      const games=findTable(JSON.parse(line.slice(line.indexOf(':')+1)));
      if (games) return {asOf,games:games.map(game=>({id:game.gameId,kickoff:game.commenceTime,home:game.home?.abbr,
        away:game.away?.abbr,offers:gameOffers(game)}))};
    } catch { /* Ignore unrelated React records and unknown formats. */ }
  }
  return null;
}

export function tableroPba(slate,game,now) {
  const url=pbaPropUrl(game);
  if (!url || !slate || !freshPropTimestamp(game,slate.asOf,now)) return null;
  const identity=new URL(url).searchParams.get('game');
  const entry=slate.games.find(row=>row.id===identity && row.away===game.away && row.home===game.home &&
    Date.parse(row.kickoff)===kickoffMs(game));
  return entry?.offers.length?{gameId:String(game.id),kickoff:game.kickoff,asOf:slate.asOf,url,source:'PBA',
    timeLabel:'Corte de la tabla',offers:entry.offers}:null;
}

async function loadSlate(date,transport) {
  const signal=AbortSignal.timeout(5500);
  const response=await transport(source+'?date='+date,{signal,redirect:'manual',headers:{accept:'text/html'}});
  const html=await boundedText(response,5_500_000,signal);
  return html?leerTablaPba(html):null;
}

export async function consultarLineasPba(game,now,{transport=fetch,clock=Date.now}={}) {
  const date=localDay(game);
  if (!date || !pbaPropUrl(game) || kickoffMs(game)<=now) return null;
  let cache=providerCaches.get(transport);
  if (!cache) {cache=new Map();providerCaches.set(transport,cache);}
  const stamp=clock(),previous=cache.get(date);
  let task=previous?.task;
  if (!task || stamp<previous.at || stamp-previous.at>=300_000) {
    task=loadSlate(date,transport).catch(()=>null);
    if (cache.size>=3) cache.delete(cache.keys().next().value);
    cache.set(date,{at:stamp,task});
  }
  return tableroPba(await task,game,now);
}
