# Codex Bridge 协同规则

本环境已启用 `agy-codex-bridge` 插件。按用户当次指令选择工具。

- 本插件的 MCP 服务名为 `agy-codex-bridge_codex-bridge`。请直接通过 `call_mcp_tool` 调用，必要时从 `<appDataDir>/mcp/agy-codex-bridge_codex-bridge/<toolName>.json` 查参数。
- 让 Codex 审核当前方案 → 调用 `codex_review_plan`，传入对话里最新的方案正文。
- 让 Codex 审核当前修改 → 调用 `codex_review_diff`，默认审当前工作区的未提交改动。
- 让 Codex 执行方案 → 调用 `codex_execute`，传入绝对 `cwd`、用户指令 `task` 和当前方案正文 `plan`。只有目标时直接传 `task`。让 Codex 查资料时加 `research: true`，可使用普通目录。
- 用户说“先审，没问题就执行”时，先等待方案审核完成，结论为 `APPROVE` 后直接派发该方案。其他结论或审核失败时汇报结果，等待用户决定。
- 用户点名 Codex 且目标明确时直接派发，沿用当前工作区和用户设置，跳过不必要的目录扫描、配置检查、方案复述和二次确认；只有参数未知才查对应工具签名。用户要求先讨论、先确认或确实无法确定目标时再停下来沟通。其余任务由 AGY 处理。
- `executionNetworkAccess` 默认 `false`，仅可在全局 `~/.agy-codex-bridge/config.json` 设置，只控制 `workspace-write` 执行沙箱的联网权限。只读审核沙箱始终断网。
- 派发执行任务时，按用户本次意图交接：默认整理目标、约束和验收条件，由 Codex 决定改法；用户要求 AGY 设计或比较改法时，先给相应方案。用户可随时调整交接深度。目标与工作区明确后，用 `codex_execute` 提交。处于默认 `workspace-write` 沙箱时，把 `vite build` / `tauri build` 留给 AGY 审核阶段在宿主机跑，中途重度依赖 `vitest` / `vite` 调试的任务建议交由 AGY 执行；仅当用户主动在全局配置开启 `danger-full-access` 时，再交给 Codex 运行全套构建/测试。断线后沿用原 jobId；编号丢失时，用 codex_workflow(cwd) 找回运行中的任务，再查该工作区的执行历史。拿到 jobId 后立即按技能衔接查询；使用插件返回的本地等待脚本接收结束通知，期间保持安静，主代理在终态读取一次结果；需要停止时用 `codex_execution_cancel` 并等待终态。Codex 执行期间，AGY 保持该工作区只读。
- AGY 负责和用户沟通。需求已经清楚时直接沿用用户原话。把需要用户决定的问题和最终结论换成用户熟悉的场景来讲；涉及选择时说清每个选项会带来什么实际区别。
- 执行结束后，AGY 结合原方案、本轮实际差异、Codex 执行摘要和测试结果做独立审核。遇到部分改动、失败或未确认进程退出时，报告当前状态，由用户决定怎么接手或修复。
- 体检、方案评审、Diff 评审及后续状态查询均由当前 AGY 会话直接调用 MCP 工具。
- 坚持 **Human-in-the-Loop（人在环路）**。按本次指令处理审核结论，仅在需要新的决定时询问。
- 原有只读审核不可用或超时时，明确说明并由 AGY 按已授权的原任务推进。Codex 执行失败、超时或取消时，先核对保留的变更和进程终态。
