import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
