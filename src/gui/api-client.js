/* The GUI's one HTTP seam, in its own module so a test can drive it.
 *
 * `app.js` is loaded as `<script type="module">` (`index.html:490`), the package is
 * `"type": "module"`, and the API server serves every file under `src/gui/`
 * (`src/interfaces/api-server.js:567-577`) — so this module reaches a browser the
 * same way `app.js` does, and `node:test` can import it with no DOM. That is the
 * point of the split: the request ceiling was readable before and observable not
 * at all, which is how #70 survived a read of the load path.
 *
 * Nothing here touches `document` or `window`. `app.js` passes the base URL and the
 * desktop token in, so "which server, and may I POST" stays in the file that knows
 * about the shell's flag.
 */

/** The cap every route gets. Short on purpose: a dead route should not hang the UI. */
export const DEFAULT_TIMEOUT_MS = 15000;

/**
 * The cap a model load gets.
 *
 * The server allows a load to take 180 s on Ollama (`src/adapters/tagging/ollama.js:29`)
 * and 120 s on LM Studio (`src/adapters/tagging/index.js:288-292`), and
 * `POST /api/tagging/models/load` answers only when the load is over. A browser that
 * gave up at 15 s while the server kept loading was #70: "Load failed: Request timed
 * out (15s)" on a box whose model landed seconds later, and **Run task** returning
 * before the first completion because it awaits the load. `test/gui-client.test.mjs`
 * fails if this ever drops below either server ceiling.
 */
export const MODEL_LOAD_TIMEOUT_MS = 180000;

/** `15000` → `"15s"`, `250` → `"250ms"` — a message names the wait it was given. */
export const fmtTimeout = (ms) => (ms >= 1000 ? Math.round(ms / 1000) + "s" : ms + "ms");

/**
 * One request, with its own ceiling.
 *
 * Throws the server's `error` string, the status line, or `Request timed out (…s)` —
 * never the bare `AbortError`, which says nothing to a person reading a toast.
 * `fetchImpl` is a seam for the test; the browser passes nothing.
 */
export async function request({
  method, url, body, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch,
}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (token && method === "POST") headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(url, {
      method, signal: ctrl.signal,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = {};
    if (text) { try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; } }
    if (!res.ok) throw new Error(data.error || res.status + " " + res.statusText);
    return data;
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`Request timed out (${fmtTimeout(timeoutMs)})`);
    throw err;
  } finally { clearTimeout(t); }
}
