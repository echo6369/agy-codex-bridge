import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { locateCodexBinary, type LocateCodexResult } from "./codex-locator.js";
import { ExecutionProcess } from "./execution-process.js";

export interface JsonRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcServerRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface InitializeInfo {
  userAgent?: string;
  codexHome?: string;
  platformFamily?: string;
  platformOs?: string;
  [key: string]: unknown;
}

export interface AppServerClientOptions {
  /** 显式指定可执行文件（覆盖自动探测） */
  codexBin?: string;
  /** 覆盖启动参数，默认 ["app-server", "--stdio"]；单测可传入 Mock 脚本路径 */
  spawnArgs?: string[];
  /** 客户端名称，用于 initialize 握手 */
  clientName?: string;
  clientVersion?: string;
  /** 空闲自动休眠毫秒数（默认 10 分钟；0 表示不自动休眠） */
  idleTimeoutMs?: number;
  /** 默认单次 RPC 超时毫秒数 */
  defaultRpcTimeoutMs?: number;
  /** 自定义日志回调（默认输出到 stderr） */
  logger?: (msg: string) => void;
  /** 执行客户端必须确认受管进程组退出，才可交还工作区。 */
  manageExecutionProcesses?: boolean;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type NotificationListener = (notif: JsonRpcNotification) => void;
type ExitListener = (reason: string) => void;

const MAX_STDERR_CHARS = 4096;

/**
 * 有状态 `codex app-server --stdio` JSON-RPC 2.0 客户端。
 * 懒启动、并发握手复用、拒绝服务端提升权限请求、空闲休眠与进程清理。
 */
export class AppServerClient {
  private readonly options: Required<
    Pick<
      AppServerClientOptions,
      "clientName" | "clientVersion" | "idleTimeoutMs" | "defaultRpcTimeoutMs"
    >
  > &
    Pick<AppServerClientOptions, "codexBin" | "spawnArgs" | "logger" | "manageExecutionProcesses">;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private executionProcess: ExecutionProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private located: LocateCodexResult | null = null;
  private initInfo: InitializeInfo | null = null;
  private lastHandshakeMs: number | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<NotificationListener>();
  private readonly exitListeners = new Set<ExitListener>();
  private stderrTail = "";
  private idleTimer: NodeJS.Timeout | null = null;
  private activeExternalOps = 0;
  private declinedServerRequests = 0;
  private closing = false;
  private generation = 0;
  private closePromise: Promise<void> | null = null;

  constructor(options: AppServerClientOptions = {}) {
    this.options = {
      codexBin: options.codexBin,
      spawnArgs: options.spawnArgs,
      logger: options.logger,
      manageExecutionProcesses: options.manageExecutionProcesses,
      clientName: options.clientName ?? "agy-codex-bridge",
      clientVersion: options.clientVersion ?? "0.1.0",
      idleTimeoutMs: options.idleTimeoutMs ?? 10 * 60 * 1000,
      defaultRpcTimeoutMs: options.defaultRpcTimeoutMs ?? 60 * 1000,
    };
  }

  private log(message: string): void {
    if (this.options.logger) {
      this.options.logger(message);
    } else {
      process.stderr.write(`[agy-codex-bridge] ${message}\n`);
    }
  }

  public getDiagnostics() {
    return {
      running: Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null),
      pid: this.proc?.pid ?? null,
      located: this.located,
      initInfo: this.initInfo,
      lastHandshakeMs: this.lastHandshakeMs,
      declinedServerRequests: this.declinedServerRequests,
      stderrTail: this.stderrTail,
    };
  }

  public get connectionId(): number | null {
    return this.proc && this.initInfo && !this.closing ? this.generation : null;
  }

  /** 标记外部有长耗时任务正在依赖此连接，阻止空闲休眠定时器提前关闭进程 */
  public acquireActiveOp(): () => void {
    this.activeExternalOps++;
    this.clearIdleTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeExternalOps = Math.max(0, this.activeExternalOps - 1);
      this.scheduleIdleTimer();
    };
  }

  public onNotification(listener: NotificationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 订阅底层 app-server 进程退出事件，供上层任务表及时终止悬空任务 */
  public onExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  /** 确保底层 app-server 已启动并完成 initialize 握手 */
  public async ensureReady(): Promise<void> {
    if (this.closePromise) await this.closePromise;
    if (this.proc && this.proc.exitCode === null && !this.proc.killed && this.initInfo) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    if (this.executionProcess) await this.close();
    this.closing = false;
    this.stderrTail = "";
    this.initInfo = null;

    // 显式指定自定义启动参数（如单测 Mock）或显式指定 CODEX_BIN 时不做自动回退
    if (this.options.codexBin && this.options.spawnArgs) {
      const explicitLocated: LocateCodexResult = {
        selected: {
          path: this.options.codexBin,
          source: "explicit",
          version: null,
          isNativeExe: true,
        },
        candidates: [],
      };
      this.located = explicitLocated;
      try {
        await this.spawnAndHandshake(this.options.codexBin, this.options.spawnArgs);
      } catch (error) {
        await this.close();
        throw error;
      }
      return;
    }

    const located = locateCodexBinary({ explicitBin: this.options.codexBin });
    const args = this.options.spawnArgs ?? ["app-server", "--stdio"];
    const isExplicit =
      located.selected.source === "explicit" || located.selected.source === "env";
    const candidatesToTry = isExplicit ? [located.selected] : located.candidates;

    const failures: string[] = [];
    for (const candidate of candidatesToTry) {
      try {
        this.located = { selected: candidate, candidates: located.candidates };
        await this.spawnAndHandshake(candidate.path, args, candidate.source === "bridge-npm-runtime");
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${candidate.path} (${candidate.version ?? "unknown"}): ${msg}`);
        this.log(`候选 Codex 握手失败，尝试清理并回退: ${candidate.path} -> ${msg}`);
        await this.close();
        if (isExplicit) {
          throw err;
        }
      }
    }

    throw new Error(`所有候选 Codex 均启动或握手失败:\n- ${failures.join("\n- ")}`);
  }

  private async spawnAndHandshake(binPath: string, args: string[], standalone = false): Promise<void> {
    this.closing = false;
    this.stderrTail = "";
    this.initInfo = null;

    const env = { ...process.env };
    if (standalone) {
      // This is an independently installed CLI, not a child acting on behalf of a packaged desktop task.
      if (env.CODEX_WINDOWS_REGISTERED_CORE || env.CODEX_APP_RUNTIME_CLI_PATH) {
        delete env.CODEX_SHELL;
        delete env.CODEX_MCP_NODE_PATH;
      }
      for (const key of [
        "CODEX_APP_RUNTIME_CLI_PATH", "CODEX_APP_TOOLS_PIPE_PATH",
        "CODEX_WINDOWS_REGISTERED_CORE", "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY",
        "CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY", "CODEX_SESSION_ID",
        "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_PERMISSION_PROFILE",
      ]) delete env[key];
    }
    const isWindowsCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(binPath);
    if (this.options.manageExecutionProcesses) this.executionProcess = ExecutionProcess.spawn(binPath, args, env);
    const proc = this.executionProcess?.child ?? (isWindowsCmd
      ? spawn("cmd.exe", ["/d", "/s", "/c", binPath, ...args], {
          stdio: ["pipe", "pipe", "pipe"],
          env,
          windowsHide: true,
        })
      : spawn(binPath, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env,
          windowsHide: true,
        }));

    this.proc = proc;
    this.generation++;
    const t0 = Date.now();

    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });

    proc.on("error", (err) => {
      this.handleProcessExit(proc, `进程启动失败: ${err.message}`);
    });
    proc.stdin.on("error", (err) => {
      if (this.proc === proc && !this.closing) {
        this.log(`codex app-server stdin 错误: ${err.message}`);
      }
    });

    proc.on("exit", (code, signal) => {
      const reason = this.closing
        ? "客户端主动关闭"
        : `codex app-server 意外退出 (code=${code}, signal=${signal})${
            this.stderrTail ? ` | stderr: ${this.stderrTail.trim().slice(-300)}` : ""
          }`;
      this.handleProcessExit(proc, reason);
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      if (this.proc === proc) this.handleStdoutLine(line);
    });

    // 执行 JSON-RPC 握手
    const initResult = (await this.sendRequestRaw(
      "initialize",
      {
        clientInfo: {
          name: this.options.clientName,
          version: this.options.clientVersion,
        },
      },
      15_000
    )) as InitializeInfo;

    this.sendRaw({ jsonrpc: "2.0", method: "initialized", params: {} });
    this.initInfo = initResult ?? {};
    this.lastHandshakeMs = Date.now() - t0;
    this.scheduleIdleTimer();
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.log(`忽略非 JSON stdout 行: ${trimmed.slice(0, 160)}`);
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      // JSON-RPC Response
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errText =
          typeof msg.error === "object" ? JSON.stringify(msg.error) : String(msg.error);
        entry.reject(new Error(`RPC ${entry.method} 返回错误: ${errText}`));
      } else {
        entry.resolve(msg.result);
      }
      this.scheduleIdleTimer();
      return;
    }

    if (hasId && hasMethod) {
      // The bridge accepts operations allowed by the selected sandbox and denies escalation.
      this.declinedServerRequests++;
      const req = msg as unknown as JsonRpcServerRequest;
      this.log(`拒绝需要客户端审批的服务端请求: ${req.method} (id=${req.id})`);
      this.sendRaw({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32000,
          message: `agy-codex-bridge 已拒绝需要客户端审批的请求: ${req.method}`,
        },
      });
      return;
    }

    if (hasMethod) {
      // ServerNotification
      const notif: JsonRpcNotification = {
        method: msg.method as string,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
      };
      for (const listener of [...this.listeners]) {
        try {
          listener(notif);
        } catch (err) {
          this.log(`通知监听器异常 (${notif.method}): ${(err as Error).message}`);
        }
      }
    }
  }

  private handleProcessExit(exitedProc: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.proc !== exitedProc) return;
    this.proc = null;
    this.initInfo = null;
    this.clearIdleTimer();

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(reason));
    }

    for (const listener of [...this.exitListeners]) {
      try {
        listener(reason);
      } catch (err) {
        this.log(`退出监听器异常: ${(err as Error).message}`);
      }
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      throw new Error("codex app-server 标准输入流不可写");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n", "utf8");
  }

  private sendRequestRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC 请求超时 (${timeoutMs}ms): ${method}`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  /** 发送 JSON-RPC 请求（自动确保进程已握手就绪） */
  public async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.options.defaultRpcTimeoutMs
  ): Promise<T> {
    await this.ensureReady();
    const connectionId = this.connectionId;
    if (connectionId === null) throw new Error("Codex 连接已经关闭。");
    return this.requestCurrent<T>(connectionId, method, params, timeoutMs);
  }

  /** Thread and turn IDs are valid only on the app-server instance that issued them. */
  public async requestCurrent<T = unknown>(
    connectionId: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.options.defaultRpcTimeoutMs
  ): Promise<T> {
    if (this.connectionId !== connectionId) throw new Error("原 Codex 连接已断开或重启。");
    this.clearIdleTimer();
    try {
      return (await this.sendRequestRaw(method, params, timeoutMs)) as T;
    } finally {
      this.scheduleIdleTimer();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.options.idleTimeoutMs <= 0) return;
    if (!this.proc || this.pending.size > 0 || this.activeExternalOps > 0) return;

    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0 && this.activeExternalOps === 0) {
        void this.close().catch((err) => this.log((err as Error).message));
      }
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref();
  }

  /** 优雅关闭子进程，并在 Windows 下兜底清理整棵进程树 */
  public close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.closeProcess().finally(() => { this.closePromise = null; });
    return this.closePromise;
  }

  private async closeProcess(): Promise<void> {
    this.clearIdleTimer();
    if (this.executionProcess) {
      this.closing = true;
      await this.executionProcess.close();
      this.executionProcess = null;
      return;
    }
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    this.closing = true;
    const pid = proc.pid;

    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(forceTimer);
        clearTimeout(confirmTimer);
        resolve();
      };

      const forceTimer = setTimeout(() => {
        if (pid) {
          killProcessTree(pid);
        } else {
          try {
            proc.kill("SIGKILL");
          } catch {
            // 忽略
          }
        }
      }, 3000);
      forceTimer.unref();
      const confirmTimer = setTimeout(() => {
        proc.off("exit", finish);
        reject(new Error("未能确认 Codex app-server 进程已退出。"));
      }, 7000);
      confirmTimer.unref();
      proc.once("exit", finish);

      try {
        if (!proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {
        // 忽略关闭异常
      }
    });
  }

  public stopExecutionOnHostExit(): void {
    this.executionProcess?.stopOnHostExit();
  }
}

/**
 * 同步强杀进程树，用于 Windows 兜底清理或宿主进程退出钩子。
 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      // 忽略
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 忽略
    }
  }
}
