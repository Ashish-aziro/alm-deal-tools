// One call that carries out a list of changes the flow has already worked out, in order.
// Every step is safe to repeat, so after a failure the same request can simply be made again.
import { ToolError } from './google.js';
import { createCustomerDraft, fileEmails, notifyTeam, resetDemo } from './inbox.js';
import { appendRecords, updateRecords } from './records.js';

const TIME_LIMIT_MS = 48000; // MCP clients stop waiting after 60 seconds
const MAX_STEPS = 100;
const TOOLS = { append_records: appendRecords, update_records: updateRecords, notify_team: notifyTeam, create_customer_draft: createCustomerDraft,
  file_emails: fileEmails, reset_demo: resetDemo };

function readSteps(changes, tools) {
  let steps;
  try { steps = JSON.parse(String(changes).replace(/^[^{]*/, '')).steps; } catch { /* reported below */ }
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) throw new ToolError('changes is not a readable list of steps.');
  const unknown = steps.find((s) => !Object.hasOwn(tools, s?.do));
  if (unknown) throw new ToolError(`Unknown step: ${String(unknown?.do).slice(0, 40)}. Nothing was changed.`);
  return steps;
}

export async function runChanges(auth, { changes, ...place }, tools = TOOLS, clock = Date.now) {
  const steps = readSteps(changes, tools);
  const end = clock() + TIME_LIMIT_MS;
  const results = [];
  for (const { do: name, log, ...args } of steps) {
    if (clock() > end) return { done: results.length, total: steps.length, results, error: 'The work needs more time.' };
    try {
      const out = await tools[name](auth, { ...args, ...place });
      if (log) await tools.append_records(auth, { workbook_id: place.workbook_id, tab: 'customer_drafts', rows: [{ ...log, draft_id: out.draft_id }] });
      results.push(out);
    } catch (err) {
      return { done: results.length, total: steps.length, results, error: String(err?.message || err).slice(0, 300) };
    }
  }
  return { done: results.length, total: steps.length, results };
}
