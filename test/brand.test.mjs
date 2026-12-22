// Run with `npm test` (after test/queries.test.mjs). Checks the white-label layer:
//   1. the brand file reader and checker (comments, placeholders, the example brand passes),
//   2. the built tag carries the example brand's selectors and private paths,
//   3. dates follow the brand's time zone (daylight saving included),
//   4. private paths and allowed sites,
//   5. the buy-box size reading uses the brand's sizes,
//   6. the store filter,
//   7. no tracked file holds a word from your own private list (optional, see README "Tests").
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import nodeCrypto from 'node:crypto';
import { stripComments, loadBrand, checkBrand, derive, ROOT } from '../scripts/brand-lib.mjs';
import { build } from './fake-data.mjs';

if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
let failed = 0;
const ok = (cond, what, detail = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${what}${!cond && detail ? ': ' + detail : ''}`);
  if (!cond) failed++;
};

console.log('1. Brand file');
ok(JSON.parse(stripComments('{"a": "x // not a comment", // a comment\n "b": "say \\"hi\\" /* still text */", /* gone */ "c": [1,],}')).b === 'say "hi" /* still text */', 'comments are removed, text inside strings is kept');
const example = loadBrand(path.join(ROOT, 'brand/brand.example.jsonc'));
const ex = checkBrand(example);
ok(ex.problems.length === 0, 'the example brand passes the check', ex.problems.join('; '));
// Made here, not read from brand/brand.jsonc: that file is filled in on a real install, and deploy runs this test.
const template = { ...example, brand_name: '[FILL IN: name]', lens_domain: '[FILL IN: address]', site_domains: ['[FILL IN: domain]'], stores: [],
  cloudflare: { ...example.cloudflare, account_id: '[FILL IN: id]', d1_database_id: '[FILL IN: id]' } };
const tp = checkBrand(template);
ok(tp.problems.length > 0 && tp.problems.every((p) => /still says/.test(p)), 'a half-filled file fails only on its [FILL IN] placeholders', tp.problems.filter((p) => !/still says/.test(p)).join('; '));
const broken = checkBrand({ ...example, time_zone: 'Mars/Olympus', private_paths: ['account'], currency: 'dollars', site_domains: ['https://x.example/'] });
ok(broken.problems.length >= 4, 'a wrong time zone, a trimmed private list, a bad currency and a URL for a hostname are all caught', broken.problems.join('; '));
ok(checkBrand({ ...example, stores: [{ name: 'Elsewhere', domain: 'elsewhere.example' }] }).problems.length === 1, 'a store whose domain is not one of the sites is caught');
const d = derive(template);
ok(d.name === 'Your store' && d.sites.length === 0 && d.lens_domain === '', 'a half-filled file still derives harmless stand-ins');

console.log('2. The built tag');
const tag = fs.readFileSync(path.join(ROOT, 'public/t.js'), 'utf8');
ok(tag.includes('my-subscription') && tag.includes('media-gallery'), 'it carries the brand\'s private paths and selectors');
ok(!/LENS_TAG/.test(tag), 'no unfilled build placeholder');
ok(Buffer.byteLength(tag) < 16000, `it stays small (${Buffer.byteLength(tag)} bytes before gzip)`);
const pixel = fs.readFileSync(path.join(ROOT, 'build/shopify-pixel.js'), 'utf8');
ok(pixel.includes(`'https://${example.lens_domain}/k'`) && pixel.includes("'lens_s'"), 'the checkout pixel points at the brand\'s Lens and reads the tag\'s session key');

console.log('3. Days in the brand\'s time zone');
const B = await import(new URL('../src/brand.js', import.meta.url));
ok(B.TZ === 'Australia/Sydney', 'the Worker reads the example brand\'s time zone');
// Sydney moves to daylight saving at 2am on Sun 4 Oct 2026: that day starts at UTC+10, the next at UTC+11.
ok(B.dayStartUtc('2026-10-04') === Date.UTC(2026, 9, 3, 14) && B.dayStartUtc('2026-10-05') === Date.UTC(2026, 9, 4, 13), 'day starts follow daylight saving');
ok(B.localDay(Date.UTC(2026, 10, 1, 13, 30)) === '2026-11-02', 'half past one UTC on 1 Nov is already 2 Nov in Sydney');

console.log('4. Private paths and allowed sites');
ok(B.PRIVATE.test('/account/orders/123') && B.PRIVATE.test('/my-subscription') && B.PRIVATE.test('/checkouts/abc') && !B.PRIVATE.test('/products/account'), 'private paths match only at the start of the path');
const hosts = B.allowedHosts({ ALLOWED_ORIGINS: 'localhost' });
ok(hosts.has('tidewater.example') && hosts.has('www.tidewater.example') && hosts.has('localhost') && !hosts.has('evil.example'), 'the brand\'s sites (with and without www.) plus local dev are allowed, nothing else');

console.log('5. Sizes from the brand file');
const worker = (await import(new URL('../src/index.js', import.meta.url))).default;
const db = build(800);
const run = (sql, b) => ({ results: db.prepare(sql).all(...b), meta: { duration: 0, rows_read: 0 } });
const st = (sql, b = []) => ({ bind: (...x) => st(sql, x), all: async () => run(sql, b), run: async () => run(sql, b), first: async (c) => { const r = run(sql, b).results[0] ?? null; return c && r ? r[c] : r; }, go: () => run(sql, b) });
const KEY = 'test-key-' + 'k'.repeat(24);
const env = { DB: { prepare: (s) => st(s), batch: async (l) => l.map((s) => s.go()) }, VIEW_KEY: KEY, LOCAL_DEV: '1', REC: { get: async () => null, put: async () => {} } };
const call = async (p) => worker.fetch(new Request('http://localhost' + p, { headers: { authorization: 'Bearer ' + KEY } }), env, { waitUntil() {} });
const ins = await (await call('/api/insights?from=2026-11-01&to=2026-11-22&fresh=1')).json();
const sizes = (ins.hesitation_detail || {}).sizes || [];
ok(sizes.map((r) => r.pattern).join('|') === 'Last tapped the 1 kg bag|Last tapped the 500 g bag|Last tapped the 250 g bag', 'size taps are read as the brand\'s sizes, biggest first', JSON.stringify(sizes).slice(0, 200));
const brandJs = await (await call('/brand.js')).text();
ok(brandJs.startsWith('window.LENS_BRAND = ') && brandJs.includes('Tidewater Coffee Co.'), 'the viewer gets the brand settings at /brand.js');
const signedOut = await worker.fetch(new Request('http://localhost/brand.js'), { ...env, ASSETS: { fetch: async () => new Response('x') } }, { waitUntil() {} });
ok(signedOut.status === 404, '/brand.js is "Not found" when signed out');
const evil = await worker.fetch(new Request('http://localhost/c', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }), env, { waitUntil() {} });
ok(evil.status === 403, 'a site that is not the brand\'s cannot send visits');

console.log('6. Store filter');
const hostsIn = async (q) => new Set((await (await call('/api/pages?from=2026-11-01&to=2026-11-22' + q)).json()).pages.map((p) => p.host));
const [au, uk] = B.BRAND.stores.map((s) => s.host);
const all = await hostsIn(''), one = await hostsIn('&host=' + uk);
ok(all.has(au) && all.has(uk) && one.size === 1 && one.has(uk), 'pages can be narrowed to one store', [...one].join(', '));
ok(brandJs.includes('"stores":[{"name":"Australia","host":"tidewater.example"}'), 'the viewer gets the store names');

console.log('7. Private words');
// .private-words (git-ignored): one regular expression per line, e.g. a client's name. Fails if a tracked file matches.
const wordFile = path.join(ROOT, '.private-words');
if (!fs.existsSync(wordFile)) console.log('  skip  no .private-words file');
else {
  const words = new RegExp(fs.readFileSync(wordFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).join('|'), 'i');
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((f) => f && fs.statSync(path.join(ROOT, f), { throwIfNoEntry: false })?.isFile());
  const bad = tracked.flatMap((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n')
    .flatMap((line, i) => (words.test(line) ? [`${f}:${i + 1}: ${line.match(words)[0]}`] : [])));
  ok(bad.length === 0, `none of them in ${tracked.length} tracked files`, bad.slice(0, 12).join(' | '));
}

console.log(failed ? `\n${failed} brand check(s) FAILED.` : '\nAll brand checks passed.');
process.exit(failed ? 1 : 0);
