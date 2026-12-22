import { localDay } from './brand.js';
// Security helpers for the Lens Worker: viewer login, rate limits, abuse ceiling, response headers.

const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => ('0' + b.toString(16)).slice(-2)).join('');
const SESSION_DAYS = 30;
const COOKIE = '__Host-lens';

// Compare two strings without leaking, through timing, how much of them matched.
export async function same(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

async function sign(env, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(env.VIEW_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode('lens-session|' + msg)));
}

// A viewer session: expiry time plus a signature only the Worker can make. The key itself never sits in the browser.
async function makeSession(env) {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  return exp + '.' + (await sign(env, exp));
}
async function validSession(env, token) {
  const [exp, sig] = String(token || '').split('.');
  if (!/^\d{13}$/.test(exp || '') || !/^[a-f0-9]{64}$/.test(sig || '') || +exp < Date.now()) return false;
  return same(sig, await sign(env, exp));
}
const cookieOf = (req) => {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  return m ? m[1] : '';
};
const setCookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

export const clientIp = (req) => req.headers.get('cf-connecting-ip') || 'unknown';

// true = over the limit. Missing binding (old local dev) = no limit.
export async function limited(binding, key) {
  if (!binding) return false;
  try {
    return !(await binding.limit({ key })).success;
  } catch {
    return false;
  }
}

// Viewer / API access: the key as a Bearer header (command line) or a valid session cookie (browser).
export async function authorised(req, env) {
  if (!env.VIEW_KEY || env.VIEW_KEY.length < 24) return false;
  const h = req.headers.get('authorization') || '';
  if (h.startsWith('Bearer ')) return same(h.slice(7), env.VIEW_KEY);
  return validSession(env, cookieOf(req));
}

const j = (o, status, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

// POST /api/login {key} -> session cookie. Same-origin only, rate limited per IP.
export async function login(req, env, u) {
  if (req.method !== 'POST') return j({ error: 'method' }, 405);
  const origin = req.headers.get('origin') || '';
  if (origin !== u.origin && !(env.LOCAL_DEV && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin))) return j({ error: 'forbidden' }, 403);
  if (await limited(env.RL_AUTH, 'login:' + clientIp(req))) return j({ error: 'Too many tries. Wait a minute.' }, 429);
  let key = '';
  try {
    key = String((await req.json()).key || '');
  } catch {}
  if (!env.VIEW_KEY || env.VIEW_KEY.length < 24 || key.length > 200 || !(await same(key, env.VIEW_KEY))) {
    return j({ error: 'Wrong key' }, 401);
  }
  return j({ ok: true }, 200, { 'set-cookie': setCookie(await makeSession(env), SESSION_DAYS * 86400) });
}
export const logout = () => j({ ok: true }, 200, { 'set-cookie': setCookie('x', 0) });

// The abuse ceiling. A cron totals today's stored video and page views every 10 minutes and
// writes a switch; ingest reads the switch at most once a minute per Worker instance.
let gate = { at: 0, mode: 'ok' };
export async function ingestMode(env) {
  if (Date.now() - gate.at < 60000) return gate.mode;
  gate.at = Date.now();
  try {
    const r = await env.DB.prepare(`SELECT v FROM state WHERE k = 'ingest'`).first();
    const [day, mode] = String((r && r.v) || '').split('|');
    gate.mode = day === localDay(Date.now()) && (mode === 'novideo' || mode === 'stop') ? mode : 'ok';
  } catch {
    gate.mode = 'ok';
  }
  return gate.mode;
}
export async function checkCeiling(env) {
  const day = localDay(Date.now());
  const t = await env.DB.prepare(`SELECT COALESCE(SUM(bytes), 0) b, COUNT(*) n FROM pv WHERE day = ?1`).bind(day).first();
  const maxB = (parseInt(env.MAX_DAILY_MB, 10) || 12000) * 1e6, maxN = parseInt(env.MAX_DAILY_VIEWS, 10) || 120000;
  const mode = t.n > maxN ? 'stop' : t.b > maxB ? 'novideo' : 'ok';
  await env.DB.prepare(`INSERT INTO state (k, v, ts) VALUES ('ingest', ?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts`)
    .bind(day + '|' + mode, Date.now()).run();
  if (mode !== 'ok') console.error('LENS CEILING HIT', mode, 'views', t.n, 'bytes', t.b);
  return mode;
}

// Headers for every response. The viewer gets a strict content security policy: only our own
// scripts run, and it can only talk to this Worker. Replayed pages may load pictures, styles and
// fonts over HTTPS (that is how a recording shows the store), but no script from them can run.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https:",
  'img-src https: data: blob:',
  'font-src https: data:',
  'media-src https: data: blob:',
  "connect-src 'self'",
  "frame-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

export function harden(res, u) {
  const h = new Headers(res.headers);
  h.set('strict-transport-security', 'max-age=31536000');
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'no-referrer');
  h.set('x-robots-tag', 'noindex, nofollow');
  const tag = u.pathname === '/t.js' || u.pathname === '/rr.js';
  if (tag) {
    // The store loads these two files, so other sites must be allowed to fetch them.
    h.set('cross-origin-resource-policy', 'cross-origin');
  } else if (u.pathname !== '/c' && u.pathname !== '/k') {
    h.set('content-security-policy', CSP);
    h.set('x-frame-options', 'DENY');
    h.set('cross-origin-opener-policy', 'same-origin');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (!h.has('cache-control')) h.set('cache-control', 'no-store');
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
