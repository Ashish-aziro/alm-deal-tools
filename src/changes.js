// One call that carries out a list of changes the flow has already worked out, in order.
// Every step is safe to repeat, so after a failure the same request can simply be made again.
import { ToolError } from './google.js';
import { createCustomerDraft, fileEmails, notifyTeam, resetDemo } from './inbox.js';
import { readLiveData } from './live.js';
import { appendRecords, updateRecords } from './records.js';

const TIME_LIMIT_MS = 48000; // MCP clients stop waiting after 60 seconds
const MAX_STEPS = 100;
const TOOLS = { append_records: appendRecords, update_records: updateRecords, notify_team: notifyTeam, create_customer_draft: createCustomerDraft,
  file_emails: fileEmails, reset_demo: resetDemo };

function readPlan(changes, tools) {
  const received = String(changes).replace(/^[^{]*/, '');
  let plan;
  try { plan = JSON.parse(received); } catch { /* reported below */ }
  if (!Array.isArray(plan?.steps) || plan.steps.length > MAX_STEPS) throw new ToolError(`changes is not a readable list of steps. Received: ${received.slice(0, 200)}`);
  const unknown = plan.steps.find((s) => !Object.hasOwn(tools, s?.do));
  if (unknown) throw new ToolError(`Unknown step: ${String(unknown?.do).slice(0, 40)}. Nothing was changed.`);
  // "@now" is the moment of writing. A plan may have waited for a person since it was made.
  const now = `${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC`;
  return { ...plan, steps: JSON.parse(JSON.stringify(plan.steps), (key, value) => (value === '@now' ? now : value)) };
}

async function runSteps(auth, steps, place, tools, clock) {
  const end = clock() + TIME_LIMIT_MS;
  const results = [];
  const stop = (error) => ({ done: results.length, total: steps.length, results, error });
  for (const { do: name, log, ...args } of steps) {
    if (clock() > end) return stop('The work needs more time.');
    try {
      const out = await tools[name](auth, { ...args, ...place });
      if (log) await tools.append_records(auth, { workbook_id: place.workbook_id, tab: 'customer_drafts', rows: [{ ...log, draft_id: out.draft_id }] });
      results.push(out);
    } catch (err) {
      return stop(String(err?.message || err).slice(0, 300));
    }
  }
  return { done: results.length, total: steps.length, results };
}

/** The flow's own wording is only used when every step really happened. */
function worded(reply, { done, total, results, error }) {
  if (error) return `I could not finish that with the live systems. ${error.replace(/[<>|{}]/g, ' ')} ${done} of ${total} steps were completed. Ask again to finish the rest; nothing will be duplicated.`;
  return reply.replace('@moved_to_trash', () => String(results[0]?.moved_to_trash));
}

/** changes: {steps, reply?, only_if?: {deal, version}}. With a reply, the answer is text for the user; without one, the raw results. */
export async function runChanges(auth, { changes, ...place }, { tools = TOOLS, clock = Date.now, read = readLiveData } = {}) {
  const { steps, reply, only_if: condition } = readPlan(changes, tools);
  const answer = (outcome) => (typeof reply === 'string' ? worded(reply, outcome) : outcome);
  if (condition) {
    let versions;
    try { ({ versions } = await read(auth, place)); } catch (err) {
      return answer({ done: 0, total: steps.length, results: [], error: String(err?.message || err).slice(0, 300) });
    }
    if (!condition.version || versions[condition.deal] !== condition.version) {
      return `The records for ${condition.deal} changed while this was waiting. Nothing was assigned. Please ask for the review again.`;
    }
  }
  return answer(await runSteps(auth, steps, place, tools, clock));
}
