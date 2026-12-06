// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
import {confirmedFuture,kickoffMs,parseAmerican,parsePropLine} from './primitives.mjs';
import {freshPropTimestamp,propSource} from './market-source.mjs';

const markets=new Set(['pass','rush','rec','receptions','scoredTD','firstTD','passTD','rushTD','recTD','passAtt','rushAtt',
  'comp','intThrown','fgMade','kickPoints','sacks']);
const literalText=(text,max)=>typeof text==='string'&&text.length<=max&&text.trim()&&!/[\p{C}<>]/u.test(text);
function validPrice(price){
  const odds=parseAmerican(price?.odds);
  return literalText(price?.book,80)&&odds!==null?{book:price.book.trim(),odds}:null;
}

export function publishedLineBoard(game,board,now=Date.now()) {
  return game?.id&&confirmedFuture(game,now)&&board&&String(board.gameId)===String(game.id)&&kickoffMs(board)===kickoffMs(game)&&
    freshPropTimestamp(game,board.asOf,now)&&propSource(game,board.url)&&Array.isArray(board.offers)?board:null;
}

export function propBoardOffers(board,game,now=Date.now()) {
  if(!publishedLineBoard(game,board,now))return [];
  return board.offers.slice(0,400).flatMap(raw=>{
    const {player,team,espnId,market,line,format,displayLine}=raw||{};
    if(!literalText(player,100)||!markets.has(market)||!Number.isFinite(line)||parsePropLine(line)===null||
      team!=null&&![game.away,game.home].includes(team)||espnId!=null&&!/^[1-9]\d{3,10}$/u.test(String(espnId)))return [];
    if(format&&format!=='min')return [];
    if(format==='min'&&(!Number.isSafeInteger(displayLine)||displayLine<1||line!==displayLine-.5))return [];
    if((market==='scoredTD'||market==='firstTD')&&(format!=='min'||displayLine!==1))return [];
    const url=raw.url??board.url,asOf=raw.asOf??board.asOf,source=propSource(game,url);
    if(!source||!freshPropTimestamp(game,asOf,now))return [];
    const over=validPrice(raw.over),under=format==='min'?null:validPrice(raw.under);
    if(!over&&!under)return [];
    const timeLabel=raw.timeLabel??(url===board.url?board.timeLabel:null);
    return [{player:player.trim(),...(team?{team}:{}),...(espnId?{espnId:String(espnId)}:{}),market,line,over,under,url,asOf,source,
      ...(format==='min'?{format,displayLine}:{}),...(literalText(timeLabel,45)?{timeLabel}:{})}];
  });
}
