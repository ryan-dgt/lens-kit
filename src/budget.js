// Keeps the viewer's analytics inside what the database allows.
//
// Why: D1 cuts a database off ("D1 DB is overloaded. Too many resources consumed within a 10 second
// window") once queries have run for roughly 5 to 6 seconds inside any 10 seconds. In practice one
// slow query pushed the Insights tab over that line; every analytics request failed, and for a few
// minutes so did the writes that save visits (those were parked and replayed, nothing was lost).
//
//   metered(env)   a copy of env whose DB (a) takes turns: one analytics query at a time, and never
//                  more than BUDGET_MS of query time in any 10 seconds, so a heavy report waits
//                  instead of failing and always leaves room for visits to be saved; (b) splits big
//                  batches into small ones so the waiting can happen between them; (c) adds up what
//                  the request cost (cost.ms, cost.rows, cost.max, cost.waited).
//   cached(...)    keeps a heavy answer for two minutes, so clicking the same tab or date range again
//                  does not run the same queries again.
//
// Use metered() for READS only: it splits batches, so a batch is no longer one transaction.
// Everything here is per isolate. Cloudflare may run more than one, so BUDGET_MS is set well under the limit.

const WINDOW_MS = 10000;
const BUDGET_MS = 2500; // query time allowed in any 10 seconds (the database's own limit is about twice this)
const CHUNK = 3; // statements per round trip when a batch is split
const MAX_WAIT_MS = 120000; // a request never waits longer than this in total; after that it just runs
const LOCK_MS = 35000; // a query that never came back (D1's own limit is 30 seconds) stops holding the turn

const used = []; // [finished at, query ms] for this isolate
let lockUntil = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spent(now) {
  while (used.length && used[0][0] <= now - WINDOW_MS) used.shift();
  let t = 0;
  for (const u of used) t += u[1];
  return t;
}

export function metered(env) {
  const cost = { ms: 0, rows: 0, calls: 0, max: 0, waited: 0 };
  const db = env.DB;

  // One query at a time, and only when the last 10 seconds have room.
  // (Polling, not a shared promise: a Worker must not wait on a promise that belongs to another request.)
  async function go(fn) {
    const start = Date.now();
    let now = start;
    while ((now < lockUntil || spent(now) >= BUDGET_MS) && now - start + cost.waited < MAX_WAIT_MS) {
      await sleep(100);
      now = Date.now();
    }
    cost.waited += now - start;
    lockUntil = now + LOCK_MS;
    let out, ms = 0;
    try {
      out = await fn();
    } finally {
      const wall = Date.now() - now;
      let seen = false;
      for (const r of [].concat(out || [])) {
        if (r && r.meta) {
          seen = true;
          ms += r.meta.duration || 0;
          cost.rows += r.meta.rows_read || 0;
        }
      }
      if (!seen) ms = wall; // first() and failed calls carry no figures: use the clock
      ms = Math.round(ms);
      cost.ms += ms;
      cost.calls++;
      cost.max = Math.max(cost.max, ms);
      used.push([Date.now(), ms]);
      lockUntil = 0;
    }
    return out;
  }

  const wrap = (st) => ({
    _st: st,
    bind: (...a) => wrap(st.bind(...a)),
    all: () => go(() => st.all()),
    run: () => go(() => st.run()),
    raw: (...a) => go(() => st.raw(...a)),
    first: (...a) => go(() => st.first(...a)),
  });
  const DB = {
    prepare: (sql) => wrap(db.prepare(sql)),
    async batch(list) {
      const out = [];
      for (let k = 0; k < list.length; k += CHUNK) {
        const part = list.slice(k, k + CHUNK).map((s) => s._st || s);
        out.push(...(await go(() => db.batch(part))));
      }
      return out;
    },
  };
  // Everything else on env (file store, keys, settings) is reached through the original.
  const e = Object.create(env, { DB: { value: DB, enumerable: true } });
  return { env: e, cost };
}

// A heavy answer, kept for a short while. `key` is a full URL on our own host that only this
// Worker ever asks the cache for; a browser asking for it gets the Worker (and its sign-in check) instead.
export async function cached(key, ttl, ctx, fresh, make) {
  const store = typeof caches !== 'undefined' && caches.default;
  if (store && !fresh) {
    const hit = await store.match(key).catch(() => null);
    if (hit) return new Response(hit.body, { status: 200, headers: { 'content-type': hit.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-lens-cache': 'hit' } });
  }
  const res = await make();
  if (!store || res.status !== 200) return res;
  const body = await res.text();
  const type = res.headers.get('content-type') || 'application/json';
  const keep = store.put(key, new Response(body, { headers: { 'content-type': type, 'cache-control': 'max-age=' + ttl } })).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(keep);
  const h = new Headers(res.headers);
  h.set('x-lens-cache', 'miss');
  return new Response(body, { status: 200, headers: h });
}
