---
name: codex-bridge
description: >-
  Use when the user asks Codex to review a plan, review changes, execute a task,
  investigate a question, or follow up on a previous Codex result.
---

# AGY + Codex 协同工作流

- 让 Codex 审核当前方案 → 调用 `codex_review_plan`，传入对话里最新的方案正文。
- 让 Codex 审核当前修改 → 调用 `codex_review_diff`，默认审当前工作区的未提交改动。
- 让 Codex 执行方案 → 调用 `codex_execute`，传入绝对 `cwd`、用户指令 `task` 和当前方案正文 `plan`。只有目标时直接传 `task`。让 Codex 查资料时加 `research: true`，可使用普通目录。
- 用户说“先审，没问题就执行”时，先等待方案审核完成，结论为 `APPROVE` 后直接派发该方案。其他结论或审核失败时汇报结果，等待用户决定。

按用户原话和已有上下文直接派发，跳过不必要的目录扫描、配置检查、方案复述和二次确认；仅在工具参数未知时查对应签名。用户要求先讨论、先确认或确实无法确定目标时再沟通。

## 一、MCP 直连方式与执行选择
- **MCP Server 标识**：`agy-codex-bridge_codex-bridge`（Lazy-loaded MCP 工具，**直接通过 `call_mcp_tool` 调用**，无需去翻插件目录或手动跑 shell 命令）。
- **首次调用前按需读取 Schema**：`<appDataDir>/mcp/agy-codex-bridge_codex-bridge/<toolName>.json`（可用工具：`codex_workflow`、`codex_execute`、`codex_execution_status`、`codex_execution_cancel`、`codex_health`、`codex_review_plan`、`codex_review_diff`、`codex_review_status`、`codex_review_cancel`、`codex_review_followup`、`codex_review_history`）。
- 由当前 AGY 会话直接调用 MCP 工具。只读审核返回 `running` 时，沿用原 jobId 调用 `codex_review_status` 等到终态，再向用户汇总审核结论。

## 二、AGY 规划 → Codex 执行 → AGY 审核

1. **按本次任务决定谁设计改法**。根据用户的自然语言意图选择交接深度，每个新任务默认由 Codex 设计改法。
   - 用户描述目标或说“让 Codex 自己想怎么改”时，AGY 整理期望行为、已有证据、约束和验收条件即可交接，将定位、实现设计和测试交给 Codex。
   - 用户说“你先想清楚怎么改”“比较一下两种做法”时，AGY 调查到足以作出该决定，说明建议及取舍。如果用户只指定了部分改法，把这部分写成约束，其余细节交给 Codex。
   - 派发前以用户最新表述为准，可以从目标切到方案，也可以结束调研直接交接。只要求讨论方案时，先给方案。按当前目录与已知约束直接派发。
   - `executionNetworkAccess` 默认 `false`，只控制 `workspace-write` 的联网权限，仅可在全局 `~/.agy-codex-bridge/config.json` 设置。
   - **当 `executionSandbox` 为默认的 `workspace-write`（工作区沙箱）时**：Windows 写入沙箱会拦截 `esbuild` 管道（`spawn EPERM`），因此：
     - 常规改动：交给 Codex 的沙箱内自检优先安排 `tsc --noEmit`、`git diff --check`、纯 Node/Rust/Python 单测，而把 `vite build` / `tauri build` 留给 AGY 在第 3 步独立审核阶段于宿主机运行；
     - 中途重度依赖 `vitest` / `vite` / `tsx` 反复调试的任务：直接向用户说明并建议改由 **AGY 在宿主机执行**（完成后可选请 Codex 只读审核），或由用户在全局配置 `~/.agy-codex-bridge/config.json` 中按需临时将 `executionSandbox` 设为 `danger-full-access`。
   - **当 `executionSandbox` 为 `danger-full-access`（无沙箱完全访问）时**：按全局设置交给 Codex 直接运行包含 `vite` / `vitest` / `tauri build` 在内的全套命令。
2. **交给 Codex 执行**。调用 `codex_execute`，传入绝对 `cwd` 和原始任务 `task`；执行已有方案时附上方案正文 `plan`。`plan` 可只写目标、约束与验收条件，也可包含 AGY 拟定的改法，通常用 `waitSeconds: 0` 取任务 ID。拿到 jobId、waitScript、waitFile 后，立即用一次 `run_command` 在后台运行 Node：把 waitScript 作为脚本、waitFile 作为单独参数，分别按当前 shell 的字面路径引用（PowerShell 示例 `node '脚本路径' '标记路径'`），设置 `WaitMsBeforeAsync: 1000`。等待宿主的后台命令完成通知。等待期间保持安静，不轮询、不输出进度或工具 JSON。收到通知后用原 ID 调用一次 `codex_execution_status(jobId, waitSeconds: 1)` 取得验收结果。只有后台命令不可用、等待中断或返回仍在运行时，才以最长 60 秒的窗口静默查询原 ID。收到“继续”或 MCP 重连时，先用原 jobId 查询验收结果。如果会话丢失了编号，调用 `codex_workflow(cwd)` 从 activeJobIds 找回运行中的任务；列表为空时再从该 cwd 的执行历史找回已结束的匹配任务。查不到终态时先核对工作区，再决定剩余工作，避免重复执行。用户要求停止时调用 `codex_execution_cancel`，查询到终态再处理当前工作区。
3. **AGY 独立审核**。普通目录调查返回 `changeTracking: none`，按执行摘要中的路径、产物和命令结果核对结论。Git 工作区以任务开始时的文件内容为基准，读取结果里的 `changes.patch`，或用 `changes.patchPath` 读取完整补丁。对照方案和文件核对实现，使用 `commands` 的退出码判断已执行的检查；若在 `workspace-write` 沙箱模式下将 `vite build` / `tauri build` 留给了宿主机验收，此时由 AGY 在宿主机补跑并核对结果。若补丁生成有警告，核对已列出的文件和当前工作区，说明证据边界。
4. **用用户的话说明结果**。从用户最初关心的场景说起，简短回答现在会怎样、用什么验证过、还有什么没验证。需要用户决定时，说明选项对实际使用的影响。中途遇到疑问或错误也按这个方式沟通。审核分级、文件位置和命令留作依据，用户追问技术细节时再展开。失败或取消后说明已完成的部分和剩余问题；若执行进程可能仍在写入，保持工作区只读并告诉用户当前还需等待。

## 三、按需审核

### 审核当前方案（`codex_review_plan`）
- 做法：传入当前方案正文，调用 `codex_review_plan`；**默认不要主动传入 `effort` 或 `model` 参数**，完全沿用全局 `~/.agy-codex-bridge/config.json` 与项目 `.codex-bridge.json` 的配置（仅在用户明确指定时才传参覆写）。
- 目标：在写错方向之前低成本止损。

### 审核当前修改（`codex_review_diff`）
- **常规改动**：`mode: "structured"`, `target: "uncommittedChanges"`（默认不主动传 `effort` / `model`，沿用全局/项目配置）。
- **高风险改动**（安全、并发、状态机、数据迁移、进程管理）：`mode: "adversarial"`（红队挑刺；同样不主动传 `effort` 降档覆写，仅在用户明确指定时传参）。
- **分支 / PR / 指定提交审查**：设置 `target: "baseBranch"`（配 `baseBranch`）或 `target: "commit"`（配 `commitSha`）。
- **深度原生验证**：可切换 `mode: "native"` 调用 Codex 原生 `review/start`。
- **非 Git 目录降级**：设置 `target: "custom"` 并在 `instructions` 中明确指出待审文件路径与范围。

### 汇报分级结论，由用户决策是否修复与复核（Human-in-the-Loop）
- 按用户本次授权决定是否继续。
- 拿到 Codex 审核结果后，按严重度整理汇报给用户：
  - **`BLOCK` / `P0`**：明确标出阻断原因与修复建议；除非用户在当前指令中已明确要求“审完直接修复”，否则先等待用户确认，再按用户指示修复并可选用同一 **`threadId`** 调用 `codex_review_followup` 复核；
  - **`WARN` / `P1`**：简述风险与权衡，由用户决定是否采纳；
  - **`P2` / `NIT`**：仅作记录提示，不主动折腾代码风格。
- 若用户在一次任务中授权了复核，也建议最多复核 **1–2 轮**，仍有分歧即刻交由用户拍板。

## 四、项目级审核偏好（可选）
在任意项目根目录放置 `.codex-bridge.json`，插件会自动与全局 `~/.agy-codex-bridge/config.json` 合并：

```json
{
  "model": "gpt-6.2-sol",
  "planEffort": "high",
  "diffEffort": "high",
  "diffMode": "structured",
  "customInstructions": "重点检查 Windows 路径兼容性与子进程退出回收。",
  "ignorePaths": ["dist/**", "*.lock"]
}
```

## 五、运维与复盘
- 调用 `codex_health` 一键排查本机二进制定位、握手耗时、模型清单与本地日志目录；
- 调用 `codex_review_history` 查看近期审核记录、耗时与拦截统计；
- 只读审核异常时，说明原因并按用户原先授权推进。执行任务异常时，确认进程终态并检查保留的文件改动。
