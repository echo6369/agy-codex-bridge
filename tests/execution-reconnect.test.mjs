import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../dist/mcp-server.js", import.meta.url));
const mock = fileURLToPath(new URL("./mock-app-server.mjs", import.meta.url));

function connect(stateDir) {
  const proc = spawn(process.execPath, [server], {
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, AGY_CODEX_STATE_DIR: stateDir, CODEX_BIN: process.execPath,
      AGY_CODEX_SPAWN_ARGS_JSON: JSON.stringify([mock]) },
  });
  const exited = once(proc, "exit");
  const replies = readline.createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    async call(name, args) {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
        params: { name, arguments: args } }) + "\n");
      const { value, done } = await replies.next();
      assert.equal(done, false, "MCP connection closed unexpectedly");
      const { result } = JSON.parse(value);
      assert.equal(result.isError, false, result.content[0].text);
      return result.structuredContent;
    },
    async close() { proc.stdin.end(); await exited; },
    async stop() { proc.kill("SIGKILL"); await exited; },
  };
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await sleep(25);
  }
}

for (const cancel of [false, true]) {
  test("MCP 被强制终止后按工作区找回任务并" + (cancel ? "取消" : "验收"), { timeout: 30_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reconnect-"));
    const cwd = path.join(dir, "repo");
    execFileSync("git", ["init", "-q", cwd], { windowsHide: true });
    let bridge = connect(dir);
    try {
      const start = await bridge.call("codex_execute", { cwd, task: "Implement", plan: "SLOW_TASK", waitSeconds: 0 });
      assert.equal(start.status, "running");
      await bridge.stop();
      bridge = connect(dir);
      const flow = await bridge.call("codex_workflow", { cwd });
      assert.deepEqual(flow.activeJobIds, [start.jobId]);
      if (cancel) await bridge.call("codex_execution_cancel", { jobId: start.jobId });
      const result = await bridge.call("codex_execution_status", { jobId: start.jobId, waitSeconds: 15 });
      assert.equal(result.status, cancel ? "cancelled" : "completed", result.error);
      assert.equal(result.writesStopped, true);
      if (!cancel) assert.match(result.changes.patch, /executed/);
    } finally {
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("MCP 重连优先恢复终态并跳过同工作区已退出的后台任务", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reconnect-stale-"));
  const cwd = path.join(dir, "repo");
  const activeDir = path.join(dir, "active-executions");
  execFileSync("git", ["init", "-q", cwd], { windowsHide: true });
  let bridge = connect(dir);
  let liveJobId;
  try {
    const start = await bridge.call("codex_execute", { cwd, task: "Implement", plan: "SLOW_TASK" });
    const recordPath = path.join(activeDir, start.jobId + ".json");
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    const finished = await bridge.call("codex_execution_status", { jobId: start.jobId, waitSeconds: 15 });
    assert.equal(finished.status, "completed", finished.error);
    await waitFor(() => {
      try { process.kill(record.pid, 0); }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
      return false;
    }, "background worker did not exit");
    await bridge.stop();

    // Recreate the files left behind if the worker exits after saving the result and before cleanup.
    fs.writeFileSync(recordPath, JSON.stringify(record));
    const orphanId = "exec_0000000000000000";
    fs.writeFileSync(path.join(activeDir, orphanId + ".json"), JSON.stringify({ ...record, jobId: orphanId }));
    bridge = connect(dir);
    const recovered = await bridge.call("codex_execution_status", { jobId: start.jobId });
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.summary, finished.summary);
    assert.match(recovered.changes.patch, /executed/);
    assert.deepEqual(await bridge.call("codex_execution_cancel", { jobId: start.jobId }), recovered);

    const live = await bridge.call("codex_execute", { cwd, task: "Next task", plan: "SLOW_TASK" });
    liveJobId = live.jobId;
    const flow = await bridge.call("codex_workflow", { cwd });
    assert.deepEqual(flow.activeJobIds, [liveJobId]);
    assert.equal((await bridge.call("codex_execution_cancel", { jobId: liveJobId })).status, "cancelled");
    liveJobId = undefined;
    await waitFor(() => !fs.existsSync(path.join(activeDir, live.jobId + ".json")), "active record was not cleaned up");
  } finally {
    if (liveJobId) await bridge.call("codex_execution_cancel", { jobId: liveJobId }).catch(() => {});
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("升级后可凭旧格式记录查询仍在运行的 worker", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-legacy-worker-"));
  const cwd = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", cwd], { windowsHide: true });
  let bridge = connect(dir);
  try {
    const job = await bridge.call("codex_execute", { cwd, task: "SLOW_TASK" });
    await bridge.stop();
    bridge = connect(dir);
    const file = path.join(dir, "active-executions", job.jobId + ".json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    delete record.identity;
    fs.writeFileSync(file, JSON.stringify(record));
    assert.equal((await bridge.call("codex_execution_status", { jobId: job.jobId })).status, "running");
    const result = await bridge.call("codex_execution_status", { jobId: job.jobId, waitSeconds: 15 });
    assert.equal(result.status, "completed", result.error);
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP 关闭历史记录后按工作区找回和取消内存任务", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reconnect-memory-"));
  const cwd = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", cwd], { windowsHide: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ enableHistoryLog: false }));
  const bridge = connect(dir);
  let temporaryPatch;
  try {
    const start = await bridge.call("codex_execute", { cwd, task: "Implement", plan: "SLOW_TASK", waitSeconds: 0 });
    assert.equal(start.status, "running");
    await waitFor(() => fs.existsSync(path.join(cwd, "result.txt")), "mock did not reach the execution turn");
    fs.appendFileSync(path.join(cwd, "result.txt"), "payload ".repeat(5000));
    const flow = await bridge.call("codex_workflow", { cwd: cwd + path.sep + "." });
    assert.deepEqual(flow.activeJobIds, [start.jobId]);
    assert.deepEqual((await bridge.call("codex_workflow", { cwd: dir })).activeJobIds, []);
    const job = await bridge.call("codex_execution_cancel", { jobId: flow.activeJobIds[0] });
    assert.equal(job.status, "cancelled", job.error);
    assert.equal(job.writesStopped, true);
    assert.deepEqual((await bridge.call("codex_workflow", { cwd })).activeJobIds, []);
    temporaryPatch = job.changes.patchPath;
    assert.match(fs.readFileSync(temporaryPatch, "utf8"), /payload /);
    for (const name of ["active-executions", "execution-results", "execution-diffs", "history.jsonl"]) {
      assert.equal(fs.existsSync(path.join(dir, name)), false, name);
    }
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(temporaryPatch), false);
});

test("重连跳过 PID 已复用的新旧记录，查询和取消均报告失联", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reused-pid-"));
  const active = path.join(dir, "active-executions");
  fs.mkdirSync(active);
  const bridge = connect(dir);
  try {
    for (const identity of ["socket", undefined]) {
      const id = identity ? "exec_0000000000000001" : "exec_0000000000000002";
      const file = path.join(active, id + ".json");
      fs.writeFileSync(file, JSON.stringify({ jobId: id, cwd: dir, pid: process.pid,
        status: "running", waitFile: null, finishedAt: null, identity }));
      for (const tool of ["codex_execution_status", "codex_execution_cancel"]) {
        await assert.rejects(bridge.call(tool, { jobId: id }), /无法确认身份/);
      }
      assert.equal(fs.existsSync(file + ".cancel"), false);
    }
    assert.deepEqual((await bridge.call("codex_workflow", { cwd: dir })).activeJobIds, []);
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
