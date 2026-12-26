---
name: handoff
description: 无需询问直接生成结构化白盒交接文档并保存到 ~/.gemini/handoff/HANDOFF-<slug>.md（支持 HANDOFF_DIR 环境变量覆盖，单工作区单任务线只维护一个文件），并在同项目自动创建和启动接力新会话。
---

# `/handoff` 结构化交接与同项目换新窗

将当前会话的高价值状态沉淀为精炼白盒交接文档，无需询问直接保存或覆盖 `~/.gemini/handoff/HANDOFF-<slug>.md`（可通过环境变量 `HANDOFF_DIR` 自定义目录，单工作区单任务线只维护一个文件，不同项目/任务线互不覆盖），并通过固定无参脚本自动继承当前模型、项目、执行环境与会话分组开启接力新会话，避免在冷缓存或高水位上下文上继续消耗。

## 执行步骤

### 1. 无需询问直接确定交接文件路径（默认归档于 `~/.gemini/handoff/`）
- **禁止向用户询问路径或文件名**：执行 `/handoff` 或自动交接时，直接生成或覆盖文件并继续建窗。
- **统一落盘目录**：无论有无工作区，交接文档默认保存至 **`~/.gemini/handoff/`**（若设置了环境变量 `HANDOFF_DIR` 则优先使用该目录），不要在项目根目录生成 `HANDOFF.md`。使用 `write_file` 且 `Overwrite: true` 写入。
- **单工作区单任务线单文件命名规范**（仅使用 ASCII 字母、数字、`-`、`_`，避免空格与引号）：
  - **单主题专属工作区**：`~/.gemini/handoff/HANDOFF-<projectSlug>.md`（取工作区目录名转小写 kebab-case，如 `my-app` → `HANDOFF-my-app.md`；不同盘同名目录附上一级目录前缀，如 `work-my-app`）。
  - **多主题/通用工作区**（同一工作区并行承载多个独立任务线时）：`~/.gemini/handoff/HANDOFF-<projectSlug>-<topicSlug>.md`（如 `HANDOFF-monorepo-auth-fix.md`），同一任务线持续覆盖同一文件，避免不同任务线互相覆盖。
  - **无活动工作区**：`~/.gemini/handoff/HANDOFF-global-<topicSlug>.md`（如 `HANDOFF-global-dns-fix.md`）。

### 2. 按 6 段白盒模板撰写交接文档（建议 60–150 行，上限 200 行）
只保留经验证的事实、精确路径、关键参数与未决项，剔除试错过程与大段代码原文，**严禁为凑行数注水**：
- **覆盖前负约束承接**：若目标 `HANDOFF-*.md` 已存在且属于同一任务线的上一棒交接，先用 `read_file` 快速核对其第 3 节「已踩坑与负约束」，确认仍然有效的长期硬约束完整继承后再覆盖。
- **标题自动提取**：首行 `# HANDOFF: <简洁任务标题>`（建议 **≤ 25 字**，避免侧边栏截断），脚本会自动提取作为新会话标题。
- **可选覆盖指令**（仅在需要覆盖默认行为时写入文件顶部，**不要**改命令行参数以保持授权命中）：
  - 用户显式指定模型时，在首行后加 `<!-- handoff-model: <模型ID> -->`（否则脚本自动从当前会话 `transcript.jsonl` 尾部最后一条 `PLANNER_RESPONSE.model` 继承，兜底 `"pro"`）；
  - 需要自定义新会话开场指令时，加 `<!-- handoff-prompt: <单行开场指令> -->`。

```markdown
# HANDOFF: <简洁任务标题（建议 ≤ 25 字）>
> 来源会话：[原会话](conversation://<当前会话ID>) | 交接时间：<YYYY-MM-DD HH:mm> | 工作区/分支：<绝对路径或无工作区；Git 分支/HEAD/是否有未提交改动>

## 1. 目标与验收标准
- 最终目标、范围边界与可验证完成条件。

## 2. 改动清单（区分已验证与未验证）
- **已验证改动**：已修改/新增文件的绝对路径、关键符号名/配置项及已通过的验证结果。
- **未验证/进行中改动**（无则省略）：已落盘但尚未构建/测试的半成品改动及待补验证项。

## 3. 已踩坑与负约束
- 禁止修改的文件/配置、已排除的错误方案、环境或工具硬约束（覆盖更新时须继承上一棒仍有效的硬约束）。

## 4. 当前未解决问题、实测现象与外部状态
- 剩余未完成事项、关键报错原文、复现条件与已定位线索。
- **活跃外部状态/后台进程**（无则省略）：已启服务/监听端口、设备连接、临时占用或后台任务。

## 5. 新会话首轮必读 3–6 个文件清单
- 仅列 3–6 个最核心文件，附精确行号范围或阅读重点，避免新窗重新泛读。

## 6. 明确下一步动作
- 新会话第一条可执行指令及对应验收检查点（若含需用户拍板的高风险操作，显式标注“先确认再执行”）。
```

### 3. 调用无参固定命令自动开启新会话（有/无工作区均须执行）
- **严禁与 `write_file` 并行调用**：必须先完成步骤 2 的 `write_file` 并拿到成功返回，再在**下一轮**调用本步骤命令（防止脚本在文件落盘及 `transcript.jsonl` 写入完成前启动）。
- **沙箱参数兼容策略**：该脚本访问本机 Language Server 回环端口（`ANTIGRAVITY_LS_ADDRESS`）。若当前 `run_command` 工具声明支持 `BypassSandbox` 参数，则直接传 `BypassSandbox: true`；若当前工具无该参数，则直接执行（仅在被沙箱拒绝时按提示放行），严禁改写为内联 `pwsh -Command` 脚本。
- **标准调用（严禁传任何路径或动态参数）**：命令必须与下方完全一字不差，以便用户在 Antigravity 中点一次 `Always allow` 后，后续所有项目与主题均免确认自动放行：

```text
node ~/.gemini/config/plugins/context-cache-guard/scripts/create-handoff.mjs
```

> Windows 用户建议将 `~` 替换为本机用户绝对路径（如 `C:/Users/<用户名>`）以保证命令行逐字节固定，便于一次 `Always allow` 永久放行。

- **自动定位与上下文继承机制**：
  - 无参运行时，脚本会自动从当前会话 `transcript.jsonl`（先扫尾部 256 KB，未命中扩扫至 1 MB）优先定位**本轮**最新写入的 `HANDOFF-*.md`（跨轮次历史写入仅接受 10 分钟内新鲜文件）；目录安全兜底仅接受 `HANDOFF_DIR`（默认 `~/.gemini/handoff/`）中 **120 秒内**修改的文件，超时直接报错防止误拉旧交接或串项目。
  - 自动调用只读 `GetConversation` 继承当前会话的 `projectId`、`environmentId` 与 `conversationGroupId`，自动附带 `['handoff', '<slug>']` 标签，读取 `transcript.jsonl` 继承模型（或从注释覆盖），再以 15 秒超时调用 `CreateConversation` 并输出包含 `id`、`model`、`handoffLink`、`conversationLink`、`fallbackPrompt` 的 JSON。
- **兜底参数**：仅在磁盘无法落盘交接文件时，才退化为传 `--title "..." --prompt "..."`。

### 4. 最终交付格式
完成后向用户精简返回以下三项：
1. 交接文档链接：脚本输出的 `handoffLink`（如 `[HANDOFF-<slug>.md](file:///.../.gemini/handoff/HANDOFF-<slug>.md)`）
2. 新会话链接：`[<新会话标题>](conversation://<new-conversation-id>)`（附所继承的模型 ID）
3. 一行备用开场指令（直接使用脚本输出的 `fallbackPrompt`）。
