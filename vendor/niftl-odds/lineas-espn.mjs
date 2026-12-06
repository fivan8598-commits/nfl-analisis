// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
import {kickoffMs,parseAmerican,parsePropLine} from './primitives.mjs';
import {espnPropUrl,freshPropTimestamp} from './market-source.mjs';

const gameGroups=new Set(['Passing Props','Rushing Props','Receiving Props']);
const markets={'Passing Yards':'pass','Rushing Yards':'rush','Receiving Yards':'rec','Receptions':'receptions',
  'Passing Completions':'comp','Passing Attempts':'passAtt','Passing Touchdowns':'passTD',
  'Total Carries (incl. overtime)':'rushAtt','Rushing Attempts':'rushAtt','Rushing Touchdowns':'rushTD','Receiving Touchdowns':'recTD',
  'Field Goals Made':'fgMade','Kicking Points':'kickPoints'};
const espnTeam=code=>({WSH:'WAS',JAC:'JAX',LA:'LAR'})[code]||code;
const feedMarker="window['__espnfitt__']=";
const list=value=>Array.isArray(value)?value:[];

function embeddedData(html) {
  const start=html.indexOf(feedMarker);
  if(start<0)return null;
  const offset=start+feedMarker.length,end=html.indexOf('</script>',offset);
  if(end<0)return null;
  try {return JSON.parse(html.slice(offset,end).trim().replace(/;$/u,''));} catch {return null;}
}
function espnPrice(value,game) {
  const tags=value?.link?.tracking?.tags;
  if(!tags||tags.sport!=='football'||tags.league!=='nfl'||String(tags.gameId)!==String(game.id)||
    String(tags.competitionId)!==String(game.id)||value.suspended!==undefined&&value.suspended!==false)return null;
  return parseAmerican(value.odds);
}
function athlete(row,game) {
  const {id,displayName,link,subtext,uid}=row||{};
  const espnId=String(id??''),team=espnTeam(String(subtext||'').split(' ')[0]);
  if(!/^[1-9]\d{3,10}$/u.test(espnId)||uid!=='s:20~l:28~a:'+espnId||
    typeof link!=='string'||!link.startsWith('/nfl/player/_/id/'+espnId+'/')||
    ![game.home,game.away].includes(team)||typeof displayName!=='string'||!displayName.trim()||displayName.length>100)return null;
  return {player:displayName.trim(),team,espnId};
}
function setPrice(map,id,offer,side,odds,book) {
  const previous=map.get(id)||offer;
  if(previous[side]&&previous[side].odds!==odds) {map.set(id,{...previous,conflict:true});return;}
  map.set(id,{...previous,[side]:{odds,book}});
}

export function leerLineasESPN(html,game,now) {
  const url=espnPropUrl(game);
  if(!url||!html.includes('rel="canonical" href="'+url+'"'))return null;
  const payload=embeddedData(html);
  const snapshot=payload?.app?.serverRenderTime;
  const packet=payload?.page?.content?.gamepackage,strip=packet?.gmStrp;
  if(!Number.isSafeInteger(snapshot)||snapshot<=0||snapshot>now||
    String(strip?.gid)!==String(game.id)||strip?.statusState!=='pre'||strip.tbd!==false||
    Date.parse(strip.dt)!==kickoffMs(game)||packet.compUID!==`s:20~l:28~e:${game.id}~c:${game.id}`)return null;
  const teams=list(strip.tms);
  if(teams.length!==2||!teams.some(team=>team.isHome===true&&espnTeam(team.abbrev)===game.home)||
      !teams.some(team=>team.isHome===false&&espnTeam(team.abbrev)===game.away))return null;
  const book=packet.oddsProvider?.displayName;
  // Only the priced sportsbook named on this public game page represents its board.
  if(book!=='DraftKings')return null;
  const asOf=new Date(snapshot).toISOString();
  if(!freshPropTimestamp(game,asOf,now))return null;
  const output=new Map(),minimums=new Map();
  for(const group of list(packet.propBets))for(const market of list(group.markets)) {
    const name=market.displayName||'',touchdown=group.displayName==='Touchdown Scorer Props',
      milestone=group.displayName==='Player Milestone Props'&&market.marketType==='milestone'&&name.endsWith(' Milestones');
    const stat=markets[milestone?name.slice(0,-11):name];
    if(!touchdown&&!(stat&&(milestone||gameGroups.has(group.displayName))))continue;
    for(const row of list(market.selections)) {
      const person=athlete(row,game);
      if(!person)continue;
      for(const [index,value] of list(row.values).entries()) {
        const odds=espnPrice(value,game);
        if(odds===null)continue;
        if(touchdown) {
          const label=market.headers?.[index];
          const marketKey=label==='Anytime TD'?'scoredTD':label==='FIRST TD'?'firstTD':null;
          if(!marketKey||value.type!=='yes')continue;
          const offer={...person,market:marketKey,line:.5,format:'min',displayLine:1,over:null,under:null};
          setPrice(output,[person.espnId,marketKey,.5,'min'].join('|'),offer,'over',odds,book);
        } else if(milestone) {
          const threshold=market.headers?.[index];
          if(value.type!=='milestone over'||value.mainLine!==true||!/^\d{1,3}\+$/u.test(threshold||''))continue;
          const displayLine=Number(threshold.slice(0,-1));
          if(displayLine<1)continue;
          const line=displayLine-.5;
          const offer={...person,market:stat,line,format:'min',displayLine,over:null,under:null};
          setPrice(minimums,[person.espnId,stat,line,'min'].join('|'),offer,'over',odds,book);
        } else {
          const prefix=value.type==='over'?'o':value.type==='under'?'u':null;
          if(!prefix||typeof value.line!=='string'||!value.line.startsWith(prefix))continue;
          const line=parsePropLine(value.line.slice(1));
          if(line===null)continue;
          const offer={...person,market:stat,line,over:null,under:null};
          setPrice(output,[person.espnId,stat,line].join('|'),offer,value.type,odds,book);
        }
      }
    }
  }
  const offers=[...output.values()].filter(offer=>!offer.conflict);
  const offered=new Set(offers.map(offer=>offer.espnId+'|'+offer.market));
  for(const offer of minimums.values())if(!offer.conflict&&!offered.has(offer.espnId+'|'+offer.market))offers.push(offer);
  return offers.length?{gameId:String(game.id),kickoff:game.kickoff,url,asOf,source:'ESPN',timeLabel:'consultado',offers}:null;
}
