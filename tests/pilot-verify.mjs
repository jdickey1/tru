import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = resolve('dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const notFound = readFileSync(join(dist, '404.html'), 'utf8');
const robots = readFileSync(join(dist, 'robots.txt'), 'utf8');
const sitemap = readFileSync(join(dist, 'sitemap.xml'), 'utf8');

assert.ok(html.includes('Texas Republicans United | Electing Republicans'), 'Missing title');
assert.ok(html.includes('https://secure.anedot.com/texas-republicans-united-pac/donation'), 'Missing Anedot link');
assert.ok(html.includes('data-domains="texasrepublicansunited.com,www.texasrepublicansunited.com"'), 'Missing scoped Umami data-domains');
assert.ok(html.includes('https://texasrepublicansunited.com/opengraph-image.png'), 'Missing static OG image URL');
assert.ok(html.includes('https://texasrepublicansunited.com/twitter-image.png'), 'Missing static Twitter image URL');
assert.ok(html.includes('name="website"'), 'Missing honeypot input');
assert.ok(!html.includes('/_next/'), 'Unexpected Next.js asset reference');
assert.ok(notFound.includes('noindex, nofollow'), '404 page must be noindex');
assert.ok(robots.includes('Sitemap: https://texasrepublicansunited.com/sitemap.xml'), 'Missing sitemap in robots.txt');
assert.ok(sitemap.includes('https://texasrepublicansunited.com'), 'Missing apex URL in sitemap.xml');

for (const img of ['opengraph-image.png', 'twitter-image.png']) {
  const buf = readFileSync(join(dist, img));
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${img} is not a valid PNG`);
}

let jsGzipBytes = 0;
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (entry.endsWith('.js')) jsGzipBytes += gzipSync(readFileSync(full)).length;
  }
}
walk(dist);
assert.ok(jsGzipBytes < 15_000, `First-party JS gzip ${jsGzipBytes}B exceeds 15 KB budget`);
console.log(`PASS tru static checks, OG/Twitter PNGs, Umami scoping; first-party JS gzip ${jsGzipBytes} bytes`);
