// npm run seed:local: fills the LOCAL database (wrangler dev) with invented visits, taps, orders,
// checkout steps and ad spend for the last 14 days, so every tab of the viewer has something to show.
// Writes SQL to stdout; the npm script pipes it into `wrangler d1 execute DB --local`.
// Never run it against the real database: it is invented data. Recordings (video) are not invented:
// browse the test site (npm run test-site) to make real ones.
import { build } from '../test/fake-data.mjs';

const visits = Math.max(50, Math.min(5000, parseInt(process.argv[2] || '1200', 10) || 1200));
const days = 14;
const day0 = Math.floor((Date.now() - days * 864e5) / 3600e3) * 3600e3;
const db = build(visits, { day0, days });

const TABLES = ['pv', 'click', 'ident', 'co', 'ad', 'adspend_h'];
// Invented ids all start with eight zeros (test/fake-data.mjs); real visit ids are random.
const SEEDED = "'00000000%'", AD = "'120200000000001'";
const CLEAR = { pv: `sid LIKE ${SEEDED}`, click: `pv LIKE ${SEEDED}`, ident: `sid LIKE ${SEEDED}`, co: `sid LIKE ${SEEDED}`, ad: `ad_id = ${AD}`, adspend_h: `ad_id = ${AD}` };
const lit = (v) => (v == null ? 'NULL' : typeof v === 'number' || typeof v === 'bigint' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
const out = ['-- Invented data from scripts/seed.mjs. Local database only.'];
for (const t of TABLES) {
  out.push(`DELETE FROM ${t} WHERE ${CLEAR[t]};`); // only rows an earlier seed made: real local visits stay
  const rows = db.prepare(`SELECT * FROM ${t}`).all();
  if (!rows.length) continue;
  const cols = Object.keys(rows[0]).filter((c) => !(t === 'click' && c === 'id'));
  for (let i = 0; i < rows.length; i += 200) {
    out.push(`INSERT OR IGNORE INTO ${t} (${cols.join(', ')}) VALUES\n` + rows.slice(i, i + 200).map((r) => '(' + cols.map((c) => lit(r[c])).join(', ') + ')').join(',\n') + ';');
  }
}
// Pretend the Meta sync has run, so the spend columns say how fresh they are.
out.push(`INSERT OR REPLACE INTO state (k, v, ts) VALUES ('ads_sync_h', '${Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3}', ${Date.now()});`);
process.stdout.write(out.join('\n') + '\n');
console.error(`seed: ${visits} invented visits over the last ${days} days`);
