// Snapshot of NIFTL Sites c5a9d3028686486066a5338ce3dd0b7982a983ef. See README.md in this directory.
import {kickoffMs,localDay} from './primitives.mjs';

const clubs={
  "ARI": "Arizona Cardinals",
  "ATL": "Atlanta Falcons",
  "BAL": "Baltimore Ravens",
  "BUF": "Buffalo Bills",
  "CAR": "Carolina Panthers",
  "CHI": "Chicago Bears",
  "CIN": "Cincinnati Bengals",
  "CLE": "Cleveland Browns",
  "DAL": "Dallas Cowboys",
  "DEN": "Denver Broncos",
  "DET": "Detroit Lions",
  "GB": "Green Bay Packers",
  "HOU": "Houston Texans",
  "IND": "Indianapolis Colts",
  "JAX": "Jacksonville Jaguars",
  "KC": "Kansas City Chiefs",
  "LV": "Las Vegas Raiders",
  "LAC": "Los Angeles Chargers",
  "LAR": "Los Angeles Rams",
  "MIA": "Miami Dolphins",
  "MIN": "Minnesota Vikings",
  "NE": "New England Patriots",
  "NO": "New Orleans Saints",
  "NYG": "New York Giants",
  "NYJ": "New York Jets",
  "PHI": "Philadelphia Eagles",
  "PIT": "Pittsburgh Steelers",
  "SF": "San Francisco 49ers",
  "SEA": "Seattle Seahawks",
  "TB": "Tampa Bay Buccaneers",
  "TEN": "Tennessee Titans",
  "WAS": "Washington Commanders"
};

const idPattern=/^[1-9]\d{5,11}$/u;
const slug=team=>clubs[team]?.toLowerCase().replaceAll(' ','-');
const hour=3600_000;

export function oddsLivePropUrl(game) {
  const home=slug(game?.home),away=slug(game?.away),date=localDay(game);
  return home&&away&&home!==away&&date?'https://www.oddslive.bet/nfl/'+home+'-vs-'+away+'-'+date:null;
}

export function espnPropUrl(game) {
  const id=String(game?.id??'');
  return idPattern.test(id)?'https://www.espn.com/nfl/odds/_/gameId/'+id:null;
}

export function pbaPropUrl(game) {
  const home=clubs[game?.home],away=clubs[game?.away],date=localDay(game);
  if(!home||!away||home===away||!date)return null;
  const query=new URLSearchParams({game:'nfl:'+away+'@'+home+'-'+date.replaceAll('-','')});
  return 'https://www.probettorsacademy.com/picks/nfl/player-props?'+query;
}

export function propSource(game,url) {
  if(typeof url!=='string')return null;
  if(url===oddsLivePropUrl(game))return 'OddsLive';
  if(url===espnPropUrl(game))return 'ESPN';
  if(url===pbaPropUrl(game))return 'PBA';
  return null;
}

export function freshPropTimestamp(game,timestamp,now) {
  const kickoff=kickoffMs(game),asOf=Date.parse(timestamp);
  const budget=kickoff-now<=2*hour?45*60_000:12*hour;
  return kickoff!==null&&kickoff>now&&Number.isFinite(asOf)&&asOf<=now&&now-asOf<=budget;
}
