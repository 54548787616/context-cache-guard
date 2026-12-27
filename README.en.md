# Context & Cache Guard

[中文文档](./README.md) | **English**

[![CI](https://github.com/54548787616/context-cache-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/54548787616/context-cache-guard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/54548787616/context-cache-guard)](https://github.com/54548787616/context-cache-guard/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524-339933.svg)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)

A zero-dependency **Google Antigravity** plugin for long-session context noise reduction, Prompt Cache protection, stateless watermark monitoring, structured `/handoff` relay across sessions, and a one-click composer `Handoff` button.

Core strategy: **90% structured `/handoff` relay to a clean session + 10% warm-cache manual `/compact` + noise-reduction & tiered subagent routing rules + zero-cache-busting stateless hooks.**

## Installation

1. Clone into your Antigravity plugins directory:
   ```bash
   git clone https://github.com/54548787616/context-cache-guard.git ~/.gemini/config/plugins/context-cache-guard
   ```
   > Windows PowerShell: `git clone https://github.com/54548787616/context-cache-guard.git "$env:USERPROFILE\.gemini\config\plugins\context-cache-guard"`
2. Requirement: **Node.js ≥ 24** (native ESM, built-in `fetch` / `WebSocket`, zero external dependencies).
3. Restart Antigravity or enable **Context & Cache Guard** in the **Plugins Manager**.
4. Optional env var: set `HANDOFF_DIR` to customize where `HANDOFF-*.md` files are stored (defaults to `~/.gemini/handoff`).

## File Structure

| File | Purpose |
| --- | --- |
| `plugin.json` | Plugin manifest (name, version, suggested prompts) |
| `rules/AGENTS.md` | Context noise reduction, warm/cold compaction discipline, and tiered subagent routing rules (depth = 1, concurrency ≤ 3 / turn ≤ 4, `send_message` reuse) |
| `hooks.json` | Registers stateless `PreInvocation` and `PostInvocation` monitor hooks |
| `mcp_config.json` | Registers zero-tool MCP Stdio keepalive (`tools/list: []`, 0 token overhead) for the composer `Handoff` button |
| `scripts/handoff-ui-mcp.mjs` | Zero-dependency MCP keepalive & CDP injector with `/json/version` verification, one-shot `agy -p` exclusion, and **`mtime` + SHA-256 hot-reload** |
| `scripts/handoff-ui-client.js` | Open Shadow DOM composer button & click-point portal popover that inherits host `--ag-prism-*` theme variables with built-in light/dark fallbacks |
| `scripts/lib/cdp.mjs` | Shared zero-dependency CDP target discovery, `/json/version` identity check, page filter, and `Runtime.evaluate` helper |
| `scripts/lib/transcript.mjs` | Shared bounded tail reader (`256 KB → 1 MB` auto-expansion), arg unwrapper, model detector, and `PLANNER_RESPONSE` parser |
| `scripts/context-monitor.mjs` | Stateless monitor hook (`invocationNum > 0` zero-I/O fast path) and read-only `--status` CLI inspector |
| `scripts/create-handoff.mjs` | Fixed no-arg `/handoff` conversation launcher: creates an empty session via `CreateConversation` (inheriting `projectId`, `environmentId`, `conversationGroupId`, and model) and silently dispatches Turn 1 over local CDP with full host `cascadeConfig` + `customAgentSpec` (`surface: HUB`) to eliminate Turn 1→2 Prompt Cache wipes, degrading safely to an empty session if no renderer is reachable |
| `skills/handoff/SKILL.md` | `/handoff` skill generating a concise 6-section white-box handoff doc (`60–150` lines) and relaying into a fresh session |

## Composer Handoff Button

- **Zero-ASAR & Zero-Token Overhead**: Lives inside a zero-tool MCP stdio process (`tools/list: []`) that automatically starts/stops with the plugin and disposes its button cleanly on shutdown.
- **Hot-Reload**: Editing `scripts/handoff-ui-client.js` triggers an automatic `mtime` / `size` check and SHA-256 revision bump in `handoff-ui-mcp.mjs`; the live UI swaps cleanly on the next 3 s poll tick without restarting Antigravity.
- **Theme-Adaptive**: Inherits `--ag-prism-*` CSS variables across Open Shadow DOM (blends seamlessly with `obsidian-prism` frosted themes) and falls back gracefully to built-in light/dark styles when absent.
- **Cache-Safe Trigger & Initial Relay**: When the composer is empty, confirmation prefers **native Composer submission** so Antigravity builds the exact full `cascadeConfig` and `customAgentSpec` natively. When a draft is present (or native submit is unavailable), it resolves the full host config via multi-layer lossless discovery (LS trajectory steps/metadata, passive send tap, and live React Fiber `resolveConfig` + `customAgentSpec`) before calling `sendUserCascadeMessage`. The same lossless host RPC (`sendHandoffInitialMessage`) powers `create-handoff.mjs` so newly created handoff sessions start Turn 1 with full `surface: HUB` prefixes and **never send stripped configs** that wipe Prompt Cache.

## Monitoring & Thresholds

- **CLI Status**: Run `node ~/.gemini/config/plugins/context-cache-guard/scripts/context-monitor.mjs --status` for compact JSON metrics (model, context tokens, cache hit rate, step delta, idle minutes, headroom to 240K/320K).
- **Cold Cache Guard (`PreInvocation`)**: Blocks cold `/compact` when idle ≥ 90 min and context ≥ 150K (override with `/compact force`). Shows an inline non-disruptive notice on normal messages.
- **Watermark Edges & Mid-Session Drops (`PostInvocation`)**:
  - `240K` edge: user-only inline reminder (`errorMessage.userMessage`, zero model-context pollution).
  - `320K` edge: single-shot auto-handoff system instruction with `force_continue` (omits `metadata` to avoid `ScrubInternalFields` reflection panic).
  - Mid-session cache drop (context ≥ 120K, hit rate drops from ≥ 30% to < 30% within 90 min): classifies cross-bucket rebuild (`delta ≥ 50K`) vs suspected replica drift.

All thresholds live in `CONFIG` at the top of `scripts/context-monitor.mjs`.

## Testing

```bash
node --test
```

Covers bounded transcript expansion (`256 KB → 1 MB`), `PreInvocation` fast-path & cold `/compact` blocking, `PostInvocation` 240K/320K edges & cache-drop detection, `handoff-ui-mcp.mjs` `mtime` hot-reload, and zero-tool MCP stdio handling.

## License

Released under the [MIT License](LICENSE).
