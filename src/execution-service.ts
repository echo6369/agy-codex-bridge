import { randomBytes } from "node:crypto";
import path from "node:path";
import { threadProvider } from "./thread-provider.js";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import fs from "node:fs/promises";
import { setTimeout, clearTimeout } from "node:timers";
import { AppServerClient, type AppServerClientOptions, type JsonRpcNotification } from "./app-server-client.js";
import { acquireExecutionLock, ExecutionDiff, resolveExecutionWorkspace, type ExecutionChanges } from "./execution-diff.js";
import { clampWaitMs, type ReasoningEffort, type ReviewJobStatus } from "./review-service.js";
import { ReviewStore, type ExecutionSandboxMode } from "./review-store.js";

const EXECUTION_INSTRUCTIONS = [
  "Implement only the approved task in the specified working directory.",
  "Leave the changes in the worktree for independent AGY review.",
  "Preserve pre-existing user edits. Do not stage, commit, switch branches, push, or reset existing work.",
  "Run relevant checks that are available within the sandbox. Report the actual results and any remaining work.",
  "Report outcome implemented after making the requested changes, unchanged if no edits were needed, or blocked if the task could not be finished.",
].join("\n");

const EXECUTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["implemented", "unchanged", "blocked"] },
    summary: { type: "string" },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
};

const MAX_JOBS = 30;
const ORPHAN_PATCH_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_COMMANDS = 16;
const INTERRUPT_WAIT_MS = 5_000;

export interface ExecuteInput {
  cwd: string;
  task: string;
  plan?: string;
  research?: boolean;
  model?: string;
  effort?: ReasoningEffort;
  waitSeconds?: number;
}

export interface ExecutionSnapshot {
  changeTracking: "git" | "none";
  jobId: string;
  cwd: string;
  sandbox: ExecutionSandboxMode;
  networkAccess: boolean;
  threadId: string | null;
  turnId: string | null;
  model: string | null;
  status: ReviewJobStatus;
  lastEvent: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  summary: string;
  outcome: "implemented" | "unchanged" | "blocked" | null;
  commands: Array<{ command: string; exitCode: number | null }>;
  commandCount: number;
  changes: ExecutionChanges | null;
  waitFile: string | null;
  writesStopped: boolean | null;
  recoveryWarning?: string;
  error: string | null;
}

interface ExecutionJob extends ExecutionSnapshot {
  retainResult: boolean;
  stopReason: "cancel" | "deadline" | null;
  stopped: Promise<void>;
  signalStop: () => void;
  done: Promise<void>;
  client: AppServerClient;
}

interface TurnEnd {
  status: "completed" | "cancelled" | "failed";
  error: string | null;
}

async function waitWindow<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  if (ms <= 0 || signal?.aborted) return undefined;
  let timer: NodeJS.Timeout | undefined;
  let endWait!: () => void;
  const interrupted = new Promise<undefined>((resolve) => { endWait = () => resolve(undefined); });
  signal?.addEventListener("abort", endWait, { once: true });
  try {
    return await Promise.race([
      promise,
      interrupted,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", endWait);
  }
}

export class CodexExecutionService {
  private readonly jobs = new Map<string, ExecutionJob>();
  private closing = false;

  constructor(
    private readonly store: ReviewStore,
    private readonly clientOptions: AppServerClientOptions = {},
    private readonly deadlineMs = 30 * 60 * 1000,
  ) {}

  public async execute(
    input: ExecuteInput, signal?: AbortSignal, retainResult = this.store.loadGlobalConfig().enableHistoryLog !== false,
  ): Promise<ExecutionSnapshot> {
    signal?.throwIfAborted();
    if (this.closing) throw new Error("执行服务正在关闭。");
    if (!input.task.trim()) throw new Error("task 不能为空。");
    const { cwd, gitDir } = await resolveExecutionWorkspace(input.cwd, input.research);
    signal?.throwIfAborted();
    const unlock = await acquireExecutionLock(gitDir ?? cwd);
    if (this.closing || signal?.aborted) {
      await unlock();
      signal?.throwIfAborted();
      throw new Error("执行服务正在关闭。");
    }

    const sandboxMode = this.store.executionSandbox();
    const networkAccess = sandboxMode === "danger-full-access" ? true : this.store.executionNetworkAccess();
    let signalStop!: () => void;
    const stopped = new Promise<void>((resolve) => { signalStop = resolve; });
    const job: ExecutionJob = {
      retainResult,
      changeTracking: gitDir ? "git" : "none",
      jobId: "exec_" + randomBytes(8).toString("hex"),
      cwd,
      sandbox: sandboxMode,
      networkAccess,
      waitFile: null, threadId: null, turnId: null, model: null,
      status: "running", lastEvent: "workspace/snapshot",
      startedAt: new Date().toISOString(), finishedAt: null, durationMs: 0,
      summary: "", outcome: null, commands: [], commandCount: 0, changes: null, writesStopped: null, error: null,
      stopReason: null, stopped, signalStop, done: Promise.resolve(),
      client: new AppServerClient({ ...this.clientOptions, idleTimeoutMs: 0, manageExecutionProcesses: true }),
    };
    this.jobs.set(job.jobId, job);
    const stopJob = () => this.requestStop(job, "cancel");
    signal?.addEventListener("abort", stopJob, { once: true });
    try {
      const waitFile = path.join(os.tmpdir(), `agy-${process.pid}-${job.jobId}.wait`);
      const markerReady = fs.writeFile(waitFile, "", { flag: "wx", mode: 0o600 })
        .then(() => { job.waitFile = waitFile; }, () => { /* Fall back to MCP status. */ });
      job.done = (async () => {
        await markerReady;
        try {
          await this.run(job, input, unlock);
        } finally {
          if (job.waitFile) await fs.unlink(waitFile).catch(() => {});
        }
      })();
      // Give zero-wait callers the completion marker before handing back the job ID.
      this.pruneJobs();
      await markerReady;
      await waitWindow(job.done, clampWaitMs(input.waitSeconds ?? 0), signal);
      return this.snapshot(job);
    } finally {
      signal?.removeEventListener("abort", stopJob);
    }
  }

  public async status(jobId: string, waitSeconds = 0, signal?: AbortSignal): Promise<ExecutionSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job) return this.requireFinishedJob(jobId);
    await waitWindow(job.done, clampWaitMs(waitSeconds), signal);
    return this.snapshot(job);
  }

  public async cancel(jobId: string): Promise<ExecutionSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job) return this.requireFinishedJob(jobId);
    this.requestStop(job, "cancel");
    await waitWindow(job.done, INTERRUPT_WAIT_MS);
    return this.snapshot(job);
  }

  public async close(): Promise<void> {
    this.closing = true;
    for (const job of this.jobs.values()) this.requestStop(job, "cancel");
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
    for (const job of this.jobs.values()) this.removeTemporaryPatch(job);
  }

  public activeIn(workspaceRoot: string): string[] {
    return [...this.jobs.values()]
      .filter((job) => !job.finishedAt && path.relative(workspaceRoot, job.cwd) === "")
      .map((job) => job.jobId);
  }

  public activePids(): number[] {
    return [...this.jobs.values()]
      .map((job) => job.client.getDiagnostics().pid)
      .filter((pid): pid is number => pid !== null);
  }

  public stopOnHostExit(): void {
    for (const job of this.jobs.values()) job.client.stopExecutionOnHostExit();
  }

  private finishedFiles(dir: string): string[] {
    return readdirSync(dir).filter((name) => /^\d{13}-exec_[a-f0-9]{16}\.json$/.test(name)).sort();
  }

  private pruneFinishedJobs(dir: string): void {
    const patchDir = path.join(this.store.stateDir, "execution-diffs");
    for (const old of this.finishedFiles(dir).slice(0, -MAX_JOBS)) {
      rmSync(path.join(dir, old), { force: true });
      rmSync(path.join(patchDir, old.slice(14, -5) + ".patch"), { force: true });
    }
    let patches: string[];
    try {
      patches = readdirSync(patchDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const retained = new Set(this.finishedFiles(dir).map((name) => name.slice(14, -5) + ".patch"));
    const cutoff = Date.now() - ORPHAN_PATCH_AGE_MS;
    // Another worker may have written its patch and still be publishing its result.
    for (const name of patches) {
      if (retained.has(name) || !/^(?:exec_[a-f0-9]{16}\.patch|\.patch-[a-f0-9]{24})$/.test(name)) continue;
      const file = path.join(patchDir, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs < cutoff) rmSync(file, { force: true });
    }
  }

  private saveFinishedJob(job: ExecutionJob): void {
    if (!job.finishedAt || !job.retainResult) return;
    const dir = path.join(this.store.stateDir, "execution-results");
    const name = Date.parse(job.finishedAt) + "-" + job.jobId + ".json";
    const temp = path.join(dir, name + ".tmp");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ ...this.snapshot(job), waitFile: null }), { flag: "wx", mode: 0o600 });
      renameSync(temp, path.join(dir, name));
      this.pruneFinishedJobs(dir);
    } catch (error) {
      job.recoveryWarning = "保存或清理任务恢复记录失败：" + (error as Error).message;
    } finally {
      try { rmSync(temp, { force: true }); } catch { /* The in-memory result remains available. */ }
    }
  }

  public readFinishedJob(jobId: string): ExecutionSnapshot | undefined {
    const dir = path.join(this.store.stateDir, "execution-results");
    if (/^exec_[a-f0-9]{16}$/.test(jobId)) {
      try {
        const file = this.finishedFiles(dir).find((name) => name.endsWith("-" + jobId + ".json"));
        if (file) {
          const result = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as ExecutionSnapshot;
          if (result?.jobId !== jobId || !result.finishedAt ||
              !["completed", "failed", "cancelled"].includes(result.status)) {
            throw new Error("执行结果记录无效。");
          }
          return result;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private requireFinishedJob(jobId: string): ExecutionSnapshot {
    const result = this.readFinishedJob(jobId);
    if (!result) throw new Error("未找到 Codex 执行任务：" + jobId);
    return result;
  }

  private requestStop(job: ExecutionJob, reason: "cancel" | "deadline"): void {
    if (job.finishedAt || job.stopReason) return;
    job.stopReason = reason;
    job.status = "cancelling";
    job.lastEvent = reason === "deadline" ? "deadline/stopping" : "cancel/stopping";
    job.signalStop();
  }

  private async run(job: ExecutionJob, input: ExecuteInput, unlock: () => Promise<void>): Promise<void> {
    const timer = setTimeout(() => this.requestStop(job, "deadline"), this.deadlineMs);
    const release = job.client.acquireActiveOp();
    let diff: ExecutionDiff | undefined;
    let outcome: TurnEnd = { status: "cancelled", error: null };
    let processStopped = false;
    const snapshotStop = new AbortController();
    void job.stopped.then(() => snapshotStop.abort());
    try {
      if (job.changeTracking === "git") diff = await ExecutionDiff.start(job.cwd, snapshotStop.signal);
      if (!job.stopReason) outcome = await this.runTurn(job, input);
    } catch (error) {
      outcome = job.stopReason === "cancel" && (error as NodeJS.ErrnoException).code === "ABORT_ERR"
        ? { status: "cancelled", error: null }
        : { status: "failed", error: (error as Error).message };
    } finally {
      clearTimeout(timer);
      try {
        await job.client.close();
        processStopped = true;
      } catch (error) {
        outcome = { status: "failed", error: (error as Error).message + " 执行锁已保留。" };
      }
      release();
    }

    if (job.stopReason === "deadline" && processStopped) {
      outcome = { status: "failed", error: "Codex 执行超过最长时限，执行进程已停止。" };
    }
    try {
      if (diff && processStopped) {
        job.lastEvent = "workspace/diff";
        job.changes = await diff.finish(job.retainResult ? this.store.stateDir : null, job.jobId);
        if (outcome.status === "completed" && job.outcome === "implemented" && job.changes.fileCount === 0) {
          outcome = { status: "failed", error: "Codex 报告已修改，但 Git 快照中没有本轮文件变化。" };
        } else if (outcome.status === "completed" && job.outcome === "unchanged" && job.changes.fileCount > 0) {
          outcome = { status: "failed", error: "Codex 报告未修改，但 Git 快照显示本轮有文件变更，请核对补丁。" };
        }
      }
    } catch (error) {
      const message = "无法核对执行后的工作区：" + (error as Error).message.split("\n")[0];
      outcome = { status: "failed", error: outcome.error ? outcome.error + "\n" + message : message };
    } finally {
      await diff?.close().catch((error: Error) => {
        const message = "无法清理临时快照：" + error.message;
        if (job.changes) job.changes.warnings.push(message);
        else outcome = { status: "failed", error: [outcome.error, message].filter(Boolean).join("\n") };
      });
      if (processStopped) {
        await unlock().catch((error: Error) => {
          outcome = { status: "failed", error: [outcome.error, "无法释放执行锁：" + error.message].filter(Boolean).join("\n") };
        });
      }
    }

    job.status = outcome.status;
    job.writesStopped = processStopped;
    job.error = outcome.error;
    job.finishedAt = new Date().toISOString();
    job.durationMs = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
    job.lastEvent = "job/" + job.status;
    this.saveFinishedJob(job);
    if (!job.retainResult) return;
    this.store.appendHistory({
      timestamp: job.finishedAt, jobId: job.jobId, kind: "execution",
      mode: job.sandbox === "danger-full-access"
        ? "codex-executes:full-access"
        : job.networkAccess ? "codex-executes:network" : "codex-executes",
      cwd: job.cwd, threadId: job.threadId ?? "",
      model: job.model, status: job.status, verdict: null,
      findingsCount: 0, p0Count: 0, p1Count: 0, p2Count: 0, durationMs: job.durationMs,
      summary: (job.error || job.summary).slice(0, 300),
      error: job.error?.slice(0, 2000) ?? null,
    });
  }

  private async runTurn(job: ExecutionJob, input: ExecuteInput): Promise<TurnEnd> {
    const client = job.client;
    job.lastEvent = "thread/starting";
    const config = this.store.loadGlobalConfig();
    const model = input.model ?? config.defaultModel;
    const effort = input.effort ?? config.defaultExecutionEffort;
    const fullAccess = job.sandbox === "danger-full-access";
    const policy = fullAccess
      ? { type: "dangerFullAccess" }
      : {
          type: "workspaceWrite",
          writableRoots: [job.cwd],
          networkAccess: job.networkAccess,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        };
    const thread = await client.request<{
      thread: { id: string }; cwd: string; model?: string; approvalPolicy?: string;
      sandbox?: { type?: string; networkAccess?: boolean; writableRoots?: string[] };
    }>("thread/start", {
      cwd: job.cwd, sandbox: job.sandbox, approvalPolicy: "never", ephemeral: true,
      ...threadProvider(config, fullAccess ? {} : {
        sandbox_workspace_write: {
          writable_roots: [job.cwd], network_access: job.networkAccess,
          exclude_tmpdir_env_var: true, exclude_slash_tmp: true,
        },
      }),
      developerInstructions: input.research
        ? "Investigate the user's question in the specified directory. Preserve existing work. Only fetch or generate artifacts within the requested scope. Include the answer, evidence paths, artifacts created and any limits in summary. Set outcome to unchanged for queries without edits, implemented for new artifacts, or blocked if unable to finish."
        : EXECUTION_INSTRUCTIONS,
      ...(model ? { model } : {}),
    }, 20_000);
    const normalize = (value: string) => process.platform === "win32"
      ? path.resolve(value).toLowerCase() : path.resolve(value);
    const cwd = normalize(job.cwd);
    const sandboxConfirmed = fullAccess
      ? thread.sandbox?.type === "dangerFullAccess"
      : thread.sandbox?.type === "workspaceWrite" &&
        thread.sandbox.networkAccess === job.networkAccess &&
        !thread.sandbox.writableRoots?.some((root) => normalize(root) !== cwd);
    if (!sandboxConfirmed || thread.approvalPolicy !== "never" || normalize(thread.cwd) !== cwd) {
      throw new Error(
        fullAccess
          ? "Codex 未确认无沙箱执行策略和审批策略。"
          : "Codex 未确认工作区写入沙箱和审批策略。",
      );
    }
    job.threadId = thread.thread.id;
    job.model = thread.model ?? model ?? null;
    if (job.stopReason) return { status: "cancelled", error: null };
    const connectionId = client.connectionId;
    if (connectionId === null) throw new Error("Codex 执行连接已断开。");

    let end!: (outcome: TurnEnd) => void;
    const ended = new Promise<TurnEnd>((resolve) => { end = resolve; });
    let subscribed = true;
    let finalText = "";
    const buffered: JsonRpcNotification[] = [];
    const handle = (notification: JsonRpcNotification) => {
      if (!subscribed) return;
      const params = notification.params ?? {};
      if (params.threadId !== job.threadId) return;
      if (!job.turnId) {
        if (buffered.length < 200 || notification.method === "turn/completed") buffered.push(notification);
        return;
      }
      const turn = params.turn as Record<string, unknown> | undefined;
      if ((turn?.id ?? params.turnId) !== job.turnId) return;
      job.lastEvent = notification.method;
      if (notification.method === "item/completed") {
        const item = params.item as Record<string, unknown> | undefined;
        if (item?.type === "agentMessage" && typeof item.text === "string") {
          finalText = item.text.slice(0, 32_000);
          job.summary = finalText.slice(0, 6000);
        } else if (item?.type === "commandExecution") {
          job.commandCount++;
          if (job.commands.length === MAX_COMMANDS) job.commands.shift();
          job.commands.push({
            command: typeof item.command === "string" ? item.command.slice(0, 480) : "",
            exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
          });
        }
      } else if (notification.method === "turn/completed") {
        if (turn?.status === "completed") end(this.interpretResult(job, finalText));
        else if (turn?.status === "interrupted") end({ status: "cancelled", error: null });
        else end({ status: "failed", error: JSON.stringify(turn?.error) ?? "Codex 执行未完成。" });
      }
    };
    const unsubscribe = client.onNotification(handle);
    const unsubscribeExit = client.onExit((reason) => end({ status: "failed", error: reason }));
    try {
      job.lastEvent = "turn/starting";
      const reply = await Promise.race([
        client.requestCurrent<{ turn: { id: string } }>(connectionId, "turn/start", {
          threadId: job.threadId, cwd: job.cwd, sandboxPolicy: policy, approvalPolicy: "never",
          outputSchema: EXECUTION_OUTPUT_SCHEMA,
          ...(effort ? { effort } : {}),
          input: [{ type: "text", text: [input.task.trim(), input.plan?.trim()].filter(Boolean).join("\n\n") }],
        }, 20_000),
        job.stopped.then(() => null),
      ]);
      // Without a turn ID, run() closes this job's dedicated app-server and waits for its processes.
      if (!reply) return { status: "cancelled", error: null };
      job.turnId = reply.turn.id;
      for (const notification of buffered) handle(notification);
      const result = await Promise.race([ended, job.stopped.then(() => undefined)]);
      if (result) return result;
      try {
        await client.requestCurrent(connectionId, "turn/interrupt", {
          threadId: job.threadId, turnId: job.turnId,
        }, INTERRUPT_WAIT_MS);
      } catch {
        // The dedicated app-server is closed by run(), even if interruption times out.
      }
      return await waitWindow(ended, INTERRUPT_WAIT_MS) ?? { status: "cancelled", error: null };
    } finally {
      subscribed = false;
      unsubscribe();
      unsubscribeExit();
    }
  }

  private interpretResult(job: ExecutionJob, text: string): TurnEnd {
    try {
      const result: unknown = JSON.parse(text);
      if (result && typeof result === "object" && "outcome" in result && "summary" in result &&
          (result.outcome === "implemented" || result.outcome === "unchanged" || result.outcome === "blocked") &&
          typeof result.summary === "string" && result.summary.trim()) {
        job.outcome = result.outcome;
        job.summary = result.summary.slice(0, 6000);
        if (job.outcome === "blocked") return { status: "failed", error: job.summary };
        return { status: "completed", error: null };
      }
    } catch {
      // Keep the displayed raw response and the Git snapshot for manual review.
    }
    return { status: "failed", error: "Codex 未返回有效的执行结论，请检查实际差异。" };
  }

  private snapshot(job: ExecutionJob): ExecutionSnapshot {
    const { retainResult, stopReason, stopped, signalStop, done, client, ...visible } = job;
    return {
      ...visible, durationMs: job.finishedAt ? job.durationMs : Date.now() - Date.parse(job.startedAt),
    };
  }

  private removeTemporaryPatch(job: ExecutionJob): void {
    if (!job.retainResult && job.changes?.patchPath) {
      rmSync(job.changes.patchPath, { force: true });
      job.changes.patchPath = null;
    }
  }

  private pruneJobs(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_JOBS) break;
      if (job.finishedAt && job.writesStopped) {
        this.removeTemporaryPatch(job);
        this.jobs.delete(id);
      }
    }
  }
}
