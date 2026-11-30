import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type CodexBinarySource =
  | "explicit"
  | "env"
  | "path"
  | "windows-msix"
  | "codex-sandbox-bin"
  | "npm-global"
  | "bridge-npm-runtime"
  | "common-unix";

export interface CodexCandidate {
  path: string;
  source: CodexBinarySource;
  version: string | null;
  isNativeExe: boolean;
}

export interface LocateCodexOptions {
  explicitBin?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** 仅用于测试：跳过真实 --version 探针，直接返回解析结果 */
  probeVersion?: (binPath: string) => string | null;
}

export interface LocateCodexResult {
  selected: CodexCandidate;
  candidates: CodexCandidate[];
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
}

/**
 * 解析类似 "codex-cli 0.171.0-alpha.13.2" 的版本字符串。
 */
export function parseCodexVersion(raw: string | null | undefined): ParsedVersion | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

/**
 * 比较两个 Codex 版本字符串：返回值 > 0 表示 a 更新，< 0 表示 b 更新，0 表示相同。
 */
export function compareCodexVersions(a: string | null, b: string | null): number {
  const va = parseCodexVersion(a);
  const vb = parseCodexVersion(b);
  if (!va && !vb) return 0;
  if (va && !vb) return 1;
  if (!va && vb) return -1;
  if (va!.major !== vb!.major) return va!.major - vb!.major;
  if (va!.minor !== vb!.minor) return va!.minor - vb!.minor;
  if (va!.patch !== vb!.patch) return va!.patch - vb!.patch;

  // 正式版 > 预发布版
  const pa = va!.prerelease;
  const pb = vb!.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;

  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function defaultProbeVersion(binPath: string): string | null {
  try {
    const isCmd = /\.(cmd|bat)$/i.test(binPath);
    const out = isCmd
      ? execFileSync("cmd.exe", ["/d", "/s", "/c", `"${binPath}" --version`], {
          encoding: "utf8",
          timeout: 4000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : execFileSync(binPath, ["--version"], {
          encoding: "utf8",
          timeout: 4000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
    const line = out.trim().split(/\r?\n/)[0]?.trim() || "";
    return line || null;
  } catch {
    return null;
  }
}

function isFileSafe(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function discoverWindowsMsixCodex(): string[] {
  const results: string[] = [];
  const winApps = "C:\\Program Files\\WindowsApps";
  try {
    const entries = fs.readdirSync(winApps, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && /^OpenAI\.Codex_/i.test(ent.name)) {
        const candidate = path.join(winApps, ent.name, "app", "resources", "codex.exe");
        if (isFileSafe(candidate)) results.push(candidate);
      }
    }
  } catch {
    // 某些 Windows 策略限制直接列举 WindowsApps 目录，回退到 PowerShell Get-AppxPackage 查询
    try {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue).InstallLocation",
        ],
        {
          encoding: "utf8",
          timeout: 4000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      for (const dir of out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)) {
        const candidate = path.join(dir, "app", "resources", "codex.exe");
        if (isFileSafe(candidate)) results.push(candidate);
      }
    } catch {
      // 忽略探测异常
    }
  }
  return results;
}

function discoverFromPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const pathVal = env.PATH || env.Path || "";
  if (!pathVal) return [];
  const sep = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  const found: string[] = [];
  for (const dir of pathVal.split(sep).filter(Boolean)) {
    const cleanDir = dir.replace(/^"|"$/g, "");
    for (const name of names) {
      const full = path.join(cleanDir, name);
      if (isFileSafe(full)) found.push(full);
    }
  }
  return found;
}

/**
 * 自动探测本机可用的 Codex CLI 可执行文件。
 * 优先级：显式指定 / CODEX_BIN > 插件独立运行时 > 按版本选择其他候选。
 */
export function locateCodexBinary(options: LocateCodexOptions = {}): LocateCodexResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const probe = options.probeVersion ?? defaultProbeVersion;

  // 1. 显式配置优先（直接返回，不与其他路径竞争）
  const explicit = options.explicitBin?.trim() || env.CODEX_BIN?.trim();
  if (explicit) {
    const source: CodexBinarySource = options.explicitBin?.trim() ? "explicit" : "env";
    if (!isFileSafe(explicit)) {
      throw new Error(`指定的 Codex 可执行文件不存在: ${explicit}`);
    }
    const candidate: CodexCandidate = {
      path: explicit,
      source,
      version: probe(explicit),
      isNativeExe: platform !== "win32" || /\.exe$/i.test(explicit),
    };
    return { selected: candidate, candidates: [candidate] };
  }

  // 2. 收集全部候选路径并去重
  const seen = new Set<string>();
  const rawCandidates: Array<{ path: string; source: CodexBinarySource }> = [];
  const pushUnique = (p: string, source: CodexBinarySource) => {
    const key = platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p);
    if (!seen.has(key) && isFileSafe(p)) {
      seen.add(key);
      rawCandidates.push({ path: path.normalize(p), source });
    }
  };

  const home = env.USERPROFILE || env.HOME || os.homedir();
  if (platform === "win32") {
    const binary = process.arch === "arm64"
      ? ["codex-win32-arm64", "aarch64-pc-windows-msvc"]
      : ["codex-win32-x64", "x86_64-pc-windows-msvc"];
    const runtime = path.join(home, ".agy-codex-bridge", "runtime", "node_modules", "@openai");
    pushUnique(path.join(runtime, binary[0], "vendor", binary[1], "bin", "codex.exe"), "bridge-npm-runtime");
  }
  for (const p of discoverFromPath(env, platform)) {
    pushUnique(p, "path");
  }
  if (platform === "win32") {
    for (const p of discoverWindowsMsixCodex()) {
      pushUnique(p, "windows-msix");
    }
    if (home) {
      pushUnique(path.join(home, ".codex", ".sandbox-bin", "codex.exe"), "codex-sandbox-bin");
    }
    if (env.APPDATA) {
      pushUnique(path.join(env.APPDATA, "npm", "codex.cmd"), "npm-global");
    }
  } else {
    for (const p of [
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      path.join(home, ".npm-global", "bin", "codex"),
      path.join(home, ".local", "bin", "codex"),
    ]) {
      pushUnique(p, "common-unix");
    }
  }

  if (rawCandidates.length === 0) {
    throw new Error(
      "未在本机找到可用的 codex 可执行文件。请安装 Codex Desktop / @openai/codex，或通过环境变量 CODEX_BIN 指定路径。"
    );
  }

  // 3. 探测版本并按「高版本优先 > 原生 .exe 优先」排序
  const candidates: CodexCandidate[] = rawCandidates.map((item) => ({
    path: item.path,
    source: item.source,
    version: probe(item.path),
    isNativeExe: platform !== "win32" || /\.exe$/i.test(item.path),
  }));

  const sorted = [...candidates].sort((a, b) => {
    const runtimePriority = Number(b.source === "bridge-npm-runtime") - Number(a.source === "bridge-npm-runtime");
    if (runtimePriority) return runtimePriority;
    const verCmp = compareCodexVersions(b.version, a.version);
    if (verCmp !== 0) return verCmp;
    if (a.isNativeExe !== b.isNativeExe) return a.isNativeExe ? -1 : 1;
    return 0;
  });

  return {
    selected: sorted[0],
    candidates: sorted,
  };
}
