// Invented visits, orders, checkout steps and ad spend: no real person or store is in here.
// Used by `npm test` (test/queries.test.mjs) and `npm run seed:local` (scripts/seed.mjs).
//   build(visits, { day0 }) -> a node:sqlite database built from schema.sql and filled with made-up rows
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const here = new URL('.', import.meta.url);
const BRAND = (await import(new URL('../src/brand.gen.js', here))).default; // written by `npm run build`
const HOST = BRAND.main_host || 'shop.example';
const HOST2 = (BRAND.stores[1] || {}).host || HOST; // one visit in seven is on the second store
const localDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: BRAND.time_zone }).format(new Date(ms));
const hex = (n, len = 24) => n.toString(16).padStart(len, '0');

// ---------- a throwaway database with made-up visits ----------
export function build(visits, { day0 = Date.UTC(2026, 10, 1, 0, 0, 0), days = 20 } = {}) {
  const DAY0 = day0;
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('../schema.sql', here), 'utf8'));
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pv = db.prepare(`INSERT INTO pv (id, sid, vid, n, ts, t0, day, host, path, ref, src, med, camp, content, term, dev, w, h, browser, os, country, active, max_y, doc_h, clicks, dead, atc, att, cot, chunks, snap, ctype, cust, tv, fcp, zbb, d0, d1)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 390, 760, ?, ?, 'AU', ?, ?, 9000, ?, ?, ?, ?, ?, 1, 1, ?, ?, 2, ?, ?, ?, ?)`);
  const click = db.prepare(`INSERT INTO click (pv, day, host, path, dev, t, sel, tag, txt, px, py, dw, dh, ia, dead, kind) VALUES (?, ?, ?, ?, ?, ?, ?, 'button', ?, ?, ?, 390, 9000, 1, ?, ?)`);
  const ident = db.prepare(`INSERT INTO ident (sid, kind, ref, label, amount, currency, ts, cust) VALUES (?, ?, ?, ?, ?, '${BRAND.currency}', ?, ?)`);
  const co = db.prepare(`INSERT INTO co (sid, step, ts, token) VALUES (?, ?, ?, 't')`);
  const paths = ['/products/house-blend', '/products/single-origin', '/', '/pages/faq', '/cart'];
  const kinds = ['atc', 'co', 'size', 'sub', 'qty', 'faq', 'gal', 'vid', 'rev', ''];
  const srcs = [['facebook', 'paid', '120200000000001'], ['google', 'cpc', ''], ['klaviyo', 'email', ''], ['', '', '']];
  db.exec('BEGIN');
  let n = 0;
  for (let v = 0; v < visits; v++) {
    const sid = hex(v + 1), vid = hex(1e6 + Math.floor(v * 0.8)); // one browser in five comes back
    const ts = DAY0 + Math.floor((v / visits) * days * 864e5);
    const s = srcs[v % 4], dev = v % 5 === 0 ? 'Desktop' : 'Mobile';
    const host = v % 7 === 3 ? HOST2 : HOST;
    const buys = v % 25 === 0, known = v % 9 === 0;
    const cust = buys || known ? String(9e12 + Math.floor(v / 3)) : '';
    const pages = 1 + (v % 3);
    for (let p = 1; p <= pages; p++) {
      const id = hex(++n + 5e8), t = ts + p * 40000, path = paths[(v + p) % paths.length];
      pv.run(id, sid, vid, p, t, t, localDay(t), host, path, s[0], s[1], s[0] ? 'c1' : '', s[2], s[2] ? 'set1' : '', dev, dev === 'Mobile' ? 'Facebook app' : 'Chrome', dev === 'Mobile' ? 'iOS' : 'Windows',
        Math.floor(rnd() * 90), Math.floor(rnd() * 9000), 3, v % 7 === 0 ? 1 : 0, buys ? 1 : 0, buys || v % 6 === 0 ? 1 : 0, buys ? 1 : 0, buys ? (v % 50 === 0 ? 'new' : 'returning') : known ? 'lead' : '', cust, Math.floor(rnd() * 4000), Math.floor(rnd() * 30), 5, 3);
      for (let c = 0; c < 3; c++) {
        const k = kinds[(v + p + c) % kinds.length];
        click.run(id, localDay(t), host, path, dev, 1000 + c * 1500, '#b' + ((v + c) % 12), k === 'faq' ? ['What makes it different?', 'Is it safe?', 'Third party testing', 'How long will a bag last?', 'more information', 'How do I brew it?'][v % 6] : k === 'size' ? ['1 kg bag', '500g', '250 g bag'][(v + c) % 3] : k === 'sub' ? ['Subscribe & Save', 'One-off purchase', '365-day guarantee'][(v + p + c) % 3] : 'Tap', 100 + c, 400 + c * 300, v % 7 === 0 && c === 0 ? 1 : 0, k);
      }
    }
    if (known) ident.run(sid, 'klaviyo', 'K' + v, '', null, ts, '');
    if (buys) {
      ident.run(sid, 'order', String(5e6 + v), '#' + (1000 + v), 149 + (v % 3) * 60, ts + 200000, cust);
      for (const step of ['started', 'contact', 'shipping', 'payment', 'completed']) co.run(sid, step, ts + 150000);
    } else if (v % 6 === 0) co.run(sid, 'started', ts + 150000);
  }
  db.prepare(`INSERT INTO ad (ad_id, name, adset, campaign, ts) VALUES ('120200000000001', 'Ad one', 'Set one', 'Campaign one', ?)`).run(DAY0);
  for (let h = 0; h < days * 24; h++) db.prepare(`INSERT INTO adspend_h (ad_id, hour, spend) VALUES ('120200000000001', ?, 4.5)`).run(DAY0 + h * 3600e3);
  db.exec('COMMIT');
  return db;
}

