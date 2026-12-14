// The deals inbox: read, file, draft, notify. There is no tool that can email anyone outside the mailbox owner.
import { ToolError, gmail, pooled } from './google.js';
import { clearLogs, readTabs } from './records.js';

const DEMO_HEADER = 'X-ALM-Demo';
const IN_FLIGHT = 10;
const MAX_MESSAGES = 100;
const SETTLE_MS = 2000;
const INDEX_TRIES = 8;
const labelSearch = (name) => 'label:' + name.toLowerCase().replace(/[\s/]+/g, '-');
const decode = (s) => Buffer.from(String(s || ''), 'base64url').toString('utf8');

async function mailbox(api) { return (await api.get('/profile')).emailAddress.toLowerCase(); }
const tagged = (owner, tag) => owner.replace('@', `+${tag}@`);

function checkRoot(root) {
  if (!/^[A-Za-z][\w ]{2,30}$/.test(String(root || ''))) throw new ToolError('label_root must be a plain label name.');
  return root;
}

async function labelMap(api) {
  return Object.fromEntries((await api.get('/labels')).labels.map((l) => [l.name, l.id]));
}

async function ensureLabels(api, names) {
  const map = await labelMap(api);
  for (const name of names) { // parents first, one by one: Gmail rejects concurrent creates of the same tree
    if (!map[name]) map[name] = (await api.post('/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' })).id;
  }
  return map;
}

function plainText(part) {
  const all = [];
  (function walk(p) { if (p) { all.push(p); (p.parts || []).forEach(walk); } })(part);
  const pick = (mime) => all.find((p) => p.mimeType === mime && !p.filename && p.body?.data);
  const text = pick('text/plain');
  if (text) return decode(text.body.data);
  const html = pick('text/html');
  return html ? decode(html.body.data).replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') : '';
}

export function authVerdict(headers) {
  // The receiving server writes the first Authentication-Results header. Any lower one can be forged by the sender.
  const line = headers.find((h) => h.name.toLowerCase() === 'authentication-results')?.value || '';
  const is = (k, v) => new RegExp(`\\b${k}=${v}\\b`, 'i').test(line);
  if (is('dmarc', 'fail') || is('spf', '(?:fail|softfail)') || is('dkim', 'fail')) return 'fail';
  return is('dmarc', 'pass') || (is('spf', 'pass') && is('dkim', 'pass')) ? 'pass' : 'fail';
}

export function describe(message) {
  const headers = message.payload?.headers || [];
  const head = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value || '';
  const from = head('from');
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'medium' })
    .format(new Date(Number(message.internalDate)));
  return {
    gmail_id: message.id, order: Number(message.internalDate), received: stamp, sender: (from.match(/<([^>]+)>/)?.[1] || from).trim().toLowerCase(),
    auth: authVerdict(headers), subject: head('subject').slice(0, 300),
    body: plainText(message.payload).replace(/\s+/g, ' ').trim().slice(0, 4000),
    demo: !!head(DEMO_HEADER.toLowerCase()),
  };
}

// Emails never change once received, so their content is kept in memory, per mailbox, to stay inside Gmail's quota.
// The mailbox comes from the caller's own token on every request, so one caller can never read another's copy.
const seenEmails = new Map();
const CACHE_LIMIT = 2000;

async function content(api, owner, id) {
  const key = `${owner}|${id}`;
  if (!seenEmails.has(key)) {
    const message = await api.get(`/messages/${id}?format=full`);
    if (seenEmails.size >= CACHE_LIMIT) seenEmails.clear();
    seenEmails.set(key, describe(message));
  }
  return seenEmails.get(key);
}

/** Everything addressed to the deals inbox (demo mail, or a real email to <mailbox>+<tag>@), without the archive. */
async function incoming(api, { label_root, inbox_tag, known = {} }) {
  const root = checkRoot(label_root);
  if (!/^[a-z][a-z0-9-]{2,30}$/.test(String(inbox_tag || ''))) throw new ToolError('inbox_tag must be a plus-address tag.');
  const owner = await mailbox(api);
  const q = `to:${tagged(owner, inbox_tag)} -${labelSearch(root + '/Archive')} -in:trash -in:drafts`;
  const found = (await api.get(`/messages?includeSpamTrash=true&maxResults=${MAX_MESSAGES}&q=${encodeURIComponent(q)}`)).messages || [];
  const folders = Object.entries(await labelMap(api)).filter(([name]) => name.startsWith(root + '/') && !/\/(Archive|Notices)$/.test(name));
  const filed = new Map(found.map((m) => [m.id, []]));
  await pooled(folders, IN_FLIGHT, async ([name, id]) => {
    for (const m of (await api.get(`/messages?includeSpamTrash=true&maxResults=500&labelIds=${id}`)).messages || []) filed.get(m.id)?.push(name.slice(root.length + 1));
  });
  const full = await pooled(found, IN_FLIGHT, (m) => known[m.id] || content(api, owner, m.id));
  return full.sort((a, b) => a.order - b.order || (a.gmail_id < b.gmail_id ? -1 : 1)).map((email) => ({ ...email, filed: filed.get(email.gmail_id) }));
}

export async function readInbox(auth, args) {
  const emails = await incoming(gmail(auth.gmail), args);
  return { count: emails.length, emails };
}

export async function fileEmails(auth, { label_root, items }) {
  const api = gmail(auth.gmail);
  const root = checkRoot(label_root);
  if (!Array.isArray(items) || !items.length || items.length > MAX_MESSAGES) throw new ToolError(`Send 1 to ${MAX_MESSAGES} emails.`);
  for (const i of items) {
    if (!/^[0-9a-f]{10,20}$/i.test(String(i.gmail_id)) || !/^[A-Z][a-z]{2,20}$/.test(String(i.folder))) throw new ToolError('Each item needs a gmail_id and a folder.');
  }
  const folders = [...new Set(items.map((i) => i.folder))];
  const ids = await ensureLabels(api, [root, ...folders.map((f) => `${root}/${f}`)]);
  for (const folder of folders) {
    const isolated = folder === 'Quarantine';
    await api.post('/messages/batchModify', { ids: items.filter((i) => i.folder === folder).map((i) => i.gmail_id),
      addLabelIds: [ids[root], ids[`${root}/${folder}`]], removeLabelIds: ['UNREAD', ...(isolated ? ['INBOX'] : [])] });
  }
  return { filed: items.length, folders };
}

const header = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
const encoded = (v) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v).toString('base64')}?=`);

export function mime({ from, to, subject, text, extra = [] }) {
  return Buffer.from([...(from ? [`From: ${header(from)}`] : []), `To: ${header(to)}`, `Subject: ${encoded(header(subject))}`, ...extra, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(String(text)).toString('base64').replace(/.{76}/g, '$&\r\n')].join('\r\n')).toString('base64url');
}

// A send that got no answer may still have gone out. Look for its unique mark before trying a second time.
async function postOnce(api, path, listPath, kind, build) {
  const mark = `${kind} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const body = build(`${DEMO_HEADER}: ${mark}`);
  try { return await api.post(path, body); } catch (e) { if (!e.unanswered) throw e; }
  await new Promise((done) => setTimeout(done, SETTLE_MS));
  const list = await api.get(listPath);
  for (const entry of list.messages || list.drafts || []) {
    const { payload } = await api.get(`/messages/${entry.message?.id || entry.id}?format=metadata&metadataHeaders=${DEMO_HEADER}`);
    if (payload?.headers?.some((h) => h.value === mark)) return entry;
  }
  return api.post(path, body);
}

export async function createCustomerDraft(auth, { to, subject, text }) {
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(String(to || ''))) throw new ToolError('Give one customer email address.');
  const draft = await postOnce(gmail(auth.gmail), '/drafts', '/drafts?maxResults=10', 'draft',
    (mark) => ({ message: { raw: mime({ to, subject, text, extra: [mark] }) } }));
  return { draft_id: draft.id, sent: false };
}

export async function notifyTeam(auth, { label_root, team, subject, text }) {
  const api = gmail(auth.gmail);
  if (!/^[a-z][a-z-]{1,30}$/.test(String(team || ''))) throw new ToolError('team must be a short name such as controller.');
  const to = tagged(await mailbox(api), `alm-${team}`); // always the mailbox owner's own plus-address
  const label = `${checkRoot(label_root)}/Notices`;
  const ids = await ensureLabels(api, [label_root, label]);
  const sent = await postOnce(api, '/messages/send', '/messages?labelIds=SENT&maxResults=10', 'notice',
    (mark) => ({ raw: mime({ to, subject, text, extra: [mark] }) }));
  await api.post(`/messages/${sent.id}/modify`, { addLabelIds: [ids[label]] });
  return { to, gmail_id: sent.id };
}

export async function deliverDemoEmails(auth, args) {
  const api = gmail(auth.gmail);
  const here = (await incoming(api, args)).filter((e) => e.demo).length;
  if (here) return { delivered: 0, already_there: here };
  const { demo_emails } = await readTabs(auth.sheets, args.workbook_id, ['demo_emails']);
  const owner = await mailbox(api);
  const ids = await ensureLabels(api, [args.label_root]);
  const run = Date.now();
  const rows = demo_emails.rows;
  await pooled(rows, 5, (r, i) => {
    const verdict = r.auth === 'pass' ? 'spf=pass dkim=pass dmarc=pass' : 'spf=fail dkim=none dmarc=fail';
    const when = new Date(run - (rows.length - i) * 2000);
    const raw = mime({ from: r.sender, to: tagged(owner, args.inbox_tag), subject: r.subject, text: r.body, extra: [
      `Date: ${when.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${r.id}.${run}@alm-demo.example>`,
      `Authentication-Results: alm-demo.example; ${verdict}`, `${DEMO_HEADER}: ${r.id}`] });
    return api.post('/messages?internalDateSource=dateHeader', { raw, labelIds: ['INBOX', 'UNREAD', ids[args.label_root]] });
  });
  // Gmail search needs a moment to list new mail. Wait, so the next read finds all of it.
  for (let i = 0; i < INDEX_TRIES; i++) {
    if ((await incoming(api, args)).filter((e) => e.demo).length >= rows.length) break;
    await new Promise((done) => setTimeout(done, SETTLE_MS));
  }
  return { delivered: rows.length, already_there: 0 };
}

export async function resetDemo(auth, args) {
  const api = gmail(auth.gmail);
  const root = checkRoot(args.label_root);
  const emails = await incoming(api, args);
  const drafts = (await readTabs(auth.sheets, args.workbook_id, ['customer_drafts'])).customer_drafts.rows;
  const notices = (await api.get(`/messages?maxResults=${MAX_MESSAGES}&q=${encodeURIComponent(labelSearch(root + '/Notices') + ' -in:trash')}`)).messages || [];
  const labels = await labelMap(api);
  const trash = [...emails.filter((e) => e.demo).map((e) => e.gmail_id), ...notices.map((m) => m.id)];
  for (const d of drafts) {
    const draft = await api.get(`/drafts/${d.draft_id}?format=minimal`).catch(() => null); // already sent or removed by a person
    if (draft) trash.push(draft.message.id);
  }
  await pooled(trash, IN_FLIGHT, (id) => api.post(`/messages/${id}/trash`));
  const real = emails.filter((e) => !e.demo && e.filed.length);
  for (const e of real) {
    await api.post(`/messages/${e.gmail_id}/modify`, { addLabelIds: ['UNREAD', 'INBOX'], removeLabelIds: e.filed.map((f) => labels[`${root}/${f}`]) });
  }
  await clearLogs(auth, args.workbook_id); // last, so a failed run can be repeated
  return { moved_to_trash: trash.length, unfiled: real.length, logs_cleared: true };
}
