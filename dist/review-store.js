import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const DEFAULT_WAIT_SECONDS = 45;
const DEFAULT_MAX_HISTORY = 500;
const TRIM_KEEP_RATIO = 0.6;
const PROJECT_CONFIG_FILENAME = ".codex-bridge.json";
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_WAIT_MS = 3_000;
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const VALID_DIFF_MODES = new Set(["structured", "adversarial", "native"]);
const VALID_EXECUTION_SANDBOXES = new Set(["workspace-write", "danger-full-access"]);
function isPlainObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
function readRawJsonObject(filePath, warnings) {
    if (!fs.existsSync(filePath))
        return null;
    try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
            warnings.push(`${filePath}: 顶层必须是 JSON 对象，已忽略`);
            return null;
        }
        return parsed;
    }
    catch (err) {
        warnings.push(`${filePath}: JSON 解析失败 (${err.message})，已忽略`);
        return null;
    }
}
function readOptString(obj, key, filePath, warnings) {
    const val = obj[key];
    if (val === undefined || val === null)
        return undefined;
    if (typeof val !== "string") {
        warnings.push(`${filePath}: 字段 "${key}" 应为字符串，已回退`);
        return undefined;
    }
    const trimmed = val.trim();
    return trimmed ? trimmed : undefined;
}
function readOptBoolean(obj, key, filePath, warnings) {
    const val = obj[key];
    if (val === undefined || val === null)
        return undefined;
    if (typeof val !== "boolean") {
        warnings.push(`${filePath}: 字段 "${key}" 应为布尔值，已回退`);
        return undefined;
    }
    return val;
}
function readOptNumber(obj, key, filePath, warnings, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const val = obj[key];
    if (val === undefined || val === null)
        return undefined;
    if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
        warnings.push(`${filePath}: 字段 "${key}" 应为 [${min}, ${max}] 内的有限数值，已回退`);
        return undefined;
    }
    return val;
}
function readOptEnum(obj, key, allowed, filePath, warnings) {
    const val = obj[key];
    if (val === undefined || val === null)
        return undefined;
    if (typeof val !== "string" || !allowed.has(val)) {
        warnings.push(`${filePath}: 字段 "${key}" 值无效 (${String(val)})，可选值: ${[...allowed].join("/")}`);
        return undefined;
    }
    return val;
}
function readOptStringArray(obj, key, filePath, warnings) {
    const val = obj[key];
    if (val === undefined || val === null)
        return undefined;
    if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
        warnings.push(`${filePath}: 字段 "${key}" 应为字符串数组，已回退`);
        return undefined;
    }
    return val.map((s) => s.trim()).filter(Boolean);
}
function normalizeCwdForCompare(p) {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function sleepSyncMs(ms) {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
}
/**
 * 零依赖跨进程文件锁（使用排他创建 wx 锁文件 + 过期死锁清理），保护多 MCP 实例并发写入/裁剪。
 */
function withFileLock(lockPath, fn) {
    const deadline = Date.now() + LOCK_MAX_WAIT_MS;
    let fd = null;
    while (Date.now() <= deadline) {
        try {
            fd = fs.openSync(lockPath, "wx");
            fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`, 0, "utf8");
            break;
        }
        catch (err) {
            const code = err.code;
            if (code !== "EEXIST")
                throw err;
            // 清理异常退出遗留的陈旧锁文件
            try {
                const stat = fs.statSync(lockPath);
                if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
                    fs.unlinkSync(lockPath);
                    continue;
                }
            }
            catch {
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
    }
    finally {
        try {
            fs.closeSync(fd);
        }
        catch {
            // 忽略
        }
        try {
            fs.unlinkSync(lockPath);
        }
        catch {
            // 忽略
        }
    }
}
/**
 * 本地配置与审核历史存储管理器。
 * 统一管理 `~/.agy-codex-bridge/config.json`、`history.jsonl` 以及项目级 `.codex-bridge.json`。
 */
export class ReviewStore {
    stateDir;
    configPath;
    historyPath;
    historyLockPath;
    constructor(options = {}) {
        const dir = options.stateDir?.trim() ||
            process.env.AGY_CODEX_STATE_DIR?.trim() ||
            path.join(os.homedir(), ".agy-codex-bridge");
        this.stateDir = path.resolve(dir);
        this.configPath = path.join(this.stateDir, "config.json");
        this.historyPath = path.join(this.stateDir, "history.jsonl");
        this.historyLockPath = path.join(this.stateDir, "history.jsonl.lock");
    }
    loadGlobalConfig(warnings = []) {
        const raw = readRawJsonObject(this.configPath, warnings);
        if (!raw)
            return {};
        return {
            executionSandbox: readOptEnum(raw, "executionSandbox", VALID_EXECUTION_SANDBOXES, this.configPath, warnings),
            executionNetworkAccess: readOptBoolean(raw, "executionNetworkAccess", this.configPath, warnings),
            apiBaseUrl: readOptString(raw, "apiBaseUrl", this.configPath, warnings),
            apiCredential: readOptString(raw, "apiCredential", this.configPath, warnings),
            defaultExecutionEffort: readOptEnum(raw, "defaultExecutionEffort", VALID_EFFORTS, this.configPath, warnings),
            defaultModel: readOptString(raw, "defaultModel", this.configPath, warnings),
            defaultPlanEffort: readOptEnum(raw, "defaultPlanEffort", VALID_EFFORTS, this.configPath, warnings),
            defaultDiffEffort: readOptEnum(raw, "defaultDiffEffort", VALID_EFFORTS, this.configPath, warnings),
            defaultDiffMode: readOptEnum(raw, "defaultDiffMode", VALID_DIFF_MODES, this.configPath, warnings),
            waitSeconds: readOptNumber(raw, "waitSeconds", this.configPath, warnings, 0, 300),
            enableHistoryLog: readOptBoolean(raw, "enableHistoryLog", this.configPath, warnings),
            maxHistoryEntries: readOptNumber(raw, "maxHistoryEntries", this.configPath, warnings, 20, 5000),
            customInstructions: readOptString(raw, "customInstructions", this.configPath, warnings),
            ignorePaths: readOptStringArray(raw, "ignorePaths", this.configPath, warnings),
            allowProjectPolicyOverrides: readOptBoolean(raw, "allowProjectPolicyOverrides", this.configPath, warnings),
        };
    }
    executionSandbox() {
        return this.loadGlobalConfig().executionSandbox ?? "workspace-write";
    }
    executionNetworkAccess() {
        return this.loadGlobalConfig().executionNetworkAccess ?? false;
    }
    loadProjectConfig(cwd, warnings = []) {
        if (!cwd)
            return { config: {}, filePath: null };
        const candidate = path.join(path.resolve(cwd), PROJECT_CONFIG_FILENAME);
        const raw = readRawJsonObject(candidate, warnings);
        if (!raw)
            return { config: {}, filePath: null };
        return {
            filePath: candidate,
            config: {
                model: readOptString(raw, "model", candidate, warnings),
                planEffort: readOptEnum(raw, "planEffort", VALID_EFFORTS, candidate, warnings),
                diffEffort: readOptEnum(raw, "diffEffort", VALID_EFFORTS, candidate, warnings),
                diffMode: readOptEnum(raw, "diffMode", VALID_DIFF_MODES, candidate, warnings),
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
    resolveEffectiveConfig(cwd) {
        const warnings = [];
        const globalCfg = this.loadGlobalConfig(warnings);
        const { config: projCfg, filePath: projectConfigPath } = this.loadProjectConfig(cwd, warnings);
        const allowOverrides = globalCfg.allowProjectPolicyOverrides === true;
        const ignoreSet = new Set(globalCfg.ignorePaths ?? []);
        if (allowOverrides && projCfg.ignorePaths) {
            for (const p of projCfg.ignorePaths)
                ignoreSet.add(p);
        }
        else if (!allowOverrides && projCfg.ignorePaths && projCfg.ignorePaths.length > 0) {
            warnings.push(`${projectConfigPath}: 未开启全局 allowProjectPolicyOverrides，已忽略仓库级 ignorePaths`);
        }
        let diffMode = globalCfg.defaultDiffMode ?? "structured";
        if (projCfg.diffMode) {
            if (allowOverrides) {
                diffMode = projCfg.diffMode;
            }
            else {
                warnings.push(`${projectConfigPath}: 未开启全局 allowProjectPolicyOverrides，已忽略仓库级 diffMode`);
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
    appendHistory(entry) {
        const cfg = this.loadGlobalConfig();
        if (cfg.enableHistoryLog === false)
            return;
        const maxEntries = Math.max(20, cfg.maxHistoryEntries ?? DEFAULT_MAX_HISTORY);
        try {
            fs.mkdirSync(this.stateDir, { recursive: true });
            withFileLock(this.historyLockPath, () => {
                fs.appendFileSync(this.historyPath, JSON.stringify(entry) + "\n", "utf8");
                this.trimHistoryLocked(maxEntries);
            });
        }
        catch {
            // 日志写盘属于辅助观测能力，失败不阻断核心审核
        }
    }
    trimHistoryLocked(maxEntries) {
        const content = fs.readFileSync(this.historyPath, "utf8");
        const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length <= maxEntries)
            return;
        const keepCount = Math.max(10, Math.floor(maxEntries * TRIM_KEEP_RATIO));
        const trimmed = lines.slice(-keepCount).join("\n") + "\n";
        const tmpPath = `${this.historyPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmpPath, trimmed, "utf8");
        fs.renameSync(tmpPath, this.historyPath);
    }
    /** 读取最近审核历史（倒序：最新在前），支持按 cwd 过滤 */
    readHistory(options = {}) {
        const limit = typeof options.limit === "number" && Number.isFinite(options.limit)
            ? Math.max(1, Math.min(100, Math.floor(options.limit)))
            : 20;
        if (!fs.existsSync(this.historyPath))
            return [];
        let lines;
        try {
            lines = fs
                .readFileSync(this.historyPath, "utf8")
                .split(/\r?\n/)
                .filter((l) => l.trim().length > 0);
        }
        catch {
            return [];
        }
        const targetCwd = options.cwd?.trim() ? normalizeCwdForCompare(options.cwd) : null;
        const entries = [];
        for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
            try {
                const parsed = JSON.parse(lines[i]);
                if (!parsed || typeof parsed !== "object")
                    continue;
                if (targetCwd && normalizeCwdForCompare(parsed.cwd || "") !== targetCwd)
                    continue;
                entries.push(parsed);
            }
            catch {
                // 忽略损坏单行
            }
        }
        return entries;
    }
    countHistory() {
        if (!fs.existsSync(this.historyPath))
            return 0;
        try {
            return fs
                .readFileSync(this.historyPath, "utf8")
                .split(/\r?\n/)
                .filter((l) => l.trim().length > 0).length;
        }
        catch {
            return 0;
        }
    }
}
