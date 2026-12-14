// Reading the deal records and the inbox together, with a version per deal so a later write can tell whether anything changed.
import { createHash } from 'node:crypto';

import { deliverDemoEmails, readInbox } from './inbox.js';
import { readRecords } from './records.js';

const FACT_TABS = ['deals', 'bank', 'trade', 'title', 'docs', 'crm', 'ap'];
const OWN_NOTES = ['last_update', 'last_note'];

/** True when the flow's request asks for today's demo mail, and nothing in it needs a separate request. */
export function asksForMail(request) {
  const text = String(request || '').replace(/\\/g, '');
  const last = text.slice(Math.max(0, text.lastIndexOf('"requests"'))); // a corrected plan replaces the first one
  return /"from"\s*:\s*"deliver"\s*\}/.test(last) && !/"(reset|review)"/.test(last) && !/"from"\s*:\s*"(deliver|process)"\s*,/.test(last);
}

const isReference = (v) => typeof v === 'string' && v.length >= 5 && !/^\d{4}-\d\d-\d\d/.test(v) && (/^\S+@\S+$/.test(v) || /^(?=.*\d)[A-Z0-9-]+$/i.test(v));
const withoutNotes = (row) => Object.entries(row).filter(([k]) => !OWN_NOTES.includes(k));

/** A short fingerprint per deal: its records, its decision status, the policy and the emails that mention it. */
export function dealVersions(records, inbox) {
  const mail = inbox.emails.map((e) => [e.gmail_id, `${e.sender} ${e.subject} ${e.body}`]);
  return Object.fromEntries((records.deals || []).map(({ deal }) => {
    const facts = FACT_TABS.map((tab) => (records[tab] || []).filter((r) => r.deal === deal).map(withoutNotes));
    const references = [deal, ...facts.flat(2).map(([, v]) => v).filter(isReference)];
    const decisions = (records.approvals || []).filter((a) => a.deal === deal).map((a) => [a.approval_id, a.status]);
    const emails = mail.filter(([, body]) => references.some((ref) => body.includes(ref))).map(([id]) => id);
    return [deal, createHash('sha256').update(JSON.stringify([facts, decisions, records.policy, emails])).digest('hex').slice(0, 16)];
  }));
}

export async function readLiveData(auth, { request, ...args }) {
  const delivery = asksForMail(request) ? await deliverDemoEmails(auth, args) : null;
  const [records, inbox] = await Promise.all([readRecords(auth, args), readInbox(auth, args)]);
  return { records, inbox, versions: dealVersions(records, inbox), ...(delivery && { delivery }) };
}
