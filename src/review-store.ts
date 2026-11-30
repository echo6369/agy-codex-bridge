import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReviewVerdict } from "./review-schemas.js";

export type StoreReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type StoreDiffMode = "structured" | "adversarial" | "native";
export type ExecutionSandboxMode = "workspace-write" | "danger-full-access";

export interface GlobalReviewConfig {
  executionSandbox?: ExecutionSandboxMode;
  executionNetworkAccess?: boolean;
  defaultModel?: string;
  defaultExecutionEffort?: StoreReasoningEffort;
  apiBaseUrl?: string;
  apiCredential?: string;
  defaultPlanEffort?: StoreReasoningEffort;
  defaultDiffEffort?: StoreReasoningEffort;
  defaultDiffMode?: StoreDiffMode;
  waitSeconds?: number;
  enableHistoryLog?: boolean;
  maxHistoryEntries?: number;
  customInstructions?: string;
  /** 全局受信任的忽略路径列表 */
  ignorePaths?: string[];
  /** 是否允许仓库内的 .codex-bridge.json 生效 ignorePaths / diffMode 覆写（默认 false，防仓库配置降级审核） */
  allowProjectPolicyOverrides?: boolean;
}

export interface ProjectReviewConfig {
  model?: string;
  planEffort?: StoreReasoningEffort;
  diffEffort?: StoreReasoningEffort;
  diffMode?: StoreDiffMode;
  waitSeconds?: number;
  customInstructions?: string;
  ignorePaths?: string[];
}

export interface EffectiveReviewConfig {
  model?: string;
  planEffort?: StoreReasoningEffort;
  diffEffort?: StoreReasoningEffort;
  diffMode: StoreDiffMode;
  waitSeconds: number;
  enableHistoryLog: boolean;
  maxHistoryEntries: number;
  /** 仅来自用户受信任全局配置的指令，可放入高优先级 developerInstructions */
  trustedCustomInstructions?: string;
  /** 来自仓库内 .codex-bridge.json 的低信任补充上下文，不得覆盖核心审核规则 */
  projectReferenceNotes?: string;
  ignorePaths: string[];
  projectConfigPath: string | null;
  warnings: string[];
}

export interface ReviewHistoryEntry {
  timestamp: string;
  jobId: string;
  kind: "plan" | "diff" | "followup" | "execution";
  mode: string;
  cwd: string;
  threadId: string;
  model: string | null;
  status: string;
  verdict: ReviewVerdict | null;
  findingsCount: number;
  p0Count: number;
  p1Count: number;
  p2Count: number;
  durationMs: number;
  summary: string;
  error: string | null;
}

export interface ReviewStoreOptions {
  /** 自定义本地状态目录（默认 ~/.agy-codex-bridge，可通过 AGY_CODEX_STATE_DIR 覆写） */
  stateDir?: string;
}

const DEFAULT_WAIT_SECONDS = 45;
const DEFAULT_MAX_HISTORY = 500;
const TRIM_KEEP_RATIO = 0.6;
const PROJECT_CONFIG_FILENAME = ".codex-bridge.json";
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_WAIT_MS = 3_000;

const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max", "ultra"]);
const VALID_DIFF_MODES = new Set<string>(["structured", "adversarial", "native"]);
const VALID_EXECUTION_SANDBOXES = new Set<string>(["workspace-write", "danger-full-access"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readRawJsonObject(
  filePath: string,
  warnings: string[]
): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      warnings.push(`${filePath}: 顶层必须是 JSON 对象，已忽略`);
      return null;
    }
    return parsed;
  } catch (err) {
    warnings.push(`${filePath}: JSON 解析失败 (${(err as Error).message})，已忽略`);
    return null;
  }
}

function readOptString(
  obj: Record<string, unknown>,
  key: string,
  filePath: string,
  warnings: string[]
): string | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    warnings.push(`${filePath}: 字段 "${key}" 应为字符串，已回退`);
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

function readOptBoolean(
  obj: Record<string, unknown>,
  key: string,
  filePath: string,
  warnings: string[]
): boolean | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "boolean") {
    warnings.push(`${filePath}: 字段 "${key}" 应为布尔值，已回退`);
    return undefined;
  }
  return val;
}

function readOptNumber(
  obj: Record<string, unknown>,
  key: string,
  filePath: string,
  warnings: string[],
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    warnings.push(`${filePath}: 字段 "${key}" 应为 [${min}, ${max}] 内的有限数值，已回退`);
    return undefined;
  }
  return val;
}

function readOptEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: Set<string>,
  filePath: string,
  warnings: string[]
): T | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string" || !allowed.has(val)) {
    warnings.push(
      `${filePath}: 字段 "${key}" 值无效 (${String(val)})，可选值: ${[...allowed].join("/")}`
    );
    return undefined;
  }
  return val as T;
}

function readOptStringArray(
  obj: Record<string, unknown>,
  key: string,
  filePath: string,
  warnings: string[]
): string[] | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
    warnings.push(`${filePath}: 字段 "${key}" 应为字符串数组，已回退`);
    return undefined;
  }
  return val.map((s) => s.trim()).filter(Boolean);
}

function normalizeCwdForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sleepSyncMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * 零依赖跨进程文件锁（使用排他创建 wx 锁文件 + 过期死锁清理），保护多 MCP 实例并发写入/裁剪。
 */
function withFileLock<T>(lockPath: string, fn: () => T): T {
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let fd: number | null = null;

  while (Date.now() <= deadline) {
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`, 0, "utf8");
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      // 清理异常退出遗留的陈旧锁文件
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // 锁文件已被其他进程释放，立即重试
        continue;
      }
      sleepSyncMs(20);
    }
  }

  if (fd === null) {
    throw new Error(`获取历史日志跨进程锁超时: ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 忽略
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略
    }
  }
}

/**
 * 本地配置与审核历史存储管理器。
 * 统一管理 `~/.agy-codex-bridge/config.json`、`history.jsonl` 以及项目级 `.codex-bridge.json`。
 */
export class ReviewStore {
  public readonly stateDir: string;
  public readonly configPath: string;
  public readonly historyPath: string;
  private readonly historyLockPath: string;

  constructor(options: ReviewStoreOptions = {}) {
    const dir =
      options.stateDir?.trim() ||
      process.env.AGY_CODEX_STATE_DIR?.trim() ||
      path.join(os.homedir(), ".agy-codex-bridge");
    this.stateDir = path.resolve(dir);
    this.configPath = path.join(this.stateDir, "config.json");
    this.historyPath = path.join(this.stateDir, "history.jsonl");
    this.historyLockPath = path.join(this.stateDir, "history.jsonl.lock");
  }

  public loadGlobalConfig(warnings: string[] = []): GlobalReviewConfig {
    const raw = readRawJsonObject(this.configPath, warnings);
    if (!raw) return {};

    return {
      executionSandbox: readOptEnum<ExecutionSandboxMode>(
        raw,
        "executionSandbox",
        VALID_EXECUTION_SANDBOXES,
        this.configPath,
        warnings
      ),
      executionNetworkAccess: readOptBoolean(raw, "executionNetworkAccess", this.configPath, warnings),
      apiBaseUrl: readOptString(raw, "apiBaseUrl", this.configPath, warnings),
      apiCredential: readOptString(raw, "apiCredential", this.configPath, warnings),
      defaultExecutionEffort: readOptEnum<StoreReasoningEffort>(raw, "defaultExecutionEffort", VALID_EFFORTS, this.configPath, warnings),
      defaultModel: readOptString(raw, "defaultModel", this.configPath, warnings),
      defaultPlanEffort: readOptEnum<StoreReasoningEffort>(
        raw,
        "defaultPlanEffort",
        VALID_EFFORTS,
        this.configPath,
        warnings
      ),
      defaultDiffEffort: readOptEnum<StoreReasoningEffort>(
        raw,
        "defaultDiffEffort",
        VALID_EFFORTS,
        this.configPath,
        warnings
      ),
      defaultDiffMode: readOptEnum<StoreDiffMode>(
        raw,
        "defaultDiffMode",
        VALID_DIFF_MODES,
        this.configPath,
        warnings
      ),
      waitSeconds: readOptNumber(raw, "waitSeconds", this.configPath, warnings, 0, 300),
      enableHistoryLog: readOptBoolean(raw, "enableHistoryLog", this.configPath, warnings),
      maxHistoryEntries: readOptNumber(raw, "maxHistoryEntries", this.configPath, warnings, 20, 5000),
      customInstructions: readOptString(raw, "customInstructions", this.configPath, warnings),
      ignorePaths: readOptStringArray(raw, "ignorePaths", this.configPath, warnings),
      allowProjectPolicyOverrides: readOptBoolean(
        raw,
        "allowProjectPolicyOverrides",
        this.configPath,
        warnings
      ),
    };
  }

  public executionSandbox(): ExecutionSandboxMode {
    return this.loadGlobalConfig().executionSandbox ?? "workspace-write";
  }

  public executionNetworkAccess(): boolean {
    return this.loadGlobalConfig().executionNetworkAccess ?? false;
  }

  public loadProjectConfig(
    cwd?: string,
    warnings: string[] = []
  ): { config: ProjectReviewConfig; filePath: string | null } {
    if (!cwd) return { config: {}, filePath: null };
    const candidate = path.join(path.resolve(cwd), PROJECT_CONFIG_FILENAME);
    const raw = readRawJsonObject(candidate, warnings);
    if (!raw) return { config: {}, filePath: null };

    return {
      filePath: candidate,
      config: {
        model: readOptString(raw, "model", candidate, warnings),
        planEffort: readOptEnum<StoreReasoningEffort>(
          raw,
          "planEffort",
          VALID_EFFORTS,
          candidate,
          warnings
        ),
        diffEffort: readOptEnum<StoreReasoningEffort>(
          raw,
          "diffEffort",
          VALID_EFFORTS,
          candidate,
          warnings
        ),
        diffMode: readOptEnum<StoreDiffMode>(
          raw,
          "diffMode",
          VALID_DIFF_MODES,
          candidate,
          warnings
        ),
        waitSeconds: readOptNumber(raw, "waitSeconds", candidate, warnings, 0, 300),
        customInstructions: readOptString(raw, "customInstructions", candidate, warnings),
        ignorePaths: readOptStringArray(raw, "ignorePaths", candidate, warnings),
      },
    };
  }

  /**
   * 合并全局受信任配置与项目级 `.codex-bridge.json`：
   * - 逐字段强校验，非法类型回退并输出 warnings，绝不抛出异常阻断审核；
   * - 信任隔离：项目级 customInstructions 仅放入低信任 projectReferenceNotes，不拼入 developerInstructions；
   * - 项目级 ignorePaths 与 diffMode 仅在全局 allowProjectPolicyOverrides === true 时生效，防止仓库改动自我降级审核。
   */
  public resolveEffectiveConfig(cwd?: string): EffectiveReviewConfig {
    const warnings: string[] = [];
    const globalCfg = this.loadGlobalConfig(warnings);
    const { config: projCfg, filePath: projectConfigPath } = this.loadProjectConfig(cwd, warnings);
    const allowOverrides = globalCfg.allowProjectPolicyOverrides === true;

    const ignoreSet = new Set<string>(globalCfg.ignorePaths ?? []);
    if (allowOverrides && projCfg.ignorePaths) {
      for (const p of projCfg.ignorePaths) ignoreSet.add(p);
    } else if (!allowOverrides && projCfg.ignorePaths && projCfg.ignorePaths.length > 0) {
      warnings.push(
        `${projectConfigPath}: 未开启全局 allowProjectPolicyOverrides，已忽略仓库级 ignorePaths`
      );
    }

    let diffMode: StoreDiffMode = globalCfg.defaultDiffMode ?? "structured";
    if (projCfg.diffMode) {
      if (allowOverrides) {
        diffMode = projCfg.diffMode;
      } else {
        warnings.push(
          `${projectConfigPath}: 未开启全局 allowProjectPolicyOverrides，已忽略仓库级 diffMode`
        );
      }
    }

    return {
      model: projCfg.model ?? globalCfg.defaultModel,
      planEffort: projCfg.planEffort ?? globalCfg.defaultPlanEffort,
      diffEffort: projCfg.diffEffort ?? globalCfg.defaultDiffEffort,
      diffMode,
      waitSeconds: projCfg.waitSeconds ?? globalCfg.waitSeconds ?? DEFAULT_WAIT_SECONDS,
      enableHistoryLog: globalCfg.enableHistoryLog ?? true,
      maxHistoryEntries: Math.max(20, globalCfg.maxHistoryEntries ?? DEFAULT_MAX_HISTORY),
      trustedCustomInstructions: globalCfg.customInstructions,
      projectReferenceNotes: projCfg.customInstructions,
      ignorePaths: [...ignoreSet],
      projectConfigPath,
      warnings,
    };
  }

  /**
   * 在跨进程文件锁保护下追加审核日志，超限时于同一临界区内完成原子裁剪，防止多 MCP 进程并发丢记录。
   */
  public appendHistory(entry: ReviewHistoryEntry): void {
    const cfg = this.loadGlobalConfig();
    if (cfg.enableHistoryLog === false) return;
    const maxEntries = Math.max(20, cfg.maxHistoryEntries ?? DEFAULT_MAX_HISTORY);

    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      withFileLock(this.historyLockPath, () => {
        fs.appendFileSync(this.historyPath, JSON.stringify(entry) + "\n", "utf8");
        this.trimHistoryLocked(maxEntries);
      });
    } catch {
      // 日志写盘属于辅助观测能力，失败不阻断核心审核
    }
  }

  private trimHistoryLocked(maxEntries: number): void {
    const content = fs.readFileSync(this.historyPath, "utf8");
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length <= maxEntries) return;
    const keepCount = Math.max(10, Math.floor(maxEntries * TRIM_KEEP_RATIO));
    const trimmed = lines.slice(-keepCount).join("\n") + "\n";
    const tmpPath = `${this.historyPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, trimmed, "utf8");
    fs.renameSync(tmpPath, this.historyPath);
  }

  /** 读取最近审核历史（倒序：最新在前），支持按 cwd 过滤 */
  public readHistory(options: { limit?: number; cwd?: string } = {}): ReviewHistoryEntry[] {
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(100, Math.floor(options.limit)))
        : 20;

    if (!fs.existsSync(this.historyPath)) return [];
    let lines: string[];
    try {
      lines = fs
        .readFileSync(this.historyPath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
    } catch {
      return [];
    }

    const targetCwd = options.cwd?.trim() ? normalizeCwdForCompare(options.cwd) : null;
    const entries: ReviewHistoryEntry[] = [];

    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      try {
        const parsed = JSON.parse(lines[i]) as ReviewHistoryEntry;
        if (!parsed || typeof parsed !== "object") continue;
        if (targetCwd && normalizeCwdForCompare(parsed.cwd || "") !== targetCwd) continue;
        entries.push(parsed);
      } catch {
        // 忽略损坏单行
      }
    }

    return entries;
  }

  public countHistory(): number {
    if (!fs.existsSync(this.historyPath)) return 0;
    try {
      return fs
        .readFileSync(this.historyPath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0).length;
    } catch {
      return 0;
    }
  }
}
