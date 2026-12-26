#!/usr/bin/env node
/**
 * Context & Cache Guard - Zero-Tool MCP Stdio Keepalive & CDP Composer UI Injector
 *
 * Node.js 24 native ESM, zero external dependencies, zero temp/cache files written.
 * - Exposes an empty MCP server (`tools/list: []`) so Antigravity starts it automatically
 *   when the plugin is enabled and stops it cleanly when disabled or on app exit.
 * - Discovers the running Antigravity window via `DevToolsActivePort` (identity-verified via
 *   `/json/version`) and injects `scripts/handoff-ui-client.js` into eligible main pages.
 * - On clean shutdown (`stdin` close / SIGINT / SIGTERM), disposes the button only if this
 *   process still owns it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_JSON_PATH = path.resolve(__dirname, '..', 'plugin.json');
const CLIENT_SCRIPT_PATH = path.resolve(__dirname, 'handoff-ui-client.js');

const CLIENT_VERSION = '1.0.1';
const POLL_INTERVAL_MS = 3000;
const HTTP_TIMEOUT_MS = 1500;
const WS_TIMEOUT_MS = 2500;
const DEFAULT_MCP_VERSION = '2024-11-05';
const SUPPORTED_MCP_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const OWNER_TOKEN = `ccg-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;

function readServerVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(PLUGIN_JSON_PATH, 'utf8'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) return manifest.version.trim();
  } catch {}
  return '1.2.1';
}

function createClientLoader(filePath = CLIENT_SCRIPT_PATH, ownerToken = OWNER_TOKEN) {
  let lastMtimeMs = -1;
  let lastSize = -1;
  let cachedBundle = null;

  return function loadClientBundle() {
    try {
      const stat = fs.statSync(filePath);
      if (cachedBundle && stat.mtimeMs === lastMtimeMs && stat.size === lastSize) {
        return cachedBundle;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const rev = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
      const source =
        `window.__ccgHandoffInjectOwner=${JSON.stringify(ownerToken)};\n` +
        `window.__ccgHandoffInjectRev=${JSON.stringify(rev)};\n${raw}`;
      lastMtimeMs = stat.mtimeMs;
      lastSize = stat.size;
      cachedBundle = { source, rev, mtimeMs: stat.mtimeMs, size: stat.size };
      return cachedBundle;
    } catch {
      return cachedBundle;
    }
  };
}

function resolveDevToolsPortFiles() {
  const explicit = String(process.env.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicit) return [explicit];

  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      path.join(appData, 'Antigravity', 'DevToolsActivePort'),
      path.join(appData, 'Antigravity IDE', 'DevToolsActivePort')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      path.join(home, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
    );
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(
      path.join(xdg, 'Antigravity', 'DevToolsActivePort'),
      path.join(xdg, 'antigravity', 'DevToolsActivePort'),
      path.join(xdg, 'Antigravity IDE', 'DevToolsActivePort')
    );
  }
  return candidates;
}

function parsePortFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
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

async function fetchJson(url, timeoutMs = HTTP_TIMEOUT_MS) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function verifyCdpEndpoint(port, expectedWsPath) {
  try {
    const info = await fetchJson(`http://127.0.0.1:${port}/json/version`);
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

function isEligiblePageTarget(target) {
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

async function cdpEval(wsUrl, expression, awaitPromise = false) {
  let ws;
  try {
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), WS_TIMEOUT_MS);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = (e) => { clearTimeout(timer); reject(e?.error || new Error('ws error')); };
    });
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws eval timeout')), WS_TIMEOUT_MS);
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
    return result?.result?.result?.value;
  } finally {
    try { ws?.close(); } catch {}
  }
}

function isOneShotCliParent() {
  if (process.env.ANTIGRAVITY_CLI_ONESHOT === '1') return Promise.resolve(true);
  if (process.platform !== 'win32' || !process.ppid) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cmd = `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(process.ppid)}" | Select-Object -ExpandProperty CommandLine`;
    execFile('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 2500, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(false); return; }
      const line = String(stdout || '').trim();
      resolve(/\bagy(?:\.exe)?\b.*\s(?:-p|--print)\b/i.test(line));
    });
  });
}

function handleMcpMessage(msg, serverVersion) {
  if (!msg || typeof msg !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined) return null;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const reqVer = String(params?.protocolVersion || '').trim();
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: SUPPORTED_MCP_VERSIONS.has(reqVer) ? reqVer : DEFAULT_MCP_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'context-cache-guard-handoff-ui', version: serverVersion },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [] } };
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function discoverEligibleTargets() {
  const seenWs = new Set();
  const targets = [];
  for (const file of resolveDevToolsPortFiles()) {
    const desc = parsePortFile(file);
    if (!desc) continue;
    const valid = await verifyCdpEndpoint(desc.port, desc.browserWsPath);
    if (!valid) continue;
    try {
      const list = await fetchJson(`http://127.0.0.1:${desc.port}/json/list`);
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

async function runSyncPass(ownedTargets, clientBundle) {
  if (!clientBundle?.source) return;
  const targets = await discoverEligibleTargets();
  for (const t of targets) {
    const wsUrl = t.webSocketDebuggerUrl;
    try {
      const probe = await cdpEval(
        wsUrl,
        '(() => { const api = window.__ccgHandoffUi; const h = document.getElementById("ccg-handoff-host"); return { v: api?.version || "", o: api?.owner || "", r: api?.rev || "", m: Boolean(h?.isConnected) }; })()'
      );
      if (probe && probe.v === CLIENT_VERSION && probe.r === clientBundle.rev && probe.m) {
        ownedTargets.add(wsUrl);
        continue;
      }
      await cdpEval(wsUrl, clientBundle.source);
      ownedTargets.add(wsUrl);
    } catch {}
  }
}

async function disposeAllOwned(ownedTargets) {
  const tasks = [];
  for (const wsUrl of ownedTargets) {
    tasks.push(
      cdpEval(wsUrl, `window.__ccgHandoffUi?.owner === ${JSON.stringify(OWNER_TOKEN)} && window.__ccgHandoffUi.dispose(false)`).catch(() => {})
    );
  }
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((r) => setTimeout(r, 1200)),
  ]);
}

async function main() {
  const serverVersion = readServerVersion();
  const mode = process.argv.includes('--inject-once')
    ? 'inject-once'
    : process.argv.includes('--dispose-all')
      ? 'dispose-all'
      : 'mcp';

  if (mode === 'dispose-all') {
    const targets = await discoverEligibleTargets();
    await Promise.allSettled(targets.map((t) => cdpEval(t.webSocketDebuggerUrl, 'window.__ccgHandoffUi?.dispose?.(true)').catch(() => {})));
    return;
  }

  const loadClientBundle = createClientLoader();

  if (mode === 'inject-once') {
    const owned = new Set();
    const bundle = loadClientBundle();
    await runSyncPass(owned, bundle);
    process.stdout.write(`${JSON.stringify({ ok: Boolean(bundle), injected: owned.size, version: CLIENT_VERSION, rev: bundle?.rev || '', owner: OWNER_TOKEN })}\n`);
    return;
  }

  // MCP stdio keepalive mode
  let shuttingDown = false;
  let pollTimer = null;
  let syncing = false;
  const ownedTargets = new Set();

  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);

  function writeResponse(payload, activeMode) {
    const serialized = JSON.stringify(payload);
    if (activeMode === 'lsp') {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(serialized, 'utf8')}\r\n\r\n${serialized}`);
    } else {
      process.stdout.write(`${serialized}\n`);
    }
  }

  function handleParsed(parsed, activeMode) {
    if (Array.isArray(parsed)) {
      const replies = parsed.map((item) => handleMcpMessage(item, serverVersion)).filter(Boolean);
      if (replies.length > 0) writeResponse(replies, activeMode);
      return;
    }
    const reply = handleMcpMessage(parsed, serverVersion);
    if (reply) writeResponse(reply, activeMode);
  }

  process.stdin.on('data', (chunk) => {
    rawBuffer = Buffer.concat([rawBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (rawBuffer.length > 0) {
      const headerStr = rawBuffer.toString('utf8', 0, Math.min(rawBuffer.length, 64));
      if (/^Content-Length:/i.test(headerStr)) {
        framingMode = 'lsp';
        const sepIdx = rawBuffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) break;
        const header = rawBuffer.toString('utf8', 0, sepIdx);
        const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) { rawBuffer = rawBuffer.subarray(sepIdx + 4); continue; }
        const bodyLen = Number(lenMatch[1]);
        if (rawBuffer.length < sepIdx + 4 + bodyLen) break;
        const body = rawBuffer.toString('utf8', sepIdx + 4, sepIdx + 4 + bodyLen);
        rawBuffer = rawBuffer.subarray(sepIdx + 4 + bodyLen);
        try { handleParsed(JSON.parse(body), 'lsp'); } catch {}
      } else {
        const nlIdx = rawBuffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = rawBuffer.toString('utf8', 0, nlIdx).trim();
        rawBuffer = rawBuffer.subarray(nlIdx + 1);
        if (!line) continue;
        try { handleParsed(JSON.parse(line), framingMode); } catch {}
      }
    }
  });

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    await disposeAllOwned(ownedTargets);
    process.exit(0);
  }

  process.stdin.on('end', () => { void shutdown(); });
  process.stdin.on('close', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });

  const oneShot = await isOneShotCliParent();
  if (oneShot) return;

  const tick = async () => {
    if (shuttingDown || syncing) return;
    syncing = true;
    try {
      await runSyncPass(ownedTargets, loadClientBundle());
    } finally {
      syncing = false;
    }
  };

  void tick();
  pollTimer = setInterval(() => { void tick(); }, POLL_INTERVAL_MS);
  pollTimer.unref?.();
}

export { createClientLoader, handleMcpMessage, isEligiblePageTarget };

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch(() => {
    process.exit(1);
  });
}
