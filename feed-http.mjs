const sites = Object.freeze({
  tribuna: 'https://campo-nfl-tribuna.lissomegardenia2.chatgpt.site',
  'solo-nfl': 'https://niftl-solo-nfl.lissomegardenia2.chatgpt.site',
});
const AUDIENCE = 'niftl-feed-refresh';
const FEEDS = new Set(['cartelera', 'disponibilidad', 'reportes', 'resultados', 'noticias', 'profundidad']);
export const nflTeams='ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split(' ');
const REFRESH_MARGIN = 30_000;
export const MAX_BOARD_BATCH_BYTES = 500_000;
export const MAX_BOARD_BATCH_ITEMS = 4;

function siteOrigin(options) {
  const target = (options?.env ?? process.env).NIFTL_TARGET ?? 'tribuna';
  if (!Object.hasOwn(sites, target)) throw new Error('Destino de Niftl desconocido.');
  return sites[target];
}

function expiry(value) {
  if (typeof value !== 'string' || value.length > 16_000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return 0;
  try {
    const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
    return Number.isSafeInteger(claims.exp) ? claims.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function json(response, limit) {
  if (!response.body) throw new SyntaxError('La respuesta no contiene JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('La respuesta supera el tamaño admitido.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function get(transport, url, bearer, timeout, noCache = false) {
  const headers = {Accept: 'application/json', Authorization: 'Bearer ' + bearer};
  if (noCache) headers['Cache-Control'] = 'no-cache';
  return transport(url, {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(timeout),
  });
}

function createSiteRequest({env = process.env, transport = fetch, clock = Date.now} = {}) {
  let cached, pending;

  async function issue() {
    const {ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN} = env;
    let url;
    try {
      url = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
    } catch {
      throw new Error('Falta la configuración OIDC de GitHub Actions.');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash
        || !/^[!-~]{1,16000}$/.test(ACTIONS_ID_TOKEN_REQUEST_TOKEN || '')) {
      throw new Error('Configuración OIDC de GitHub Actions inválida.');
    }
    url.searchParams.set('audience', AUDIENCE);
    try {
      const response = await get(transport, url, ACTIONS_ID_TOKEN_REQUEST_TOKEN, 8_000);
      if (!response.ok) {
        await response.body?.cancel();
        throw Error();
      }
      const {value} = await json(response, 32_000);
      const expires = expiry(value);
      if (expires <= clock()) throw Error();
      cached = {value, expires};
      return value;
    } catch {
      throw new Error('GitHub no entregó una credencial OIDC válida.');
    }
  }

  function bearer(rejected) {
    if (cached && cached.value !== rejected && cached.expires > clock() + REFRESH_MARGIN) return cached.value;
    pending ??= issue().finally(() => { pending = null; });
    return pending;
  }

  return async function requestSite(url, {timeout, noCache, body, method = body === undefined ? 'GET' : 'POST'} = {}) {
    function send(credential) {
      if (method === 'GET') return get(transport, url, credential, timeout, noCache);
      const headers = {Accept:'application/json', Authorization:'Bearer ' + credential};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      return transport(url, {
        method, redirect:'error', signal:AbortSignal.timeout(timeout), body, headers,
      });
    }
    const credential = await bearer();
    const response = await send(credential);
    if (response.status !== 401 && response.status !== 403) return response;
    await response.body?.cancel();
    return send(await bearer(credential));
  };
}

export function createFeedReader(options) {
  const origin = siteOrigin(options);
  const requestSite = createSiteRequest(options);
  return async function readFeed(name, {timeout = 6_000, noCache = false, team} = {}) {
    if (!FEEDS.has(name)) throw new Error('Fuente de Niftl desconocida.');
    const url = new URL('/api/' + name, origin);
    if (name==='profundidad') {
      if (!nflTeams.includes(team)) throw new Error('Club de Niftl desconocido.');
      url.searchParams.set('team',team);
    }
    const response = await requestSite(url, {timeout, noCache});
    if (response.status !== 200) {
      await response.body?.cancel();
      return {status: response.status, body: null};
    }
    return {status: response.status, body: await json(response, 6_000_000)};
  };
}

export function createBoardWriter(options) {
  const requestSite = createSiteRequest(options);
  const url = new URL('/api/interno/lineas', siteOrigin(options));
  return async function writeBoards(boards, {timeout = 12_000} = {}) {
    if (!Array.isArray(boards) || !boards.length || boards.length > MAX_BOARD_BATCH_ITEMS) {
      throw new RangeError('El lote debe contener de uno a cuatro tableros.');
    }
    const body = JSON.stringify({boards});
    if (Buffer.byteLength(body) > MAX_BOARD_BATCH_BYTES) throw new RangeError('El lote supera 500 KB.');
    const response = await requestSite(url, {timeout, body});
    const hasReply = response.ok && response.headers.get('content-type')?.includes('application/json');
    let reply;
    if (hasReply) {
      try { reply = await json(response, 50_000); } catch { /* El estado HTTP sigue siendo comprobable. */ }
    } else {
      await response.body?.cancel();
    }
    const counts = Object.fromEntries(['accepted','stored','ignored','invalid','retry','queued','rejected'].flatMap(key =>
      Number.isSafeInteger(reply?.[key]) && reply[key] >= 0 ? [[key, reply[key]]] : []));
    return {status: response.status, ok: response.ok && Boolean(reply) && Object.keys(counts).length > 0, ...counts};
  };
}

export function createPicksReporter(options) {
  const origin = siteOrigin(options);
  if (origin !== sites['solo-nfl']) throw new Error('La revisión de picks requiere el destino solo NFL.');
  const requestSite = createSiteRequest(options);
  async function pickRequest(path, method, timeout) {
    const reply=await requestSite(new URL(path,origin),{method,timeout,noCache:true});
    const status=reply.status;
    if (status !== 200 || !/^application\/json(?:\s*;|\s*$)/i.test(reply.headers.get('Content-Type')||'')) {
      await reply.body?.cancel();
      return {status,body:null};
    }
    return {status,body:await json(reply,100_000)};
  }
  return {
    review:()=>pickRequest('/api/interno/revisar-picks','POST',90_000),
    status:()=>pickRequest('/api/interno/estado-picks','GET',12_000),
  };
}

export function createMinuteClient(options) {
  const origin=siteOrigin(options);
  if (origin!==sites['solo-nfl']) throw new Error('El pulso de un minuto requiere el destino solo NFL.');
  const requestSite=createSiteRequest(options);
  const url=new URL('/api/interno/minuto',origin);
  async function readMinute(method,timeout) {
    const reply=await requestSite(url,{method,timeout,noCache:true});
    const status=reply.status;
    if (![200,202].includes(status) || !/^application\/json(?:\s*;|\s*$)/i.test(reply.headers.get('Content-Type')||'')) {
      await reply.body?.cancel();
      return {status,body:null};
    }
    return {status,body:await json(reply,100_000)};
  }
  return {status:()=>readMinute('GET',8_000),refresh:()=>readMinute('POST',48_000)};
}
