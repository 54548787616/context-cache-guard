/**
 * Context & Cache Guard - Shared Chrome DevTools Protocol (CDP) Discovery & Eval Helpers
 *
 * Node.js 24 native ESM, zero external dependencies, zero temp files written.
 * Shared by both `handoff-ui-mcp.mjs` (UI injector) and `create-handoff.mjs` (lossless
 * initial-message dispatcher via live Antigravity renderer host RPC).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HTTP_TIMEOUT_MS = 1500;
export const DEFAULT_WS_TIMEOUT_MS = 2500;

export function resolveDevToolsPortFiles(
  env = process.env,
  platform = process.platform,
  homedir = os.homedir()
) {
  const explicit = String(env.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicit) return [explicit];

  const candidates = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
    candidates.push(
      path.join(appData, 'Antigravity', 'DevToolsActivePort'),
      path.join(appData, 'Antigravity IDE', 'DevToolsActivePort')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(homedir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      path.join(homedir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
    );
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(homedir, '.config');
    candidates.push(
      path.join(xdg, 'Antigravity', 'DevToolsActivePort'),
      path.join(xdg, 'antigravity', 'DevToolsActivePort'),
      path.join(xdg, 'Antigravity IDE', 'DevToolsActivePort')
    );
  }
  return candidates;
}

export function parsePortFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const port = Number(String(lines[0] || '').trim());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const browserWsPath = String(lines[1] || '').trim();
    return { port, browserWsPath: browserWsPath.startsWith('/') ? browserWsPath : '' };
  } catch {
    return null;
  }
}

export async function fetchJson(url, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function verifyCdpEndpoint(port, expectedWsPath, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  try {
    const info = await fetchJson(`http://127.0.0.1:${port}/json/version`, timeoutMs);
    const wsUrl = String(info?.webSocketDebuggerUrl || '');
    if (!wsUrl && !info?.Browser) return false;
    if (expectedWsPath && wsUrl) {
      const parsed = new URL(wsUrl);
      if (parsed.pathname !== expectedWsPath) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isEligiblePageTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  const wsUrl = String(target.webSocketDebuggerUrl).trim();
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(wsUrl)) return false;

  const url = String(target.url || '').trim();
  const title = String(target.title || '').trim();
  if (!url) return false;
  const low = url.toLowerCase();
  if (/^(?:devtools:\/\/|(?:data|about|chrome(?:-extension)?|edge|blob|plugin|agy-):)/.test(low)) return false;
  if (/^(?:untitled|launchpad)$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(low)) return false;
  if (String(target.parentId || '').trim() || /[?&]extension(?:View|Variant)=/i.test(url)) return false;
  if (/^vscode-file:\/\/vscode-app\/.+\/workbench(?:\.esm|-jetski-agent)?\.html(?:[?#]|$)/i.test(url)) return true;

  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i.exec(url);
  if (!m) return false;
  const pathname = (m[3] || '/').toLowerCase();
  if (/^\/(?:viewer(?:\/|$)|sandbox(?:\/|$)|stream(?:\/|$)|api(?:\/|$))/.test(pathname)) return false;
  if (/\bantigravity\b/i.test(title)) return true;
  if (m[1].toLowerCase() === 'https' && (!title || /^127\.0\.0\.1(?::\d+)?/.test(title))) return true;
  return false;
}

export async function cdpEval(
  wsUrl,
  expression,
  awaitPromise = false,
  timeoutMs = DEFAULT_WS_TIMEOUT_MS
) {
  let ws;
  try {
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = (e) => { clearTimeout(timer); reject(e?.error || new Error('ws error')); };
    });
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws eval timeout')), timeoutMs);
      const onMsg = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            ws.removeEventListener('message', onMsg);
            resolve(msg);
          }
        } catch {}
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise },
      }));
    });
    if (result?.result?.exceptionDetails) {
      const desc =
        result.result.exceptionDetails.exception?.description ||
        result.result.exceptionDetails.text ||
        'CDP evaluation exception';
      throw new Error(String(desc));
    }
    return result?.result?.result?.value;
  } finally {
    try { ws?.close(); } catch {}
  }
}

export async function discoverEligibleTargets(timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const seenWs = new Set();
  const targets = [];
  for (const file of resolveDevToolsPortFiles()) {
    const desc = parsePortFile(file);
    if (!desc) continue;
    const valid = await verifyCdpEndpoint(desc.port, desc.browserWsPath, timeoutMs);
    if (!valid) continue;
    try {
      const list = await fetchJson(`http://127.0.0.1:${desc.port}/json/list`, timeoutMs);
      if (!Array.isArray(list)) continue;
      for (const t of list) {
        if (!isEligiblePageTarget(t)) continue;
        if (seenWs.has(t.webSocketDebuggerUrl)) continue;
        seenWs.add(t.webSocketDebuggerUrl);
        targets.push(t);
      }
    } catch {}
  }
  return targets;
}
