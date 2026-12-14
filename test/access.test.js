// Demo-key access: who gets in, what they can reach, and that no secret comes back out.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { resolveAccess } from '../src/access.js';
import { startHttp } from '../src/server.js';

const KEY = 'k'.repeat(40);
const BOOK = 'demo-workbook-'.padEnd(44, 'x');
const ENV = { ALM_DEMO_KEY: `${KEY}\n`, ALM_WORKBOOK_ID: BOOK, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret',
  GOOGLE_GMAIL_REFRESH_TOKEN: 'r-gmail', GOOGLE_DRIVE_REFRESH_TOKEN: 'r-drive' };
const google = (calls = [], status = 200) => async (url, init) => {
  const refresh = new URLSearchParams(init.body).get('refresh_token');
  calls.push(refresh);
  return new Response(JSON.stringify(status === 200 ? { access_token: `a-${refresh}`, expires_in: 3600 } : { error: 'invalid_grant' }), { status });
};

test('without a key, the caller uses its own tokens and is not limited', async () => {
  const access = await resolveAccess({ 'x-gmail-token': 'g', 'x-sheets-token': 's' }, ENV);
  assert.deepEqual(access, { auth: { gmail: 'g', sheets: 's' }, limits: {} });
});

test('the right key gets tokens from the stored Google access, reused until they expire', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', google(calls));
  const env = { ...ENV, GOOGLE_GMAIL_REFRESH_TOKEN: 'r1', GOOGLE_DRIVE_REFRESH_TOKEN: 'r2' };
  const first = await resolveAccess({ 'x-alm-key': KEY }, env);
  await resolveAccess({ 'x-alm-key': KEY }, env);
  assert.deepEqual(first.auth, { gmail: 'a-r1', sheets: 'a-r2' });
  assert.deepEqual(first.limits, { workbook_id: BOOK, label_root: 'ALM Deals', inbox_tag: 'alm-deals' });
  assert.deepEqual(calls.sort(), ['r1', 'r2']);
});

test('a wrong, short or unset key is refused', async () => {
  await assert.rejects(() => resolveAccess({ 'x-alm-key': 'nope' }, ENV), { status: 401 });
  await assert.rejects(() => resolveAccess({ 'x-alm-key': 'abc' }, { ...ENV, ALM_DEMO_KEY: 'abc' }), { status: 503 });
  await assert.rejects(() => resolveAccess({ 'x-alm-key': KEY }, {}), { status: 503 });
  await assert.rejects(() => resolveAccess({ 'x-alm-key': '' }, {}), { status: 503 });
});

test('a missing setting is named, its value never is', async () => {
  await assert.rejects(() => resolveAccess({ 'x-alm-key': KEY }, { ...ENV, GOOGLE_CLIENT_SECRET: '' }), (e) => {
    assert.match(e.message, /GOOGLE_CLIENT_SECRET/);
    assert.ok(!e.message.includes('r-gmail') && !e.message.includes(KEY));
    return true;
  });
});

test('a refused Google sign-in is reported and not remembered', async (t) => {
  const env = { ...ENV, GOOGLE_GMAIL_REFRESH_TOKEN: 'x1', GOOGLE_DRIVE_REFRESH_TOKEN: 'x2' };
  const mock = t.mock.method(globalThis, 'fetch', google([], 400));
  await assert.rejects(() => resolveAccess({ 'x-alm-key': KEY }, env), { status: 502, message: /refused/ });
  mock.mock.mockImplementation(google());
  assert.equal((await resolveAccess({ 'x-alm-key': KEY }, env)).auth.gmail, 'a-x1');
});

test('http: a key caller cannot leave the demo workbook or inbox', async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1')) return real(url, init);
    asked.push(String(url));
    if (String(url).includes('oauth2')) return google()(url, init);
    return new Response(JSON.stringify({ valueRanges: [{ values: [['deal'], ['D1']] }] }));
  });
  const http = startHttp({ port: 0, host: '127.0.0.1', env: ENV });
  await once(http, 'listening');
  const call = (key, name, args) => fetch(`http://127.0.0.1:${http.address().port}/mcp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-ALM-Key': key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  try {
    const denied = await call('wrong', 'read_deal_records', { workbook_id: BOOK, tabs: 'deals' });
    assert.equal(denied.status, 401);
    const good = await (await call(KEY, 'read_deal_records', { workbook_id: BOOK, tabs: 'deals' })).json();
    assert.deepEqual(JSON.parse(good.result.content[0].text), { deals: [{ deal: 'D1' }] });
    asked.length = 0;
    for (const [name, args] of [
      ['read_deal_records', { workbook_id: 'y'.repeat(44), tabs: 'deals' }],
      ['read_inbox', { label_root: 'Private', inbox_tag: 'alm-deals' }],
      ['read_inbox', { label_root: 'ALM Deals', inbox_tag: 'bank' }],
    ]) {
      const out = await (await call(KEY, name, args)).json();
      assert.equal(out.result.isError, true);
      assert.match(out.result.content[0].text, /only be used with the demo/);
    }
    assert.deepEqual(asked, []);
  } finally { http.close(); http.closeAllConnections(); }
});
