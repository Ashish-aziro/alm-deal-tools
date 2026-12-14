// Deal records: one Google Sheets workbook, one tab per dealership system.
import { ToolError, sheets } from './google.js';

// Source systems are read-only here, except the two note columns on the CRM tab.
const LOG_TABS = ['inbox_log', 'tasks', 'approvals', 'customer_drafts', 'daily_check'];
const UPDATABLE = { approvals: ['status', 'decided_at', 'decided_by', 'notified_at'], tasks: ['status'], crm: ['last_update', 'last_note'] };
const MAX_ROWS = 200;

const column = (i) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26));
// Text that starts like a formula must stay text: some values come from inbound email.
const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 4000));

function toRows(values) {
  const [header = [], ...body] = values || [];
  return { header: header.map(String), rows: body.filter((r) => r.some((v) => v !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [String(h), r[i] ?? '']))) };
}

export async function readTabs(token, bookId, tabs) {
  const api = sheets(token, bookId);
  const names = tabs?.length ? tabs : (await api.get('?fields=sheets.properties.title')).sheets.map((s) => s.properties.title);
  const query = names.map((t) => 'ranges=' + encodeURIComponent(`'${t.replace(/'/g, "''")}'`)).join('&');
  const got = await api.get(`/values:batchGet?${query}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
  return Object.fromEntries(names.map((t, i) => [t, toRows(got.valueRanges[i].values)]));
}

export async function readRecords(auth, { workbook_id, tabs }) {
  const names = String(tabs || '').split(',').map((t) => t.trim()).filter(Boolean);
  const got = await readTabs(auth.sheets, workbook_id, names);
  return Object.fromEntries(Object.entries(got).map(([t, v]) => [t, v.rows]));
}

export async function appendRecords(auth, { workbook_id, tab, rows }) {
  if (!LOG_TABS.includes(tab)) throw new ToolError(`Rows can only be added to: ${LOG_TABS.join(', ')}.`);
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_ROWS) throw new ToolError(`Send 1 to ${MAX_ROWS} rows.`);
  const { [tab]: existing } = await readTabs(auth.sheets, workbook_id, [tab]);
  // The first column is the record key. A repeated call must not add the same record twice.
  const key = existing.header[0];
  const seen = new Set(existing.rows.map((r) => String(r[key])));
  const fresh = rows.filter((r) => {
    const k = String(r[key] ?? '');
    if (!k) throw new ToolError(`Every row needs a ${key}.`);
    return !seen.has(k) && seen.add(k);
  });
  const unknown = [...new Set(fresh.flatMap(Object.keys))].filter((k) => !existing.header.includes(k));
  if (unknown.length) throw new ToolError(`Unknown column(s) for ${tab}: ${unknown.join(', ')}.`);
  if (fresh.length) {
    await sheets(auth.sheets, workbook_id).post(
      `/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { values: fresh.map((r) => existing.header.map((h) => cell(r[h]))) });
  }
  return { added: fresh.length, already_there: rows.length - fresh.length, added_keys: fresh.map((r) => String(r[key])) };
}

export async function updateRecords(auth, { workbook_id, tab, updates }) {
  const allowed = UPDATABLE[tab];
  if (!allowed) throw new ToolError(`Records can only be updated in: ${Object.keys(UPDATABLE).join(', ')}.`);
  if (!Array.isArray(updates) || !updates.length || updates.length > MAX_ROWS) throw new ToolError(`Send 1 to ${MAX_ROWS} updates.`);
  const api = sheets(auth.sheets, workbook_id);
  const raw = await api.get(`/values/${encodeURIComponent(`'${tab}'`)}?valueRenderOption=UNFORMATTED_VALUE`);
  const [header = [], ...body] = raw.values || [];
  const data = [];
  const missing = [];
  for (const { key, set } of updates) {
    const at = body.findIndex((r) => String(r[0]) === String(key));
    if (at < 0) { missing.push(String(key)); continue; }
    for (const [name, value] of Object.entries(set || {})) {
      if (!allowed.includes(name) || !header.includes(name)) throw new ToolError(`Column ${name} on ${tab} is read-only.`);
      data.push({ range: `'${tab}'!${column(header.indexOf(name))}${at + 2}`, values: [[cell(value)]] });
    }
  }
  if (data.length) await api.post('/values:batchUpdate', { valueInputOption: 'RAW', data });
  return { updated: updates.length - missing.length, missing };
}

export async function clearLogs(auth, workbookId) {
  const api = sheets(auth.sheets, workbookId);
  const crm = (await readTabs(auth.sheets, workbookId, ['crm'])).crm.header;
  const noteRanges = UPDATABLE.crm.map((n) => crm.indexOf(n)).filter((i) => i >= 0).map((i) => `'crm'!${column(i)}2:${column(i)}`);
  await api.post('/values:batchClear', { ranges: [...LOG_TABS.map((t) => `'${t}'!A2:Z`), ...noteRanges] });
}
