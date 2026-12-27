# Context & Cache Guard

**中文文档** | [English](./README.en.md)

[![CI](https://github.com/54548787616/context-cache-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/54548787616/context-cache-guard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/54548787616/context-cache-guard)](https://github.com/54548787616/context-cache-guard/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524-339933.svg)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)

面向 Antigravity 长会话的上下文降噪与 Prompt Cache 利用率优化插件。核心策略为 **90% 结构化 `/handoff` 换新窗 + 10% 热缓存手动 `/compact` + 主会话降噪与跨模型三级子代理路由 + 零缓存破坏无状态监控**。

## 安装与启用

1. 克隆到 Antigravity 插件目录：
   ```bash
   git clone https://github.com/54548787616/context-cache-guard.git ~/.gemini/config/plugins/context-cache-guard
   ```
   > Windows PowerShell：`git clone https://github.com/54548787616/context-cache-guard.git "$env:USERPROFILE\.gemini\config\plugins\context-cache-guard"`
2. 环境要求：**Node.js ≥ 24**（原生 ESM + 内置 `fetch` / `WebSocket`，零第三方依赖）。
3. 重启 Antigravity 或在 **Plugins Manager** 中启用 **Context & Cache Guard**，Hooks、`/handoff` 技能与对话栏 `Handoff` 按钮会自动生效。
4. 可选环境变量：`HANDOFF_DIR` 可自定义交接文档保存目录（默认为 `~/.gemini/handoff`，例如 Windows 可设为 `D:/handoff`）。

## 文件结构与用途

| 文件 | 用途 |
| --- | --- |
| `plugin.json` | 插件清单（原生展示名、版本与 3 条推荐提示词） |
| `rules/AGENTS.md` | 主会话降噪、冷热压缩纪律与按需子代理路由（仅覆盖代码/文档调研类子代理：机械检索 `Gemini Helium (Low)`、常规调研 `Gemini Helium (High)`、疑难深度分析 `Gemini Neon (High)` 且点名主模型/Carbon 时 `inherit`；`browser` 保持默认、`image-generator` 豁免；最大深度 = 1；单轮并发 ≤ 3 / 单轮累计 ≤ 4 + 同域强制 `send_message` 复用） |
| `hooks.json` | 挂载 `PreInvocation` 与 `PostInvocation` 监控 Hook |
| `mcp_config.json` | 注册零工具 MCP Stdio 保活入口（`tools/list: []`，0 Token 开销），随插件启停自动挂载/卸载对话栏 `Handoff` 按钮 |
| `scripts/handoff-ui-mcp.mjs` | 零依赖 Node.js 24 ESM 轻量 MCP 保活与 CDP 注入器（自动识别 `DevToolsActivePort` 并校验 `/json/version` 身份，排除一次性 `agy -p` CLI，支持基于 `mtime` + SHA-256 的前端脚本热加载） |
| `scripts/handoff-ui-client.js` | 注入宿主对话栏的前端脚本（Open Shadow DOM 样式隔离）：停靠在 `5h` 额度条左侧，点击于点击处弹出顶层 Portal 确认框；空输入框优先走原生 Composer 提交，有草稿时经无损继承 `userConfig` + `userAgentSpec` 的 RPC 触发 `/handoff`，严禁发送残缺 `cascadeConfig` 破坏 Prompt Cache |
| `scripts/lib/cdp.mjs` | 公共零依赖 CDP 目标发现与安全求值模块（`DevToolsActivePort` 解析、`/json/version` 身份校验、页面过滤与 `Runtime.evaluate`） |
| `scripts/lib/transcript.mjs` | 公共零依赖轨迹读取与解析模块（支持 `256 KB → 1 MB` 按需扩扫、双层转义参数解包、主模型与水位基线识别） |
| `scripts/context-monitor.mjs` | Node.js 24 原生 ESM 无状态监控与状态查询脚本（`PreInvocation` 在 `invocationNum > 0` 零 I/O 快路径短路；`PostInvocation` 自动扩扫防大步截断假边沿重触发；支持 `--status` 只读查看当前会话水位、命中率与阈值余量） |
| `scripts/create-handoff.mjs` | `/handoff` 无参固定命令建窗脚本（优先定位本轮写入的 `HANDOFF-*.md`，通过 `GetConversation` 继承 `projectId`/`environmentId`/`conversationGroupId` 与模型；采用「空 `CreateConversation` + 本机 CDP 静默 RPC 透传完整 `cascadeConfig` 与 `customAgentSpec`（`surface: HUB`）」两阶段无损启窗，彻底消除新会话 Turn 1→2 静态前缀跳变与 Prompt Cache 归零，窗口不可达时安全保留空会话不发残缺配置） |
| `skills/handoff/SKILL.md` | `/handoff` 技能：无需询问直接生成或覆盖 `~/.gemini/handoff/HANDOFF-<slug>.md`（支持 `HANDOFF_DIR` 覆盖，单工作区单任务线只维护一个文件，60–150 行精炼白盒模板，覆盖前继承负约束），等待落盘后调用固定无参脚本同项目开启接力新窗 |

## 对话栏 Handoff 按钮

- **位置与隔离**：挂载于 `.agy-composer-footer` 中可见 `5h` 额度条左侧（自动兼容 `#ag-prism-pulse-bar` 与 `#ag-usage-monitor-capsule[data-dock="composer"]`；未检测到额度条时回退到右侧控件组之前）。按钮与弹窗均使用 Open Shadow DOM，跟随宿主浅色/深色主题自动切换，不复用 `data-ag-overlay-host="1"`，避免与相邻插件冲突。
- **主题自适应**：按钮、毛玻璃确认框与状态 Toast 会直接继承 `:root` 上的 `--ag-prism-*` 主题变量（安装 `obsidian-prism` 时无缝融入冰晶主题），未安装时自动回退为内置浅色/深色配色。
- **点击确认**：点击 `Handoff` 后在点击位置上方（顶部空间不足时自动翻转至下方，且完整避让按钮本体）弹出顶层 `document.body` Portal 确认框（含 `取消` / `确认交接`；若会话正在运行会提示“将在本轮结束后执行”）。按 `Escape` 或点击外部即可关闭。
- **零缓存损耗执行链路**：确认后优先在空输入框下走**原生 Composer 提交**（由宿主前端自身构造 100% 完整的 `cascadeConfig`、`customAgentSpec` 与全部实验开关，永不随宿主版本漂移）；若输入框已有未发送草稿（或会话运行中无法走输入框提交），则通过多层无损通道（`getCascadeTrajectorySteps`、被动发送拦截、`getCascadeTrajectory` 与宿主 React Fiber 实时 `resolveConfig` + `customAgentSpec`）**原样继承完整宿主配置**再发 RPC，不覆盖草稿；同时向 `create-handoff.mjs` 暴露 `sendHandoffInitialMessage` 供新接力会话静默无损发送首条开场指令；若无法取得完整会话配置或有效 `surface` 则中止并安全降级，**严禁下发残缺 `cascadeConfig` 导致 Prompt Cache 归零**。
- **无侵入、热加载与零开销**：通过 `mcp_config.json` 注册空工具列表（`tools/list: []`）保活，不修改 `app.asar`、不写入临时或缓存文件；修改 `scripts/handoff-ui-client.js` 后，MCP 守护进程会通过 `mtime` / `size` 变化检测与 SHA-256 `rev` 自动在下一轮轮询（3s）热更新前端脚本，无需重启宿主；禁用插件或退出应用时自动卸载按钮。

## 监控逻辑与零缓存破坏设计

- **只读状态查询（CLI `--status`）**：
  - 执行 `node ~/.gemini/config/plugins/context-cache-guard/scripts/context-monitor.mjs --status` 可直接输出当前会话模型、总上下文水位、缓存命中率、未缓存新增输入、单步增量、闲置分钟数与距 240K/320K 余量 JSON，无需把 `transcript.jsonl` 原文读入对话。
- **冷缓存防护（`PreInvocation`）**：
  - `invocationNum > 0`（同一轮内工具回调跟进）直接零磁盘 I/O 短路退出。
  - 当会话首步（`invocationNum === 0`）闲置 `>= 90 分钟` 且上下文 `>= 150K` 时：
    - 输入 `/compact`（不含 `force`）→ 通过 `injectSteps`（`errorMessage`）+ `terminationBehavior: "terminate"` 阻断整段上下文冷重算，提示改用 `/handoff` 或 `/compact force`。
    - 输入普通消息（非 `/handoff` 或自然语言交接指令、非 `/compact`）→ 通过 `errorMessage.userMessage` 内联展示冷缓存提醒（不打断执行、不污染模型上下文）。
- **水位边沿与盘中击穿监控（`PostInvocation`）**：
  - 若单步输出超过 `256 KB` 挤出上一条 `PLANNER_RESPONSE`，自动扩扫至 `1 MB` 找回 `prev` 基线；极端超 `1 MB` 单步仍无基线时跳过边沿判定，杜绝 `prevCtx = 0` 导致的假重触发。
  - 跨越 **240K** 边沿：通过 `errorMessage.userMessage` 内联展示温和提醒（不进入模型上下文、不触发额外模型调用），建议子任务收尾后 `/handoff`。
  - 跨越 **320K** 边沿：单次边沿触发**自动交接**——向模型注入自动交接指令并附带 `terminationBehavior: "force_continue"`，引导最小收尾后按 `handoff` 技能生成 `HANDOFF-<slug>.md` 并同项目开启接力新会话（本轮已是交接意图或已执行交接写入/建窗脚本时自动跳过防重）。
  - **盘中缓存击穿**（水位 `>= 120K`、命中率从 `>= 30%` 骤降至 `< 30%` 且前后步间隔 `< 90 分钟`）：内联播报命中率变化与本步未缓存输入量，并按单步增量 `>= 50K` 区分「单步大输入跨桶冷重建」与「疑似服务端缓存副本漂移」。
- **宿主兼容说明**：为规避 Antigravity `ScrubInternalFields` 对 `systemMessage.metadata`（`map<string, string>`）的反射 panic 隐患，脚本不附带 `metadata` 字段；常规仅用户可见提醒使用 `errorMessage.userMessage`（无 `terminate`）内联展示（注：在非交互 `agy -p` 模式下 `errorMessage` 会标记非零退出码）。

## 阈值调整位置

所有阈值集中定义在 `scripts/context-monitor.mjs` 顶部的 `CONFIG` 对象中，修改保存即可生效：

- `TAIL_BYTES` / `EXTENDED_TAIL_BYTES`（默认 `256 KB` / `1 MB`）：读取 `transcript.jsonl` 尾部默认窗口与扩扫上限
- `COLD_IDLE_MS`（默认 `90 * 60 * 1000`）：冷缓存闲置判定时长（90 分钟）
- `COLD_MIN_CTX`（默认 `150_000`）：冷缓存防护触发最小上下文水位
- `WARN_SOFT_CTX`（默认 `240_000`）：温和提醒水位边沿（仅用户可见）
- `AUTO_HANDOFF_CTX`（默认 `320_000`）：自动交接水位边沿（注入模型指令 + `force_continue`）
- `DROP_MIN_CTX`（默认 `120_000`）：盘中击穿播报最小水位
- `DROP_HIT_RATE`（默认 `0.30`）：命中率击穿判定阈值
- `BUCKET_JUMP_DELTA`（默认 `50_000`）：跨桶冷重建 vs 副本漂移的增量分界线

## 开发与测试

```bash
node --test
```

包含零依赖单元测试：轨迹扩扫（256 KB → 1 MB）、`PreInvocation` 快路径与冷 `/compact` 拦截、`PostInvocation` 240K/320K 边沿与盘中击穿判别、`handoff-ui-mcp.mjs` `mtime` 热加载与空工具 MCP 协议校验。

## 开源协议

基于 [MIT License](LICENSE) 开源。
