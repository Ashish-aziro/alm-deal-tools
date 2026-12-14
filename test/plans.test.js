// What lets the flow stay small: delivery inside the read, the unchanged check and the finished reply inside the write.
import assert from 'node:assert/strict';
import test from 'node:test';

import { runChanges } from '../src/changes.js';
import { asksForMail, dealVersions } from '../src/live.js';
import { startHttp } from '../src/server.js';
import { safeJson } from '../src/text.js';

const place = { workbook_id: 'b', label_root: 'ALM Deals', inbox_tag: 'alm-deals' };
const args = (plan) => ({ ...place, changes: `PLAN ${JSON.stringify(plan)}` });
const plan = (requests) => `REQUEST ${JSON.stringify({ requests })}`;
const records = () => ({
  deals: [{ deal: 'D1', customer: 'A', fundRef: 'F-00123', email: 'a@x.example' }, { deal: 'D2', customer: 'B', fundRef: 'F-00456', email: 'b@x.example' }],
  bank: [{ txn: 'B1', deal: 'D1', 'amount ($)': 5 }], trade: [], title: [], docs: [], ap: [], policy: [{ version: 'P' }],
  crm: [{ deal: 'D1', last_note: '' }, { deal: 'D2', last_note: '' }], approvals: [{ approval_id: 'D1-x', deal: 'D1', status: 'WAITING', notified_at: '' }],
});
const inbox = (...emails) => ({ emails: emails.map(([gmail_id, body]) => ({ gmail_id, subject: 's', sender: 'x@y.example', body })) });
function tools() {
  const calls = [];
  const tool = (name, out) => async (auth, a) => { calls.push([name, a]); return out; };
  return { calls, list: { append_records: tool('append_records', { added: 1 }), update_records: tool('update_records', {}), reset_demo: tool('reset_demo', { moved_to_trash: 27 }),
    notify_team: async () => { throw new Error('mail is down'); } } };
}

test('new mail is only asked for by a clean request', () => {
  assert.equal(asksForMail(plan([{ from: 'deliver' }])), true);
  assert.equal(asksForMail(plan([{ from: 'deliver' }, { from: 'process' }, { from: 'overview' }])), true);
  assert.equal(asksForMail(`REQUEST {\n  "requests": [\n    {\n      "from": "deliver"\n    }\n  ]\n}`), true);
  assert.equal(asksForMail(plan([{ from: 'deliver' }]).replace(/"/g, '\\"').replace(/\[/g, '\\[')), true);
  for (const no of [[{ from: 'overview' }], [{ from: 'deliver' }, { from: 'reset' }], [{ from: 'deliver' }, { from: 'deals', view: 'review' }], [{ from: 'deliver', where: [] }],
    [{ from: 'deliver' }, { from: 'process', where: [] }]]) assert.equal(asksForMail(plan(no)), false, JSON.stringify(no));
  assert.equal(asksForMail(`${plan([{ from: 'deliver' }])} Correction: ${JSON.stringify({ requests: [{ from: 'overview' }] })}`), false);
  assert.equal(asksForMail(undefined), false);
});

test('a deal has a new version when its records, decision or emails change, and only then', () => {
  const was = dealVersions(records(), inbox());
  const after = (edit, mail = inbox()) => { const r = records(); edit(r); return dealVersions(r, mail); };
  assert.deepEqual(after(() => {}), was);
  assert.notEqual(after((r) => { r.bank[0]['amount ($)'] = 6; }).D1, was.D1);
  assert.equal(after((r) => { r.bank[0]['amount ($)'] = 6; }).D2, was.D2);
  assert.notEqual(after((r) => { r.approvals[0].status = 'APPROVED'; }).D1, was.D1);
  assert.notEqual(after((r) => { r.policy[0].version = 'Q'; }).D2, was.D2);
  // Our own notes and stamps are not a change.
  assert.deepEqual(after((r) => { r.crm[0].last_note = 'x'; r.approvals[0].notified_at = 'now'; }), was);
  const mail = after(() => {}, inbox(['m1', 'about F-00456']));
  assert.equal(mail.D1, was.D1);
  assert.notEqual(mail.D2, was.D2);
});

test('the prepared reply is returned once everything is done', async () => {
  const t = tools();
  const out = await runChanges({}, args({ steps: [{ do: 'append_records', tab: 'tasks', rows: [{ at: '@now', note: 'not @now' }] }], reply: '**Done** · $5 [x](y)' }), { tools: t.list });
  assert.equal(out, '**Done** · $5 [x](y)');
  assert.match(t.calls[0][1].rows[0].at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/);
  assert.equal(t.calls[0][1].rows[0].note, 'not @now');
  assert.equal(await runChanges({}, args({ steps: [], reply: 'Nothing new' }), { tools: t.list }), 'Nothing new');
  assert.equal(await runChanges({}, args({ steps: [{ do: 'reset_demo' }], reply: '@moved_to_trash moved' }), { tools: t.list }), '27 moved');
});

test('a failure replaces the prepared reply', async () => {
  const t = tools();
  const out = await runChanges({}, args({ steps: [{ do: 'append_records' }, { do: 'notify_team' }], reply: 'Done' }), { tools: t.list });
  assert.match(out, /could not finish.*mail is down.*1 of 2 steps/);
});

test('nothing is written when the deal changed while it was waiting', async () => {
  const t = tools();
  const read = async () => ({ versions: { D1: 'new' } });
  const approve = (version) => args({ only_if: { deal: 'D1', version }, steps: [{ do: 'append_records' }], reply: 'Approved' });
  assert.match(await runChanges({}, approve('old'), { tools: t.list, read }), /D1 changed while this was waiting.*Nothing was assigned/);
  assert.equal(t.calls.length, 0);
  assert.equal(await runChanges({}, approve('new'), { tools: t.list, read }), 'Approved');
  assert.match(await runChanges({}, approve(undefined), { tools: t.list, read: async () => ({ versions: {} }) }), /Nothing was assigned/);
  assert.match(await runChanges({}, approve('new'), { tools: t.list, read: async () => { throw new Error('sheet is down'); } }), /sheet is down.*0 of 1/);
  assert.equal(t.calls.length, 1);
});

test('an unreadable plan says what arrived', async () => {
  await assert.rejects(() => runChanges({}, { ...place, changes: 'PLAN {"steps": \\[]}' }, {}), /readable list of steps.*Received.*steps/);
});

test('the server also answers on its own path, so it can sit next to others on one host', async () => {
  const http = startHttp({ port: 0, host: '127.0.0.1', env: {} });
  await new Promise((ready) => http.on('listening', ready));
  const call = async (path) => (await fetch(`http://127.0.0.1:${http.address().port}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status;
  assert.deepEqual([await call('/mcp'), await call('/alm/mcp'), await call('/other/mcp')], [200, 200, 404]);
  http.close();
});

test('answers hold nothing that Apex would rewrite, and still mean the same', () => {
  const value = { a: 'say "hi" \\ $& $$ {{ $vars.x }} {{{', b: [{ c: { d: '\n\t' } }], '$k"': 1 };
  const sent = safeJson(value);
  assert.deepEqual(JSON.parse(sent), value);
  assert.doesNotMatch(sent, /\\"|\\\\|\$|\{\{/);
  // What Apex does to it on the way.
  assert.deepEqual(JSON.parse(sent.replace(/\\(["\\])/g, '$1')), value);
});
