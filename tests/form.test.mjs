import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { bindTruInteractions } from '../src/scripts/tru-client.ts';

function loadDom() {
  const html = readFileSync(resolve('dist/index.html'), 'utf8');
  return new JSDOM(html, { url: 'https://texasrepublicansunited.com/' });
}

test('join form posts JSON with honeypot and shows confirmation on 200', async () => {
  const dom = loadDom();
  const doc = dom.window.document;
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ success: true, id: 42 }), { status: 200 });
  };

  bindTruInteractions(doc, fakeFetch);
  doc.getElementById('firstName').value = ' Jane ';
  doc.getElementById('lastName').value = ' Doe ';
  doc.getElementById('email').value = ' jane@example.org ';
  doc.getElementById('phone').value = '512-555-0199';
  doc.getElementById('county').value = 'Travis';
  doc.getElementById('website').value = 'bot-filled';

  doc.getElementById('tru-join-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/signup');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    firstName: 'Jane',
    lastName: 'Doe',
    email: 'jane@example.org',
    phone: '512-555-0199',
    county: 'Travis',
    website: 'bot-filled',
  });
  assert.equal(doc.getElementById('tru-join-form-wrap').classList.contains('hidden'), true);
  assert.equal(doc.getElementById('tru-join-success').classList.contains('hidden'), false);
});

test('join form rejects missing required fields and malformed emails client-side without calling fetch', async () => {
  for (const [first, last, email, expected] of [
    ['', 'Doe', 'jane@example.org', 'first name, last name, and email'],
    ['Jane', 'Doe', 'bad-email', 'valid email'],
    ['Jane', 'Doe', 'jane..doe@example.org', 'valid email'],
  ]) {
    const dom = loadDom();
    const doc = dom.window.document;
    let called = 0;
    bindTruInteractions(doc, async () => {
      called += 1;
      return new Response('{}', { status: 200 });
    });

    doc.getElementById('firstName').value = first;
    doc.getElementById('lastName').value = last;
    doc.getElementById('email').value = email;
    doc.getElementById('tru-join-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(called, 0, 'invalid input must not hit /api/signup or botGate');
    const err = doc.getElementById('tru-join-error');
    assert.equal(err.classList.contains('hidden'), false);
    assert.ok(err.textContent.toLowerCase().includes(expected));
  }
});

test('join form surfaces visible errors on 400, 429, 500, non-JSON 502, and network error while preserving values', async () => {
  const cases = [
    [async () => new Response(JSON.stringify({ error: 'A signup field is too long' }), { status: 400 }), 'A signup field is too long'],
    [async () => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 }), 'Too many attempts'],
    [async () => new Response(JSON.stringify({ error: 'Failed to process signup' }), { status: 500 }), 'Failed to process signup'],
    [async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }), 'Unable to complete signup'],
    [async () => { throw new TypeError('offline'); }, 'Network error'],
  ];
  for (const [fakeFetch, expected] of cases) {
    const dom = loadDom();
    const doc = dom.window.document;
    bindTruInteractions(doc, fakeFetch);
    doc.getElementById('firstName').value = 'Jane';
    doc.getElementById('lastName').value = 'Doe';
    doc.getElementById('email').value = 'jane@example.org';

    doc.getElementById('tru-join-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));

    const err = doc.getElementById('tru-join-error');
    assert.equal(err.classList.contains('hidden'), false);
    assert.ok(err.textContent.includes(expected), `expected "${expected}" in "${err.textContent}"`);
    assert.equal(doc.getElementById('email').value, 'jane@example.org');
    assert.equal(doc.getElementById('tru-join-submit').disabled, false);
  }
});

test('join form prevents double-submit while request is pending and mobile menu toggles/closes on link click', async () => {
  const dom = loadDom();
  const doc = dom.window.document;
  let calls = 0;
  let release;
  const fakeFetch = () => {
    calls += 1;
    return new Promise((resolveFn) => {
      release = () => resolveFn(new Response(JSON.stringify({ success: true, id: 1 }), { status: 200 }));
    });
  };
  bindTruInteractions(doc, fakeFetch);

  // Mobile menu toggle and close on link click
  const toggle = doc.getElementById('mobile-menu-toggle');
  const menu = doc.getElementById('mobile-menu');
  assert.equal(menu.classList.contains('hidden'), true);
  toggle.click();
  assert.equal(menu.classList.contains('hidden'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  menu.querySelector('a').click();
  assert.equal(menu.classList.contains('hidden'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  // Double submit
  doc.getElementById('firstName').value = 'Jane';
  doc.getElementById('lastName').value = 'Doe';
  doc.getElementById('email').value = 'jane@example.org';
  const form = doc.getElementById('tru-join-form');
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(calls, 1);
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(doc.getElementById('tru-join-success').classList.contains('hidden'), false);
});
