/**
 * Context & Cache Guard - Shared Transcript Utilities (Node.js 24 ESM, zero deps)
 *
 * Centralizes bounded tail reading (256 KB -> 1 MB auto-expansion), tool-arg unwrapping,
 * model detection, and PLANNER_RESPONSE watermark parsing for both hooks and CLI scripts.
 */
import fs from 'node:fs';
import path from 'node:path';

export const TAIL_BYTES = 256 * 1024;
export const EXTENDED_TAIL_BYTES = 1024 * 1024;
export const HANDOFF_BASENAME_RE = /^HANDOFF(?:-[^\\/]+)?\.md$/i;
export const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

export function getEnvTranscriptPath() {
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || '';
  const convId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  if (!appData || !convId) return '';
  return path.join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function readTailResult(filePath, maxBytes = TAIL_BYTES) {
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
    return { text: '', truncated: false, fileSize: 0 };
  }
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (!Number.isFinite(size) || size <= 0) {
      return { text: '', truncated: false, fileSize: 0 };
    }

    const readLen = Math.min(size, maxBytes);
    const startOffset = size - readLen;
    const truncated = startOffset > 0;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    let text = buf.subarray(0, bytesRead).toString('utf8');

    // 从文件中间截断读取时，丢弃首行可能不完整的残片
    if (truncated) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline === -1) {
        return { text: '', truncated: true, fileSize: size };
      }
      text = text.slice(firstNewline + 1);
    }
    return { text, truncated, fileSize: size };
  } catch {
    return { text: '', truncated: false, fileSize: 0 };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function detectCurrentModel(tailText) {
  if (!tailText) return '';

  const lines = tailText.split(/\r?\n/);
  let fallbackModel = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('PLANNER_RESPONSE')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type === 'PLANNER_RESPONSE' && typeof obj.model === 'string' && obj.model.trim()) {
        const model = obj.model.trim();
        if (!obj.status || obj.status === 'DONE') {
          return model;
        }
        if (!fallbackModel) fallbackModel = model;
      }
    } catch {
      // skip malformed line
    }
  }
  return fallbackModel;
}

export function parseLastTwoPlannerResponses(tailText) {
  if (!tailText) return { prev: null, curr: null };
  const lines = tailText.split(/\r?\n/);
  let prev = null;
  let curr = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('PLANNER_RESPONSE')) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;
    if (obj.status && obj.status !== 'DONE') continue;

    const inputTokens = Number(obj.input_tokens);
    const cacheReadTokens = Number(obj.cache_read_tokens ?? 0);
    const outputTokens = Number(obj.output_tokens ?? 0);
    if (!Number.isFinite(inputTokens) || inputTokens < 0) continue;
    const safeCache = Number.isFinite(cacheReadTokens) && cacheReadTokens >= 0 ? cacheReadTokens : 0;
    const safeOutput = Number.isFinite(outputTokens) && outputTokens >= 0 ? outputTokens : 0;
    const totalCtx = inputTokens + safeCache;
    if (totalCtx <= 0) continue;

    const parsedTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
    const record = {
      inputTokens,
      cacheReadTokens: safeCache,
      outputTokens: safeOutput,
      ctx: totalCtx,
      hitRate: safeCache / totalCtx,
      ts: Number.isFinite(parsedTs) ? parsedTs : NaN,
      model: typeof obj.model === 'string' ? obj.model : '',
    };

    if (!curr) {
      curr = record;
    } else {
      prev = record;
      break;
    }
  }

  return { prev, curr };
}

export function loadPlannerWindow(
  filePath,
  initialBytes = TAIL_BYTES,
  extendedBytes = EXTENDED_TAIL_BYTES,
  needPrev = true
) {
  const first = readTailResult(filePath, initialBytes);
  const parsed = parseLastTwoPlannerResponses(first.text);
  const missingNeeded = !parsed.curr || (needPrev && !parsed.prev);

  if (first.truncated && missingNeeded && extendedBytes > initialBytes) {
    const extended = readTailResult(filePath, extendedBytes);
    const extParsed = parseLastTwoPlannerResponses(extended.text);
    return {
      prev: extParsed.prev,
      curr: extParsed.curr,
      tailText: extended.text,
      truncated: extended.truncated,
      expanded: true,
      hasKnownPrevBaseline: Boolean(extParsed.prev) || !extended.truncated,
    };
  }

  return {
    prev: parsed.prev,
    curr: parsed.curr,
    tailText: first.text,
    truncated: first.truncated,
    expanded: false,
    hasKnownPrevBaseline: Boolean(parsed.prev) || !first.truncated,
  };
}
