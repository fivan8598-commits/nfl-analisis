import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

const data=process.argv[2];
if(!data)throw Error('Uso: node scripts/evaluar-base-historica.mjs RUTA_A_PUBLIC_DATA');
const windowSize=5;
const markets={
  pass:{volume:'passAtt',minimum:15,espnYards:8,espnVolume:6},
  rush:{volume:'rushAtt',minimum:5,espnYards:12,espnVolume:11},
  rec:{volume:'targets',minimum:3,espnYards:15,espnVolume:22}
};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const parse=bytes=>JSON.parse(bytes);
const read=file=>readFile(join(data,file));
const [indexBytes,resultsBytes,calendarBytes]=await Promise.all(
  ['history/index.json','resultados.json','cartelera.json'].map(read));
const index=parse(indexBytes),results=parse(resultsBytes),calendar=parse(calendarBytes);
if(index.schema!==1||index.regularSeasonOnly!==true)throw Error('Se requiere el archivo de temporada regular con identidades GSIS.');
const stat=Object.fromEntries(index.statKeys.map((key,i)=>[key,i]));
const players=new Map(),espnIds=new Map();
const archiveGames=new Set();
for(const [id,profile] of Object.entries(index.players)){
  if(id!==profile.gsisId)continue;
  const espnId=String(profile.espnId||'');
  if(espnId)espnIds.set(espnId,espnIds.has(espnId)?null:id);
}
for(const file of new Set(Object.values(index.players).map(row=>row.shard).filter(Boolean))){
  if(!/^p-\d{2}\.[a-f0-9]{64}\.json$/.test(file))throw Error('Nombre de archivo histórico inválido.');
  const bytes=await read('history/'+file);
  if(hash(bytes)!==file.split('.')[1])throw Error('La huella del archivo histórico no coincide.');
  for(const [id,rows] of Object.entries(parse(bytes))){
    if(id!==index.players[id]?.gsisId||file!==index.players[id].shard)continue;
    const entries=rows.map(([gameId,team,cells])=>{
      const [season,,date,away,home,awayScore,homeScore]=index.games[gameId]||[];
      if(![away,home].includes(team)||![awayScore,homeScore].every(Number.isInteger))return null;
      archiveGames.add(gameId);
      return {gameId,season,date,played:['offSnaps','passAtt','rushAtt','targets'].some(key=>cells[stat[key]]>0),
        stats:Object.fromEntries(Object.entries(markets).map(([market,spec])=>[market,[cells[stat[market]],cells[stat[spec.volume]]]]))};
    }).filter(Boolean);
    players.set(id,entries);
  }
}

const schedule=new Map(calendar.games.map(game=>[String(game.id),game]));
const verifiedGames=new Set();
for(const game of results.games){
  if(game.date<=index.through||verifiedGames.has(game.id))continue;
  const entry=schedule.get(String(game.id));
  if(entry?.status!=='final'||entry.seasonType!==2||entry.season!==game.season||entry.week!==game.week||entry.date!==game.date||
    Date.parse(entry.kickoff)!==Date.parse(game.kickoff)||![['home','homeScore'],['away','awayScore']].every(([club,score])=>
      entry[club]===game[club]&&Number.isInteger(entry[score])&&entry[score]===game[score])||
    game.url!=='https://www.espn.com/nfl/game/_/gameId/'+game.id||!(Date.parse(game.checkedAt)>=Date.parse(game.kickoff)))continue;
  verifiedGames.add(game.id);
  const appearances=new Map();
  for(const club of [game.away,game.home])for(const raw of game.players?.[club]||[]){
    const id=espnIds.get(String(raw.id));
    if(!id||(raw.gsisId&&raw.gsisId!==id))continue;
    appearances.set(id,appearances.has(id)?null:raw);
  }
  for(const [id,raw] of appearances){
    if(!raw)continue;
    const {stats}=raw;
    const observation={gameId:game.id,season:game.season,date:game.date,
      played:raw.participation?.offenseSnaps>0||[6,11,22].some(column=>stats?.[column]>0),
      stats:Object.fromEntries(Object.entries(markets).map(([market,spec])=>
        [market,[stats?.[spec.espnYards],stats?.[spec.espnVolume]]]))};
    if(!players.has(id))players.set(id,[]);
    players.get(id).push(observation);
  }
}

const med=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const mean=values=>values.reduce((total,value)=>total+value,0)/values.length;
const groups=new Map();
function score(market,season,date,actual,medPrediction,meanPrediction,acta){
  const medianError=Math.abs(actual-medPrediction),meanError=Math.abs(actual-meanPrediction);
  for(const year of ['all',season]){
    const key=market+'/'+year;
    const item=groups.get(key)||{market,season:year,n:0,first:date,last:date,medianError:0,meanError:0,actaCases:0};
    item.n++;
    if(date<item.first)item.first=date;
    if(date>item.last)item.last=date;
    item.medianError+=medianError;
    item.meanError+=meanError;
    item.actaCases+=Number(acta);
    groups.set(key,item);
  }
}

for(const rows of players.values()){
  // With dates but no kickoff in the archive, conflicting records from one day
  // stay out of both training and scoring. No game can train on its own day.
  const daily=new Map();
  for(const row of rows)daily.set(row.date,daily.has(row.date)?null:row);
  const ordered=[...daily.values()].filter(Boolean).sort((a,b)=>a.date.localeCompare(b.date));
  for(const [market,spec] of Object.entries(markets)){
    const training=new Map();
    for(const row of ordered){
      const [yards,volume]=row.stats[market];
      if(!row.played||!Number.isInteger(yards)||!Number.isInteger(volume)||volume<0)continue;
      if(!training.has(row.season))training.set(row.season,[]);
      const prior=training.get(row.season);
      if(prior.length===windowSize&&med(prior.map(r=>r.volume))>=spec.minimum){
        const observed=prior.map(r=>r.yards);
        score(market,row.season,row.date,yards,med(observed),mean(observed),verifiedGames.has(row.gameId));
      }
      prior.push({yards,volume});
      if(prior.length>windowSize)prior.shift();
    }
  }
}

const estimates=[...groups.values()].map(({medianError,meanError,...group})=>({
  ...group,maeMedian5:medianError/group.n,maeMean5:meanError/group.n,deltaMedianMinusMean:(medianError-meanError)/group.n
})).sort((a,b)=>a.market.localeCompare(b.market)||String(a.season).localeCompare(String(b.season)));
console.log(JSON.stringify({method:{window:windowSize,prior:'same-season, earlier local date, recorded yards and opportunities',
  eligibility:'minimum median opportunities in the five prior observations',conditionedTarget:'recorded yards and opportunities with offensive appearance',
  thresholds:Object.fromEntries(Object.entries(markets).map(([key,value])=>[key,value.minimum]))},
  sources:{archive:{through:index.through,updatedAt:index.updatedAt,games:archiveGames.size,sha256:hash(indexBytes)},
    espn:{checkedAt:results.checkedAt,extraGames:verifiedGames.size,sha256:hash(resultsBytes)},
    calendar:{updatedAt:calendar.updatedAt,sha256:hash(calendarBytes)}},
  estimates},null,2));
