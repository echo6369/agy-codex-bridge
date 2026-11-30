#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { AppServerClient, killProcessTree } from "./app-server-client.js";
import { BackgroundExecution } from "./background-execution.js";
import { ReviewStore } from "./review-store.js";
import { CodexReviewService, MAX_WAIT_SECONDS, } from "./review-service.js";
const SERVER_INFO = {
    name: "agy-codex-bridge",
    version: "0.1.0",
};
const SUPPORTED_PROTOCOL_FALLBACK = "2025-03-26";
const TOOL_DEFINITIONS = [
    {
        name: "codex_workflow",
        description: "查询执行沙箱和联网配置。任务编号丢失时传入 cwd 找回运行中的执行任务。",
        inputSchema: { type: "object", properties: { cwd: { type: "string", description: "传工作区根目录可找回正在执行的任务编号。" } }, additionalProperties: false },
    },
    {
        name: "codex_execute",
        description: "让 Codex 直接执行当前方案或用户交办的任务；查询或资料排查传 research=true，可使用普通目录。返回 jobId。AGY 等待终态，再依据实际补丁和测试结果进行只读审核。",
        inputSchema: {
            type: "object",
            required: ["cwd", "task"],
            properties: {
                cwd: { type: "string", description: "当前或用户指定的工作区绝对路径" },
                task: { type: "string", description: "用户原始任务及必要上下文" },
                research: { type: "boolean", description: "资料查询或取证任务。普通目录按结果与证据验收，Git 工作区仍生成补丁。" },
                plan: { type: "string", description: "用户要求执行已有方案时传入方案正文，否则可选。" },
                model: { type: "string" },
                effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra"] },
                waitSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0 },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_execution_status",
        description: "查询 Codex 执行任务。终态包含实际文件差异、测试命令退出码和执行摘要。cancelling 仍在结束进程或核对改动。",
        inputSchema: {
            type: "object",
            required: ["jobId"],
            properties: {
                jobId: { type: "string" },
                compact: { type: "boolean", default: false, description: "传 true 时只返回任务编号和状态。默认运行中仅返回状态，终态提供验收结果。" },
                waitSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0 },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_execution_cancel",
        description: "请求取消 Codex 执行任务。再次查询直到达到终态，已写入的改动会保留并纳入差异。",
        inputSchema: { type: "object", required: ["jobId"], properties: { jobId: { type: "string" } }, additionalProperties: false },
    },
    {
        name: "codex_health",
        description: "检查本机 Codex 可执行文件探测结果、codex app-server 握手延迟、登录态与可用模型列表。",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_plan",
        description: "在写代码前，让只读沙箱中的 Codex 评审实施计划/技术方案，返回严格结构化结论（APPROVE / WARN / BLOCK + P0/P1/P2 问题清单）。支持短窗口同步等待 + 后台异步轮询。",
        inputSchema: {
            type: "object",
            required: ["cwd", "plan"],
            properties: {
                cwd: { type: "string", description: "目标项目工作区绝对路径" },
                plan: { type: "string", description: "待评审的实施计划或技术方案正文" },
                context: { type: "string", description: "可选：需求背景、约束条件或已踩过的坑" },
                focus: { type: "string", description: "可选：希望 Codex 重点审查的维度（如安全、并发、Windows 兼容）" },
                model: { type: "string", description: "可选：覆写默认 Codex 模型 ID" },
                effort: {
                    type: "string",
                    enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
                    description: "可选：推理强度档位（方案评审建议 low 或 medium）",
                },
                waitSeconds: {
                    type: "number", maximum: MAX_WAIT_SECONDS,
                    description: "可选：本次调用最多同步等待秒数（默认 45，超窗自动转后台并返回 jobId）",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_diff",
        description: "在严格只读沙箱中让 Codex 审查代码改动。支持 structured（结构化常规审查）、adversarial（对抗式红队审查）与 native（Codex 原生 review/start）。",
        inputSchema: {
            type: "object",
            required: ["cwd"],
            properties: {
                cwd: { type: "string", description: "目标 Git 仓库或工作区绝对路径" },
                target: {
                    type: "string",
                    enum: ["uncommittedChanges", "baseBranch", "commit", "custom"],
                    description: "审查目标范围，默认 uncommittedChanges（全部未提交改动）",
                },
                baseBranch: { type: "string", description: "当 target=baseBranch 时必填：基准分支名（如 main）" },
                commitSha: { type: "string", description: "当 target=commit 时必填：提交哈希" },
                instructions: {
                    type: "string",
                    description: "当 target=custom 时必填；其他模式下可作为附加审查重点说明",
                },
                mode: {
                    type: "string",
                    enum: ["structured", "adversarial", "native"],
                    description: "审查模式：structured（默认，协议级严格 JSON）、adversarial（红队对抗审查，严格 JSON）、native（原生 review/start）",
                },
                model: { type: "string", description: "可选：覆写默认 Codex 模型 ID" },
                effort: {
                    type: "string",
                    enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
                    description: "可选：推理强度（仅 structured / adversarial 模式生效）",
                },
                waitSeconds: {
                    type: "number", maximum: MAX_WAIT_SECONDS,
                    description: "可选：本次调用最多同步等待秒数（默认 45，超窗返回 jobId 供轮询）",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_status",
        description: "查询后台运行中的 Codex 审核任务状态与结果，可选再等待一个短窗口。",
        inputSchema: {
            type: "object",
            required: ["jobId"],
            properties: {
                jobId: { type: "string", description: "codex_review_* 返回的 jobId" },
                waitSeconds: {
                    type: "number", maximum: MAX_WAIT_SECONDS,
                    description: "可选：若任务仍在运行，继续同步等待的秒数（默认 30）",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_cancel",
        description: "中止正在运行中的 Codex 审核任务（底层调用 turn/interrupt，毫秒级中断）。",
        inputSchema: {
            type: "object",
            required: ["jobId"],
            properties: {
                jobId: { type: "string", description: "待取消的审核任务 jobId" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_followup",
        description: "在同一个 Codex 审核线程（threadId）中继续追问细节或提交修复说明进行复核，避免重复扫描全仓。",
        inputSchema: {
            type: "object",
            required: ["threadId", "message"],
            properties: {
                threadId: { type: "string", description: "前次审核返回的 threadId" },
                message: { type: "string", description: "追问内容或修复后的复核说明" },
                structured: {
                    type: "boolean",
                    description: "是否要求返回严格结构化 JSON（默认 true）",
                },
                model: { type: "string", description: "可选：覆写模型 ID" },
                effort: {
                    type: "string",
                    enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
                    description: "可选：推理强度档位",
                },
                waitSeconds: {
                    type: "number", maximum: MAX_WAIT_SECONDS,
                    description: "可选：同步等待秒数（默认 45）",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "codex_review_history",
        description: "查看本地落盘的近期 Codex 审核历史记录（支持按项目路径过滤与条数限制）。",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "可选：仅查看指定工作区目录的审核历史" },
                limit: { type: "number", description: "可选：返回最近条数（默认 20，最大 100）" },
            },
            additionalProperties: false,
        },
    },
];
function writeJsonRpc(msg) {
    process.stdout.write(JSON.stringify(msg) + "\n", "utf8");
}
function sendResult(id, result) {
    writeJsonRpc({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message) {
    writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}
function asOptionalString(v) {
    return typeof v === "string" && v.trim() ? v : undefined;
}
function asOptionalNumber(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
/**
 * 精简 MCP 工具返回载荷：当结构化审核结果已成功解析（非 native 自由文本模式）时，
 * 省略与 structured 完全重复的转义 rawText，为主对话节省约 40% 上下文 Token。
 */
function compactMcpPayload(data) {
    if (!data || typeof data !== "object")
        return data;
    const rec = data;
    const isNative = typeof rec.mode === "string" && rec.mode.startsWith("native:");
    if (rec.status === "completed" && rec.structured && !isNative && typeof rec.rawText === "string") {
        return {
            ...rec,
            rawText: "",
        };
    }
    return data;
}
export function createMcpRuntime(clientOptions) {
    const client = new AppServerClient(clientOptions);
    const store = new ReviewStore();
    const service = new CodexReviewService(client, { store });
    const execution = new BackgroundExecution(store, clientOptions);
    const cancellable = new Map();
    async function executeTool(name, args, signal) {
        switch (name) {
            case "codex_workflow":
                return {
                    ...(typeof args.cwd === "string" ? { activeJobIds: await execution.activeIn(args.cwd) } : {}),
                    executionSandbox: store.executionSandbox(),
                    executionNetworkAccess: store.executionNetworkAccess(),
                };
            case "codex_execute": {
                const job = await execution.execute({
                    cwd: asOptionalString(args.cwd) ?? "",
                    task: asOptionalString(args.task) ?? "",
                    plan: asOptionalString(args.plan),
                    research: args.research === true,
                    model: asOptionalString(args.model),
                    effort: asOptionalString(args.effort),
                    waitSeconds: asOptionalNumber(args.waitSeconds),
                }, signal);
                if (job.finishedAt)
                    return job;
                return {
                    jobId: job.jobId, status: job.status,
                    ...(job.waitFile ? { waitFile: job.waitFile, waitScript: fileURLToPath(new URL("./wait-execution.js", import.meta.url)) } : {}),
                };
            }
            case "codex_execution_status": {
                const job = await execution.status(asOptionalString(args.jobId) ?? "", asOptionalNumber(args.waitSeconds), signal);
                if (job.finishedAt && args.compact !== true)
                    return job;
                return { jobId: job.jobId, status: job.status };
            }
            case "codex_execution_cancel":
                return await execution.cancel(asOptionalString(args.jobId) ?? "");
            case "codex_health":
                return await service.health();
            case "codex_review_plan":
                return await service.reviewPlan({
                    cwd: String(args.cwd ?? ""),
                    plan: String(args.plan ?? ""),
                    context: asOptionalString(args.context),
                    focus: asOptionalString(args.focus),
                    model: asOptionalString(args.model),
                    effort: asOptionalString(args.effort),
                    waitSeconds: asOptionalNumber(args.waitSeconds),
                });
            case "codex_review_diff":
                return await service.reviewDiff({
                    cwd: String(args.cwd ?? ""),
                    target: asOptionalString(args.target),
                    baseBranch: asOptionalString(args.baseBranch),
                    commitSha: asOptionalString(args.commitSha),
                    instructions: asOptionalString(args.instructions),
                    mode: asOptionalString(args.mode),
                    model: asOptionalString(args.model),
                    effort: asOptionalString(args.effort),
                    waitSeconds: asOptionalNumber(args.waitSeconds),
                });
            case "codex_review_status":
                return await service.reviewStatus({
                    jobId: String(args.jobId ?? ""),
                    waitSeconds: asOptionalNumber(args.waitSeconds) ?? 30,
                });
            case "codex_review_cancel":
                return await service.reviewCancel({
                    jobId: String(args.jobId ?? ""),
                });
            case "codex_review_followup":
                return await service.reviewFollowup({
                    threadId: String(args.threadId ?? ""),
                    message: String(args.message ?? ""),
                    structured: typeof args.structured === "boolean" ? args.structured : true,
                    model: asOptionalString(args.model),
                    effort: asOptionalString(args.effort),
                    waitSeconds: asOptionalNumber(args.waitSeconds),
                });
            case "codex_review_history":
                return service.reviewHistory({
                    cwd: asOptionalString(args.cwd),
                    limit: asOptionalNumber(args.limit),
                });
            default:
                throw new Error(`未知工具名称: ${name}`);
        }
    }
    async function handleMessage(req) {
        const hasId = req.id !== undefined;
        const id = req.id ?? null;
        if (req.method === "notifications/cancelled") {
            const requestId = req.params?.requestId;
            if (typeof requestId === "number" || typeof requestId === "string")
                cancellable.get(requestId)?.abort();
            return;
        }
        if (req.method === "notifications/initialized") {
            return;
        }
        if (req.method === "initialize") {
            const clientProto = typeof req.params?.protocolVersion === "string"
                ? req.params.protocolVersion
                : SUPPORTED_PROTOCOL_FALLBACK;
            sendResult(id, {
                protocolVersion: clientProto,
                capabilities: {
                    tools: { listChanged: false },
                },
                serverInfo: SERVER_INFO,
            });
            return;
        }
        if (req.method === "ping") {
            if (hasId)
                sendResult(id, {});
            return;
        }
        if (req.method === "tools/list") {
            if (hasId)
                sendResult(id, { tools: TOOL_DEFINITIONS });
            return;
        }
        if (req.method === "tools/call") {
            const toolName = typeof req.params?.name === "string" ? req.params.name : "";
            const toolArgs = req.params?.arguments && typeof req.params.arguments === "object"
                ? req.params.arguments
                : {};
            const controller = id !== null && (toolName === "codex_execute" || toolName === "codex_execution_status")
                ? new AbortController() : undefined;
            if (id !== null && controller)
                cancellable.set(id, controller);
            try {
                const rawData = await executeTool(toolName, toolArgs, controller?.signal);
                const data = compactMcpPayload(rawData);
                if (hasId && !controller?.signal.aborted) {
                    let text;
                    if ((toolName === "codex_execute" || toolName === "codex_execution_status") &&
                        data && typeof data === "object" && "jobId" in data && "status" in data && !("finishedAt" in data)) {
                        text = `${data.jobId} ${data.status}`;
                        if ("waitScript" in data && "waitFile" in data)
                            text += `\n等待脚本 ${data.waitScript}\n等待标记 ${data.waitFile}`;
                    }
                    else {
                        text = JSON.stringify(data, null, 2);
                    }
                    sendResult(id, {
                        content: [{ type: "text", text }],
                        structuredContent: data,
                        isError: false,
                    });
                }
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (hasId && !controller?.signal.aborted) {
                    sendResult(id, {
                        content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
                        isError: true,
                    });
                }
            }
            finally {
                if (id !== null && controller && cancellable.get(id) === controller)
                    cancellable.delete(id);
            }
            return;
        }
        if (hasId) {
            sendError(id, -32601, `不支持的方法: ${req.method}`);
        }
    }
    return { client, service, execution, handleMessage };
}
function main() {
    const spawnArgsEnv = process.env.AGY_CODEX_SPAWN_ARGS_JSON;
    const parsedSpawnArgs = spawnArgsEnv ? JSON.parse(spawnArgsEnv) : undefined;
    const idleTimeoutMs = process.env.AGY_CODEX_IDLE_MS
        ? Number(process.env.AGY_CODEX_IDLE_MS)
        : undefined;
    const runtime = createMcpRuntime({
        codexBin: process.env.CODEX_BIN,
        spawnArgs: parsedSpawnArgs,
        idleTimeoutMs,
    });
    const inFlight = new Set();
    let shuttingDown = false;
    const shutdown = async (exitCode = 0) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        const stopExecution = runtime.execution.close();
        // 等待已读取的请求先完成响应输出，再关闭底层子进程
        if (inFlight.size > 0) {
            await Promise.allSettled([...inFlight]);
        }
        await Promise.allSettled([runtime.service.close(), stopExecution]);
        process.exit(exitCode);
    };
    process.on("SIGINT", () => void shutdown(0));
    process.on("SIGTERM", () => void shutdown(0));
    process.on("exit", () => {
        const pid = runtime.client.getDiagnostics().pid;
        if (pid)
            killProcessTree(pid);
        runtime.execution.stopOnHostExit();
    });
    const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
    });
    rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            sendError(null, -32700, "JSON 解析失败");
            return;
        }
        const task = runtime
            .handleMessage(parsed)
            .catch((err) => {
            process.stderr.write(`[agy-codex-bridge] 未捕获请求异常: ${err.message}\n`);
        })
            .finally(() => {
            inFlight.delete(task);
        });
        inFlight.add(task);
    });
    rl.on("close", () => {
        void shutdown(0);
    });
}
function isExecutedDirectly() {
    if (!process.argv[1])
        return false;
    try {
        const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
        const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
        return process.platform === "win32"
            ? selfPath.toLowerCase() === entryPath.toLowerCase()
            : selfPath === entryPath;
    }
    catch {
        return false;
    }
}
if (isExecutedDirectly()) {
    main();
}
