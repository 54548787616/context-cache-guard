#!/usr/bin/env node
/**
 * Context & Cache Guard - Stateless Hook Monitor & CLI Status Inspector (Node.js 24 ESM, zero deps)
 *
 * - Reads tail 256 KB of transcriptPath (auto-expanding to 1 MB only when truncated window misses baseline).
 * - 100% stateless: reads/writes no cache or temp files.
 * - PreInvocation fast-path short-circuits invocationNum > 0 with zero disk I/O.
 * - Zero Prompt Cache disruption on routine notices (uses `errorMessage.userMessage` without `metadata`
 *   to avoid Antigravity ScrubInternalFields map<string,string> reflection panic).
 * - At 320K edge crossing, injects a one-shot auto-handoff instruction + `force_continue`.
 * - Supports `--status` CLI flag for instant read-only watermark & cache hit inspection.
 * - Fails open silently in hook mode: any unexpected error outputs {} with exit code 0.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TAIL_BYTES,
  EXTENDED_TAIL_BYTES,
  HANDOFF_BASENAME_RE,
  WRITE_TOOL_NAMES,
  getEnvTranscriptPath,
  unwrapArgString,
  loadPlannerWindow,
} from './lib/transcript.mjs';

// 可按需调整的阈值配置（当前为宽松档 + 320K 自动交接）
const CONFIG = {
  TAIL_BYTES,                       // 默认仅读取 transcript.jsonl 尾部 256 KB
  EXTENDED_TAIL_BYTES,              // 大步截断丢基线时自动扩扫上限：1 MB
  COLD_IDLE_MS: 90 * 60 * 1000,     // 冷缓存闲置判定阈值：90 分钟
  COLD_MIN_CTX: 150_000,            // 冷缓存防护最小上下文水位：150K tokens
  WARN_SOFT_CTX: 240_000,           // PostInvocation 温和提醒边沿（仅用户可见）：240K tokens
  AUTO_HANDOFF_CTX: 320_000,        // PostInvocation 自动交接边沿（模型感知 + force_continue）：320K tokens
  DROP_MIN_CTX: 120_000,            // 盘中缓存击穿播报最小水位：120K tokens
  DROP_HIT_RATE: 0.30,              // 缓存命中率击穿阈值：30%
  BUCKET_JUMP_DELTA: 50_000,        // 单步增量 >= 50K 视为大输入跨桶冷重建
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HANDOFF_SKILL_PATH = path.resolve(__dirname, '..', 'skills', 'handoff', 'SKILL.md');
const DEFAULT_HANDOFF_DIR = (process.env.HANDOFF_DIR || path.join(os.homedir(), '.gemini', 'handoff')).trim();

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function fmtK(tokens) {
  return `${Math.round(tokens / 1000)}K`;
}

function fmtPct(rate) {
  return `${(rate * 100).toFixed(1)}%`;
}

function getLastUserInput(payload) {
  if (typeof payload.lastUserInput === 'string') return payload.lastUserInput;
  if (typeof payload.last_user_input === 'string') return payload.last_user_input;
  return '';
}

function makeSystemStep(systemMessageText) {
  // 注意：Antigravity utils.ScrubInternalFields (proto_utils.go) 对 systemMessage.metadata
  // (map<string, string>) 存在反射 panic 隐患 ("type mismatch: cannot convert string to message")，
  // 因此不得附带 metadata 字段。
  return {
    systemMessage: {
      systemMessage: systemMessageText,
    },
  };
}

function makeErrorStep(userMessage) {
  return {
    errorMessage: {
      userMessage,
    },
  };
}

function makeInjectResult(steps, terminationBehavior = '') {
  if (!Array.isArray(steps) || steps.length === 0) return {};
  const out = { injectSteps: steps };
  if (terminationBehavior) {
    out.terminationBehavior = terminationBehavior;
  }
  return out;
}

function isHandoffUserIntent(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return false;
  const text = rawInput.trim();
  if (/^\s*\/handoff(?:\s|$)/i.test(text)) return true;
  if (/^(?:请|帮我|直接|现在|立即|马上|先)?(?:执行|做个?|生成|开始|进行|触发|跑一下)?\s*(?:\/?handoff|交接并?换新窗|交接换新窗|换新窗|开新会话|开个新窗)/i.test(text)) {
    return true;
  }
  if (/(?:生成|写|保存|输出).{0,8}交接文档.{0,12}(?:换新窗|开新窗|开新会话|新会话)/i.test(text)) {
    return true;
  }
  return false;
}

function hasRecentHandoffExecution(tailText) {
  if (!tailText) return false;
  const lines = tailText.split(/\r?\n/);
  let scannedPlanner = 0;

  for (let i = lines.length - 1; i >= 0 && scannedPlanner < 25; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    // 遇到本轮用户输入边界即停止，避免被更早轮次的历史交接影响
    if (obj?.type === 'USER_INPUT') break;
    if (obj?.type !== 'PLANNER_RESPONSE') continue;
    scannedPlanner++;

    if (!Array.isArray(obj.tool_calls)) continue;
    for (const tc of obj.tool_calls) {
      const name = tc?.name || '';
      const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
      if (name === 'run_command') {
        const cmd = unwrapArgString(String(args.CommandLine ?? args.command ?? ''));
        if (/create-handoff\.mjs/i.test(cmd)) return true;
      }
      if (WRITE_TOOL_NAMES.has(name)) {
        const rawPath = String(args.Path ?? args.path ?? args.TargetFile ?? args.target_file ?? '');
        const cleanPath = unwrapArgString(rawPath);
        if (cleanPath && HANDOFF_BASENAME_RE.test(path.basename(cleanPath))) return true;
      }
    }
  }
  return false;
}

function handlePreInvocation(payload, last) {
  if (!last || !Number.isFinite(last.ts)) return {};

  const idleMs = Date.now() - last.ts;
  if (idleMs < CONFIG.COLD_IDLE_MS || last.ctx < CONFIG.COLD_MIN_CTX) {
    return {};
  }

  const idleMin = Math.round(idleMs / 60_000);
  const rawInput = getLastUserInput(payload);

  const isCompact = /^\s*\/compact(?:\s|$)/i.test(rawInput);
  const hasForce = /\bforce\b/i.test(rawInput);
  const isHandoff = isHandoffUserIntent(rawInput);

  if (isCompact && !hasForce) {
    return makeInjectResult(
      [
        makeErrorStep(
          `[Context & Cache Guard] 已拦截冷缓存 /compact：当前会话已闲置约 ${idleMin} 分钟且上下文达 ${fmtK(last.ctx)}（上步缓存命中 ${fmtPct(last.hitRate)}），` +
          `Prompt Cache 大概率已失效。此时执行 /compact 将全量冷重算整段上下文，` +
          `建议改用 /handoff 生成交接文档并换新窗；若确需强制压缩，请执行 /compact force。`
        ),
      ],
      'terminate'
    );
  }

  if (!isHandoff && !isCompact) {
    return makeInjectResult([
      makeErrorStep(
        `[Context & Cache Guard · 冷缓存提醒] 当前会话已闲置约 ${idleMin} 分钟（上下文 ${fmtK(last.ctx)}），Prompt Cache 大概率已冷。` +
        `切勿执行 /compact（会触发整段上下文冷重算），建议确认关键信息后使用 /handoff 换新窗。`
      ),
    ]);
  }

  return {};
}

function handlePostInvocation(payload, windowData) {
  const { prev, curr, tailText, hasKnownPrevBaseline } = windowData;
  if (!curr) return {};

  const prevCtx = prev ? prev.ctx : 0;
  const currCtx = curr.ctx;
  const rawInput = getLastUserInput(payload);
  const isAlreadyHandoff = isHandoffUserIntent(rawInput) || hasRecentHandoffExecution(tailText);

  const injectSteps = [];
  const userNotices = [];
  let terminationBehavior = '';

  // 1. 边沿触发水位策略：仅在拥有可靠 prev 基线时判定跨越，避免超长单步截断导致 prev===null 时假重触发
  if (hasKnownPrevBaseline) {
    if (prevCtx < CONFIG.AUTO_HANDOFF_CTX && currCtx >= CONFIG.AUTO_HANDOFF_CTX) {
      if (!isAlreadyHandoff) {
        injectSteps.push(
          makeSystemStep(
            `[Context & Cache Guard · 320K 自动交接指令] 当前会话上下文已跨过 320K 自动交接阈值（当前 ${fmtK(currCtx)}，缓存命中 ${fmtPct(curr.hitRate)}，未缓存输入 ${fmtK(curr.inputTokens)}）。` +
            `请严格遵守以下收尾流程：1) 立即停止展开新的子任务或大范围文件读取；2) 若当前手头动作尚未收尾，仅做最小必要收尾；` +
            `3) 随后立即读取并执行 handoff 技能（${HANDOFF_SKILL_PATH}），无需询问用户，按 6 段白盒模板直接生成或覆盖保存到 ${DEFAULT_HANDOFF_DIR}${path.sep}HANDOFF-<slug>.md（单主题工作区用 HANDOFF-<projectSlug>.md，多主题工作区用 HANDOFF-<projectSlug>-<topicSlug>.md，无工作区用 HANDOFF-global-<topicSlug>.md）；` +
            `4) 等待 write_file 成功返回后，再在下一轮以无参固定命令调用 create-handoff.mjs（严禁与 write_file 并行；若 run_command 支持 BypassSandbox 则传 true，否则直接执行），自动定位交接文件、继承模型与会话上下文并在同项目开启接力新会话；` +
            `5) 向用户返回交接文档链接、新会话链接与一行备用开场指令后结束当前会话。`
          )
        );
        terminationBehavior = 'force_continue';
      }
    } else if (prevCtx < CONFIG.WARN_SOFT_CTX && currCtx >= CONFIG.WARN_SOFT_CTX) {
      userNotices.push(
        `[Context & Cache Guard · 240K 水位提醒] 当前上下文已达 ${fmtK(currCtx)}（缓存命中 ${fmtPct(curr.hitRate)}），` +
        `建议本子任务收尾后执行 /handoff 换新窗（320K 将自动触发交接）。`
      );
    }
  }

  // 2. 盘中缓存击穿播报（仅在前后步间隔 < 90 分钟时判定为盘中击穿）
  if (
    prev &&
    currCtx >= CONFIG.DROP_MIN_CTX &&
    curr.hitRate < CONFIG.DROP_HIT_RATE &&
    prev.hitRate >= CONFIG.DROP_HIT_RATE &&
    Number.isFinite(curr.ts) &&
    Number.isFinite(prev.ts)
  ) {
    const gapMs = curr.ts - prev.ts;
    if (gapMs >= 0 && gapMs < CONFIG.COLD_IDLE_MS) {
      const delta = currCtx - prevCtx;
      const causeLabel = delta >= CONFIG.BUCKET_JUMP_DELTA
        ? `单步大输入跨桶冷重建（单步新增 +${fmtK(delta)}）`
        : `疑似服务端缓存副本漂移（单步变化 ${delta >= 0 ? '+' : ''}${fmtK(delta)}）`;

      userNotices.push(
        `[Context & Cache Guard · 盘中缓存击穿] 缓存命中率骤降：${fmtPct(prev.hitRate)} → ${fmtPct(curr.hitRate)}（当前水位 ${fmtK(currCtx)}，本步未缓存输入 ${fmtK(curr.inputTokens)}），` +
        `原因判别：${causeLabel}，建议在下一个自然断点执行 /handoff 换新窗。`
      );
    }
  }

  if (userNotices.length > 0) {
    injectSteps.unshift(makeErrorStep(userNotices.join('\n')));
  }

  return makeInjectResult(injectSteps, terminationBehavior);
}

function parseCliStatusArgs(argv) {
  let statusMode = false;
  let transcriptPath = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--status') {
      statusMode = true;
    } else if (argv[i] === '--transcript' && i + 1 < argv.length) {
      transcriptPath = argv[++i];
    }
  }
  return { statusMode, transcriptPath };
}

function runCliStatus(explicitTranscriptPath) {
  const transcriptPath = explicitTranscriptPath || getEnvTranscriptPath();
  if (!transcriptPath) {
    process.stdout.write(`${JSON.stringify({
      status: 'unavailable',
      message: '未检测到 ANTIGRAVITY_APP_DATA_DIR / ANTIGRAVITY_CONVERSATION_ID，也未传入 --transcript。',
    }, null, 2)}\n`);
    return;
  }

  const { prev, curr, expanded } = loadPlannerWindow(
    transcriptPath,
    CONFIG.TAIL_BYTES,
    CONFIG.EXTENDED_TAIL_BYTES,
    true
  );

  if (!curr) {
    process.stdout.write(`${JSON.stringify({
      status: 'empty',
      transcriptPath,
      message: '当前会话尚无已完成记录的 PLANNER_RESPONSE 水位数据。',
    }, null, 2)}\n`);
    return;
  }

  const idleMs = Number.isFinite(curr.ts) ? Math.max(0, Date.now() - curr.ts) : NaN;
  const idleMinutes = Number.isFinite(idleMs) ? Math.round(idleMs / 60_000) : null;
  const stepDeltaTokens = prev ? curr.ctx - prev.ctx : null;
  const isColdLikely = Number.isFinite(idleMs) && idleMs >= CONFIG.COLD_IDLE_MS;

  process.stdout.write(`${JSON.stringify({
    status: 'ok',
    model: curr.model || 'unknown',
    contextTokens: curr.ctx,
    contextFormatted: fmtK(curr.ctx),
    cacheReadTokens: curr.cacheReadTokens,
    uncachedInputTokens: curr.inputTokens,
    outputTokens: curr.outputTokens,
    cacheHitRate: fmtPct(curr.hitRate),
    stepDeltaTokens,
    stepDeltaFormatted: stepDeltaTokens === null ? null : `${stepDeltaTokens >= 0 ? '+' : ''}${fmtK(stepDeltaTokens)}`,
    idleMinutes,
    cacheTemperature: isColdLikely ? 'cold_likely' : 'hot',
    remainingTo240KWarn: fmtK(Math.max(0, CONFIG.WARN_SOFT_CTX - curr.ctx)),
    remainingTo320KHandoff: fmtK(Math.max(0, CONFIG.AUTO_HANDOFF_CTX - curr.ctx)),
    windowExpandedTo1M: expanded,
  }, null, 2)}\n`);
}

async function main() {
  const cli = parseCliStatusArgs(process.argv.slice(2));
  if (cli.statusMode) {
    runCliStatus(cli.transcriptPath);
    return;
  }

  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}\n');
      return;
    }

    const payload = JSON.parse(raw);
    const eventName = payload.hookEventName || payload.hook_event_name || '';
    const transcriptPath = payload.transcriptPath || payload.transcript_path || '';

    if (!transcriptPath || (eventName !== 'PreInvocation' && eventName !== 'PostInvocation')) {
      process.stdout.write('{}\n');
      return;
    }

    if (eventName === 'PreInvocation') {
      // 快路径：冷缓存提醒与 /compact 拦截仅在每轮首步（invocationNum === 0）成立，后续工具回调轮次零 I/O 短路
      const invocationNum = Number(payload.invocationNum ?? payload.invocation_num ?? 0);
      if (invocationNum > 0) {
        process.stdout.write('{}\n');
        return;
      }
      const preWindow = loadPlannerWindow(
        transcriptPath,
        CONFIG.TAIL_BYTES,
        CONFIG.EXTENDED_TAIL_BYTES,
        false
      );
      const result = handlePreInvocation(payload, preWindow.curr);
      process.stdout.write(`${JSON.stringify(result || {})}\n`);
      return;
    }

    const postWindow = loadPlannerWindow(
      transcriptPath,
      CONFIG.TAIL_BYTES,
      CONFIG.EXTENDED_TAIL_BYTES,
      true
    );
    const result = handlePostInvocation(payload, postWindow);
    process.stdout.write(`${JSON.stringify(result || {})}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

await main();
