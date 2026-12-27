#!/usr/bin/env node
/**
 * Context & Cache Guard - Fixed-Command Handoff Conversation Launcher
 *
 * Node.js 24 native ESM, zero external dependencies, zero temp files written.
 * Designed so the CLI invocation stays byte-for-byte identical across all projects:
 *   node ~/.gemini/config/plugins/context-cache-guard/scripts/create-handoff.mjs
 * Allowing a single "Always allow" approval in Antigravity to cover all future /handoff calls.
 *
 * When invoked with no file argument, automatically locates the handoff markdown file via:
 *   1. Current turn (after latest USER_INPUT) write_file / edit_file to HANDOFF*.md in transcript.jsonl
 *      (scans tail 256 KB first, expanding to 1 MB if current turn boundary wasn't reached yet)
 *   2. Prior turn write in same transcript.jsonl ONLY if file mtime is within 10 minutes
 *   3. Safe directory fallback: most recently modified HANDOFF*.md in HANDOFF_DIR (default ~/.gemini/handoff) ONLY within 120s
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  cdpEval,
  discoverEligibleTargets,
} from './lib/cdp.mjs';
import {
  TAIL_BYTES,
  EXTENDED_TAIL_BYTES,
  HANDOFF_BASENAME_RE,
  WRITE_TOOL_NAMES,
  getEnvTranscriptPath,
  readTailResult,
  unwrapArgString,
  detectCurrentModel,
} from './lib/transcript.mjs';

const RPC_TIMEOUT_MS = 15000;
const CDP_DISPATCH_TIMEOUT_MS = 12000;
const PRIOR_TURN_MAX_AGE_MS = 10 * 60 * 1000;
const LATEST_DIR_MAX_AGE_MS = 120 * 1000;
const DEFAULT_HANDOFF_DIR = (process.env.HANDOFF_DIR || path.join(os.homedir(), '.gemini', 'handoff')).trim();

function parseArgs(argv) {
  const args = {
    handoffFile: '',
    title: '',
    model: '',
    prompt: '',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--model' && i + 1 < argv.length) {
      args.model = argv[++i];
    } else if (token === '--title' && i + 1 < argv.length) {
      args.title = argv[++i];
    } else if (token === '--prompt' && i + 1 < argv.length) {
      args.prompt = argv[++i];
    } else if (!token.startsWith('-') && !args.handoffFile) {
      args.handoffFile = token;
    }
  }
  return args;
}

function scanTranscriptForHandoff(tailText, priorTurnMaxAgeMs = PRIOR_TURN_MAX_AGE_MS) {
  if (!tailText) {
    return {
      currentTurnFile: '',
      priorTurnFile: '',
      stalePriorFile: '',
      stalePriorAgeSec: -1,
      sawUserInput: false,
    };
  }

  const lines = tailText.split(/\r?\n/);
  let sawUserInput = false;
  let priorTurnFile = '';
  let stalePriorFile = '';
  let stalePriorAgeSec = -1;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj?.type === 'USER_INPUT') {
      sawUserInput = true;
      continue;
    }

    if (obj?.type !== 'PLANNER_RESPONSE' || !Array.isArray(obj.tool_calls)) continue;

    for (let j = obj.tool_calls.length - 1; j >= 0; j--) {
      const tc = obj.tool_calls[j];
      if (!WRITE_TOOL_NAMES.has(tc?.name) || !tc?.args || typeof tc.args !== 'object') continue;
      const rawPath = tc.args.Path ?? tc.args.path ?? tc.args.TargetFile ?? tc.args.target_file ?? '';
      const candidate = unwrapArgString(String(rawPath));
      if (!candidate) continue;

      const absPath = path.resolve(candidate);
      if (!HANDOFF_BASENAME_RE.test(path.basename(absPath)) || !fs.existsSync(absPath)) continue;

      if (!sawUserInput) {
        return {
          currentTurnFile: absPath,
          priorTurnFile: '',
          stalePriorFile: '',
          stalePriorAgeSec: -1,
          sawUserInput: false,
        };
      }

      // 命中同会话更早轮次写入：校验磁盘 mtime 是否仍在 10 分钟安全时间窗内，防误拉早期旧交接文档
      try {
        const stat = fs.statSync(absPath);
        const ageMs = Date.now() - stat.mtimeMs;
        const ageSec = Math.max(0, Math.round(ageMs / 1000));
        if (ageMs <= priorTurnMaxAgeMs) {
          priorTurnFile = absPath;
        } else if (!stalePriorFile) {
          stalePriorFile = absPath;
          stalePriorAgeSec = ageSec;
        }
      } catch {
        // ignore stat failure
      }
      return {
        currentTurnFile: '',
        priorTurnFile,
        stalePriorFile,
        stalePriorAgeSec,
        sawUserInput: true,
      };
    }
  }

  return {
    currentTurnFile: '',
    priorTurnFile,
    stalePriorFile,
    stalePriorAgeSec,
    sawUserInput,
  };
}

function findRecentHandoffFileInDir(dirPath, maxAgeMs = LATEST_DIR_MAX_AGE_MS) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { file: '', staleCandidate: '', ageSec: -1 };
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { file: '', staleCandidate: '', ageSec: -1 };
  }

  let bestPath = '';
  let bestMtime = -1;
  for (const entry of entries) {
    if (!entry.isFile() || !HANDOFF_BASENAME_RE.test(entry.name)) continue;
    const fullPath = path.resolve(dirPath, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs > bestMtime) {
        bestMtime = stat.mtimeMs;
        bestPath = fullPath;
      }
    } catch {
      // ignore stat errors
    }
  }

  if (!bestPath) {
    return { file: '', staleCandidate: '', ageSec: -1 };
  }

  const ageMs = Date.now() - bestMtime;
  const ageSec = Math.max(0, Math.round(ageMs / 1000));
  if (ageMs <= maxAgeMs) {
    return { file: bestPath, staleCandidate: '', ageSec };
  }
  return { file: '', staleCandidate: bestPath, ageSec };
}

function resolveHandoffFile(cliFile, transcriptPath, initialTail, hasFallbackText) {
  if (cliFile) {
    return { file: cliFile, resolvedBy: 'cli', tailText: initialTail.text };
  }

  let activeTailText = initialTail.text;
  let scan = scanTranscriptForHandoff(activeTailText);
  if (scan.currentTurnFile) {
    return { file: scan.currentTurnFile, resolvedBy: 'transcript', tailText: activeTailText };
  }

  // 若 256 KB 尚未扫到本轮 USER_INPUT 边界（或尚未命中任何写入）且存在截断，二次扩扫至 1 MB
  let usedExtended = false;
  if (
    initialTail.truncated &&
    (!scan.sawUserInput || (!scan.priorTurnFile && !scan.stalePriorFile))
  ) {
    const extendedTail = readTailResult(transcriptPath, EXTENDED_TAIL_BYTES);
    if (extendedTail.text && extendedTail.text.length > activeTailText.length) {
      activeTailText = extendedTail.text;
      scan = scanTranscriptForHandoff(activeTailText);
      usedExtended = true;
      if (scan.currentTurnFile) {
        return { file: scan.currentTurnFile, resolvedBy: 'transcript-1m', tailText: activeTailText };
      }
    }
  }

  if (scan.priorTurnFile) {
    return {
      file: scan.priorTurnFile,
      resolvedBy: usedExtended ? 'transcript-prior-1m' : 'transcript-prior',
      tailText: activeTailText,
    };
  }

  if (hasFallbackText) {
    return { file: '', resolvedBy: 'none', tailText: activeTailText };
  }

  const fromDir = findRecentHandoffFileInDir(DEFAULT_HANDOFF_DIR, LATEST_DIR_MAX_AGE_MS);
  if (fromDir.file) {
    return { file: fromDir.file, resolvedBy: 'recent-dir', tailText: activeTailText };
  }

  if (scan.stalePriorFile) {
    throw new Error(
      `No HANDOFF write in current turn; latest historical write in transcript (${path.basename(scan.stalePriorFile)}) ` +
      `was modified ${scan.stalePriorAgeSec}s ago (exceeds ${PRIOR_TURN_MAX_AGE_MS / 1000}s prior-turn safety window). ` +
      `Write or update the HANDOFF file in a prior step before running create-handoff.mjs.`
    );
  }

  if (fromDir.staleCandidate) {
    throw new Error(
      `No HANDOFF file write detected in current transcript, and the latest file in ${DEFAULT_HANDOFF_DIR} ` +
      `(${path.basename(fromDir.staleCandidate)}) was modified ${fromDir.ageSec}s ago (exceeds ${LATEST_DIR_MAX_AGE_MS / 1000}s safety window). ` +
      `Ensure write_file completes in a prior turn before running create-handoff.mjs.`
    );
  }

  throw new Error(`No HANDOFF file found in current transcript or ${DEFAULT_HANDOFF_DIR}.`);
}

function extractH1Title(content) {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let fallbackH1 = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const handoffH1 = line.match(/^#\s+HANDOFF\s*[:：]\s*(.+)$/i);
    if (handoffH1) {
      return handoffH1[1].trim();
    }
    if (!fallbackH1 && i < 20) {
      const genericH1 = line.match(/^#\s+(.+)$/);
      if (genericH1) {
        fallbackH1 = genericH1[1].trim();
      }
    }
  }
  return fallbackH1;
}

function extractSlugFromPath(absPath) {
  const base = path.basename(absPath);
  const m = base.match(/^HANDOFF-([^\\/]+)\.md$/i);
  return m ? m[1].toLowerCase() : '';
}

function parseHandoffFile(handoffFile) {
  if (!handoffFile) return { absPath: '', slug: '', title: '', model: '', prompt: '' };
  const absPath = path.resolve(handoffFile);
  if (!fs.existsSync(absPath)) {
    throw new Error(`HANDOFF file not found: ${absPath}`);
  }

  const content = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
  const modelMatch = content.match(/<!--\s*handoff-model\s*:\s*([^\r\n]+?)\s*-->/i);
  const titleMatch = content.match(/<!--\s*handoff-title\s*:\s*([^\r\n]+?)\s*-->/i);
  const promptMatch = content.match(/<!--\s*handoff-prompt\s*:\s*([^\r\n]+?)\s*-->/i);
  const h1Title = extractH1Title(content);

  let title = (titleMatch?.[1] || h1Title || 'Handoff Session').trim();
  if (!/handoff/i.test(title)) {
    title = `${title} (Handoff)`;
  }

  return {
    absPath,
    slug: extractSlugFromPath(absPath),
    title,
    model: modelMatch?.[1]?.trim() || '',
    prompt: promptMatch?.[1]?.trim() || '',
  };
}

function toFileUrl(absPath) {
  return pathToFileURL(absPath).href;
}

async function callConversationRpc(lsAddr, csrfToken, method, body) {
  const endpoint = `http://${lsAddr}/product.v1.ConversationService/${method}`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
  };
  if (csrfToken) {
    headers['x-antigravity-csrf-token'] = csrfToken;
  }

  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err?.name || '';
    const msg = err?.message || String(err);
    const causeCode = err?.cause?.code || '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error(
        `${method} timed out after ${RPC_TIMEOUT_MS}ms (server may still have processed the request; verify before retrying).`
      );
    }
    if (causeCode === 'ECONNREFUSED' || /ECONNREFUSED/i.test(msg)) {
      throw new Error(
        `${method} connection refused at ${lsAddr} (possible terminal sandbox block or Language Server unavailable).`
      );
    }
    throw new Error(`${method} network error at ${lsAddr}: ${msg}`);
  }

  const text = await resp.text();
  if (!resp.ok) {
    if (resp.status === 403 && /not allowed for HTTP/i.test(text)) {
      throw new Error(`${method} blocked by terminal sandbox (HTTP 403): rerun outside sandbox. Detail: ${text.slice(0, 200)}`);
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`${method} rejected (HTTP ${resp.status}, check CSRF token/sandbox): ${text.slice(0, 200)}`);
    }
    throw new Error(`${method} HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON response from ${method}: ${text.slice(0, 300)}`);
  }
}

async function fetchSourceConversationContext(lsAddr, csrfToken, sourceConvId) {
  if (!lsAddr || !sourceConvId) {
    return { projectId: '', environmentId: '', conversationGroupId: '' };
  }
  try {
    const data = await callConversationRpc(lsAddr, csrfToken, 'GetConversation', {
      conversationId: sourceConvId,
    });
    const conv = data?.conversation || data || {};
    const metadata = conv.metadata || {};
    const annotations = conv.annotations || {};
    return {
      projectId: typeof metadata.projectId === 'string' ? metadata.projectId.trim() : '',
      environmentId: typeof metadata.environmentId === 'string' ? metadata.environmentId.trim() : '',
      conversationGroupId:
        typeof annotations.conversationGroupId === 'string' ? annotations.conversationGroupId.trim() : '',
    };
  } catch {
    // Non-fatal: fail open and rely on environment variables
    return { projectId: '', environmentId: '', conversationGroupId: '' };
  }
}

function buildCreateRequestBody({ title, model, tags, effectiveProjectId, environmentId }) {
  // Intentionally omit `prompt`: CreateConversation does not accept full `cascadeConfig` or
  // `customAgentSpec` (surface=HUB), so starting Turn 1 via CreateConversation produces a
  // stripped static prefix that resets Prompt Cache to 0% on Turn 2. Instead we create an empty
  // conversation here and dispatch Turn 1 losslessly via the live Antigravity renderer RPC.
  const requestBody = {
    title,
    model,
    tags,
  };
  if (effectiveProjectId) {
    requestBody.projectId = effectiveProjectId;
    if (environmentId) {
      requestBody.environmentId = environmentId;
    }
  }
  return requestBody;
}

function buildStandaloneCdpDispatchExpr(opts) {
  return `(async (opts) => {
    try {
      if (typeof window !== 'undefined' && typeof window.__ccgHandoffUi?.sendHandoffInitialMessage === 'function') {
        return await window.__ccgHandoffUi.sendHandoffInitialMessage(opts);
      }
      const doc = document;
      const isComplete = (cfg) => {
        if (!cfg || typeof cfg !== 'object') return false;
        const p = cfg.plannerConfig;
        if (!p || typeof p !== 'object') return false;
        if (cfg.checkpointConfig && typeof cfg.checkpointConfig === 'object') return true;
        if (cfg.executorConfig && typeof cfg.executorConfig === 'object' && Object.keys(cfg.executorConfig).length > 0) return true;
        return Object.keys(p).some((k) => k !== 'planModel' && p[k] !== undefined && p[k] !== null);
      };
      const isValidSpec = (spec) => {
        if (!spec || typeof spec !== 'object') return false;
        if (spec.config?.case === 'builtinAgent') {
          const at = spec.config.value?.agentType;
          if (at?.case === 'defaultAgent') {
            const s = Number(at.value?.surface ?? 0);
            if (!Number.isFinite(s) || s <= 0) return false;
          }
        }
        return Object.keys(spec).length > 0;
      };
      const parseNum = (v) => {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
        if (typeof v === 'string' && /^\\d+$/.test(v.trim())) {
          const n = Number(v.trim());
          return Number.isFinite(n) && n > 0 ? n : null;
        }
        return null;
      };
      const anchors = [
        doc.querySelector('[data-testid="agent-input-box"]'),
        doc.querySelector('[data-testid="conversation-view"]'),
        doc.getElementById('root'),
      ].filter(Boolean);
      let ls = null, store = null, resolveConfigFn = null, directCfg = null, liveSpec = null;
      const seen = new Set();
      const q = [];
      const inspectObj = (c) => {
        if (!c || typeof c !== 'object') return;
        if (!ls && typeof c.sendUserCascadeMessage === 'function') ls = c;
        if (!ls && typeof c.languageServerClient?.sendUserCascadeMessage === 'function') ls = c.languageServerClient;
        if (!store && typeof c.getState === 'function' && typeof c.dispatch === 'function') store = c;
      };
      for (const a of anchors) {
        for (const k in a) {
          if (!k.startsWith('__reactFiber') && !k.startsWith('__reactContainer')) continue;
          const f0 = a[k];
          if (!f0 || typeof f0 !== 'object') continue;
          const start = f0.current && typeof f0.current === 'object' ? f0.current : f0;
          q.push(start);
          for (let f = start, h = 0; f && h < 45; f = f.return, h += 1) {
            if (seen.has(f)) continue;
            seen.add(f);
            const p = f.memoizedProps;
            if (p && typeof p === 'object') {
              for (const c of [p, p.value, p.client, p.store, p.manager, p.agentManager]) inspectObj(c);
            }
            if (f.stateNode && typeof f.stateNode === 'object') {
              inspectObj(f.stateNode);
              inspectObj(f.stateNode.store);
            }
            let dep = f.dependencies?.firstContext;
            for (let i = 0; dep && i < 24; dep = dep.next, i += 1) {
              inspectObj(dep.memoizedValue);
              inspectObj(dep.context?._currentValue);
            }
            let st = f.memoizedState;
            for (let idx = 0; st && idx < 6000; st = st.next, idx += 1) {
              const m = st.memoizedState;
              const val = Array.isArray(m) ? m[0] : m;
              if (!val || typeof val !== 'object') continue;
              if (!resolveConfigFn && typeof val.resolveConfig === 'function') resolveConfigFn = val.resolveConfig;
              if (!directCfg && val.$typeName === 'exa.cortex_pb.CascadeConfig' && isComplete(val)) directCfg = val;
              if (!liveSpec && val.customAgentSpec?.config?.case === 'builtinAgent' && isValidSpec(val.customAgentSpec)) liveSpec = val.customAgentSpec;
              if (!liveSpec && val.$typeName === 'exa.cortex_pb.CustomAgentSpec' && isValidSpec(val)) liveSpec = val;
            }
          }
        }
      }
      for (let i = 0; i < q.length && seen.size < 600 && (!ls || !store); i += 1) {
        const f = q[i];
        if (!f) continue;
        if (!seen.has(f)) {
          seen.add(f);
          const p = f.memoizedProps;
          if (p && typeof p === 'object') {
            for (const c of [p, p.value, p.client, p.store, p.manager, p.agentManager]) inspectObj(c);
          }
          if (f.stateNode && typeof f.stateNode === 'object') {
            inspectObj(f.stateNode);
            inspectObj(f.stateNode.store);
          }
          let dep = f.dependencies?.firstContext;
          for (let j = 0; dep && j < 24; dep = dep.next, j += 1) {
            inspectObj(dep.memoizedValue);
            inspectObj(dep.context?._currentValue);
          }
        }
        if (f.child && !seen.has(f.child)) q.push(f.child);
        if (f.sibling && !seen.has(f.sibling)) q.push(f.sibling);
      }
      if (!ls || typeof ls.sendUserCascadeMessage !== 'function') return { ok: false, reason: 'no-ls-client' };
      let cascadeConfig = null;
      if (resolveConfigFn) {
        try { const r = resolveConfigFn({}); if (isComplete(r)) cascadeConfig = r; } catch {}
      }
      if (!cascadeConfig && isComplete(directCfg)) cascadeConfig = directCfg;
      if (!cascadeConfig) return { ok: false, reason: 'incomplete-cascade-config' };
      if (!isValidSpec(liveSpec)) return { ok: false, reason: 'missing-valid-agent-spec' };

      let numericModel = parseNum(opts.model);
      const want = String(opts.model || '').trim().toLowerCase();
      if (numericModel === null && want && typeof ls.listAvailableModels === 'function') {
        try {
          const am = await ls.listAvailableModels({});
          for (const m of am?.models || []) {
            if (String(m?.modelId || '').toLowerCase() === want || String(m?.displayName || '').toLowerCase() === want) {
              numericModel = parseNum(m?.model);
              if (numericModel !== null) break;
            }
          }
        } catch {}
      }
      if (numericModel === null && opts.targetCascadeId && typeof ls.getCascadeTrajectory === 'function') {
        try {
          const tr = await ls.getCascadeTrajectory({ cascadeId: opts.targetCascadeId });
          numericModel = parseNum(tr?.trajectory?.metadata?.staticConfig?.config?.value?.model);
        } catch {}
      }
      const isExplicit = (opts.modelResolvedBy === 'cli' || opts.modelResolvedBy === 'comment') && Boolean(want);
      if (numericModel === null && !isExplicit && opts.sourceCascadeId) {
        const st = store?.getState?.();
        const byConv = st?.modelSelection?.byConversation?.[opts.sourceCascadeId]
          || st?.modelSelection?.byConversation?.[String(opts.sourceCascadeId).toLowerCase()];
        numericModel = parseNum(byConv?.model ?? byConv?.value);
      }
      if (isExplicit && numericModel === null) return { ok: false, reason: 'unresolved-model-override' };

      let finalConfig = cascadeConfig;
      if (numericModel !== null && cascadeConfig.plannerConfig?.planModel !== numericModel) {
        const nextPlanner = { ...cascadeConfig.plannerConfig, planModel: numericModel };
        delete nextPlanner.planExecuteConfig;
        delete nextPlanner.customModelInfoOverride;
        finalConfig = { ...cascadeConfig, plannerConfig: nextPlanner };
        delete finalConfig.checkpointConfig;
      }
      let finalSpec = liveSpec;
      const hasPlanExec = Boolean(finalConfig.plannerConfig?.planExecuteConfig?.executionModel);
      if (!hasPlanExec && finalSpec.config?.case === 'builtinAgent' && finalSpec.config.value?.agentType?.case === 'defaultAgent' && finalSpec.config.value.agentType.value?.planExecute) {
        finalSpec = {
          ...finalSpec,
          config: {
            ...finalSpec.config,
            value: {
              ...finalSpec.config.value,
              agentType: {
                ...finalSpec.config.value.agentType,
                value: { ...finalSpec.config.value.agentType.value, planExecute: false },
              },
            },
          },
        };
      }
      await ls.sendUserCascadeMessage({
        cascadeId: opts.targetCascadeId,
        items: [{ chunk: { case: 'text', value: opts.text } }],
        media: [],
        cascadeConfig: finalConfig,
        customAgentSpec: finalSpec,
        deliveryStrategy: 1,
      });
      return {
        ok: true,
        method: 'cdp-standalone-rpc',
        configSource: 'fiber-live',
        planModel: finalConfig.plannerConfig?.planModel ?? null,
        surface: finalSpec.config?.value?.agentType?.value?.surface ?? null,
      };
    } catch (err) {
      return { ok: false, reason: 'cdp-eval-error', error: String(err?.message || err).slice(0, 240) };
    }
  })(${JSON.stringify(opts)})`;
}

async function dispatchInitialMessageViaCdp(
  opts,
  deps = { discoverEligibleTargets, cdpEval }
) {
  const discover = deps.discoverEligibleTargets || discoverEligibleTargets;
  const evalFn = deps.cdpEval || cdpEval;
  let targets = [];
  try {
    targets = await discover();
  } catch (err) {
    return { ok: false, reason: 'cdp-discovery-error', error: String(err?.message || err) };
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, reason: 'no-cdp-target' };
  }

  const srcLower = String(opts?.sourceCascadeId || '').trim().toLowerCase();
  const ordered = [...targets].sort((a, b) => {
    const aMatch = srcLower && String(a?.url || '').toLowerCase().includes(srcLower) ? 1 : 0;
    const bMatch = srcLower && String(b?.url || '').toLowerCase().includes(srcLower) ? 1 : 0;
    return bMatch - aMatch;
  });

  const expr = buildStandaloneCdpDispatchExpr(opts);
  let lastFailure = { ok: false, reason: 'cdp-dispatch-failed' };

  for (const target of ordered) {
    const wsUrl = target?.webSocketDebuggerUrl;
    if (!wsUrl) continue;
    try {
      const res = await evalFn(wsUrl, expr, true, CDP_DISPATCH_TIMEOUT_MS);
      if (res && res.ok === true) {
        return res;
      }
      if (res && typeof res === 'object') {
        lastFailure = res;
      }
    } catch (err) {
      lastFailure = { ok: false, reason: 'cdp-eval-error', error: String(err?.message || err).slice(0, 240) };
    }
  }
  return lastFailure;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const transcriptPath = getEnvTranscriptPath();
  const initialTail = readTailResult(transcriptPath, TAIL_BYTES);
  const hasFallbackText = Boolean(args.title || args.prompt);
  const resolved = resolveHandoffFile(args.handoffFile, transcriptPath, initialTail, hasFallbackText);
  const fileInfo = parseHandoffFile(resolved.file);

  const title = (args.title || fileInfo.title || 'Handoff Session').trim();

  let model = '';
  let modelResolvedBy = 'fallback';
  if (args.model) {
    model = args.model.trim();
    modelResolvedBy = 'cli';
  } else if (fileInfo.model) {
    model = fileInfo.model.trim();
    modelResolvedBy = 'comment';
  } else {
    const fromTranscript = detectCurrentModel(resolved.tailText);
    if (fromTranscript) {
      model = fromTranscript;
      modelResolvedBy = 'transcript';
    } else {
      model = 'pro';
      modelResolvedBy = 'fallback';
    }
  }

  const fallbackPrompt = (
    args.prompt ||
    fileInfo.prompt ||
    (fileInfo.absPath
      ? `请先阅读 ${fileInfo.absPath}，按第 5 节清单精准读取必读文件（勿泛读无关文件），严格遵守第 3 节负约束，核对当前环境状态后直接按第 6 节下一步动作执行。`
      : '请基于当前交接信息，严格遵守负约束并直接执行下一步动作。')
  ).trim();

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const sourceConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const envProjectId = (process.env.ANTIGRAVITY_PROJECT_ID || '').trim();

  const sourceCtx = await fetchSourceConversationContext(lsAddr, csrfToken, sourceConvId);
  const effectiveProjectId =
    (envProjectId && envProjectId !== 'outside-of-project' ? envProjectId : '') ||
    (sourceCtx.projectId && sourceCtx.projectId !== 'outside-of-project' ? sourceCtx.projectId : '');

  const tags = ['handoff'];
  if (fileInfo.slug && !tags.includes(fileInfo.slug)) {
    tags.push(fileInfo.slug);
  }

  const requestBody = buildCreateRequestBody({
    title,
    model,
    tags,
    effectiveProjectId,
    environmentId: sourceCtx.environmentId,
  });

  const endpoint = `http://${lsAddr}/product.v1.ConversationService/CreateConversation`;

  if (args.dryRun) {
    process.stdout.write(`${JSON.stringify({
      dryRun: true,
      endpoint,
      hasCsrfToken: Boolean(csrfToken),
      resolvedBy: resolved.resolvedBy,
      modelResolvedBy,
      launchStrategy: 'empty-create-plus-cdp-rpc',
      handoffPath: fileInfo.absPath || null,
      handoffUrl: fileInfo.absPath ? toFileUrl(fileInfo.absPath) : null,
      sourceConversationId: sourceConvId || null,
      conversationGroupId: sourceCtx.conversationGroupId || null,
      requestBody,
      initialPrompt: fallbackPrompt,
    }, null, 2)}\n`);
    return;
  }

  if (!lsAddr) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS is not set in environment.');
  }

  const data = await callConversationRpc(lsAddr, csrfToken, 'CreateConversation', requestBody);
  const conv = data.conversation || data;
  const id = conv?.id || '';
  if (!id) {
    throw new Error(`Missing conversation.id in response: ${JSON.stringify(data).slice(0, 300)}`);
  }

  let groupInherited = false;
  if (sourceCtx.conversationGroupId) {
    try {
      await callConversationRpc(lsAddr, csrfToken, 'UpdateConversation', {
        conversationId: id,
        annotations: {
          conversationGroupId: sourceCtx.conversationGroupId,
        },
      });
      groupInherited = true;
    } catch {
      groupInherited = false;
    }
  }

  const dispatchRes = await dispatchInitialMessageViaCdp({
    targetCascadeId: id,
    sourceCascadeId: sourceConvId || '',
    text: fallbackPrompt,
    model,
    modelResolvedBy,
  });

  const initialMessageSent = Boolean(dispatchRes?.ok);

  process.stdout.write(`${JSON.stringify({
    id,
    title,
    model,
    modelResolvedBy,
    projectId: requestBody.projectId || null,
    environmentId: requestBody.environmentId || null,
    conversationGroupId: groupInherited ? sourceCtx.conversationGroupId : null,
    tags,
    resolvedBy: resolved.resolvedBy,
    initialMessageSent,
    launchMethod: initialMessageSent ? (dispatchRes.method || 'cdp-host-rpc') : 'empty-conversation-fallback',
    configSource: initialMessageSent ? (dispatchRes.configSource || null) : null,
    resolvedPlanModel: initialMessageSent ? (dispatchRes.planModel ?? null) : null,
    agentSurface: initialMessageSent ? (dispatchRes.surface ?? null) : null,
    ...(initialMessageSent ? {} : {
      launchFallbackReason: dispatchRes?.reason || 'cdp-unavailable',
      ...(dispatchRes?.error ? { launchFallbackError: dispatchRes.error } : {}),
    }),
    handoffPath: fileInfo.absPath || null,
    handoffLink: fileInfo.absPath ? `[${path.basename(fileInfo.absPath)}](${toFileUrl(fileInfo.absPath)})` : null,
    conversationLink: `[${title}](conversation://${id})`,
    fallbackPrompt,
  }, null, 2)}\n`);
}

export {
  parseArgs,
  buildCreateRequestBody,
  buildStandaloneCdpDispatchExpr,
  dispatchInitialMessageViaCdp,
};

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`[create-handoff] ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
