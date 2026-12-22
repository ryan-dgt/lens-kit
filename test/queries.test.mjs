// Run with `npm test` (also runs before every `npm run deploy`).
//
// Guards against a query that looks fine on day one
// but re-reads a whole table once per order, so its cost grows with orders x page views until the
// database refuses it. Three checks, all on a throwaway database built from schema.sql:
//   1. every read endpoint answers (catches a query that no longer matches the tables),
//   2. no query plans a full read of a table inside a loop (caught from the plan alone),
//   3. the same requests on four times the data cost about four times as much, not sixteen.
import { build } from './fake-data.mjs';
import nodeCrypto from 'node:crypto';
import fs from 'node:fs';

if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const here = new URL('.', import.meta.url);
const worker = (await import(process.env.LENS_SRC ? 'file://' + process.env.LENS_SRC + '/index.js' : new URL('../src/index.js', here))).default; // LENS_SRC: point the test at another copy of src/
const KEY = 'test-key-' + 'k'.repeat(24);
const TABLES = ['pv', 'click', 'ident', 'co', 'adspend_h', 'ad', 'known', 'kmap']; // real tables that grow
const BROAD = ['click_kind', 'click_page', 'pv_day', 'pv_ctype', 'ident_kind', 'co_ts', 'adspend_h_hour']; // indexes by day / kind / time: fine once per query, never once per row
const DAY0 = Date.UTC(2026, 10, 1, 0, 0, 0); // 1 Nov 2026, midday UTC
const BRAND = (await import(new URL('../src/brand.gen.js', here))).default; // npm test builds it from brand/brand.example.jsonc
const HOST = BRAND.main_host || 'shop.example';
const localDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: BRAND.time_zone }).format(new Date(ms));
const hex = (n, len = 24) => n.toString(16).padStart(len, '0');

// ---------- a throwaway database with made-up visits: test/fake-data.mjs ----------

// ---------- the Worker's database, backed by SQLite, noting every statement it is asked to run ----------
function d1(db, seen) {
  const run = (sql, binds) => {
    seen.add(sql);
    return { results: db.prepare(sql).all(...binds), meta: { duration: 0, rows_read: 0 } };
  };
  const st = (sql, b = []) => ({
    bind: (...x) => st(sql, x),
    all: async () => run(sql, b),
    run: async () => run(sql, b),
    first: async (col) => { const r = run(sql, b).results[0] ?? null; return col && r ? r[col] : r; },
    go: () => run(sql, b),
  });
  return { prepare: (sql) => st(sql), batch: async (list) => list.map((s) => s.go()) };
}
const envFor = (db, seen) => ({ DB: d1(db, seen), VIEW_KEY: KEY, MCP_KEY: KEY, LOCAL_DEV: '1', LIVE_SINCE: new Date(DAY0).toISOString(),
  REC: { get: async () => null, put: async () => {}, list: async () => ({ objects: [] }), delete: async () => {} } });
const ctx = { waitUntil() {} };

const from = localDay(DAY0), to = localDay(DAY0 + 21 * 864e5), r = `from=${from}&to=${to}`;
const REQUESTS = [
  `insights?${r}`, `insights?${r}&dev=Mobile`,
  `predict?${r}`, `predict?${r}&src=meta`, `predict?${r}&dev=Desktop&src=google`,
  `buyer-patterns?${r}`, `buyer-patterns?${r}&dev=Mobile`, `buyer?sid=${hex(1)}`,
  `sessions?${r}`, `sessions?vid=${hex(1e6)}`,
  ...['buyers', 'nonbuyers', 'new', 'returning', 'prospect'].map((s) => `sessions?${r}&seg=${s}`),
  ...['tapatc', 'tapco', 'rage', 'dead', 'k_faq', 'k_size'].map((f) => `sessions?${r}&flag=${f}`), `sessions?${r}&flag=k_sub&seg=nonbuyers`,
  `pages?${r}`, `pages?${r}&dev=Mobile&seg=buyers`,
  ...BRAND.stores.flatMap((s) => [`sessions?${r}&host=${s.host}`, `sessions?${r}&host=${s.host}&flag=tapatc`, `pages?${r}&host=${s.host}&dev=Mobile`]),
  `heat?${r}&host=${HOST}&path=/products/house-blend&dev=Mobile`, `heat?${r}&host=${HOST}&path=/products/house-blend&dev=Mobile&seg=nonbuyers`,
  `report?${r}`, `report?${r}&dev=Desktop&format=json`,
  ...['buyers', 'nonbuyers', 'new', 'returning', 'prospect'].map((s) => `report?${r}&seg=${s}`),
  `report?${r}&path=/products/house-blend&host=${HOST}`,
  `transcript?sid=${hex(1)}`, `session?sid=${hex(1)}`,
];
const MCP_TOOLS = [['lens_report', {}], ['lens_insights', {}], ['lens_ads', {}], ['lens_predictions', {}], ['lens_predictions', { source: 'meta' }], ['lens_buyers', {}],
  ['lens_buyer', { sid: hex(1) }], ['lens_pages', {}], ['lens_visits', {}], ['lens_visits', { segment: 'buyers' }], ['lens_visit', { sid: hex(1) }]];

const quiet = console.error, chatty = console.log;
async function runAll(db, seen) {
  const failures = [];
  console.error = console.log = () => {}; // the Worker logs its own failures; the test reports them itself
  const t0 = performance.now();
  for (const p of REQUESTS) {
    const res = await worker.fetch(new Request('https://lens.test/api/' + p, { headers: { authorization: 'Bearer ' + KEY } }), envFor(db, seen), ctx);
    if (res.status !== 200) {
      let why = '';
      try { db.prepare('SELECT 1').get(); const e = envFor(db, new Set()); await worker.fetch(new Request('https://lens.test/api/' + p, { headers: { authorization: 'Bearer ' + KEY } }), { ...e, DB: { prepare: (sql) => { try { db.prepare(sql); } catch (err) { why = String(err.message); } return e.DB.prepare(sql); }, batch: e.DB.batch } }, ctx); } catch {}
      failures.push(`/api/${p} answered ${res.status}${why ? ' (' + why + ')' : ''}`);
    }
    await res.text().catch(() => {});
  }
  for (const [name, args] of MCP_TOOLS) {
    const res = await worker.fetch(new Request('https://lens.test/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { from, to, ...args } } }) }), envFor(db, seen), ctx);
    const body = await res.json().catch(() => ({}));
    if (res.status !== 200 || body.error || (body.result && body.result.isError)) failures.push(`MCP tool ${name} ${JSON.stringify(args)} failed: ${JSON.stringify(body.error || (body.result && body.result.content) || res.status).slice(0, 200)}`);
  }
  console.error = quiet;
  console.log = chatty;
  return { failures, ms: performance.now() - t0 };
}

// ---------- 2. query plans ----------
// A full read ("SCAN") of a real table is fine once per query. Inside a loop (after another table in the
// same join, or inside a subquery that runs once per row) it multiplies: that is the bug this test is for.
function planProblems(db, sql) {
  let rows;
  try { rows = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array.from({ length: (sql.match(/\?\d+/g) || []).reduce((m, x) => Math.max(m, +x.slice(1)), 0) }, () => '')); } catch { return []; }
  const alias = {}; // alias or table name -> real table
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)(?:\s+(?:AS\s+)?([a-z_0-9]+))?/gi)) {
    const t = m[1].toLowerCase(), a = (m[2] || '').toLowerCase();
    if (!TABLES.includes(t)) continue;
    alias[t] = t;
    if (a && !['where', 'join', 'left', 'group', 'order', 'on', 'limit', 'inner', 'cross', 'union', 'having'].includes(a)) alias[a] = t;
  }
  const kids = {};
  rows.forEach((x) => (kids[x.parent] = kids[x.parent] || []).push(x));
  const byId = Object.fromEntries(rows.map((x) => [x.id, x]));
  const out = [];
  for (const x of rows) {
    const m = /^SCAN (\S+)/.exec(x.detail);
    if (!m || !alias[m[1].toLowerCase()]) continue;
    const before = (kids[x.parent] || []).filter((y) => y.id < x.id && /^(SCAN|SEARCH) /.test(y.detail));
    let up = byId[x.parent], perRow = false;
    while (up) { if (/CORRELATED/.test(up.detail)) perRow = true; up = byId[up.parent]; }
    if (before.length) out.push(`reads all of "${alias[m[1].toLowerCase()]}" once for every row of an earlier table (plan: ${before[before.length - 1].detail} / ${x.detail})`);
    else if (perRow) out.push(`reads all of "${alias[m[1].toLowerCase()]}" inside a subquery that runs once per row (plan: ${x.detail})`);
  }
  // A lookup that runs once per row must find its rows by an id, not by day or by kind of tap
  // (those match thousands of rows each time).
  for (const x of rows) {
    const m = /^SEARCH (\S+) USING (?:COVERING )?INDEX (\S+)/.exec(x.detail);
    if (!m || !alias[m[1].toLowerCase()] || !BROAD.includes(m[2])) continue;
    let up = byId[x.parent], perRow = false;
    while (up) { if (/CORRELATED/.test(up.detail)) perRow = true; up = byId[up.parent]; }
    if (perRow) out.push(`looks "${alias[m[1].toLowerCase()]}" up through the broad index ${m[2]} inside a subquery that runs once per row (plan: ${x.detail})`);
  }
  return out;
}

// ---------- run ----------
let bad = 0;
const fail = (msg) => { bad++; console.log('  FAIL  ' + msg); };

console.log('1. Every read endpoint answers');
const small = build(800), seenSql = new Set();
const a = await runAll(small, seenSql);
a.failures.forEach(fail);
if (!a.failures.length) console.log(`  ok    ${REQUESTS.length} viewer requests and ${MCP_TOOLS.length} assistant tools, ${seenSql.size} different queries`);

console.log('2. No query reads a whole table inside a loop');
let flagged = 0;
for (const sql of seenSql) for (const p of planProblems(small, sql)) { flagged++; fail(`${p}\n        in: ${sql.replace(/\s+/g, ' ').slice(0, 260)}`); }
if (!flagged) console.log(`  ok    ${seenSql.size} query plans checked`);

console.log('3. Four times the data costs about four times as much');
if (bad) console.log('  skipped: fix the problems above first (a query that fails check 2 can take minutes here)');
else if (a.ms > 20000) fail(`the small run alone took ${Math.round(a.ms / 1000)} seconds: some query is far too slow`);
else {
  await runAll(small, new Set()); // warm up
  const t1 = (await runAll(small, new Set())).ms;
  const big = build(3200);
  const t4 = (await runAll(big, new Set())).ms;
  const ratio = t4 / t1;
  if (ratio > 9) fail(`cost grew ${ratio.toFixed(1)}x for 4x the data (${Math.round(t1)}ms to ${Math.round(t4)}ms): some query is growing faster than the data`);
  else console.log(`  ok    ${Math.round(t1)}ms to ${Math.round(t4)}ms (${ratio.toFixed(1)}x)`);
}

console.log(bad ? `\n${bad} problem(s). Do not deploy until these pass.` : '\nAll query checks passed.');
process.exit(bad ? 1 : 0);
