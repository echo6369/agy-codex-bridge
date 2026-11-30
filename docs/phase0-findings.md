# Phase 0 实测备忘录：Codex App Server 协议与 Windows 平台边界

> 实测日期：2026-11-27  
> 实测环境：Windows 10.0.26300 (x86_64) · Node.js `v24.14.0` · npm `11.9.0` · Git `2.45.1.windows.1`

本文档记录 `agy-codex-bridge` 在动工前对本机 Windows 环境、OpenAI Codex `app-server` JSON-RPC 2.0 协议以及 Antigravity（AGY）Hook 契约的一线实测结果，用于指导 Phase 1–3 的稳健实现。

---

## 1. Windows 下 Codex 二进制发现实测

### 实测现象
- 默认 `PATH` 中**不存在** `codex`（许多 Windows 用户仅安装 Microsoft Store 版 Codex Desktop，未全局安装 `@openai/codex` npm 包）。
- 本机实际发现了两份可用的 `codex.exe`：
  1. **MSIX 应用内置（较新，可直接普通权限运行）**：  
     `C:\Program Files\WindowsApps\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\app\resources\codex.exe`  
     版本：`codex-cli 0.171.0-alpha.13.2`
  2. **沙箱缓存目录（略旧）**：  
     `%USERPROFILE%\.codex\.sandbox-bin\codex.exe`  
     版本：`codex-cli 0.167.0-alpha.4.1`

### 设计结论：多源自动探测 + 版本优选（Binary Locator）
Phase 1 必须内置 Windows 友好的二进制探测器，按以下策略解析：
1. 若用户显式配置 `CODEX_BIN` 环境变量或插件配置项，优先使用；
2. 否则同时探测以下候选源：
   - 系统 `PATH`（`codex.exe` / `codex.cmd` / `codex`）
   - Windows Store `OpenAI.Codex*` 包内 `app\resources\codex.exe`（扫描 `C:\Program Files\WindowsApps\OpenAI.Codex_*` 或通过轻量探测）
   - `%USERPROFILE%\.codex\.sandbox-bin\codex.exe`
   - `%APPDATA%\npm\codex.cmd`
3. 对多个可用候选检测 `--version`，默认选取**版本号最高**的原生 `.exe`（避免 `.cmd` 额外拉起 `cmd.exe` 外壳进程带来的信号回收问题）。

---

## 2. `codex app-server --stdio` 协议实测

使用 `codex.exe app-server generate-json-schema` 导出了 `0.171.0-alpha.13.2` 的精确协议定义（共 110 个 `ClientRequest`、87 个 `ServerNotification`、10 个 `ServerRequest`），并运行端到端探针实测通过。

### 2.1 握手、共存与进程回收
| 测试项 | 实测结果 | 工程结论 |
| :--- | :--- | :--- |
| 启动 + `initialize` / `initialized` 握手 | **546ms** 完成，返回 `userAgent`、`codexHome`、`platformFamily`、`platformOs` | 冷启动极快，适合按需拉起 + 空闲自动休眠 |
| 与 Codex Desktop 共存 | 后台 Codex Desktop 运行中（独立 `codex.exe` 进程），新拉起的 `app-server --stdio` **零锁冲突** | 独立 `stdio` 子进程模式最干净，无需侵入 Desktop 守护进程 |
| 进程退出回收 | 关闭 `stdin` 后，子进程以 `code=0` 干净退出，任务列表**无残留僵尸进程** | 优雅关闭优先 `stdin.end()`，超时兜底 `taskkill /T /F` |
| 日志与协议流分离 | 配置告警全部输出至 `stderr`，`stdout` 为纯净 NDJSON | 仍需对偶发非 JSON 行做容错日志记录，不崩溃 |

### 2.2 认证探测避坑点（关键）
- 实测调用 `account/read` 返回：`{"requiresOpenaiAuth": false, "accountType": "none", "planType": null}`。
- 但随后调用 `model/list` 成功返回完整模型列表（默认模型 `gpt-6.2-sol`，支持 `low/medium/high/xhigh/max/ultra` 推理档位），且 `turn/start` 与 `review/start` 均正常执行（自动复用 `~/.codex/config.toml` 配置）。
- **结论**：`codex_health` **不可**仅凭 `account == null` 判定未登录，应结合 `requiresOpenaiAuth === false` 及 `model/list` 是否成功返回综合判断就绪状态。

### 2.3 只读沙箱与临时会话（零污染）
- 调用 `thread/start` 传入：
  ```json
  {
    "cwd": "<workspace>",
    "sandbox": "read-only",
    "approvalPolicy": "never",
    "ephemeral": true
  }
  ```
- 服务端明确确认 `sandbox: {"type": "readOnly", "networkAccess": false}`，且 `ephemeral: true` 保证审核线程不会堆积到用户的 Codex Desktop 侧边栏。
- 针对服务端可能发出的 10 类 `ServerRequest`（如 `item/fileChange/requestApproval`、`item/commandExecution/requestApproval`），只读客户端统一安全拒绝，形成双保险。

### 2.4 双轨审核机制实测对比

| 维度 | 轨道 A：`turn/start` + `outputSchema`（结构化评审） | 轨道 B：`review/start`（原生代码评审） |
| :--- | :--- | :--- |
| 适用场景 | **方案评审（Plan Review）**、**对抗式评审（Adversarial Review）**、**Stop Hook 自动门禁** | **标准 Git Diff 评审**（未提交改动 / 分支对比 / 指定 Commit） |
| 实测耗时 | **9.99s**（`effort: "low"`） | **39.1s**（自动在只读沙箱内对比 `HEAD` 并跑了只读验证） |
| 返回结构 | **协议级强约束 JSON**（实测 100% 通过 `JSON.parse`，直接产出 `verdict` + `findings[]`） | 自由文本（位于 `exitedReviewMode.review` 与 `agentMessage.text`，内含 `[P1]`/`[P2]` 标注，**不接受 `outputSchema`**） |
| 优点 | 零解析误差，极其适合自动化门禁与程序消费 | 复用 Codex 官方内置代码评审 Prompt 与主动验证能力 |

> **关键决策**：Phase 1 同时支持两条轨道：
> - `codex_review_plan`、`codex_adversarial_review` 与未来的 `Stop` Hook 走 **`turn/start` + `outputSchema`**，确保结构化结论 100% 稳定；
> - `codex_review_diff` 默认提供 `mode: "structured"`（走只读 `turn/start` + `outputSchema`，精准分级）与 `mode: "native"`（走原生 `review/start`，保留 Codex 原生深度验证），也可按需先 `native` 再结构化提取。

### 2.5 中断取消（`turn/interrupt`）实测
- 发起一个长文本生成 `turn/start`，收到 `turn/started` 后调用 `turn/interrupt`；
- 实测仅耗时 **49ms** 即收到 `turn/completed`（`status: "interrupted"`）。
- **结论**：异步任务取消（`codex_review_cancel`）与超时熔断机制响应极快、完全可靠。

---

## 3. Windows Hook 编码与执行边界结论

- **避免 Shell 内联引号转义**：Windows PowerShell 传参给 `node -e` 存在双引号剥离问题；所有 MCP 启动命令与 AGY `hooks.json` 命令必须直接以 `node "<脚本绝对路径>"` 方式调用独立 `.mjs` 文件。
- **UTF-8 编码契约**：Hook 脚本通过 `Buffer.concat` 以显式 UTF-8 读取 `stdin`、以 UTF-8 写入 `stdout`，实测包含中文路径与中文打回原因（`reason`）往返 100% 无乱码。
- **AGY `Stop` Hook 关键约束**：
  - 正常结束判定：`terminationReason === "NO_TOOL_CALL"`；
  - 拦截打回输出：`{ "decision": "continue", "reason": "..." }`；
  - 默认超时仅 `30s` 且同步阻塞，且 `reason` 仅在 `decision: "continue"` 时注入（不支持仅展示建议而不续跑）。
- **后续架构修订（2026-11-27）**：综合考量 Google AI Pro 个人账号条款中对「外部代理自动编排 AGY 工作循环」的合规风险，以及 `Stop` Hook 同步阻塞（40–120s 无进度）与可能误伤未提交半成品代码的工程风险，**已正式取消 Phase 3 的 `Stop` Hook `blocking` 自动打回模式**，全面坚持 Human-in-the-Loop（Codex 仅输出只读审核报告，由用户决策是否让 AGY 续跑修复）。

---

## 4. Phase 1 最小可运行原型（MVP）切入点

基于上述实测，Phase 1 直接落地以下最小闭环模型：
1. **TypeScript 工程 + 零依赖 ESM 打包**（`dist/` 直接随插件加载，开发期用 `node:test` + Mock `app-server` 覆盖核心状态机）；
2. **核心引擎**：
   - `codex-locator.ts`：Windows/跨平台 Codex 二进制自动探测与版本优选；
   - `app-server-client.ts`：NDJSON 帧解析、请求关联、只读 ServerRequest 拒绝、空闲回收与异常重建；
   - `review-jobs.ts`：异步任务状态机（短窗口等待 + 后台轮询 + `turn/interrupt` 取消）；
3. **5 个 MCP 工具**：
   - `codex_health`
   - `codex_review_plan`
   - `codex_review_diff`
   - `codex_review_status` / `codex_review_cancel`
   - `codex_review_followup`
4. **插件打包与本地挂载**：编写 `plugin.json`、`mcp_config.json` 与初版 `skills/codex-bridge/SKILL.md`，挂载到 `~/.gemini/config/plugins/agy-codex-bridge` 立即在 AGY 中开测。
