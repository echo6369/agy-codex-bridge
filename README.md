# Codex Bridge · Antigravity 原生 Codex 协同插件

<p align="center">
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6" alt="Cross-Platform" />
  <img src="https://img.shields.io/badge/Runtime-Node.js%2020%2B%20(Zero%20Deps)-339933?logo=node.js&logoColor=white" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20Codex%20App%20Server-6F42C1" alt="MCP + Codex App Server" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-green" alt="MIT License" /></a>
</p>

> 面向 **Google Antigravity（AGY）** 的原生 **Codex** 审核与执行协同桥接插件（`agy-codex-bridge`），基于零外部运行时依赖的 TypeScript / Node.js ESM 构建。通过本地 `codex app-server` JSON-RPC 2.0 协议，让你在 AGY 对话中直接调用本机 OpenAI Codex 完成**只读方案评审**、**代码改动审查**或**受控任务执行**，并在执行结束后由 AGY 独立验收。

## 安全与合规边界

- **完全由用户主动发起**：仅在对话中明确指示让 Codex 审核、调查或执行时才触发 MCP 工具，不做任何自动劫持或后台静默续跑，始终坚持 **Human-in-the-Loop（人在环路）**。
- **审核严格只读且断网**：所有方案评审与代码审查任务均运行在断网的 `read-only` 沙箱中（`approvalPolicy: "never"`、`ephemeral: true`），绝不改动工作区代码，也不污染 Codex Desktop 侧边栏。
- **执行沙箱边界清晰**：任务执行默认使用独立客户端与 `workspace-write` 沙箱，且默认断网（`executionNetworkAccess: false`）。联网开关与 `danger-full-access` 无沙箱模式仅可在本机全局配置中显式开启，仓库内配置无权放宽。
- **仓库配置信任隔离**：待审仓库内的 `.codex-bridge.json` 默认仅作为低信任参考上下文，不拼入高优先级系统指令；未获全局授权时，无法放宽 `diffMode` 或 `ignorePaths`。

## 核心功能

### 1. 结构化方案与代码审核（只读）
- **方案评审（`codex_review_plan`）**：在动手写代码前评审实施计划，返回结构化结论（`APPROVE` / `WARN` / `BLOCK`）与分级发现项（`P0` / `P1` / `P2`）。
- **代码改动审查（`codex_review_diff`）**：在只读沙箱中审查未提交改动、分支差异或指定 Commit，支持 `structured`、`adversarial`（对抗审查）与 `native` 三种模式。
- **同线程追问与复核（`codex_review_followup`）**：针对上一轮审核结论继续追问细节或复核修复结果。
- **后台等待与毫秒级中断**：支持短窗口等待、异步轮询状态与 `turn/interrupt` 随时取消，避免长审核触发 MCP 超时。

### 2. 受控任务执行与断线重连
- **直接派发开发或调研任务（`codex_execute`）**：传入目标工作区与需求（可附实施计划）交由 Codex 执行；调研类任务可加 `research: true`，支持非 Git 普通目录。
- **工作区独占锁与准确补丁归因**：Git 工作区在对应 worktree 管理目录下持锁，防止并发双写；在 Windows 上使用 Job Object、在 macOS/Linux 上使用独立进程组管理子进程，确认退出后基于开工前基线生成准确差异补丁。
- **断线重连与结果持久化**：开启历史记录后，写入任务由独立后台进程托管；即使 MCP 重启或断线，也可凭 `jobId` 或通过 `codex_workflow(cwd)` 找回运行中任务并验收最终补丁。

### 3. 跨平台与 Windows 深度适配
- **自动探测本机 Codex**：兼容全局 `@openai/codex` CLI、独立运行时目录及 Windows Microsoft Store（MSIX）版 Codex Desktop 内置二进制。
- **完整插件封装**：内置标准 `plugin.json`、`mcp_config.json`、协同工作流 `skills/codex-bridge/SKILL.md` 与轻量行为规则 `rules/AGENTS.md`，装完即用。

## 使用前提

1. 已安装 **Google Antigravity（AGY）**。
2. 已安装 **Node.js 20+**。
3. 本机已安装并登录 **OpenAI Codex**（Codex Desktop 或 `@openai/codex` CLI）。

## 快速安装与使用

### 1. 克隆并安装到 Antigravity

> **Windows 提示**：Antigravity 在 Windows 下的插件扫描器会跳过 NTFS 目录联接（Junction），请使用内置同步脚本安装到真实插件目录：

```bash
git clone https://github.com/echo6369/agy-codex-bridge.git
cd agy-codex-bridge
npm install
npm run install:local
```

该命令会自动构建 `dist/` 并将运行时所需文件同步到 `~/.gemini/config/plugins/agy-codex-bridge/`。重启 AGY 并在插件管理中确认启用 `Codex Bridge` 即可使用（后续更新源码后重新运行 `npm run install:local` 即可同步）。

### 2. Windows 独立 Codex CLI（可选）

如果在 Windows 上遇到 AGY 无法复用桌面版 Codex MSIX 包身份运行沙箱的情况，可单独安装官方 CLI 到插件运行时目录（会自动优先使用，仍沿用当前用户的 Codex 登录态与配置）：

```powershell
npm install --prefix "$env:USERPROFILE\.agy-codex-bridge\runtime" --ignore-scripts @openai/codex@0.172.0
```

### 3. 在 AGY 对话中直接调用

安装完成后，直接在 AGY 对话里按自然语言下达指令即可：

- **审核方案**：`让 Codex 审核当前方案`
- **审核代码改动**：`让 Codex 审核当前未提交的修改`
- **先审后做**：`先让 Codex 审方案，没问题就交给它执行`
- **直接执行任务**：`把这个重构目标交给 Codex 执行`
- **只读查资料**：`让 Codex 调研一下这个模块的调用链`
- **环境体检**：`检查 Codex Bridge 环境健康状态`

## MCP 工具一览（共 11 个）

| 工具名 | 用途 |
| :--- | :--- |
| `codex_health` | 检查本机 Codex 二进制探测、握手耗时、可用模型与本地存储状态 |
| `codex_workflow` | 查询当前执行沙箱、联网配置，或按 `cwd` 找回断线前的活跃执行任务 |
| `codex_review_plan` | 只读评审当前实施计划，输出 `APPROVE` / `WARN` / `BLOCK` 结构化结论 |
| `codex_review_diff` | 只读审查未提交改动、分支差异或指定 Commit（`structured` / `adversarial` / `native`） |
| `codex_review_status` | 查询异步审核任务进度与最终结果 |
| `codex_review_cancel` | 中断正在运行的审核任务 |
| `codex_review_followup` | 在同一审核线程中追问细节或复核修复效果 |
| `codex_review_history` | 查看 `~/.agy-codex-bridge/history.jsonl` 中记录的历史审核与统计 |
| `codex_execute` | 派发代码编写、修改或只读调研任务给 Codex 执行 |
| `codex_execution_status` | 查询执行任务终态、命令摘要与工作区差异补丁 |
| `codex_execution_cancel` | 请求取消执行任务并等待受管进程干净退出 |

## 可选配置

- **全局配置**（`~/.agy-codex-bridge/config.json`）：
  - `executionSandbox`：`"workspace-write"`（默认）或 `"danger-full-access"`
  - `executionNetworkAccess`：`false`（默认）或 `true`（控制 `workspace-write` 沙箱是否允许联网）
  - `defaultModel`、`defaultPlanEffort`、`defaultDiffEffort`、`defaultExecutionEffort`
  - `defaultDiffMode`、`waitSeconds`、`enableHistoryLog`、`maxHistoryEntries`
  - `customInstructions`、`ignorePaths`、`allowProjectPolicyOverrides`
- **项目级配置**（仓库根目录 `.codex-bridge.json`）：
  - 可针对单个项目覆写模型、推理档位、`customInstructions` 与 `ignorePaths`；
  - 安全限制：`executionSandbox` 与 `executionNetworkAccess` 仅从全局配置生效，仓库级配置无法修改。

## 本地开发与测试

```bash
# 重新构建 dist/
npm run build

# TypeScript 类型检查
npm run typecheck

# 核对 dist/ 一致性并运行全量 Mock 自动化测试（40 项用例）
npm test

# 使用本机真实 Codex 执行协议握手、健康检查与空改动短路回归
npm run smoke
```

### 目录结构

```text
agy-codex-bridge/
├── plugin.json                 # AGY 插件清单
├── mcp_config.json             # MCP stdio 服务配置
├── rules/AGENTS.md             # 轻量协同触发与安全规则
├── skills/codex-bridge/        # AGY 协同工作流 Skill
├── src/                        # TypeScript 源码
├── dist/                       # 零外部依赖 ESM 构建产物
├── scripts/                    # 构建、本地安装与真机冒烟脚本
├── tests/                      # node:test + Mock app-server 自动化测试
└── docs/                       # 协议与 Windows 平台边界实测记录
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

## 免责声明

本项目为第三方开源桥接插件，与 Google / Antigravity 或 OpenAI 官方无任何隶属关系。请在遵守相关软件与服务使用条款的前提下自愿使用。
