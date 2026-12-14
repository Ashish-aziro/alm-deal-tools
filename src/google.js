// Thin Google REST helpers. Tokens belong to the caller and live only for the duration of one request.
export class ToolError extends Error {}

const RETRY_MS = [1500, 5000, 12000, 20000]; // Google quotas are counted per minute
const STALL_RETRIES = 2;
const REPEATABLE_MS = 12000;
const ONCE_MS = 25000;
// Writes that end in the same state however often they run. Sends, drafts and new rows are not on this list.
const REPEATABLE_WRITE = /(\/modify|\/batchModify|\/trash|\/values:batch(Update|Clear))$/;
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

async function call(token, method, url, body) {
  if (!token) throw new ToolError('No Google access token was sent with this call.');
  const repeatable = method === 'GET' || REPEATABLE_WRITE.test(url);
  for (let attempt = 0, stalls = 0; ; attempt++) {
    let res, text;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(repeatable ? REPEATABLE_MS : ONCE_MS),
      });
      text = await res.text();
    } catch {
      if (repeatable && stalls++ < STALL_RETRIES) continue;
      throw Object.assign(new ToolError('Google did not answer in time.'), { unanswered: true });
    }
    if (res.ok) return text ? JSON.parse(text) : {};
    const limited = res.status === 429 || /rateLimitExceeded|quota exceeded/i.test(text);
    // A failed send may still have gone out, so server errors are only retried when repeating is harmless.
    const temporary = limited || (res.status >= 500 && repeatable);
    if (temporary && attempt < RETRY_MS.length) {
      await new Promise((done) => setTimeout(done, RETRY_MS[attempt]));
      continue;
    }
    if (limited) throw new ToolError("Google's per-minute limit was reached. Wait a minute.");
    let message = text;
    try { message = JSON.parse(text).error.message; } catch { /* keep the raw text */ }
    throw new ToolError(`Google ${method} failed (${res.status}): ${String(message).slice(0, 200)}`);
  }
}

/** Runs fn over items with at most `size` in flight, keeping order. */
export async function pooled(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export const gmail = (token) => ({
  get: (path) => call(token, 'GET', GMAIL + path),
  post: (path, body) => call(token, 'POST', GMAIL + path, body),
});

export const sheets = (token, bookId) => {
  if (!/^[\w-]{20,}$/.test(String(bookId || ''))) throw new ToolError('workbook_id is not a Google Sheets id.');
  const base = `${SHEETS}/${bookId}`;
  return {
    get: (path) => call(token, 'GET', base + path),
    post: (path, body) => call(token, 'POST', base + path, body),
  };
};
