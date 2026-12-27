import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  unwrapArgString,
  detectCurrentModel,
  parseLastTwoPlannerResponses,
  loadPlannerWindow,
} from '../scripts/lib/transcript.mjs';
import {
  createClientLoader,
  handleMcpMessage,
  isEligiblePageTarget,
} from '../scripts/handoff-ui-mcp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const MONITOR_SCRIPT = path.join(ROOT, 'scripts', 'context-monitor.mjs');
const MCP_SCRIPT = path.join(ROOT, 'scripts', 'handoff-ui-mcp.mjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makePlannerLine({ input, cache = 0, output = 100, model = 'gemini-test', ts, status = 'DONE' }) {
  return JSON.stringify({
    type: 'PLANNER_RESPONSE',
    status,
    input_tokens: input,
    cache_read_tokens: cache,
    output_tokens: output,
    model,
    created_at: ts,
  });
}

function runMonitor(payload) {
  const res = spawnSync(process.execPath, [MONITOR_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim() || '{}');
}

test('transcript: unwrapArgString and detectCurrentModel', () => {
  assert.equal(unwrapArgString('  "D:\\\\handoff\\\\a.md"  '), 'D:\\handoff\\a.md');
  assert.equal(unwrapArgString('plain/path.md'), 'plain/path.md');
  const lines = [
    makePlannerLine({ input: 1000, model: 'model-old', ts: '2026-12-26T00:00:00Z' }),
    makePlannerLine({ input: 1000, model: 'model-done', ts: '2026-12-26T00:01:00Z', status: 'DONE' }),
    makePlannerLine({ input: 1000, model: 'model-running', ts: '2026-12-26T00:02:00Z', status: 'RUNNING' }),
  ].join('\n');
  assert.equal(detectCurrentModel(lines), 'model-done');
});

test('transcript: loadPlannerWindow expands from 256 KB to 1 MB when prev is pushed out', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'transcript.jsonl');
    const prev = makePlannerLine({ input: 20_000, cache: 180_000, ts: '2026-12-26T01:00:00Z' });
    const hugeTool = JSON.stringify({ type: 'TOOL_RESULT', text: 'x'.repeat(280 * 1024) });
    const curr = makePlannerLine({ input: 10_000, cache: 250_000, ts: '2026-12-26T01:01:00Z' });
    fs.writeFileSync(file, `${prev}\n${hugeTool}\n${curr}\n`, 'utf8');

    const win = loadPlannerWindow(file, 256 * 1024, 1024 * 1024, true);
    assert.equal(win.expanded, true);
    assert.equal(win.hasKnownPrevBaseline, true);
    assert.equal(win.prev.ctx, 200_000);
    assert.equal(win.curr.ctx, 260_000);

    const parsed = parseLastTwoPlannerResponses(`${prev}\n${curr}`);
    assert.equal(parsed.prev.ctx, 200_000);
    assert.equal(parsed.curr.ctx, 260_000);
  });
});

test('context-monitor: PreInvocation fast path and cold /compact guard', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'transcript.jsonl');
    const oldTs = new Date(Date.now() - 120 * 60 * 1000).toISOString();
    fs.writeFileSync(file, `${makePlannerLine({ input: 10_000, cache: 180_000, ts: oldTs })}\n`, 'utf8');

    // invocationNum > 0 must short-circuit cleanly
    assert.deepEqual(runMonitor({
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      transcriptPath: file,
      lastUserInput: '/compact',
    }), {});

    // Cold /compact must terminate
    const blocked = runMonitor({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      transcriptPath: file,
      lastUserInput: '/compact',
    });
    assert.equal(blocked.terminationBehavior, 'terminate');
    assert.ok(blocked.injectSteps?.[0]?.errorMessage?.userMessage);

    // /compact force bypasses block
    const forced = runMonitor({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      transcriptPath: file,
      lastUserInput: '/compact force',
    });
    assert.deepEqual(forced, {});
  });
});

test('context-monitor: PostInvocation 240K notice, 320K auto-handoff, and cache drop', () => {
  withTempDir((dir) => {
    const t240 = path.join(dir, 't240.jsonl');
    fs.writeFileSync(t240, [
      makePlannerLine({ input: 10_000, cache: 210_000, ts: '2026-12-26T02:00:00Z' }),
      makePlannerLine({ input: 20_000, cache: 225_000, ts: '2026-12-26T02:01:00Z' }),
    ].join('\n'));
    const r240 = runMonitor({ hookEventName: 'PostInvocation', transcriptPath: t240, lastUserInput: 'continue' });
    assert.equal(r240.terminationBehavior, undefined);
    assert.match(r240.injectSteps[0].errorMessage.userMessage, /240K/);

    const t320 = path.join(dir, 't320.jsonl');
    fs.writeFileSync(t320, [
      makePlannerLine({ input: 10_000, cache: 290_000, ts: '2026-12-26T02:00:00Z' }),
      makePlannerLine({ input: 20_000, cache: 310_000, ts: '2026-12-26T02:01:00Z' }),
    ].join('\n'));
    const r320 = runMonitor({ hookEventName: 'PostInvocation', transcriptPath: t320, lastUserInput: 'continue' });
    assert.equal(r320.terminationBehavior, 'force_continue');
    assert.match(r320.injectSteps[0].systemMessage.systemMessage, /320K/);
    assert.equal(r320.injectSteps[0].systemMessage.metadata, undefined);

    const tDrop = path.join(dir, 'tdrop.jsonl');
    fs.writeFileSync(tDrop, [
      makePlannerLine({ input: 10_000, cache: 130_000, ts: '2026-12-26T02:00:00Z' }),
      makePlannerLine({ input: 145_000, cache: 5_000, ts: '2026-12-26T02:05:00Z' }),
    ].join('\n'));
    const rDrop = runMonitor({ hookEventName: 'PostInvocation', transcriptPath: tDrop, lastUserInput: 'next' });
    assert.match(rDrop.injectSteps[0].errorMessage.userMessage, /缓存击穿/);
  });
});

test('handoff-ui-mcp: mtime hot-reload updates revision hash when client changes', () => {
  withTempDir((dir) => {
    const clientFile = path.join(dir, 'client.js');
    fs.writeFileSync(clientFile, '/* v1 */ console.log(1);\n', 'utf8');
    const load = createClientLoader(clientFile, 'owner-test');

    const b1 = load();
    const b2 = load();
    assert.equal(b1.rev, b2.rev);
    assert.equal(b1, b2); // cached instance when mtime & size unchanged
    assert.match(b1.source, /window\.__ccgHandoffInjectRev=/);

    fs.writeFileSync(clientFile, '/* v2 modified */ console.log(2);\n', 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(clientFile, future, future);

    const b3 = load();
    assert.notEqual(b3.rev, b1.rev);
    assert.match(b3.source, /v2 modified/);
  });
});

test('handoff-ui-mcp: zero-tool MCP protocol and target filter', () => {
  const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, '1.2.1');
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, '1.2.1').result.tools, []);
  assert.deepEqual(handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, '1.2.1').result, {});
  assert.equal(handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }, '1.2.1').error.code, -32601);

  assert.equal(isEligiblePageTarget({
    type: 'page',
    url: 'vscode-file://vscode-app/out/workbench.html',
    title: 'Antigravity',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
  }), true);
  assert.equal(isEligiblePageTarget({
    type: 'page',
    url: 'devtools://devtools/bundled/inspector.html',
    title: 'DevTools',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2',
  }), false);

  // End-to-end stdio smoke check with one-shot flag so no CDP poll runs
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    '',
  ].join('\n');
  const res = spawnSync(process.execPath, [MCP_SCRIPT], {
    input: reqs,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, ANTIGRAVITY_CLI_ONESHOT: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1].result.tools, []);
});

function loadClientSandbox({ editorText = '', sendClearsEditor = true, ls = null, store = null, handoffInfo = null } = {}) {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'handoff-ui-client.js'), 'utf8');
  const cid = '084b4f03-3d03-462f-a200-d28d97a372d5';

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.style = {};
      this.attrs = new Map();
      this.listeners = new Map();
      this.classList = { contains: () => false, add: () => {}, remove: () => {} };
      this.textContent = '';
      this.id = '';
      this.className = '';
      this.disabled = false;
      this.isConnected = false;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (arr) this.listeners.set(type, arr.filter((f) => f !== fn));
    }
    dispatchEvent(ev) {
      for (const fn of this.listeners.get(ev?.type) || []) fn(ev);
      return true;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    appendChild(node) {
      node.parentElement = this;
      node.parentNode = this;
      node.isConnected = true;
      this.children.push(node);
      return node;
    }
    insertBefore(node, ref) {
      node.parentElement = this;
      node.parentNode = this;
      node.isConnected = true;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
        this.parentNode = null;
      }
    }
    contains(n) { return n === this || this.children.some((c) => c.contains?.(n)); }
    attachShadow() {
      const s = new FakeEl('#shadow');
      this.shadowRoot = s;
      return s;
    }
    getBoundingClientRect() { return { x: 100, y: 100, left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 }; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    focus() {}
    click() { this.dispatchEvent({ type: 'click', stopPropagation: () => {}, preventDefault: () => {} }); }
  }

  let sendClicked = 0;
  const editor = new FakeEl('TEXTAREA');
  editor.value = editorText;
  const sendBtn = new FakeEl('BUTTON');
  sendBtn.addEventListener('click', () => {
    sendClicked += 1;
    if (sendClearsEditor) editor.value = '';
  });
  const footer = new FakeEl('DIV');
  const box = new FakeEl('DIV');
  box.appendChild(editor);
  box.appendChild(sendBtn);
  box.appendChild(footer);
  box.querySelector = (sel) => {
    if (sel.includes('textarea')) return editor;
    if (sel.includes('input-send-button')) return sendBtn;
    return null;
  };
  const convView = new FakeEl('DIV');
  convView.setAttribute('data-cascade-id', cid);
  convView.setAttribute('data-active', 'true');
  convView.appendChild(box);
  convView.__reactFiber$test = {
    memoizedProps: {
      cascadeId: cid,
      languageServerClient: ls,
      store,
      slashCommandItems: handoffInfo ? [{ title: 'handoff', info: handoffInfo }] : [],
    },
    return: null,
  };

  footer.closest = (sel) => (sel.includes('agent-input-box') ? box : sel.includes('conversation-view') ? convView : null);
  box.closest = (sel) => (sel.includes('conversation-view') ? convView : null);

  const docEl = new FakeEl('HTML');
  const body = new FakeEl('BODY');
  docEl.appendChild(body);
  body.appendChild(convView);

  const doc = {
    documentElement: docEl,
    body,
    createElement: (t) => new FakeEl(t),
    createElementNS: (_ns, t) => new FakeEl(t),
    getElementById: (id) => (id === 'root' ? convView : null),
    querySelector: (sel) => {
      if (sel.includes('conversation-view')) return convView;
      if (sel.includes('agent-input-box') && sel.includes('textarea')) return editor;
      if (sel.includes('agent-input-box')) return box;
      if (sel.includes('input-send-button')) return sendBtn;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('input-footer')) return [footer];
      return [];
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    execCommand: () => false,
  };

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    document: doc,
    location: { pathname: `/c/${cid}` },
    innerWidth: 1280,
    innerHeight: 800,
    MutationObserver: FakeMutationObserver,
    Event: class { constructor(type) { this.type = type; } },
    InputEvent: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 255, 255)' }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    __ccgHandoffInjectOwner: 'test-owner',
    __ccgHandoffInjectRev: 'test-rev',
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(clientSrc, sandbox);
  return {
    api: sandbox.__ccgHandoffUi,
    cid,
    editor,
    getSendClicks: () => sendClicked,
    cleanup: () => sandbox.__ccgHandoffUi?.dispose?.(true),
  };
}

test('handoff-ui-client: Scheme A uses native composer when empty and never sends bare cascadeConfig', async () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'handoff-ui-client.js'), 'utf8');
  assert.doesNotMatch(clientSrc, /plannerConfig:\s*\{\s*planModel:\s*modelValue\s*\}\s*,\s*conversationHistoryConfig/);

  // 1. Empty composer -> native composer submit, 0 RPC calls
  let rpcCalls = [];
  const ls1 = {
    sendUserCascadeMessage: async (p) => { rpcCalls.push(p); },
  };
  const s1 = loadClientSandbox({ editorText: '', sendClearsEditor: true, ls: ls1 });
  try {
    const res = await s1.api.executeHandoff();
    assert.equal(res.ok, true);
    assert.equal(res.method, 'composer-click');
    assert.equal(s1.getSendClicks(), 1);
    assert.equal(rpcCalls.length, 0);
  } finally {
    s1.cleanup();
  }

  // 2. Draft present + full userConfig from getCascadeTrajectorySteps -> preserves full config & draft
  rpcCalls = [];
  const fullConfig = {
    plannerConfig: {
      planModel: 1532,
      conversational: { agenticMode: true },
      experimentalConfig: { flags: ['auto_run_safety_gate'] },
    },
    checkpointConfig: { enabled: true },
    conversationHistoryConfig: {},
  };
  const fullAgentSpec = { agentMode: 3 };
  const ls2 = {
    getCascadeTrajectorySteps: async () => ({
      steps: [
        { status: 'DONE', step: { case: 'userInput', value: { userConfig: fullConfig, userAgentSpec: fullAgentSpec } } },
      ],
    }),
    sendUserCascadeMessage: async (p) => { rpcCalls.push(p); },
  };
  const store2 = {
    getState: () => ({
      modelSelection: { byConversation: { '084b4f03-3d03-462f-a200-d28d97a372d5': { model: 1532 } } },
      trajectorySummaries: { summaries: { '084b4f03-3d03-462f-a200-d28d97a372d5': { stepCount: 60, lastUserInputStepIndex: 58 } } },
    }),
    dispatch: () => {},
  };
  const s2 = loadClientSandbox({
    editorText: 'my unsent draft',
    ls: ls2,
    store: store2,
    handoffInfo: { name: 'handoff', type: 2 },
  });
  try {
    const res = await s2.api.executeHandoff();
    assert.equal(res.ok, true);
    assert.equal(res.method, 'rpc-preserved-slash');
    assert.equal(res.configSource, 'ls-steps');
    assert.equal(s2.editor.value, 'my unsent draft');
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0].cascadeConfig, fullConfig);
    assert.deepEqual(rpcCalls[0].customAgentSpec, fullAgentSpec);
  } finally {
    s2.cleanup();
  }

  // 3. Draft present + passive tap captured full host config -> reuses captured config losslessly
  rpcCalls = [];
  const ls3 = {
    sendUserCascadeMessage: async (p) => { rpcCalls.push(p); },
  };
  const s3 = loadClientSandbox({ editorText: 'keep draft', ls: ls3, store: store2 });
  try {
    // Simulate a prior normal host send that passes through the passive tap
    await ls3.sendUserCascadeMessage({
      cascadeId: s3.cid,
      items: [{ chunk: { case: 'text', value: 'hello' } }],
      cascadeConfig: fullConfig,
      customAgentSpec: fullAgentSpec,
    });
    assert.equal(rpcCalls.length, 1);

    const res = await s3.api.executeHandoff();
    assert.equal(res.ok, true);
    assert.equal(res.configSource, 'captured-send');
    assert.equal(rpcCalls.length, 2);
    assert.deepEqual(rpcCalls[1].cascadeConfig, fullConfig);
    assert.deepEqual(rpcCalls[1].customAgentSpec, fullAgentSpec);
    assert.equal(s3.editor.value, 'keep draft');
  } finally {
    s3.cleanup();
  }

  // 4. Draft present + ONLY bare config available -> MUST ABORT (never destroy Prompt Cache)
  rpcCalls = [];
  const ls4 = {
    getCascadeTrajectorySteps: async () => ({
      steps: [
        { status: 'DONE', userInput: { userConfig: { plannerConfig: { planModel: 1532 }, conversationHistoryConfig: {} } } },
      ],
    }),
    sendUserCascadeMessage: async (p) => { rpcCalls.push(p); },
  };
  const s4 = loadClientSandbox({ editorText: 'draft without config', ls: ls4, store: store2 });
  try {
    assert.equal(s4.api._internal.isCompleteCascadeConfig({ plannerConfig: { planModel: 1532 }, conversationHistoryConfig: {} }), false);
    assert.equal(s4.api._internal.isCompleteCascadeConfig(fullConfig), true);
    const res = await s4.api.executeHandoff();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no-preserved-config-with-draft');
    assert.equal(rpcCalls.length, 0);
    assert.equal(s4.editor.value, 'draft without config');
  } finally {
    s4.cleanup();
  }
});
