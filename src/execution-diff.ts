import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 45_000;
const SNAPSHOT_ADD_TIMEOUT_MS = 120_000;
const SCRATCH_CLEANUP = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 };
const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
const INLINE_PATCH_BYTES = 16 * 1024;
const DIFF_ARGS = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];

interface Snapshot {
  head: string | null;
  headRef: string | null;
  tree: string;
  index: string;
  ignored: Set<string>;
}

export interface ExecutionChanges {
  baselineHead: string | null;
  finalHead: string | null;
  baselineHeadRef: string | null;
  finalHeadRef: string | null;
  files: Array<{ status: string; path: string }>;
  fileCount: number;
  patch: string | null;
  patchPath: string | null;
  warnings: string[];
}

async function git(cwd: string, args: string[], env = process.env, timeout = GIT_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
  const result = await exec(
    "git", gitArgs(cwd, args),
    { env, timeout, signal, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true },
  );
  return result.stdout;
}

function gitArgs(cwd: string, args: string[]): string[] {
  return ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args];
}

async function streamGit<T>(
  cwd: string, args: string[], env: NodeJS.ProcessEnv,
  consume: (stdout: Readable) => Promise<T>, input?: Buffer,
): Promise<T> {
  const child = spawn("git", gitArgs(cwd, args), {
    env, timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Git 命令失败 (${code ?? signal}) ${stderr.trim()}`));
    });
  });
  try {
    const [result] = await Promise.all([
      consume(child.stdout!), exited, input ? pipeline(Readable.from([input]), child.stdin!) : undefined,
    ]);
    return result;
  } catch (error) {
    child.kill();
    await exited.catch(() => {});
    throw error;
  }
}

async function* nulFields(stdout: Readable): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of stdout as AsyncIterable<Buffer>) {
    const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
      yield bytes.subarray(start, end);
      start = end + 1;
    }
    pending = bytes.subarray(start);
  }
  if (pending.length) throw new Error("Git 返回了不完整的路径清单。");
}

function hashIndexEntries(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return streamGit(cwd, ["ls-files", "--stage", "-z"], env, async (stdout) => {
    const hash = createHash("sha256");
    for await (const chunk of stdout) hash.update(chunk);
    return hash.digest("hex");
  });
}

function ignoredPaths(cwd: string, env: NodeJS.ProcessEnv): Promise<Set<string>> {
  return streamGit(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], env, async (stdout) => {
    const paths = new Set<string>();
    // latin1 keeps Git's raw path bytes intact, including non-UTF-8 path names on Unix.
    for await (const entry of nulFields(stdout)) paths.add(entry.toString("latin1").replace(/\/$/, ""));
    return paths;
  });
}

export async function resolveExecutionWorkspace(input: string, research = false): Promise<{ cwd: string; gitDir: string | null }> {
  if (!path.isAbsolute(input)) throw new Error("cwd 必须是工作区绝对路径。");
  const requested = await fs.realpath(input);
  if (!(await fs.stat(requested)).isDirectory()) throw new Error("cwd 必须指向目录。");
  let root: string;
  try {
    root = (await git(requested, ["rev-parse", "--show-toplevel"], { ...process.env, LC_ALL: "C" })).trim();
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (research && failure.code === 128 && /^fatal: not a git repository\b/.test(failure.stderr ?? "")) {
      return { cwd: requested, gitDir: null };
    }
    throw new Error("无法打开目标 Git 工作区。", { cause: error });
  }
  const cwd = await fs.realpath(root);
  if (cwd !== requested) {
    throw new Error("请确认并传入 Git 工作区根目录：" + cwd);
  }
  return { cwd, gitDir: await fs.realpath((await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim()) };
}

export async function acquireExecutionLock(gitDir: string): Promise<() => Promise<void>> {
  const lockPath = path.join(gitDir, "agy-codex-bridge.execution.lock");
  let lock;
  try {
    lock = await fs.open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("此工作区已有执行锁。请查询正在运行的任务。若上次异常退出，请确认执行进程已停止后移除锁文件：" + lockPath);
    }
    throw error;
  }
  try {
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, gitDir }));
    } finally {
      await lock.close();
    }
  } catch (error) {
    await fs.unlink(lockPath).catch(() => {});
    throw error;
  }
  return () => fs.unlink(lockPath);
}

/** Two canonical Git snapshots using scratch indexes and a scratch object database. */
export class ExecutionDiff {
  private constructor(
    private readonly cwd: string,
    private readonly scratch: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly baseline: Snapshot,
  ) {}

  public static async start(cwd: string, signal?: AbortSignal): Promise<ExecutionDiff> {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "agy-codex-diff-"));
    try {
      const objects = path.join(scratch, "objects");
      await fs.mkdir(objects);
      const repositoryObjects = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trim();
      const env = {
        ...process.env,
        GIT_INDEX_FILE: path.join(scratch, "index"),
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(repositoryObjects),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ATTR_NOSYSTEM: "1",
      };
      const baseline = await ExecutionDiff.snapshot(cwd, scratch, env, signal);
      return new ExecutionDiff(cwd, scratch, env, baseline);
    } catch (error) {
      try {
        await fs.rm(scratch, SCRATCH_CLEANUP);
      } catch (cleanupError) {
        throw new Error(`${(error as Error).message}；清理临时快照失败：${(cleanupError as Error).message}`, { cause: error });
      }
      throw error;
    }
  }

  private static async snapshot(cwd: string, scratch: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Snapshot> {
    // Seed with the real index if present so staged and ignored-but-tracked paths are considered.
    // git add writes only into our private index and object database.
    const realIndex = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
    const index = path.join(scratch, "index");
    await fs.rm(index, { force: true });
    try {
      await fs.copyFile(realIndex, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const indexHash = await hashIndexEntries(cwd, env);
    const head = (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])
      .catch((error: { code?: number }) => { if (error.code === 1) return ""; throw error; })).trim() || null;
    const headRef = (await git(cwd, ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"])
      .catch((error: { code?: number }) => { if (error.code === 1) return ""; throw error; })).trim() || null;
    // .gitattributes may be changed by the executor. Snapshotting must not run Git filters outside its sandbox.
    const keys = (await git(cwd, ["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"])
      .catch((error: { code?: number }) => { if (error.code === 1) return ""; throw error; })).split("\0").filter(Boolean);
    const filters = [...new Set(keys)].flatMap((key) => ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
    const snapshotConfig = [
      "-c", "core.hooksPath=" + scratch,
      "-c", "core.splitIndex=false",
      "-c", "core.untrackedCache=false",
      ...filters,
    ];
    // Lowercase ls-files tags identify assume-unchanged entries. Keep raw path bytes
    // and clear the flag only in our private index, including on the baseline pass.
    const flagged = await streamGit(cwd, ["ls-files", "-v", "-z"], env, async (stdout) => {
      const paths: Buffer[] = [];
      for await (const entry of nulFields(stdout)) {
        if (entry[0] >= 97 && entry[0] <= 122) paths.push(entry.subarray(2), Buffer.from([0]));
      }
      return paths;
    });
    if (flagged.length) {
      await streamGit(cwd, [...snapshotConfig, "update-index", "--no-assume-unchanged", "-z", "--stdin"], env,
        async (stdout) => { for await (const _ of stdout) { /* Drain stdout. */ } }, Buffer.concat(flagged));
    }
    // Scratch objects are short-lived. Avoid recompressing screenshots while indexing them.
    const started = Date.now();
    try {
      await git(cwd, [...snapshotConfig, "-c", "core.looseCompression=0", "add", "--all"], env, SNAPSHOT_ADD_TIMEOUT_MS, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ABORT_ERR") throw error;
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const detail = (error as NodeJS.ErrnoException & { killed?: boolean }).killed && !signal?.aborted
        ? "超过快照时限" : (error as Error).message;
      throw new Error(`工作区快照 git add --all 失败（${seconds} 秒）：${detail}`, { cause: error });
    }
    const tree = (await git(cwd, [...snapshotConfig, "write-tree"], env)).trim();
    return { head, headRef, tree, index: indexHash, ignored: await ignoredPaths(cwd, env) };
  }

  public async finish(stateDir: string | null, jobId: string): Promise<ExecutionChanges> {
    const final = await ExecutionDiff.snapshot(this.cwd, this.scratch, this.env);
    const result: ExecutionChanges = {
      baselineHead: this.baseline.head, finalHead: final.head, files: [], fileCount: 0,
      baselineHeadRef: this.baseline.headRef, finalHeadRef: final.headRef,
      patch: null, patchPath: null, warnings: [],
    };
    if (this.baseline.head !== final.head) result.warnings.push("执行期间 Git HEAD 提交发生变化，请核对提交。");
    if (this.baseline.headRef !== final.headRef) result.warnings.push("执行期间 Git HEAD 所在分支发生变化，请核对分支或分离 HEAD 状态。");
    if (this.baseline.index !== final.index) result.warnings.push("执行期间 Git 暂存区条目发生变化，请核对暂存内容。");
    if (this.baseline.tree === final.tree) return result;
    const hidden: string[] = [];
    const revealed: string[] = [];
    await streamGit(this.cwd, [...DIFF_ARGS, "--name-status", "-z", this.baseline.tree, final.tree, "--"], this.env, async (stdout) => {
      let status: string | undefined;
      for await (const field of nulFields(stdout)) {
        if (status === undefined) {
          status = field.toString("ascii");
          continue;
        }
        const key = field.toString("latin1");
        if (status === "D" && final.ignored.has(key)) hidden.push(key);
        else if (status === "A" && this.baseline.ignored.has(key)) revealed.push(key);
        else {
          result.fileCount++;
          if (result.files.length < 300) result.files.push({ status, path: field.toString("utf8") });
        }
        status = undefined;
      }
      if (status !== undefined) throw new Error("Git 返回了不完整的变更清单。");
    });
    this.noteVisibilityChanges(result, hidden, "现被 Git 忽略");
    this.noteVisibilityChanges(result, revealed, "原被 Git 忽略，现可见");
    if (result.fileCount > result.files.length) result.warnings.push("文件清单仅展示前 300 项。");
    if (result.fileCount === 0) return result;
    try {
      const before = await this.withoutPaths(this.baseline.tree, hidden);
      const after = await this.withoutPaths(final.tree, revealed);
      await this.writePatch(stateDir, jobId, before, after, result);
    } catch (error) {
      result.warnings.push("无法生成完整补丁，请逐项核对文件清单与工作区：" + (error as Error).message.split("\n")[0]);
    }
    return result;
  }

  private noteVisibilityChanges(result: ExecutionChanges, paths: string[], reason: string): void {
    if (!paths.length) return;
    const examples = paths.slice(0, 5).map((key) => JSON.stringify(Buffer.from(key, "latin1").toString("utf8")));
    result.warnings.push(`${paths.length} 个原有路径${reason}，请核对这些路径的内容：${examples.join("、")}`);
  }

  private async withoutPaths(tree: string, paths: string[]): Promise<string> {
    if (!paths.length) return tree;
    const config = ["-c", "core.hooksPath=" + this.scratch, "-c", "core.splitIndex=false"];
    await git(this.cwd, [...config, "read-tree", tree], this.env);
    const input = Buffer.from(paths.join("\0") + "\0", "latin1");
    await streamGit(this.cwd, [...config, "update-index", "--force-remove", "-z", "--stdin"], this.env, async (stdout) => {
      for await (const _ of stdout) { /* Drain stdout until Git exits. */ }
    }, input);
    return (await git(this.cwd, [...config, "write-tree"], this.env)).trim();
  }

  private async writePatch(stateDir: string | null, jobId: string, before: string, after: string, result: ExecutionChanges): Promise<void> {
    const dir = stateDir === null ? os.tmpdir() : path.join(stateDir, "execution-diffs");
    await fs.mkdir(dir, { recursive: true });
    const temporary = path.join(dir, ".patch-" + randomBytes(12).toString("hex"));
    try {
      await streamGit(this.cwd, [...DIFF_ARGS, "--binary", "--full-index", before, after, "--"], this.env,
        (stdout) => pipeline(stdout, createWriteStream(temporary, { flags: "wx", mode: 0o600 })));
      if ((await fs.stat(temporary)).size <= INLINE_PATCH_BYTES) {
        const patch = await fs.readFile(temporary);
        const text = patch.toString("utf8");
        if (Buffer.from(text).equals(patch)) {
          result.patch = text;
          return;
        }
      }
      const patchPath = path.join(dir, (stateDir === null ? "agy-" : "") + jobId + ".patch");
      await fs.rename(temporary, patchPath);
      result.patchPath = patchPath;
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  public async close(): Promise<void> {
    await fs.rm(this.scratch, SCRATCH_CLEANUP);
  }
}
