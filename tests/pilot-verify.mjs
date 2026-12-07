import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';

const dist = resolve('dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const notFound = readFileSync(join(dist, '404.html'), 'utf8');
const robots = readFileSync(join(dist, 'robots.txt'), 'utf8');
const sitemap = readFileSync(join(dist, 'sitemap.xml'), 'utf8');

const dom = new JSDOM(html);
const doc = dom.window.document;

assert.ok(doc.title.includes('Texas Republicans United | Electing Republicans'), 'Missing title');
assert.equal(doc.querySelector('link[rel="canonical"]')?.getAttribute('href'), 'https://texasrepublicansunited.com', 'Missing canonical link');
assert.ok(doc.querySelector('link[rel="icon"][href="/icon.svg"]'), 'Missing SVG favicon');
assert.ok(doc.querySelector('link[rel="icon"][href="/favicon.ico"]'), 'Missing ICO favicon');
assert.ok(html.includes('https://secure.anedot.com/texas-republicans-united-pac/donation'), 'Missing Anedot link');
assert.ok(html.includes('data-domains="texasrepublicansunited.com,www.texasrepublicansunited.com"'), 'Missing scoped Umami data-domains');
assert.ok(html.includes('https://texasrepublicansunited.com/opengraph-image.png'), 'Missing static OG image URL');
assert.ok(html.includes('https://texasrepublicansunited.com/twitter-image.png'), 'Missing static Twitter image URL');
for (const id of ['tru-join-form', 'firstName', 'lastName', 'email', 'phone', 'county', 'website', 'tru-join-error', 'tru-join-success']) {
  assert.ok(doc.getElementById(id), `Missing expected form element #${id}`);
}
assert.ok(!html.includes('/_next/'), 'Unexpected Next.js asset reference');
assert.ok(notFound.includes('noindex, nofollow'), '404 page must be noindex');
assert.ok(robots.includes('Sitemap: https://texasrepublicansunited.com/sitemap.xml'), 'Missing sitemap in robots.txt');
assert.ok(sitemap.includes('https://texasrepublicansunited.com'), 'Missing apex URL in sitemap.xml');

for (const img of ['opengraph-image.png', 'twitter-image.png']) {
  const buf = readFileSync(join(dist, img));
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${img} is not a valid PNG`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.equal(width, 1200, `${img} width must be 1200, got ${width}`);
  assert.equal(height, 630, `${img} height must be 630, got ${height}`);
}

let externalJsGzip = 0;
let inlineJsGzip = 0;
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (entry.endsWith('.js')) externalJsGzip += gzipSync(readFileSync(full)).length;
    else if (entry.endsWith('.html')) {
      const pageDom = new JSDOM(readFileSync(full, 'utf8'));
      for (const s of pageDom.window.document.querySelectorAll('script')) {
        if (!s.src && s.type !== 'application/ld+json' && s.textContent?.trim()) {
          inlineJsGzip += gzipSync(s.textContent).length;
        }
      }
    }
  }
}
walk(dist);
const totalJsGzip = externalJsGzip + inlineJsGzip;
assert.ok(totalJsGzip > 0, 'Expected non-zero first-party JS (inline or external)');
assert.ok(totalJsGzip < 15_000, `First-party JS gzip ${totalJsGzip}B exceeds 15 KB budget`);
console.log(`PASS tru static checks, 1200x630 OG/Twitter PNGs, Umami scoping; first-party JS gzip ${totalJsGzip} bytes (inline=${inlineJsGzip}, external=${externalJsGzip})`);
