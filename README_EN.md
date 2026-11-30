# Codex Bridge · Native Codex Collaboration Plugin for Antigravity

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6" alt="Cross-Platform" />
  <img src="https://img.shields.io/badge/Runtime-Node.js%2020%2B%20(Zero%20Deps)-339933?logo=node.js&logoColor=white" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20Codex%20App%20Server-6F42C1" alt="MCP + Codex App Server" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-green" alt="MIT License" /></a>
</p>

> A native **Google Antigravity (AGY)** plugin (`agy-codex-bridge`) that bridges your local **OpenAI Codex** via `codex app-server` (JSON-RPC 2.0), built as a zero-dependency TypeScript / Node.js ESM package. Invoke local Codex directly from AGY conversations for **read-only plan review**, **diff/code review**, or **sandboxed task execution**—with independent verification by AGY once execution finishes.

## Security & Compliance Boundaries

- **Explicit User-Initiated Collaboration**: MCP tools run only when you explicitly ask Codex to review, investigate, or execute a task. No hidden loops or auto-continuation hooks—strictly **Human-in-the-Loop**.
- **Strict Read-Only Offline Reviews**: All plan and diff reviews execute in an offline `read-only` sandbox (`approvalPolicy: "never"`, `ephemeral: true`), never modifying workspace files or cluttering the Codex Desktop sidebar.
- **Clear Execution Sandbox Controls**: Task execution uses an isolated client with `workspace-write` and offline networking (`executionNetworkAccess: false`) by default. Network access and `danger-full-access` can only be enabled in your local global config.
- **Repository Config Trust Isolation**: Repository-level `.codex-bridge.json` files are treated as low-trust context and are never injected into high-priority system instructions. Without explicit global opt-in, repo configs cannot weaken `diffMode` or `ignorePaths`.

## Key Features

### 1. Structured Plan & Code Reviews (Read-Only)
- **Plan Review (`codex_review_plan`)**: Reviews implementation plans before coding begins and returns structured verdicts (`APPROVE` / `WARN` / `BLOCK`) with prioritized findings (`P0` / `P1` / `P2`).
- **Diff Review (`codex_review_diff`)**: Reviews uncommitted changes, branch diffs, or specific commits in a read-only sandbox using `structured`, `adversarial`, or `native` modes.
- **In-Thread Follow-Up (`codex_review_followup`)**: Ask clarifying questions or verify fixes within the same review thread.
- **Timeout Protection & Instant Cancellation**: Short-window waiting, background status polling, and millisecond-level `turn/interrupt` cancellation prevent MCP request timeouts.

### 2. Controlled Task Execution & Reconnection
- **Task Dispatch (`codex_execute`)**: Delegate coding tasks (with an optional plan) or read-only research (`research: true`, works even in non-Git folders) to local Codex.
- **Workspace Locking & Clean Diff Attribution**: Uses per-worktree Git locks to prevent concurrent writes. Managed via Windows Job Objects (or POSIX process groups on macOS/Linux) so child processes exit cleanly before final baseline diffs are computed.
- **Reconnect After Disconnect**: When history logging is enabled, write tasks run in a detached background worker. Even if MCP disconnects or restarts, you can recover active jobs by `jobId` or `codex_workflow(cwd)`.

### 3. Cross-Platform & Windows-First Engineering
- **Automatic Codex Discovery**: Automatically detects global `@openai/codex` CLI installs, dedicated runtime installs, and the Windows Microsoft Store (MSIX) Codex Desktop bundled binary.
- **Self-Contained AGY Plugin Layout**: Ships with `plugin.json`, `mcp_config.json`, `skills/codex-bridge/SKILL.md`, and lightweight collaboration rules in `rules/AGENTS.md`.

## Prerequisites

1. **Google Antigravity (AGY)** installed.
2. **Node.js 20+**.
3. Local **OpenAI Codex** installed and signed in (Codex Desktop or `@openai/codex` CLI).

## Quick Start

### 1. Clone & Install into Antigravity

> **Windows Note**: Antigravity's plugin scanner on Windows skips NTFS directory junctions. Use the bundled sync script to install into a real directory:

```bash
git clone https://github.com/echo6369/agy-codex-bridge.git
cd agy-codex-bridge
npm install
npm run install:local
```

This builds `dist/` and syncs the runtime plugin files to `~/.gemini/config/plugins/agy-codex-bridge/`. Restart AGY and ensure **Codex Bridge** is enabled in the Plugins Manager. Re-run `npm run install:local` whenever you pull updates.

### 2. Standalone Codex CLI on Windows (Optional)

If AGY cannot reuse the Codex Desktop MSIX package identity for sandboxing on Windows, install the official CLI into the plugin's runtime folder (auto-prioritized while sharing your existing Codex login and config):

```powershell
npm install --prefix "$env:USERPROFILE\.agy-codex-bridge\runtime" --ignore-scripts @openai/codex@0.172.0
```

### 3. Example Prompts in AGY

Once installed, trigger collaboration naturally inside any AGY conversation:

- **Plan review**: `Ask Codex to review the current plan`
- **Diff review**: `Ask Codex to review my uncommitted changes`
- **Review then execute**: `Have Codex review the plan first; if approved, let Codex execute it`
- **Direct execution**: `Delegate this refactoring task to Codex`
- **Read-only research**: `Ask Codex to investigate how this module handles retries`
- **Health check**: `Run a Codex Bridge health check`

## MCP Tools (11 Total)

| Tool | Description |
| :--- | :--- |
| `codex_health` | Checks local Codex binary discovery, handshake latency, available models, and storage |
| `codex_workflow` | Reports `executionSandbox` / `executionNetworkAccess` and recovers active job IDs for a `cwd` |
| `codex_review_plan` | Read-only implementation plan review (`APPROVE` / `WARN` / `BLOCK`) |
| `codex_review_diff` | Read-only review of uncommitted changes, branches, or commits (`structured` / `adversarial` / `native`) |
| `codex_review_status` | Polls background review job progress and final output |
| `codex_review_cancel` | Interrupts an in-flight review job |
| `codex_review_followup` | Follows up or re-verifies fixes inside the same review thread |
| `codex_review_history` | Reads recent review history and stats from `~/.agy-codex-bridge/history.jsonl` |
| `codex_execute` | Dispatches a coding or read-only research task to Codex |
| `codex_execution_status` | Retrieves execution results, command summaries, and workspace diff patches |
| `codex_execution_cancel` | Requests cancellation and waits for managed processes to exit cleanly |

## Optional Configuration

- **Global config** (`~/.agy-codex-bridge/config.json`):
  - `executionSandbox`: `"workspace-write"` (default) or `"danger-full-access"`
  - `executionNetworkAccess`: `false` (default) or `true` (controls network access inside `workspace-write`)
  - `defaultModel`, `defaultPlanEffort`, `defaultDiffEffort`, `defaultExecutionEffort`
  - `defaultDiffMode`, `waitSeconds`, `enableHistoryLog`, `maxHistoryEntries`
  - `customInstructions`, `ignorePaths`, `allowProjectPolicyOverrides`
- **Project config** (`.codex-bridge.json` at repository root):
  - Optionally overrides model, reasoning effort, `customInstructions`, and `ignorePaths` per repository.
  - Security rule: `executionSandbox` and `executionNetworkAccess` are strictly global-only.

## Local Development & Testing

```bash
# Build dist/
npm run build

# TypeScript typecheck
npm run typecheck

# Verify dist/ freshness and run the full Mock test suite (40 tests)
npm test

# Run live smoke test against your local Codex installation
npm run smoke
```

### Project Layout

```text
agy-codex-bridge/
├── plugin.json                 # AGY plugin manifest
├── mcp_config.json             # MCP stdio server configuration
├── rules/AGENTS.md             # Lightweight collaboration rules
├── skills/codex-bridge/        # AGY collaboration workflow skill
├── src/                        # TypeScript source files
├── dist/                       # Zero-dependency ESM build output
├── scripts/                    # Build, local install, and live smoke scripts
├── tests/                      # node:test + mock app-server test suite
└── docs/                       # Protocol & Windows platform findings
```

## License

Released under the [MIT License](./LICENSE).

## Disclaimer

This is an independent open-source plugin and is not affiliated with Google / Antigravity or OpenAI. Please use it in accordance with the respective terms of service.
