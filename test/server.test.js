// No Google account needed: checks the guard rails and parsing.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { authVerdict, createCustomerDraft, describe, fileEmails, mime, notifyTeam } from '../src/inbox.js';
import { appendRecords, updateRecords } from '../src/records.js';
import { startHttp, TOOLS } from '../src/server.js';

const header = (value) => [{ name: 'Authentication-Results', value }];
const BOOK = 'x'.repeat(44);

test('sender verdict needs a real pass', () => {
  assert.equal(authVerdict(header('mx; dkim=pass; spf=pass; dmarc=pass')), 'pass');
  assert.equal(authVerdict(header('mx; spf=pass; dkim=pass')), 'pass');
  assert.equal(authVerdict(header('mx; spf=pass')), 'fail');
  assert.equal(authVerdict(header('mx; spf=softfail; dkim=pass; dmarc=pass')), 'fail');
  assert.equal(authVerdict([]), 'fail');
});

test('a forged second Authentication-Results header is ignored', () => {
  assert.equal(authVerdict([...header('mx; spf=fail; dmarc=fail'), ...header('evil; dmarc=pass')]), 'fail');
});

test('html-only mail becomes plain text', () => {
  const data = Buffer.from('<style>x{}</style><p>Hello <b>there</b></p>').toString('base64url');
  const m = { id: 'a', internalDate: '0', payload: { mimeType: 'text/html', body: { data }, headers: [{ name: 'From', value: 'A <A@B.example>' }] } };
  assert.equal(describe(m).body, 'Hello there');
  assert.equal(describe(m).sender, 'a@b.example');
});

test('header injection is neutralised', () => {
  const raw = Buffer.from(mime({ to: 'a@b.example', subject: 'Hi\r\nBcc: x@y.example', text: 'body' }), 'base64url').toString();
  assert.ok(!/^Bcc:/m.test(raw));
});

test('drafts take exactly one address, teams are names not addresses', async () => {
  await assert.rejects(() => createCustomerDraft({ gmail: 't' }, { to: 'a@b.example, c@d.example', subject: '', text: '' }), /one customer/);
  await assert.rejects(() => notifyTeam({ gmail: 't' }, { label_root: 'ALM Deals', team: 'x@evil.example', subject: '', text: '' }), /short name/);
});

test('financial records cannot be written', async () => {
  for (const tab of ['deals', 'bank', 'trade', 'title', 'policy']) {
    await assert.rejects(() => appendRecords({ sheets: 't' }, { workbook_id: BOOK, tab, rows: [{ a: 1 }] }), /only be added/);
    await assert.rejects(() => updateRecords({ sheets: 't' }, { workbook_id: BOOK, tab, updates: [{ key: 'a', set: {} }] }), /only be updated/);
  }
});

test('file_emails validates ids and folders', async () => {
  await assert.rejects(() => fileEmails({ gmail: 't' }, { label_root: 'ALM Deals', items: [{ gmail_id: '../x', folder: 'Task' }] }), /gmail_id/);
  await assert.rejects(() => fileEmails({ gmail: 't' }, { label_root: 'INBOX/x', items: [] }), /label_root/);
});

/** Fake Gmail whose first call to `stalls` never answers; `delivered` says whether it went out anyway. */
function fakeGmail(t, { stalls, delivered = false }) {
  const sent = [], calls = [];
  let stalled = false;
  const reply = (data) => new Response(JSON.stringify(data));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = url.split('/users/me')[1];
    calls.push(`${init.method} ${path.split('?')[0]}`);
    const isStall = !stalled && path.startsWith(stalls);
    const keep = () => sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString().match(/^X-ALM-Demo: (.+)$/m)[1].trim());
    if (isStall) { stalled = true; if (delivered) keep(); throw new DOMException('timeout', 'TimeoutError'); }
    if (path === '/profile') return reply({ emailAddress: 'me@mail.example' });
    if (path === '/labels') return reply({ labels: [{ name: 'ALM Deals', id: 'a' }, { name: 'ALM Deals/Notices', id: 'b' }] });
    if (path === '/messages/send') return reply({ id: `m${keep() - 1}` });
    if (path.startsWith('/messages?labelIds=SENT')) return reply({ messages: sent.map((_, i) => ({ id: `m${i}` })) });
    if (path.includes('format=metadata')) return reply({ payload: { headers: [{ name: 'X-ALM-Demo', value: sent[Number(path.match(/m(\d+)/)[1])] }] } });
    return reply({});
  });
  return { sent, calls };
}
const notice = { label_root: 'ALM Deals', team: 'controller', subject: 'Hi', text: 'x' };

test('a stalled read or label change is simply tried again', async (t) => {
  const { sent, calls } = fakeGmail(t, { stalls: '/messages/m0/modify' });
  assert.equal((await notifyTeam({ gmail: 't' }, notice)).gmail_id, 'm0');
  assert.equal(sent.length, 1);
  assert.equal(calls.filter((c) => c.endsWith('/modify')).length, 2);
});

test('a stalled email that did go out is not sent twice', async (t) => {
  const { sent } = fakeGmail(t, { stalls: '/messages/send', delivered: true });
  assert.equal((await notifyTeam({ gmail: 't' }, notice)).gmail_id, 'm0');
  assert.equal(sent.length, 1);
});

test('a stalled email that did not go out is sent once more', async (t) => {
  const { sent, calls } = fakeGmail(t, { stalls: '/messages/send' });
  assert.equal((await notifyTeam({ gmail: 't' }, notice)).gmail_id, 'm0');
  assert.equal(sent.length, 1);
  assert.equal(calls.filter((c) => c.endsWith('/send')).length, 2);
});

test('http: lists tools, refuses to act without tokens', async () => {
  const http = startHttp({ port: 0, host: '127.0.0.1' });
  await once(http, 'listening');
  const url = `http://127.0.0.1:${http.address().port}`;
  const rpc = async (method, params) => (await fetch(`${url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  try {
    assert.equal((await rpc('tools/list')).result.tools.length, Object.keys(TOOLS).length);
    const denied = await rpc('tools/call', { name: 'read_deal_records', arguments: { workbook_id: BOOK, tabs: 'deals' } });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /No Google access token/);
    assert.equal((await fetch(`${url}/mcp`)).status, 405);
    assert.equal((await fetch(`${url}/nope`)).status, 404);
  } finally { http.close(); http.closeAllConnections(); }
});
