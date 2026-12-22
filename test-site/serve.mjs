// npm run test-site: a tiny pretend Shopify store for trying Lens locally (fictional Tidewater Coffee Co.).
// Serves on http://localhost:8807 and loads the tag from the local Lens at http://localhost:8806.
//   /                          home page
//   /products/house-blend      product page with the Dawn-style blocks the example brand's selectors look for
//   /account                   a private page: counted, never recorded
//   POST /cart/add.js          pretends to add to cart (Lens notices the request)
//   POST /cart/update.js       accepts the hidden _lens cart attribute
// Usage: PORT=8807 LENS=http://localhost:8806 node test-site/serve.mjs
import http from 'node:http';
import fs from 'node:fs';

const PORT = +process.env.PORT || 8807;
const LENS = process.env.LENS || 'http://localhost:8806';
const read = (name) => fs.readFileSync(new URL('./' + name, import.meta.url), 'utf8');
const page = (name) => read(name).replace('__STYLE__', read('style.html')).replaceAll('__LENS__', LENS);
const routes = { '/': 'index.html', '/products/house-blend': 'product.html', '/account': 'account.html', '/account/orders': 'account.html' };
let cart = 0;

http
  .createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && u.pathname === '/cart/add.js') {
      cart++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ item_count: cart }));
    }
    if (req.method === 'POST' && u.pathname === '/cart/update.js') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }
    const file = routes[u.pathname.replace(/\/$/, '') || '/'];
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page(file).replaceAll('__CART__', String(cart)));
  })
  .listen(PORT, () => console.log(`Test store: http://localhost:${PORT}  (tag from ${LENS})`));
