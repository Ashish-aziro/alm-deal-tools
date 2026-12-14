#!/usr/bin/env node
// Streamable-HTTP MCP server.  POST /mcp   GET /health
// Callers either send their own short-lived Google tokens in two headers,
//   X-Gmail-Token (gmail.modify)  and  X-Sheets-Token (drive.file or spreadsheets),
// or the demo key, as a bearer token or in X-ALM-Key, see access.js. Without either, only the tool list can be read.
import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { checkLimits, resolveAccess } from './access.js';
import { runChanges } from './changes.js';
import { createCustomerDraft, deliverDemoEmails, fileEmails, notifyTeam, readInbox, resetDemo } from './inbox.js';
import { readLiveData } from './live.js';
import { appendRecords, readRecords, updateRecords } from './records.js';
import { safeJson } from './text.js';

const MAX_BODY = 1024 * 1024;
const PATHS = ['/mcp', '/alm/mcp']; // the second one lets it share a host with other MCP servers
const text = (d) => z.string().describe(d);
const book = text('Google Sheets id of the deal records workbook');
const root = text('Gmail label that holds the demo, e.g. ALM Deals');
const tag = text('Plus-address tag of the deals inbox, e.g. alm-deals');

// Inputs are plain strings (JSON text where a list is needed): Apex converts MCP schemas unreliably.
export const TOOLS = {
  // The word in front stops Apex from re-reading the text as an object, which would undo safeJson.
  read_live_data: { run: async (auth, args) => `DATA ${safeJson(await readLiveData(auth, args))}`, schema: { workbook_id: book, tabs: text('Comma-separated tab names; empty = all').optional(), label_root: root, inbox_tag: tag,
    request: text('The request prepared by the flow. When it asks for {"from":"deliver"}, the demo emails are delivered first').optional() },
    description: 'Read the deal records and the deals inbox together, with a version per deal. Can bring in the demo emails first.' },
  apply_changes: { run: runChanges, schema: { workbook_id: book, label_root: root, inbox_tag: tag, changes: text('Text holding {"steps": [{"do": "<tool>", ...}], "reply": "...", "only_if": {"deal", "version"}}') },
    description: 'Carry out a prepared list of changes in order: log rows, status updates, team notices, customer drafts (never sent), email filing, demo reset. Stops at the first problem. Can require that a deal is unchanged, and answers in the prepared words once all is done.' },
  read_deal_records: { run: readRecords, readOnly: true, schema: { workbook_id: book, tabs: text('Comma-separated tab names; empty = all').optional() },
    description: 'Read dealership records: deals, bank deposits, trade-in payoffs, titles, documents, CRM, vendor invoices, policy, tasks, approvals.' },
  read_inbox: { run: readInbox, readOnly: true, schema: { label_root: root, inbox_tag: tag },
    description: 'Read every email in the deals inbox, oldest first, with sender-authentication verdict and current folder.' },
  file_emails: { run: fileEmails, json: ['items'], schema: { label_root: root, items: text('JSON list of {gmail_id, folder}') },
    description: 'File emails into Gmail folders and mark them read. Quarantine also removes them from the inbox.' },
  append_records: { run: appendRecords, json: ['rows'], schema: { workbook_id: book, tab: text('inbox_log, tasks, approvals, customer_drafts or daily_check'), rows: text('JSON list of rows') },
    description: 'Add rows to a log tab. A row whose key already exists is skipped.' },
  update_records: { run: updateRecords, json: ['updates'], schema: { workbook_id: book, tab: text('approvals, tasks or crm'), updates: text('JSON list of {key, set}') },
    description: 'Update the status of approvals and tasks, or the note columns on a CRM record. Financial records are read-only.' },
  create_customer_draft: { run: createCustomerDraft, schema: { to: text('Customer email'), subject: text('Subject'), text: text('Body') },
    description: 'Prepare an unsent Gmail draft for a customer. Never sends.' },
  notify_team: { run: notifyTeam, schema: { label_root: root, team: text('controller, payoffs, titles, ap, deal-desk, customer-care, security or operations'), subject: text('Subject'), text: text('Body') },
    description: "Email an internal team at the mailbox owner's own plus-address. Cannot reach anyone else." },
  deliver_demo_emails: { run: deliverDemoEmails, schema: { workbook_id: book, label_root: root, inbox_tag: tag },
    description: 'Deliver the demo emails from the demo_emails tab into the inbox. Does nothing if they are already there.' },
  reset_demo: { run: resetDemo, schema: { workbook_id: book, label_root: root, inbox_tag: tag },
    description: 'Start the demo over: move demo emails, notices and drafts to the Gmail trash and empty the log tabs.' },
};

export function buildServer({ auth, limits }) {
  const server = new McpServer({ name: 'alm-deal-tools', version: '1.0.0' });
  for (const [name, t] of Object.entries(TOOLS)) {
    server.registerTool(name, { description: t.description, inputSchema: t.schema, annotations: { readOnlyHint: !!t.readOnly } }, async (input) => {
      try {
        checkLimits(limits, input);
        const args = { ...input };
        for (const key of t.json || []) {
          try { args[key] = JSON.parse(args[key]); } catch { throw new Error(`${key} is not valid JSON.`); }
        }
        const out = await t.run(auth, args);
        return { content: [{ type: 'text', text: typeof out === 'string' ? out : safeJson(out) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err?.message || err).slice(0, 400) }] };
      }
    });
  }
  return server;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('Request body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const reply = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const rpcError = (code, message) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

export function startHttp({ port, host, env = process.env }) {
  const http = createHttpServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/health') return reply(res, 200, { ok: true });
    if (!PATHS.includes(path)) return reply(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return reply(res, 405, rpcError(-32000, 'Method not allowed (stateless server)'));
    try {
      const body = await readJson(req);
      const server = buildServer(await resolveAccess(req.headers, env));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) reply(res, err?.status || 400, rpcError(err?.status ? -32001 : -32700, String(err?.message || err)));
    }
  });
  return http.listen(port, host, () => process.stderr.write(`alm-deal-tools on http://${host}:${port}/mcp\n`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startHttp({ port: Number(process.env.PORT || 8788), host: process.env.HOST || '127.0.0.1' });
}
