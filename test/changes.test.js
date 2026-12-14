// apply_changes: one checked list of writes, done in order, stopping at the first problem.
import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveAccess } from '../src/access.js';
import { runChanges } from '../src/changes.js';

const args = (steps) => ({ workbook_id: 'b', label_root: 'ALM Deals', inbox_tag: 'alm-deals', changes: `PLAN ${JSON.stringify({ body: 'x', steps })}` });
function fake(fail) {
  const calls = [];
  const tool = (name, out) => async (auth, a) => { calls.push([name, a]); if (fail === name) throw new Error(`${name} broke`); return out; };
  return { calls, tools: { append_records: tool('append_records', { added: 1 }), update_records: tool('update_records', { updated: 1 }), notify_team: tool('notify_team', { to: 't' }),
    create_customer_draft: tool('create_customer_draft', { draft_id: 'r1', sent: false }), file_emails: tool('file_emails', { filed: 2 }), reset_demo: tool('reset_demo', { moved_to_trash: 3 }) } };
}

test('steps run in order with the demo workbook and label filled in', async () => {
  const { calls, tools } = fake();
  const out = await runChanges({}, args([{ do: 'append_records', tab: 'tasks', rows: [{ a: 1 }] }, { do: 'notify_team', team: 'ap', subject: 's', text: 't' }]), { tools });
  assert.deepEqual(calls.map(([n]) => n), ['append_records', 'notify_team']);
  assert.equal(calls[0][1].workbook_id, 'b');
  assert.equal(calls[1][1].label_root, 'ALM Deals');
  assert.deepEqual([out.done, out.total, out.error], [2, 2, undefined]);
});

test('a customer draft is logged with the id Gmail gave it', async () => {
  const { calls, tools } = fake();
  await runChanges({}, args([{ do: 'create_customer_draft', to: 'a@b.example', subject: 's', text: 't', log: { draft_key: 'k' } }]), { tools });
  assert.deepEqual(calls[1], ['append_records', { workbook_id: 'b', tab: 'customer_drafts', rows: [{ draft_key: 'k', draft_id: 'r1' }] }]);
});

test('it stops at the first failure and says how far it got', async () => {
  const { calls, tools } = fake('notify_team');
  const out = await runChanges({}, args([{ do: 'append_records', tab: 'tasks', rows: [{}] }, { do: 'notify_team' }, { do: 'file_emails', items: [] }]), { tools });
  assert.deepEqual([out.done, out.total, out.error], [1, 3, 'notify_team broke']);
  assert.equal(calls.length, 2);
});

test('an unknown step is refused before anything runs', async () => {
  const { calls, tools } = fake();
  await assert.rejects(() => runChanges({}, args([{ do: 'append_records' }, { do: 'read_inbox' }]), { tools }), /read_inbox/);
  await assert.rejects(() => runChanges({}, { ...args([]), changes: 'nonsense' }, { tools }), /readable/);
  assert.equal(calls.length, 0);
});

test('an empty list does nothing', async () => {
  const { tools } = fake();
  assert.deepEqual(await runChanges({}, args([]), { tools }), { done: 0, total: 0, results: [] });
});

test('it stops by itself before the caller would give up waiting', async () => {
  const { tools } = fake();
  let now = 0;
  const out = await runChanges({}, args([{ do: 'file_emails', items: [] }, { do: 'file_emails', items: [] }]), { tools, clock: () => (now += 30000) });
  assert.equal(out.done, 1);
  assert.match(out.error, /more time/);
});

test('the demo key also works as a standard bearer token', async () => {
  await assert.rejects(() => resolveAccess({ authorization: 'Bearer wrong' }, { ALM_DEMO_KEY: 'k'.repeat(40) }), { status: 401 });
  await assert.rejects(() => resolveAccess({ authorization: `Bearer ${'k'.repeat(40)}` }, { ALM_DEMO_KEY: 'k'.repeat(40) }), { status: 503, message: /missing/ });
});
