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
    website: '',
  });
  assert.equal(doc.getElementById('tru-join-form-wrap').classList.contains('hidden'), true);
  assert.equal(doc.getElementById('tru-join-success').classList.contains('hidden'), false);
});

test('join form surfaces visible error message on 400 and 429 and preserves values', async () => {
  for (const [status, body, expected] of [
    [400, { error: 'email format is invalid' }, 'email format is invalid'],
    [429, { error: 'rate limited' }, 'Too many attempts'],
  ]) {
    const dom = loadDom();
    const doc = dom.window.document;
    const fakeFetch = async () => new Response(JSON.stringify(body), { status });

    bindTruInteractions(doc, fakeFetch);
    doc.getElementById('firstName').value = 'Jane';
    doc.getElementById('lastName').value = 'Doe';
    doc.getElementById('email').value = 'bad-email';

    doc.getElementById('tru-join-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));

    const err = doc.getElementById('tru-join-error');
    assert.equal(err.classList.contains('hidden'), false);
    assert.ok(err.textContent.includes(expected), `expected "${expected}" in "${err.textContent}"`);
    assert.equal(doc.getElementById('email').value, 'bad-email');
    assert.equal(doc.getElementById('tru-join-submit').disabled, false);
  }
});
