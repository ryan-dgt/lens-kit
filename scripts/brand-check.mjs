// npm run brand:check: is the brand file ready to deploy? Lists every placeholder and every value
// that is the wrong shape. Exit code 1 if anything must be fixed.
// Check another file: LENS_BRAND=brand/brand.example.jsonc npm run brand:check
import path from 'node:path';
import { ROOT, brandPath, loadBrand, checkBrand, derive } from './brand-lib.mjs';

const file = brandPath();
let raw;
try {
  raw = loadBrand(file);
} catch (e) {
  console.error('✗ ' + e.message);
  process.exit(1);
}
const { problems, warnings } = checkBrand(raw);
const b = derive(raw);
console.log(`Checking ${path.relative(ROOT, file)} ("${b.name}")`);
console.log(`  Lens address:   ${b.lens_domain ? 'https://' + b.lens_domain : '(not set)'}`);
console.log(`  Sites:          ${b.sites.join(', ') || '(none)'}`);
console.log(`  Days run on:    ${b.time_zone} · money as ${b.symbol} (${b.currency}) · ${b.locale}`);
console.log(`  Never recorded: /${b.private_paths.join('/*, /')}/*`);
console.log(`  Integrations:   ${Object.entries(b.integrations).map(([k, v]) => (v ? '✓ ' : '· ') + k).join('   ')}`);
console.log('');
warnings.forEach((w) => console.log('  note: ' + w));
if (problems.length) {
  console.log(`✗ ${problems.length} to fix:`);
  problems.forEach((p) => console.log('  - ' + p));
  process.exit(1);
}
console.log('✓ Ready. Next: npm run build (deploy runs it for you).');
