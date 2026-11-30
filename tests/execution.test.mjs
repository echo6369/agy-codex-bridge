import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppServerClient } from "../dist/app-server-client.js";
import { acquireExecutionLock, ExecutionDiff, resolveExecutionWorkspace } from "../dist/execution-diff.js";
import { CodexExecutionService } from "../dist/execution-service.js";
import { CodexReviewService } from "../dist/review-service.js";
import { ReviewStore } from "../dist/review-store.js";

const mock = { codexBin: process.execPath, spawnArgs: [fileURLToPath(new URL("./mock-app-server.mjs", import.meta.url))] };

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-exec-test-"));
  const cwd = fs.mkdtempSync(path.join(base, "repo-"));
  const store = new ReviewStore({ stateDir: path.join(base, "state") });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(store.stateDir);
  git(cwd, "init", "-q");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "clean\n");
  git(cwd, "add", "tracked.txt");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  return { cwd, store };
}

function assertWorkerStopped(cwd) {
  const worker = Number(fs.readFileSync(path.join(cwd, "worker.pid"), "utf8"));
  assert.ok(worker > 0);
  try {
    process.kill(worker, 0);
  } catch (error) {
    if (error.code === "ESRCH") return;
    throw error;
  }
  assert.notEqual(process.platform, "win32", "后台进程仍在运行");
  assert.match(execFileSync("ps", ["-p", String(worker), "-o", "stat="], { encoding: "utf8" }).trim(), /^Z/);
}

test("执行仅归因本轮文件差异并保留原来的暂存区", async (t) => {
  const { cwd, store } = fixture(t);
  const service = new CodexExecutionService(store, mock);
  try {
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "clean\nprior staged edit\n");
    git(cwd, "add", "tracked.txt");
    fs.appendFileSync(path.join(cwd, "tracked.txt"), "prior unstaged edit\n");
    fs.writeFileSync(path.join(cwd, "existing.txt"), "prior untracked\n");
    const index = git(cwd, "ls-files", "-s");
    const job = await service.execute({ cwd, task: "Implement", plan: "CHANGE_DIRTY", waitSeconds: 5 });
    assert.equal(job.status, "completed", job.error);
    assert.equal(job.writesStopped, true);
    assert.deepEqual(job.changes.files, [
      { status: "A", path: "result.txt" },
      { status: "M", path: "tracked.txt" },
    ]);
    assert.match(job.changes.patch, /^\+execution edit/m);
    assert.doesNotMatch(job.changes.patch, /^\+prior /m);
    assert.equal(git(cwd, "ls-files", "-s"), index);
    assert.equal(job.commands[0].exitCode, 0);
    assert.match(job.summary, /Implemented/);
    assert.equal(store.readHistory()[0].kind, "execution");
    await service.close();
    const reconnected = new CodexExecutionService(store, mock);
    const recovered = await reconnected.status(job.jobId);
    assert.deepEqual(recovered, { ...job, waitFile: null });
    assert.deepEqual(await reconnected.cancel(job.jobId), recovered);
    await assert.rejects(reconnected.status("../config"), /未找到/);
  } finally {
    await service.close();
  }
});

test("快照识别 assume-unchanged 路径的本轮修改并保留真实索引标记", async (t) => {
  const { cwd, store } = fixture(t);
  const name = "already dirty 文件.txt";
  const file = path.join(cwd, name);
  fs.writeFileSync(file, "staged\n");
  git(cwd, "add", "--", name);
  git(cwd, "update-index", "--assume-unchanged", "--", name);
  fs.writeFileSync(file, "baseline\n");
  const diff = await ExecutionDiff.start(cwd);
  try {
    fs.writeFileSync(file, "changed\n");
    const result = await diff.finish(store.stateDir, "fixture");
    assert.deepEqual(result.files, [{ status: "M", path: name }]);
    assert.match(result.patch, /^-baseline$/m);
    assert.match(result.patch, /^\+changed$/m);
    assert.match(git(cwd, "ls-files", "-v", "--", name), /^h /);
    assert.equal(git(cwd, "show", ":" + name), "staged\n");
  } finally {
    await diff.close();
  }
});

test("执行历史淘汰时删除对应补丁和过期孤立文件", async (t) => {
  const { cwd, store } = fixture(t);
  const service = new CodexExecutionService(store, mock);
  const results = path.join(store.stateDir, "execution-results");
  const diffs = path.join(store.stateDir, "execution-diffs");
  fs.mkdirSync(results);
  fs.mkdirSync(diffs);
  const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const jobId = (number) => "exec_" + number.toString(16).padStart(16, "0");
  for (let i = 1; i <= 30; i++) {
    const finishedAt = new Date(oldTime.getTime() + i);
    fs.writeFileSync(path.join(results, `${finishedAt.getTime()}-${jobId(i)}.json`), JSON.stringify({
      jobId: jobId(i), cwd, finishedAt: finishedAt.toISOString(), status: "completed",
    }));
  }
  const evicted = jobId(1) + ".patch";
  const retained = jobId(2) + ".patch";
  const orphan = jobId(31) + ".patch";
  const fresh = jobId(32) + ".patch";
  const temporary = ".patch-" + "a".repeat(24);
  for (const name of [evicted, retained, orphan, fresh, temporary]) {
    const file = path.join(diffs, name);
    fs.writeFileSync(file, "patch data");
    if (name !== fresh && name !== evicted) fs.utimesSync(file, oldTime, oldTime);
  }
  try {
    const job = await service.execute({ cwd, task: "Implement", waitSeconds: 5 });
    assert.equal(job.status, "completed", job.error);
    assert.equal(job.recoveryWarning, undefined);
    const saved = fs.readdirSync(results);
    assert.equal(saved.length, 30);
    assert.equal(saved.some((name) => name.endsWith(jobId(1) + ".json")), false);
    assert.equal(saved.some((name) => name.endsWith(job.jobId + ".json")), true);
    assert.deepEqual(fs.readdirSync(diffs).sort(), [retained, fresh].sort());
  } finally {
    await service.close();
  }
});

test("普通目录可直接派发调查，无需计划或初始化 Git", async (t) => {
  const { cwd, store } = fixture(t);
  const folder = path.join(path.dirname(cwd), "调查资料");
  fs.mkdirSync(folder);
  const service = new CodexExecutionService(store, mock);
  try {
    await assert.rejects(service.execute({ cwd: folder, task: "Implement" }), /Git 工作区/);
    const job = await service.execute({ cwd: folder, task: "查资料", research: true, waitSeconds: 5 });
    assert.equal(job.status, "completed", job.error);
    assert.equal(job.changeTracking, "none");
    assert.equal(job.changes, null);
    assert.equal(job.commands[0].exitCode, 0);
    assert.deepEqual(fs.readdirSync(folder), ["result.txt"]);
  } finally {
    await service.close();
  }
});

test("执行入口保持用户确认的工作区根目录", async (t) => {
  const { cwd, store } = fixture(t);
  const nested = path.join(cwd, "nested");
  fs.mkdirSync(nested);
  const service = new CodexExecutionService(store, mock);
  try {
    await assert.rejects(service.execute({ cwd: nested, task: "Implement", plan: "Approved" }), /确认并传入 Git 工作区根目录/);
    assert.equal(fs.existsSync(path.join(cwd, "result.txt")), false);
  } finally {
    await service.close();
  }
});

test("并发桥接实例拒绝同工作区双写，取消保留部分变更", async (t) => {
  const { cwd, store } = fixture(t);
  const first = new CodexExecutionService(store, mock);
  const alternate = new ReviewStore({ stateDir: store.stateDir + "-alternate" });
  fs.mkdirSync(alternate.stateDir);
  const second = new CodexExecutionService(alternate, mock);
  try {
    const job = await first.execute({ cwd, task: "Implement", plan: "SLOW_TASK BACKGROUND_TASK" });
    await assert.rejects(second.execute({ cwd, task: "Implement", plan: "Other work" }), /已有执行锁/);
    const deadline = Date.now() + 8_000;
    let live = job;
    while (!live.turnId && !live.finishedAt && Date.now() < deadline) {
      live = await first.status(job.jobId, 0.05);
    }
    assert.ok(live.turnId, live.error);
    await first.cancel(job.jobId);
    const final = await first.status(job.jobId, 5);
    assert.equal(final.status, "cancelled", final.error);
    assert.equal(final.writesStopped, true);
    assert.deepEqual(final.changes.files, [{ status: "A", path: "result.txt" }, { status: "A", path: "worker.pid" }]);
    assertWorkerStopped(cwd);
    const next = await second.execute({ cwd, task: "Implement", plan: "Next work", waitSeconds: 5 });
    assert.equal(next.status, "completed", next.error);
    assert.equal(next.changes.fileCount, 0);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("同一仓库的不同 worktree 可分别持有执行锁", async (t) => {
  const { cwd } = fixture(t);
  const linked = path.join(path.dirname(cwd), "linked");
  git(cwd, "worktree", "add", "-b", "linked", linked);
  const mainWorkspace = await resolveExecutionWorkspace(cwd);
  const linkedWorkspace = await resolveExecutionWorkspace(linked);
  const unlockMain = await acquireExecutionLock(mainWorkspace.gitDir);
  try {
    const unlockLinked = await acquireExecutionLock(linkedWorkspace.gitDir);
    await unlockLinked();
  } finally {
    await unlockMain();
  }
});

test("Git 快照不执行 clean filter，并保存超出内联限额的完整补丁", async (t) => {
  const { cwd, store } = fixture(t);
  git(cwd, "config", "filter.untrusted.clean", "does-not-exist");
  git(cwd, "config", "filter.untrusted.required", "true");
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "*.txt filter=untrusted\n");
  const diff = await ExecutionDiff.start(cwd);
  try {
    fs.writeFileSync(path.join(cwd, "large.txt"), "long content\n".repeat(710_000) + "end of large patch\n");
    const result = await diff.finish(store.stateDir, "fixture");
    assert.equal(result.patch, null);
    assert.ok(fs.statSync(result.patchPath).size > 8 * 1024 * 1024);
    const patch = fs.readFileSync(result.patchPath, "utf8");
    assert.match(patch, /^\+long content/m);
    assert.ok(patch.endsWith("+end of large patch\n"));
    assert.deepEqual(fs.readdirSync(path.dirname(result.patchPath)), ["fixture.patch"]);
    assert.deepEqual(result.files, [{ status: "A", path: "large.txt" }]);
  } finally {
    await diff.close();
  }
});

test("快照索引取消时保留取消原因，后续快照仍能正常建立", async (t) => {
  const { cwd } = fixture(t);
  await assert.rejects(ExecutionDiff.start(cwd, AbortSignal.abort()), { code: "ABORT_ERR" });
  const next = await ExecutionDiff.start(cwd);
  await next.close();
});

test("忽略规则改变可见性时，补丁仍保留真正的新增和删除", async (t) => {
  const { cwd, store } = fixture(t);
  fs.mkdirSync(path.join(cwd, "folder"));
  fs.writeFileSync(path.join(cwd, ".gitignore"), "folder/\n");
  fs.writeFileSync(path.join(cwd, "folder", "existing.txt"), "ignored pre-existing content\n");
  fs.writeFileSync(path.join(cwd, "visible old.tmp"), "visible pre-existing content\n");
  fs.writeFileSync(path.join(cwd, "removed.txt"), "removed content\n");
  const diff = await ExecutionDiff.start(cwd);
  try {
    fs.writeFileSync(path.join(cwd, ".gitignore"), "*.tmp\n");
    fs.writeFileSync(path.join(cwd, "folder", "new.txt"), "actual new content\n");
    fs.unlinkSync(path.join(cwd, "removed.txt"));
    const result = await diff.finish(store.stateDir, "visibility");
    assert.deepEqual(result.files, [
      { status: "M", path: ".gitignore" }, { status: "A", path: "folder/new.txt" },
      { status: "D", path: "removed.txt" },
    ]);
    assert.equal(result.fileCount, 3);
    assert.match(result.warnings.join("\n"), /现被 Git 忽略.*visible old\.tmp/);
    assert.match(result.warnings.join("\n"), /现可见.*folder\/existing\.txt/);
    assert.match(result.patch, /\+actual new content/);
    assert.match(result.patch, /-removed content/);
    assert.doesNotMatch(result.patch, /pre-existing content/);
    assert.deepEqual(git(cwd, "diff", "--cached", "--name-only").trim(), "");
  } finally {
    await diff.close();
  }
});

test("同提交切换分支或进入 detached HEAD 时也会告警", async (t) => {
  const { cwd, store } = fixture(t);
  const beforeRef = git(cwd, "symbolic-ref", "HEAD").trim();
  const diff = await ExecutionDiff.start(cwd);
  try {
    git(cwd, "switch", "-c", "same-commit");
    const switched = await diff.finish(store.stateDir, "switched");
    assert.equal(switched.fileCount, 0);
    assert.equal(switched.baselineHead, switched.finalHead);
    assert.equal(switched.baselineHeadRef, beforeRef);
    assert.equal(switched.finalHeadRef, "refs/heads/same-commit");
    assert.match(switched.warnings.join("\n"), /分支发生变化/);

    git(cwd, "switch", "--detach");
    const detached = await diff.finish(store.stateDir, "detached");
    assert.equal(detached.baselineHead, detached.finalHead);
    assert.equal(detached.finalHeadRef, null);
    assert.match(detached.warnings.join("\n"), /分离 HEAD/);
  } finally {
    await diff.close();
  }
});

test("只有暂存区条目变化时也会告警，并保留暂存结果", async (t) => {
  const { cwd, store } = fixture(t);
  fs.writeFileSync(path.join(cwd, "new.txt"), "existing content\n");
  const diff = await ExecutionDiff.start(cwd);
  try {
    git(cwd, "add", "new.txt");
    const result = await diff.finish(store.stateDir, "index-only");
    assert.equal(result.fileCount, 0);
    assert.equal(result.patch, null);
    assert.match(result.warnings.join("\n"), /暂存区条目发生变化/);
    assert.equal(git(cwd, "diff", "--cached", "--name-only").trim(), "new.txt");
  } finally {
    await diff.close();
  }
});

test("报告 unchanged 但实际文件变化时交还补丁并标记失败", async (t) => {
  const { cwd, store } = fixture(t);
  fs.writeFileSync(path.join(cwd, "result.txt"), "original content\n");
  const service = new CodexExecutionService(store, mock);
  try {
    const job = await service.execute({ cwd, task: "Implement", plan: "Approved", waitSeconds: 5 });
    assert.equal(job.status, "failed");
    assert.match(job.error, /报告未修改.*本轮有文件变更/);
    assert.deepEqual(job.changes.files, [{ status: "M", path: "result.txt" }]);
    assert.match(job.changes.patch, /^\+executed$/m);
  } finally {
    await service.close();
  }
});

for (const [plan, expected] of [["BACKGROUND_TASK", "completed"], ["BACKGROUND_TASK CRASH_WITH_WORKER", "failed"]]) {
  test(`app-server 结束后清理后台进程再交还工作区 (${expected})`, async (t) => {
    const { cwd, store } = fixture(t);
    const service = new CodexExecutionService(store, mock);
    try {
      const started = await service.execute({ cwd, task: "Implement", plan });
      const job = await service.status(started.jobId, 10);
      assert.equal(job.status, expected, job.error);
      assert.equal(job.writesStopped, true);
      assertWorkerStopped(cwd);
      const next = await service.execute({ cwd, task: "Implement", plan: "Next work", waitSeconds: 5 });
      assert.equal(next.status, "completed", next.error);
    } finally {
      await service.close();
    }
  });
}

test("Windows 监督进程意外退出时保留执行锁", { skip: process.platform !== "win32" }, async (t) => {
  const { cwd, store } = fixture(t);
  const service = new CodexExecutionService(store, mock);
  try {
    const started = await service.execute({ cwd, task: "Implement", plan: "SLOW_TASK BACKGROUND_TASK" });
    const deadline = Date.now() + 8000;
    let job = started;
    while ((!job.turnId || !fs.existsSync(path.join(cwd, "worker.pid"))) && !job.finishedAt && Date.now() < deadline) {
      job = await service.status(started.jobId, 0.05);
    }
    assert.ok(job.turnId, job.error);
    const [pid] = service.activePids();
    assert.ok(pid);
    process.kill(pid, "SIGKILL");
    const final = await service.status(started.jobId, 8);
    assert.equal(final.status, "failed");
    assert.equal(final.writesStopped, false);
    assert.equal(final.changes, null);
    assert.match(final.error, /执行锁已保留/);
    await assert.rejects(service.execute({ cwd, task: "Implement", plan: "Next work" }), /已有执行锁/);
  } finally {
    await service.close();
  }
});

test("原模式拒绝未知线程，非结构化响应不会误判为通过", async (t) => {
  const { cwd, store } = fixture(t);
  const service = new CodexReviewService(new AppServerClient(mock), { store });
  try {
    await assert.rejects(service.reviewFollowup({ threadId: "mock-execution-1", message: "Review" }), /不属于当前/);
    const plan = await service.reviewPlan({ cwd, plan: "INVALID_STRUCTURED", waitSeconds: 5 });
    assert.equal(plan.status, "failed");
    assert.equal(plan.structured, null);
    assert.match(plan.error, /有效的结构化审核结论/);
  } finally {
    await service.close();
  }
});

test("原模式超时时向原连接的确切 turn 发送中断", async (t) => {
  const { cwd, store } = fixture(t);
  const client = new AppServerClient(mock);
  const request = client.requestCurrent.bind(client);
  const interrupts = [];
  client.requestCurrent = (connectionId, method, params, timeout) => {
    if (method === "turn/interrupt") interrupts.push({ connectionId, ...params });
    return request(connectionId, method, params, timeout);
  };
  const service = new CodexReviewService(client, { store, jobDeadlineMs: 250 });
  try {
    const job = await service.reviewPlan({ cwd, plan: "SLOW_TASK", waitSeconds: 5 });
    assert.equal(job.status, "failed");
    assert.equal(job.lastEvent, "job/deadline_exceeded");
    assert.deepEqual(interrupts, [{ connectionId: client.connectionId, threadId: job.threadId, turnId: job.turnId }]);
  } finally {
    await service.close();
  }
});

test("执行超时后确认 app-server 退出并核对部分差异", async (t) => {
  const { cwd, store } = fixture(t);
  const service = new CodexExecutionService(store, mock, 2400);
  try {
    const job = await service.execute({ cwd, task: "Implement", plan: "SLOW_TASK", waitSeconds: 7 });
    assert.equal(job.status, "failed", job.error);
    assert.match(job.error, /超过最长时限/);
    assert.equal(job.writesStopped, true);
    assert.deepEqual(job.changes.files, [{ status: "A", path: "result.txt" }]);
    assert.deepEqual(service.activePids(), []);
  } finally {
    await service.close();
  }
});

test("仓库配置无法开启联网或无沙箱执行，全局配置可切换 danger-full-access", async (t) => {
  const { cwd, store } = fixture(t);
  assert.equal(store.executionNetworkAccess(), false);
  fs.writeFileSync(
    path.join(cwd, ".codex-bridge.json"),
    JSON.stringify({ executionSandbox: "danger-full-access", executionNetworkAccess: true }),
  );
  assert.equal(store.executionSandbox(), "workspace-write");
  const service = new CodexExecutionService(store, mock);
  try {
    const safeJob = await service.execute({ cwd, task: "Implement", plan: "Safe run", waitSeconds: 5 });
    assert.equal(safeJob.status, "completed", safeJob.error);
    assert.equal(safeJob.sandbox, "workspace-write");
    assert.equal(safeJob.networkAccess, false);
    assert.equal(store.readHistory()[0].mode, "codex-executes");

    fs.writeFileSync(
      store.configPath,
      JSON.stringify({ executionSandbox: "danger-full-access" }),
    );
    assert.equal(store.executionSandbox(), "danger-full-access");
    const fullJob = await service.execute({ cwd, task: "Implement", plan: "Full access run", waitSeconds: 5 });
    assert.equal(fullJob.status, "completed", fullJob.error);
    assert.equal(fullJob.sandbox, "danger-full-access");
    assert.equal(fullJob.networkAccess, true);
    assert.equal(store.readHistory()[0].mode, "codex-executes:full-access");
  } finally {
    await service.close();
  }
});

test("全局配置可允许工作区执行沙箱联网并记录执行模式", async (t) => {
  const { cwd, store } = fixture(t);
  fs.writeFileSync(
    store.configPath,
    JSON.stringify({ executionNetworkAccess: true }),
  );
  const service = new CodexExecutionService(store, mock);
  try {
    const job = await service.execute({ cwd, task: "Implement", plan: "Network enabled run", waitSeconds: 5 });
    assert.equal(job.status, "completed", job.error);
    assert.equal(job.sandbox, "workspace-write");
    assert.equal(job.networkAccess, true);
    assert.equal(store.readHistory()[0].mode, "codex-executes:network");
  } finally {
    await service.close();
  }
});
