// Lens Worker.
//   POST /c            recorder posts here (header line + recording events)
//   GET  /api/*        the viewer's data (needs the viewer key, or a session from POST /api/login)
//   everything else    static files in public/ (recorder + viewer)

import { apiReport, apiTranscript, SEGMENTS } from './report.js';
import { apiWho, apiBuyers, syncOrders, resolveKx, classifyCustomers, linkOrder, markSubscriptions } from './identity.js';
import { checkoutStep, syncAds, insights } from './context.js';
import { authorised, login, logout, limited, clientIp, ingestMode, checkCeiling, harden } from './security.js';
import { writeRows, putTwice, replayParked, watch, slack } from './safety.js';
import { apiBuyer, apiBuyerPatterns } from './buyers.js';
import { apiPredict } from './predict.js';
import { signInPage } from './signin.js';
import { handleMcp } from './mcp.js';
import { metered, cached } from './budget.js';
import { apiTrouble } from './safety.js';
import { BRAND, PRIVATE, localDay, allowedHosts } from './brand.js';

const ID = /^[a-f0-9]{24}$/;
const MAX_BODY = 3e6; // one request; a full page snapshot is normally 50 to 300 KB gzipped
const MAX_SEQ = 600; // chunks per page view
const KINDS = ['atc', 'co', 'size', 'sub', 'qty', 'rm', 'faq', 'gal', 'vid', 'rev']; // labelled controls
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// The only files anyone may fetch without signing in: the two the store loads, and the sign-in page's own script.
const PUBLIC_FILES = ['/t.js', '/rr.js', '/signin.js'];

const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
// Text from browsers is untrusted: drop control characters, cap the length, and never keep
// anything that looks like an email address or a long number.
const str = (x, n) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n) : '');
const scrub = (x, n) => str(x, n).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]').replace(/\d[\d\s().-]{6,}\d/g, '[number]');
const int = (x, lo, hi) => (Number.isFinite(+x) ? Math.max(lo, Math.min(hi, Math.round(+x))) : lo);

function originHost(req) {
  try {
    return new URL(req.headers.get('origin')).hostname;
  } catch {
    return '';
  }
}
function allowed(req, env) {
  const h = originHost(req);
  return !!h && allowedHosts(env).has(h.toLowerCase());
}
const cors = (req) => ({ 'access-control-allow-origin': req.headers.get('origin') || '*', vary: 'origin' });

function device(ua, w) {
  // Touch devices are sorted by screen width: in-app browsers on Android phones often leave "Mobile" out.
  if (/Android|iPhone|iPod|iPad|Mobi|Tablet/.test(ua)) return w >= 600 ? 'Tablet' : 'Mobile';
  return w && w < 600 ? 'Mobile' : 'Desktop';
}
function browser(ua) {
  if (/FBAN|FBAV|FB_IAB/.test(ua)) return 'Facebook app';
  if (/Instagram/.test(ua)) return 'Instagram app';
  if (/TikTok|musical_ly|Bytedance/i.test(ua)) return 'TikTok app';
  if (/GSA\//.test(ua)) return 'Google app';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/SamsungBrowser/.test(ua)) return 'Samsung';
  if (/CriOS|Chrome\//.test(ua)) return 'Chrome';
  if (/FxiOS|Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}
function os(ua) {
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Windows/.test(ua)) return 'Windows';
  return 'Other';
}
const cleanPath = (p) => {
  p = (str(p, 300) || '/').split(/[?#]/)[0];
  if (p[0] !== '/') p = '/' + p;
  // Private areas keep only their first part, whatever the tag sent (addresses there can hold tokens).
  if (PRIVATE.test(p)) return '/' + p.split('/')[1].toLowerCase() + '/*';
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
};

// ---------- ingest ----------

async function collect(req, env, ctx) {
  if (!allowed(req, env)) return new Response('forbidden', { status: 403 });
  const bad = (m) => new Response(m, { status: 400, headers: cors(req) });
  if (await limited(env.RL_INGEST, 'c:' + clientIp(req))) return new Response('slow down', { status: 429, headers: cors(req) });
  const mode = await ingestMode(env);
  if (mode === 'stop') return new Response(null, { status: 204, headers: cors(req) }); // daily ceiling hit: drop quietly
  if ((+req.headers.get('content-length') || 0) > MAX_BODY) return new Response('too big', { status: 413, headers: cors(req) });
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length > MAX_BODY) return new Response('too big', { status: 413, headers: cors(req) });

  const nl = bytes.indexOf(10);
  if (nl < 2 || nl > 60000) return bad('no header');
  let e;
  try {
    e = JSON.parse(new TextDecoder().decode(bytes.subarray(0, nl)));
  } catch {
    return bad('bad header');
  }
  const m = e.m || {}, st = e.st || {};
  if (!ID.test(e.pv) || !ID.test(e.sid) || !ID.test(m.vid || '') || !Number.isInteger(e.seq) || e.seq < 0 || e.seq > MAX_SEQ) {
    return bad('bad ids');
  }

  const now = Date.now();
  const dur = int(e.dur, 0, 4 * 3600e3);
  const ts = now - dur;
  const day = localDay(ts);
  const ua = str(m.ua, 400);
  const w = int(m.w, 0, 10000);
  const dev = device(ua, w);
  const host = str(m.host, 100).replace(/^www\./, '');
  const path = cleanPath(m.path);
  const body = bytes.subarray(nl + 1);
  const privatePage = path.endsWith('/*');
  // No video for private pages or once the daily ceiling says so, whatever the tag sent.
  const hasEvents = body.length > 2 && !privatePage && mode !== 'novideo'; // more than "[]"
  const work = [];

  if (hasEvents) {
    const key = `e/${e.pv}/${String(e.seq).padStart(5, '0')}${e.z ? '.gz' : '.json'}`;
    work.push(putTwice(env, key, body).catch((err) => console.error('recording upload failed', key, String(err))));
  }

  // [sql, binds] pairs: a write that fails is retried, then parked and replayed by the cron (safety.js).
  const rows = [
    [
      `INSERT INTO pv (id,sid,vid,n,ts,t0,day,host,path,ref,src,med,camp,content,term,dev,w,h,browser,os,country,ver,
                       dur,active,max_y,doc_h,clicks,rage,dead,errs,err,atc,chunks,bytes,d0,d1,d2,d3,d4,d5,d6,d7,d8,d9,cid,kl,snap,att,cot,ir,ttfb,fcp,lcp,dcl,loadt,fid,
                       tv,zph,zbb,zdt,zhd,bk,vsec,rv,tb,away,cart0)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,
               ?35,?36,?37,?38,?39,?40,?41,?42,?43,?44,?45,?46,?47,?48,?49,?50,?51,?52,?53,?54,?55,?56,
               ?57,?58,?59,?60,?61,?62,?63,?64,?65,?66,?67)
       ON CONFLICT(id) DO UPDATE SET
         dur=max(dur,excluded.dur), active=max(active,excluded.active), max_y=max(max_y,excluded.max_y),
         h=max(h,excluded.h),
         doc_h=CASE WHEN excluded.doc_h>0 THEN excluded.doc_h ELSE doc_h END,
         clicks=max(clicks,excluded.clicks), rage=max(rage,excluded.rage), dead=max(dead,excluded.dead),
         errs=max(errs,excluded.errs), err=CASE WHEN err='' THEN excluded.err ELSE err END,
         atc=max(atc,excluded.atc), chunks=chunks+excluded.chunks, bytes=bytes+excluded.bytes,
         d0=max(d0,excluded.d0), d1=max(d1,excluded.d1), d2=max(d2,excluded.d2), d3=max(d3,excluded.d3), d4=max(d4,excluded.d4),
         d5=max(d5,excluded.d5), d6=max(d6,excluded.d6), d7=max(d7,excluded.d7), d8=max(d8,excluded.d8), d9=max(d9,excluded.d9),
         cid=CASE WHEN excluded.cid != '' THEN excluded.cid ELSE cid END, kl=max(kl,excluded.kl), snap=max(snap,excluded.snap),
         att=max(att,excluded.att), cot=max(cot,excluded.cot),
         ttfb=max(ttfb,excluded.ttfb), fcp=max(fcp,excluded.fcp), lcp=max(lcp,excluded.lcp), dcl=max(dcl,excluded.dcl), loadt=max(loadt,excluded.loadt), fid=max(fid,excluded.fid),
         tv=max(tv,excluded.tv), zph=max(zph,excluded.zph), zbb=max(zbb,excluded.zbb), zdt=max(zdt,excluded.zdt), zhd=max(zhd,excluded.zhd), bk=max(bk,excluded.bk),
         vsec=max(vsec,excluded.vsec), rv=max(rv,excluded.rv), tb=max(tb,excluded.tb), away=max(away,excluded.away), cart0=COALESCE(cart0,excluded.cart0)`,
      [
      e.pv, e.sid, m.vid, int(m.n, 1, 500), ts, int(e.t0, 0, 9e15), day, host, path, str(m.ref, 100),
      str(m.src, 60), str(m.med, 60), str(m.camp, 120), str(m.content, 120), str(m.term, 120),
      dev, w, int(m.h, 0, 10000), browser(ua), os(ua), str(req.cf && req.cf.country, 2), str(m.ver, 30),
      dur, int(st.active, 0, 14400), int(st.maxY, 0, 500000), int(st.docH, 0, 500000),
      int(st.clicks, 0, 5000), int(st.rage, 0, 5000), int(st.dead, 0, 5000),
      int(st.errs, 0, 5000), scrub(st.err, 200), st.atc ? 1 : 0, hasEvents ? 1 : 0, hasEvents ? body.length : 0,
      ...Array.from({ length: 10 }, (_, i) => int(Array.isArray(st.dw) ? st.dw[i] : 0, 0, 14400)),
      /^\d{1,20}$/.test(String(m.cid || '')) ? String(m.cid) : '', st.kl ? 1 : 0, hasEvents && e.sn ? 1 : 0, st.att ? 1 : 0, st.cot ? 1 : 0, m.ir ? 1 : 0,
      ...['ttfb', 'fcp', 'lcp', 'dcl', 'load', 'fid'].map((k) => int(e.pf && e.pf[k], 0, 600000)),
      // Signals for predicting a purchase (tag envelope v2). Private pages never report page areas.
      int(e.v, 1, 99), ...[0, 1, 2, 3].map((i) => (privatePage ? 0 : int(Array.isArray(st.z) ? st.z[i] : 0, 0, 14400))),
      int(st.bk, 0, 500), int(st.vs, 0, 14400), int(st.rv, 0, 5000), int(st.tb, 0, 5000), int(st.aw, 0, 86400),
      Number.isInteger(m.ci) && m.ci >= 0 ? Math.min(m.ci, 99) : null,
      ],
    ],
  ];
  // Section layout of the page, sent once per page view; the newest one wins.
  if (!privatePage && e.lay && Array.isArray(e.lay.s) && e.lay.s.length) {
    const secs = e.lay.s.slice(0, 40).map((x) => [scrub(x[0], 70), int(x[1], 0, 500000), int(x[2], 0, 500000), str(x[3], 90)]);
    rows.push([
      `INSERT INTO layout (host,path,dev,w,doc_h,secs,ts) VALUES (?1,?2,?3,?4,?5,?6,?7)
       ON CONFLICT(host,path,dev) DO UPDATE SET w=excluded.w, doc_h=excluded.doc_h, secs=excluded.secs, ts=excluded.ts`,
      [host, path, dev, w, int(e.lay.h, 0, 500000), JSON.stringify(secs), now],
    ]);
  }
  for (const c of Array.isArray(e.c) ? e.c.slice(0, 40) : []) {
    // OR IGNORE + the click_once index: the same tap sent twice (a retried upload or write) is stored once.
    rows.push([
      `INSERT OR IGNORE INTO click (pv,day,host,path,dev,t,sel,tag,txt,rx,ry,px,py,dw,dh,ia,dead,rage,kind)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)`,
      [
        e.pv, day, host, path, dev, int(c.t, 0, 4 * 3600e3), str(c.s, 600), str(c.g, 20).replace(/[^a-z0-9-]/gi, ''), privatePage ? '' : scrub(c.x, 80),
        Math.max(0, Math.min(1, +c.rx || 0)), Math.max(0, Math.min(1, +c.ry || 0)),
        int(c.px, 0, 100000), int(c.py, 0, 500000), int(c.dw, 0, 100000), int(c.dh, 0, 500000),
        c.ia ? 1 : 0, c.d ? 1 : 0, c.r ? 1 : 0, KINDS.includes(c.k) ? c.k : '',
      ],
    ]);
  }
  work.push(writeRows(env, rows, e.pv + '-' + e.seq));
  if (typeof e.kx === 'string' && e.kx) work.push(resolveKx(env, e.sid, e.kx).catch(() => {}));
  ctx.waitUntil(Promise.all(work).catch((err) => console.error('collect failed', e.pv, e.seq, String(err))));
  return new Response(null, { status: 204, headers: cors(req) });
}

// ---------- viewer API ----------

function range(u) {
  // One user's whole history: every date.
  if (ID.test(u.searchParams.get('vid') || '')) return ['2000-01-01', '2999-12-31'];
  const today = localDay(Date.now());
  const from = DAY.test(u.searchParams.get('from') || '') ? u.searchParams.get('from') : today;
  const to = DAY.test(u.searchParams.get('to') || '') ? u.searchParams.get('to') : today;
  return [from, to];
}

// Shared page filter: day range plus optional host / path / device.
function pageWhere(u, exactPath) {
  const [from, to] = range(u);
  const args = [from, to];
  const where = ['day BETWEEN ?1 AND ?2'];
  const add = (sql, v) => {
    args.push(v);
    where.push(sql.replace('?', '?' + args.length));
  };
  const p = u.searchParams;
  if (p.get('host')) add('host = ?', p.get('host'));
  if (p.get('path')) exactPath ? add('path = ?', p.get('path')) : add('path LIKE ?', '%' + p.get('path') + '%');
  if (p.get('dev')) add('dev = ?', p.get('dev'));
  if (ID.test(p.get('vid') || '')) add('vid = ?', p.get('vid'));
  // Visits that started on one of these Meta ads (one id, or a comma-separated list for an ad set or campaign).
  const adIds = (p.get('ad') || '').split(',').filter((x) => /^\d{5,25}$/.test(x)).slice(0, 500);
  if (adIds.length) add('sid IN (SELECT sid FROM pv WHERE n = 1 AND content IN (SELECT value FROM json_each(?)))', JSON.stringify(adIds));
  // Customer type: a column on page views; taps are filtered through their page view.
  const seg = SEGMENTS[p.get('seg')];
  const segPv = seg ? ` AND ${seg.sql}` : '';
  const segClick = seg ? ` AND pv IN (SELECT id FROM pv WHERE day BETWEEN ?1 AND ?2 AND ${seg.sql})` : '';
  return { get where() { return where.join(' AND ') + segPv; }, get whereClick() { return where.join(' AND ') + segClick; }, args, add };
}

async function apiSessions(u, env) {
  const f = pageWhere(u, false);
  if (u.searchParams.get('src')) f.add('src = ?', u.searchParams.get('src'));
  const having = {
    video: 'SUM(snap) > 0', // a recording that can actually be played
    rage: 'SUM(rage) > 0',
    dead: 'SUM(dead) > 0',
    err: 'SUM(errs) > 0',
    atc: 'MAX(atc) > 0',
    engaged: 'SUM(active) >= 30',
    multi: 'COUNT(*) > 1',
    tapatc: 'MAX(att) > 0',
    costart: "sid IN (SELECT sid FROM co WHERE step = 'started')",
    coabandon: "sid IN (SELECT sid FROM co WHERE step = 'started') AND sid NOT IN (SELECT sid FROM co WHERE step = 'completed') AND sid NOT IN (SELECT sid FROM ident WHERE kind = 'order')",
    tapco: 'MAX(cot) > 0',
    known: "MAX(cid) != '' OR sid IN (SELECT sid FROM ident)",
    ordered: "sid IN (SELECT sid FROM ident WHERE kind = 'order')",
    // Visits with a tap of one kind at the buy box (the "Watch" links in Insights > Hesitation).
    ...Object.fromEntries(['size', 'sub', 'qty', 'rm', 'faq', 'gal', 'vid', 'rev'].map((k) => ['k_' + k, `MAX(id IN (SELECT pv FROM click WHERE kind = '${k}')) > 0`])),
  }[u.searchParams.get('flag')];
  // Find a visit by order number (#82881 or 82881).
  const order = (u.searchParams.get('order') || '').replace(/[^0-9]/g, '');
  if (order) f.add("sid IN (SELECT sid FROM ident WHERE kind = 'order' AND label LIKE ?)", '%' + order + '%');
  const rows = await env.DB.prepare(
    `SELECT sid, MIN(ts) ts, COUNT(*) pages, SUM(dur) dur, SUM(active) active, SUM(clicks) clicks,
            SUM(rage) rage, SUM(dead) dead, SUM(errs) errs, MAX(atc) atc, MAX(att) att, MAX(cot) cot, SUM(chunks) chunks, SUM(snap) snap,
            MAX(dev) dev, MAX(browser) browser, MAX(os) os, MAX(country) country, MAX(src) src, MAX(camp) camp,
            MAX(cid) != '' customer, MAX(ctype) ctype, MAX(vid) vid, MAX(CASE WHEN n = 1 AND src = '' THEN ir ELSE 0 END) split
     FROM pv WHERE sid IN (SELECT DISTINCT sid FROM pv WHERE ${f.where})
     GROUP BY sid ${having ? 'HAVING ' + having : ''} ORDER BY ts DESC LIMIT 200`
  ).bind(...f.args).all();
  const sessions = rows.results;
  if (!sessions.length) return json({ sessions: [] });
  const pvs = await env.DB.prepare(
    `SELECT id, sid, n, ts, host, path, dur, active, max_y, doc_h, clicks, rage, dead, errs, atc, chunks, snap
     FROM pv WHERE sid IN (SELECT value FROM json_each(?1)) ORDER BY ts`
  ).bind(JSON.stringify(sessions.map((s) => s.sid))).all();
  const ids = await env.DB.prepare(
    `SELECT sid, kind, label, amount, currency FROM ident WHERE sid IN (SELECT value FROM json_each(?1)) ORDER BY ts`
  ).bind(JSON.stringify(sessions.map((s) => s.sid))).all();
  // How much each of these users has done in total (all dates).
  const tot = await env.DB.prepare(
    `SELECT vid, COUNT(DISTINCT sid) visits, COUNT(*) pages, MIN(ts) first_seen FROM pv WHERE vid IN (SELECT value FROM json_each(?1)) GROUP BY vid`
  ).bind(JSON.stringify([...new Set(sessions.map((s) => s.vid))])).all();
  const userOf = Object.fromEntries(tot.results.map((t) => [t.vid, t]));
  const by = {}, byOrder = {}, onList = {};
  for (const p of pvs.results) (by[p.sid] = by[p.sid] || []).push(p);
  for (const o of ids.results) {
    if (o.kind === 'klaviyo') onList[o.sid] = 1;
    else (byOrder[o.sid] = byOrder[o.sid] || []).push({ name: o.label, total: o.amount, currency: o.currency });
  }
  // How far each visit got inside checkout (from the Shopify checkout pixel).
  const cos = await env.DB.prepare(`SELECT sid, step FROM co WHERE sid IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(sessions.map((s) => s.sid))).all();
  const ORDER = ['started', 'contact', 'address', 'shipping', 'payment', 'completed'], far = {};
  for (const c of cos.results) if (ORDER.indexOf(c.step) > ORDER.indexOf(far[c.sid] || '')) far[c.sid] = c.step;
  for (const s of sessions) { s.checkout = far[s.sid] || ''; s.pvs = by[s.sid] || []; s.orders = byOrder[s.sid] || []; s.klaviyo = onList[s.sid] ? 1 : 0; s.user = userOf[s.vid] || { visits: 1, pages: s.pages }; }
  return json({ sessions });
}
async function apiSession(u, env) {
  // One visit (sid), or everything one user has ever done (vid): every page view in order, with its taps.
  const sid = u.searchParams.get('sid') || '', vid = u.searchParams.get('vid') || '';
  const byUser = ID.test(vid);
  if (!byUser && !ID.test(sid)) return json({ error: 'bad sid' }, 400);
  const col = byUser ? 'vid' : 'sid', key = byUser ? vid : sid;
  const pvs = await env.DB.prepare(`SELECT * FROM pv WHERE ${col} = ?1 ORDER BY ts LIMIT 400`).bind(key).all();
  const clicks = await env.DB.prepare(
    `SELECT pv, t, tag, txt, sel, ia, dead, rage, kind FROM click WHERE pv IN (SELECT id FROM pv WHERE ${col} = ?1) ORDER BY pv, t LIMIT 5000`
  ).bind(key).all();
  return json({ pvs: pvs.results, clicks: clicks.results });
}

// All recording events for one page view, stitched into a single JSON array.
async function apiEvents(u, env) {
  const pv = u.searchParams.get('pv') || '';
  if (!ID.test(pv)) return json({ error: 'bad pv' }, 400);
  const max = int(u.searchParams.get('max') || 3000, 1, 3000);
  const listed = await env.REC.list({ prefix: `e/${pv}/`, limit: 1000 });
  const keys = listed.objects.map((o) => o.key).sort().slice(0, max);
  const parts = await Promise.all(
    keys.map(async (k) => {
      const obj = await env.REC.get(k);
      if (!obj) return '';
      const stream = k.endsWith('.gz') ? obj.body.pipeThrough(new DecompressionStream('gzip')) : obj.body;
      const t = (await new Response(stream).text()).trim();
      return t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : '';
    })
  );
  return new Response('[' + parts.filter(Boolean).join(',') + ']', {
    headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=300' },
  });
}

async function apiPages(u, env) {
  const f = pageWhere(u, false);
  const rows = await env.DB.prepare(
    `SELECT host, path, dev, COUNT(*) views, COUNT(DISTINCT sid) sessions,
            ROUND(AVG(CASE WHEN doc_h > 0 THEN MIN(1.0, max_y * 1.0 / doc_h) END) * 100, 1) scroll,
            ROUND(AVG(active), 1) active, SUM(clicks) clicks,
            SUM(rage > 0) rage, SUM(dead > 0) dead, SUM(errs > 0) errs, SUM(atc) atc, SUM(att) att, SUM(cot) cot, SUM(chunks > 0) recorded
     FROM pv WHERE ${f.where} GROUP BY host, path, dev ORDER BY views DESC LIMIT 400`
  ).bind(...f.args).all();
  return json({ pages: rows.results });
}

async function apiHeat(u, env) {
  if (!u.searchParams.get('path') || !u.searchParams.get('dev')) return json({ error: 'path and dev needed' }, 400);
  const f = pageWhere(u, true);
  const q = (sql) => env.DB.prepare(sql.replace('$W', sql.includes('FROM click') ? f.whereClick : f.where)).bind(...f.args).all();
  const [clicks, top, scroll, snaps, tot] = await Promise.all([
    q(`SELECT sel, rx, ry, px, py, dw, dh, dead, rage, ia FROM click WHERE $W ORDER BY id DESC LIMIT 30000`),
    q(`SELECT sel, MAX(tag) tag, MAX(txt) txt, COUNT(*) n, COUNT(DISTINCT pv) pvs, SUM(dead) dead, SUM(rage) rage, MAX(ia) ia, MAX(kind) kind
       FROM click WHERE $W GROUP BY sel ORDER BY n DESC LIMIT 80`),
    q(`SELECT max_y, doc_h, h FROM pv WHERE $W AND doc_h > 0 ORDER BY ts DESC LIMIT 20000`),
    q(`SELECT id, w, h, doc_h, ts, ver FROM pv WHERE $W AND snap > 0 ORDER BY ts DESC LIMIT 40`),
    q(`SELECT COUNT(*) views, COUNT(DISTINCT sid) sessions, SUM(dead > 0) dead, SUM(rage > 0) rage FROM pv WHERE $W`),
  ]);
  let snapshots = snaps.results, borrowed = '';
  if (!snapshots.length) {
    const any = await env.DB.prepare(
      `SELECT id, w, h, doc_h, ts, ver, dev FROM pv WHERE path = ?1 AND host = COALESCE(NULLIF(?2, ''), host) AND snap > 0
       ORDER BY (dev = ?3) DESC, ts DESC LIMIT 10`
    ).bind(u.searchParams.get('path'), u.searchParams.get('host') || '', u.searchParams.get('dev')).all();
    snapshots = any.results;
    if (snapshots.length) borrowed = snapshots[0].dev === u.searchParams.get('dev') ? 'an earlier date' : 'a ' + snapshots[0].dev.toLowerCase() + ' visit';
  }
  return json({
    borrowed,
    totals: tot.results[0],
    clicks: clicks.results.map((c) => [c.sel, c.rx, c.ry, c.px, c.py, c.dw, c.dh, c.dead, c.rage, c.ia]),
    top: top.results,
    scroll: scroll.results.map((s) => [s.max_y, s.doc_h, s.h]),
    snapshots,
  });
}

// Reads that go through the query budget (src/budget.js): they take turns and are timed. The sync
// endpoints write, so they keep the plain database.
const READS = ['/api/sessions', '/api/session', '/api/events', '/api/pages', '/api/heat', '/api/report', '/api/transcript', '/api/who', '/api/buyers', '/api/predict', '/api/buyer', '/api/buyer-patterns', '/api/insights'];
// The heavy ones are also kept for two minutes (add &fresh=1 to skip the kept copy). Nothing with a name or an email in it is ever kept.
const KEPT = ['/api/insights', '/api/predict', '/api/buyer-patterns', '/api/report'];
const KEEP_SECONDS = 120;

async function api(req, env, u, ctx, cost) {
  if (u.pathname === '/api/login') return login(req, env, u);
  if (u.pathname === '/api/logout') return logout();
  if (req.method !== 'GET') return json({ error: 'method' }, 405);
  if (!(await authorised(req, env))) {
    // Count failures per IP so the key cannot be guessed at speed.
    if (await limited(env.RL_AUTH, 'api:' + clientIp(req))) return json({ error: 'too many tries' }, 429);
    return json({ error: 'unauthorised' }, 401);
  }
  if (READS.includes(u.pathname)) {
    const m = metered(env);
    env = m.env;
    Object.assign(cost, { of: m.cost });
  }
  if (KEPT.includes(u.pathname)) {
    const q = new URLSearchParams(u.search);
    const fresh = q.get('fresh') === '1';
    q.delete('fresh');
    q.sort();
    return cached(`${u.origin}/__kept/v1${u.pathname}?${q}`, KEEP_SECONDS, ctx, fresh, () => answer(env, u));
  }
  return answer(env, u);
}

async function answer(env, u) {
  switch (u.pathname) {
    case '/api/me': return json({ ok: true });
    case '/api/sessions': return apiSessions(u, env);
    case '/api/session': return apiSession(u, env);
    case '/api/events': return apiEvents(u, env);
    case '/api/pages': return apiPages(u, env);
    case '/api/heat': return apiHeat(u, env);
    case '/api/report': return apiReport(u, env);
    case '/api/transcript': return apiTranscript(u, env);
    case '/api/who': return apiWho(u, env);
    case '/api/buyers': { const [from, to] = range(u); return apiBuyers(u, env, from, to); }
    case '/api/predict': { const [from, to] = range(u); return apiPredict(u, env, from, to); } // did it against did not, prospects only
    case '/api/buyer': return apiBuyer(u, env); // one buyer: what they looked at before the order
    case '/api/buyer-patterns': { const [from, to] = range(u); return apiBuyerPatterns(u, env, from, to); } // new against existing customers
    case '/api/insights': { const [from, to] = range(u); return json(await insights(env, { from, to, dev: u.searchParams.get('dev') || '' })); }
    case '/api/sync-ads': return json(await syncAds(env, true));
    case '/api/alert-test': return json({ sent: await slack(env, ':white_check_mark: *' + BRAND.name + ' Lens:* test alert. This is where Lens will post if visits stop saving. Nothing is wrong.') });
    case '/api/health': return json(await health(env));
    case '/api/sync-orders': return json({ linked: await syncOrders(env), customers: await classifyCustomers(env), subscriptions_marked: await markSubscriptions(env) }); // the cron does this every 10 minutes; this runs it now
    default: return json({ error: 'not found' }, 404);
  }
}

// What a request cost the database. Logged when it is worth knowing; Slack hears once a day when one
// query on its own is big enough to be a risk (the budget can make queries wait, not make one smaller).
const HEAVY_QUERY_MS = 2000, SLOW_WAIT_MS = 45000;
function weigh(env, ctx, what, c) {
  if (c.ms >= 500 || c.waited >= 1000) console.log('api cost', what, JSON.stringify(c));
  if (c.max >= HEAVY_QUERY_MS) ctx.waitUntil(apiTrouble(env, 'heavy', what, `one query took ${(c.max / 1000).toFixed(1)} seconds of database time (the whole request ${(c.ms / 1000).toFixed(1)} seconds)`));
  else if (c.waited >= SLOW_WAIT_MS) ctx.waitUntil(apiTrouble(env, 'heavy', what, `it needed ${(c.ms / 1000).toFixed(1)} seconds of database time and had to wait ${Math.round(c.waited / 1000)} seconds for its turn`));
}

async function route(req, env, ctx, u) {
  if (u.pathname === '/c') {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors(req), 'access-control-allow-methods': 'POST', 'access-control-max-age': '86400' } });
    }
    if (req.method !== 'POST') return new Response('method', { status: 405 });
    return collect(req, env, ctx);
  }
  if (u.pathname === '/k') {
    // Checkout steps from the Shopify customer-events pixel.
    if (req.method !== 'POST') return new Response('method', { status: 405 });
    if (await limited(env.RL_INGEST, 'k:' + clientIp(req))) return new Response('slow down', { status: 429 });
    return checkoutStep(req, env, ctx, linkOrder);
  }
  // MCP: lets an AI assistant read Lens (read-only, its own key, ids only). See src/mcp.js.
  if (u.pathname === '/mcp') {
    const m = metered(env); // the assistant's tools only read
    try {
      return await handleMcp(req, m.env, { apiSessions, apiPages });
    } catch (err) {
      console.error('mcp failed', String(err));
      ctx.waitUntil(apiTrouble(env, 'fail', 'an AI assistant tool (MCP)', String(err)));
      return json({ error: 'server error' }, 500);
    } finally {
      weigh(env, ctx, 'an AI assistant tool (MCP)', m.cost);
    }
  }
  if (u.pathname.startsWith('/api/')) {
    const cost = {};
    try {
      const res = await api(req, env, u, ctx, cost);
      if (cost.of) res.headers.set('x-lens-db', `ms=${cost.of.ms};rows=${cost.of.rows};calls=${cost.of.calls};max=${cost.of.max};waited=${cost.of.waited}`);
      return res;
    } catch (err) {
      console.error('api failed', u.pathname, String(err));
      ctx.waitUntil(apiTrouble(env, 'fail', u.pathname + u.search, String(err)));
      return json({ error: 'server error' }, 500); // details stay in the Worker log
    } finally {
      if (cost.of) weigh(env, ctx, u.pathname + u.search, cost.of);
    }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
  if (PUBLIC_FILES.includes(u.pathname)) return env.ASSETS.fetch(req);
  // Everything else (the viewer's page, its script, the player) is for signed-in browsers only.
  // A signed-out visitor gets a bare sign-in page at the front door and "not found" anywhere else.
  if (!(await authorised(req, env))) {
    if (req.headers.has('authorization') && (await limited(env.RL_AUTH, 'file:' + clientIp(req)))) return new Response('slow down', { status: 429 });
    return u.pathname === '/' ? signInPage(req.method === 'HEAD') : new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  // The viewer's copy of the brand settings (name, time zone, money, switches). Signed-in only, like the viewer.
  if (u.pathname === '/brand.js') {
    const v = { name: BRAND.name, main_host: BRAND.main_host, stores: BRAND.stores, time_zone: BRAND.time_zone, locale: BRAND.locale, currency: BRAND.currency, symbol: BRAND.symbol, reveal: BRAND.reveal, integrations: BRAND.integrations };
    return new Response('window.LENS_BRAND = ' + JSON.stringify(v) + ';\n', { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, no-cache' } });
  }
  const res = await env.ASSETS.fetch(req);
  const h = new Headers(res.headers);
  h.set('cache-control', 'private, no-cache'); // kept only in this browser, and re-checked with the Worker (so with the sign-in) every time
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// The database check the cron runs every 10 minutes (and /api/health runs on request).
async function health(env) {
  let ceiling = '', dbDown = false;
  try {
    ceiling = await checkCeiling(env);
  } catch (e) {
    dbDown = true;
    console.error('LENS DATABASE NOT ANSWERING', String(e));
  }
  const replay = await replayParked(env);
  const alerts = await watch(env, { dbDown, ceiling, replay });
  return { database: dbDown ? 'not answering' : 'ok', ceiling, parked: replay, alerts };
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    // HTTPS only. (LOCAL_DEV is set only in .dev.vars, where wrangler serves plain http.)
    if (u.protocol === 'http:' && !env.LOCAL_DEV) {
      u.protocol = 'https:';
      return Response.redirect(u.toString(), 301);
    }
    return harden(await route(req, env, ctx, u), u);
  },

  // Every 10 minutes: the daily abuse ceiling. Once a day: drop rows older than RETAIN_DAYS.
  // The recordings themselves expire through the R2 bucket's lifecycle rule (README).
  async scheduled(evt, env) {
    if (evt.cron !== '15 14 * * *') {
      // Health first: is the database answering, is anything parked, has the ceiling tripped. Slack hears about it.
      await health(env);
      // Orders whose cart carried a Lens session id.
      await syncOrders(env).catch((e) => console.error('order sync failed', String(e)));
      // New or returning customer, from Shopify order history.
      await classifyCustomers(env).catch((e) => console.error('customer classify failed', String(e)));
      // Subscription or one-off, for any linked order not marked yet.
      await markSubscriptions(env).catch((e) => console.error('subscription marking failed', String(e)));
      // Meta ad names and spend, once an hour.
      await syncAds(env).catch((e) => console.error('ads sync failed', String(e)));
      return;
    }
    const cutoff = localDay(Date.now() - (parseInt(env.RETAIN_DAYS, 10) || 30) * 864e5);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM click WHERE day < ?1`).bind(cutoff),
      env.DB.prepare(`DELETE FROM pv WHERE day < ?1`).bind(cutoff),
      env.DB.prepare(`DELETE FROM adspend_h WHERE hour < ?1`).bind(Date.now() - (parseInt(env.RETAIN_DAYS, 10) || 30) * 864e5),
      env.DB.prepare(`DELETE FROM ident WHERE ts < ?1`).bind(Date.now() - (parseInt(env.RETAIN_DAYS, 10) || 30) * 864e5),
      env.DB.prepare(`DELETE FROM layout WHERE ts < ?1`).bind(Date.now() - 90 * 864e5),
    ]);
  },
};
