// Who is calling. Either the caller brings its own short-lived Google tokens, or it sends the demo key and the
// server uses the Google access stored in its environment. A key caller can only reach the demo workbook and inbox.
import { createHash, timingSafeEqual } from 'node:crypto';

const SETTINGS = ['ALM_WORKBOOK_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_GMAIL_REFRESH_TOKEN', 'GOOGLE_DRIVE_REFRESH_TOKEN'];
const MIN_KEY = 24;
const EARLY_MS = 5 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 15000;
const LABEL_ROOT = 'ALM Deals';
const INBOX_TAG = 'alm-deals';

const refuse = (status, message) => Object.assign(new Error(message), { status });
const digest = (v) => createHash('sha256').update(String(v)).digest();
const tokens = new Map(); // refresh-token digest -> { value, expires }

async function accessToken(env, refresh) {
  const id = digest(refresh).toString('hex');
  const held = tokens.get(id);
  if (held && held.expires > Date.now()) return held.value;
  let res;
  try {
    res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: refresh, grant_type: 'refresh_token' }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch { throw refuse(502, 'Google sign-in did not answer in time.'); }
  const got = res.ok ? await res.json() : {};
  if (!got.access_token) throw refuse(502, `Google sign-in for the demo mailbox was refused (${res.status}).`);
  tokens.set(id, { value: got.access_token, expires: Date.now() + Number(got.expires_in || 0) * 1000 - EARLY_MS });
  return got.access_token;
}

export async function resolveAccess(headers, settings) {
  const env = Object.fromEntries(['ALM_DEMO_KEY', ...SETTINGS].map((name) => [name, String(settings[name] || '').trim()])); // pasted values
  const key = headers['x-alm-key'] ?? /^Bearer\s+(.*)$/i.exec(headers.authorization || '')?.[1];
  if (key === undefined) return { auth: { gmail: headers['x-gmail-token'], sheets: headers['x-sheets-token'] }, limits: {} };
  if (env.ALM_DEMO_KEY.length < MIN_KEY) throw refuse(503, `Demo-key access is not set up: ALM_DEMO_KEY needs at least ${MIN_KEY} characters.`);
  if (!timingSafeEqual(digest(key), digest(env.ALM_DEMO_KEY))) throw refuse(401, 'The demo key is not valid.');
  const missing = SETTINGS.filter((name) => !env[name]);
  if (missing.length) throw refuse(503, `Demo-key access is not set up: ${missing.join(', ')} missing on the server.`);
  const [gmail, sheets] = await Promise.all([accessToken(env, env.GOOGLE_GMAIL_REFRESH_TOKEN), accessToken(env, env.GOOGLE_DRIVE_REFRESH_TOKEN)]);
  return { auth: { gmail, sheets }, limits: { workbook_id: env.ALM_WORKBOOK_ID, label_root: LABEL_ROOT, inbox_tag: INBOX_TAG } };
}

/** Throws when a limited caller asks for another workbook, label or inbox. */
export function checkLimits(limits, args) {
  for (const [name, only] of Object.entries(limits)) {
    if (name in args && args[name] !== only) throw new Error(`The demo key can only be used with the demo ${name.replace('_', ' ')}.`);
  }
}
