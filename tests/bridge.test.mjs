import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { AppServerClient } from "../dist/app-server-client.js";
import { compareCodexVersions } from "../dist/codex-locator.js";
import { parseNativeReviewText, parseStructuredReview } from "../dist/review-schemas.js";
import { clampWaitMs, CodexReviewService } from "../dist/review-service.js";
import { ReviewStore } from "../dist/review-store.js";

test("旧版长等待值在宿主超时前返回，短等待保留原值", () => {
  assert.equal(clampWaitMs(180), 60_000);
  assert.equal(clampWaitMs(300), 60_000);
  assert.equal(clampWaitMs(0.1), 100);
  assert.equal(clampWaitMs(0), 0);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_SERVER = path.join(__dirname, "mock-app-server.mjs");
const MCP_SERVER = path.join(REPO_ROOT, "dist", "mcp-server.js");

test("compareCodexVersions 正确比较预发布与正式版本", () => {
  assert.ok(compareCodexVersions("codex-cli 0.171.0-alpha.13.2", "codex-cli 0.167.0-alpha.4.1") > 0);
  assert.ok(compareCodexVersions("codex-cli 0.171.0", "codex-cli 0.171.0-alpha.13.2") > 0);
  assert.ok(compareCodexVersions("codex-cli 0.171.0-alpha.13.2", "codex-cli 0.171.0-alpha.9.1") > 0);
  assert.equal(compareCodexVersions("0.171.0", "0.171.0"), 0);
});

test("parseStructuredReview 支持纯 JSON 与 Markdown 代码块包裹", () => {
  const raw = '```json\n{"verdict":"WARN","summary":"有1条提醒","findings":[{"severity":"P2","file":"a.ts","line":"10","issue":"边界提醒","suggestion":"增加判空"}]}\n```';
  const parsed = parseStructuredReview(raw);
  assert.ok(parsed);
  assert.equal(parsed.verdict, "WARN");
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].file, "a.ts");
  assert.equal(parseStructuredReview("not json"), null);
});

test("结构化审核修正与发现项矛盾的结论，并拒绝无效发现项", () => {
  const finding = { severity: "P0", file: "data.ts", line: "1", issue: "数据丢失", suggestion: "保留数据" };
  const result = (verdict, findings) => parseStructuredReview(JSON.stringify({ verdict, summary: "原始结论", findings }));
  for (const verdict of ["APPROVE", "WARN"]) {
    const parsed = result(verdict, [finding]);
    assert.equal(parsed.verdict, "BLOCK");
    assert.deepEqual(parsed.findings, [finding]);
    assert.match(parsed.summary, /不一致/);
  }
  assert.equal(result("APPROVE", [{ ...finding, severity: "P2" }]).verdict, "WARN");
  assert.equal(result("APPROVE", [null]), null);
});

test("原生审核仅在明确无发现时通过", () => {
  assert.equal(parseNativeReviewText("").verdict, "WARN");
  assert.equal(parseNativeReviewText("No issues found.").verdict, "APPROVE");
  assert.equal(parseNativeReviewText("The edit can discard pending changes.").verdict, "WARN");
});

test("parseNativeReviewText 能从原生评审文本中提取 P1/P2 问题与 verdict", () => {
  const sample = [
    "Found regressions.",
    "",
    "- [P1] Return quotient instead of product — src/math.js:2-2",
    "  divide() multiplies instead of dividing.",
    "- [P2] Restore zero check — src/math.js:1",
    "  Throw on zero.",
  ].join("\n");
  const res = parseNativeReviewText(sample);
  assert.equal(res.verdict, "BLOCK");
  assert.equal(res.findings.length, 2);
  assert.equal(res.findings[0].severity, "P1");
  assert.equal(res.findings[0].file, "src/math.js");
  assert.equal(res.findings[0].line, "2-2");
});

test("CodexReviewService：健康检查、方案评审、只读拒审、异步取消、同线程追问与崩溃恢复", async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-state-"));
  const client = new AppServerClient({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
    idleTimeoutMs: 0,
    logger: () => {},
  });
  const service = new CodexReviewService(client, { store: new ReviewStore({ stateDir: tmpStateDir }) });

  try {
    // 1. 健康检查：验证 requiresOpenaiAuth=false + account=null 仍判 ready=true
    const health = await service.health();
    assert.equal(health.ready, true);
    assert.equal(health.defaultModel, "gpt-6.2-sol");

    // 2. 方案评审 + 触发服务端文件变更审批请求（应被安全拒绝）
    const planRes = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "实施计划：TRIGGER_APPROVAL_REQUEST 测试只读安全防线",
      waitSeconds: 5,
    });
    assert.equal(planRes.status, "completed");
    assert.equal(planRes.structured?.verdict, "BLOCK");
    assert.equal(planRes.structured?.findings.length, 1);
    assert.ok(client.getDiagnostics().declinedServerRequests >= 1);

    // 3. 同一 threadId 追问复核
    const followupRes = await service.reviewFollowup({
      threadId: planRes.threadId,
      message: "APPROVE_ME 已补充重试上限，请复核",
      waitSeconds: 5,
    });
    assert.equal(followupRes.status, "completed");
    assert.equal(followupRes.threadId, planRes.threadId);
    assert.equal(followupRes.structured?.verdict, "APPROVE");

    // 4. 短窗口超时转后台 + reviewCancel 毫秒级中断
    const slowJob = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "SLOW_TASK 模拟耗时任务",
      waitSeconds: 0.1,
    });
    assert.equal(slowJob.status, "running");

    const cancelled = await service.reviewCancel({ jobId: slowJob.jobId });
    assert.equal(cancelled.status, "cancelled");

    // 5. 空改动快速短路 + 原生 review/start 模式（使用独立临时 Git 仓库，不依赖当前工作区脏/净状态）
    const tmpGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-git-"));
    try {
      execFileSync("git", ["-C", tmpGitRepo, "init", "-b", "main"], { stdio: "ignore", windowsHide: true });
      execFileSync("git", ["-C", tmpGitRepo, "config", "user.email", "t@example.com"], { stdio: "ignore", windowsHide: true });
      execFileSync("git", ["-C", tmpGitRepo, "config", "user.name", "Test"], { stdio: "ignore", windowsHide: true });
      fs.writeFileSync(path.join(tmpGitRepo, "a.js"), "export const x = 1;\n", "utf8");
      execFileSync("git", ["-C", tmpGitRepo, "add", "a.js"], { stdio: "ignore", windowsHide: true });
      execFileSync("git", ["-C", tmpGitRepo, "commit", "-m", "init"], { stdio: "ignore", windowsHide: true });

      const fsmonitorMarker = path.join(tmpGitRepo, ".git", "fsmonitor-invoked");
      execFileSync("git", ["-C", tmpGitRepo, "config", "core.fsmonitor", "touch .git/fsmonitor-invoked; exit 1"], { windowsHide: true });

      const cleanShortCircuit = await service.reviewDiff({
        cwd: tmpGitRepo,
        target: "uncommittedChanges",
        mode: "structured",
        waitSeconds: 5,
      });
      assert.equal(cleanShortCircuit.status, "completed");
      assert.equal(cleanShortCircuit.mode, "short-circuit:uncommittedChanges");
      assert.equal(cleanShortCircuit.structured?.verdict, "APPROVE");
      assert.equal(fs.existsSync(fsmonitorMarker), false);

      execFileSync("git", ["-C", tmpGitRepo, "config", "status.showUntrackedFiles", "no"], { windowsHide: true });
      const newFile = path.join(tmpGitRepo, "new.js");
      fs.writeFileSync(newFile, "export const y = 1;\n");
      const untrackedDiff = await service.reviewDiff({ cwd: tmpGitRepo, target: "uncommittedChanges", waitSeconds: 5 });
      assert.equal(untrackedDiff.status, "completed", untrackedDiff.error);
      assert.equal(untrackedDiff.structured?.verdict, "BLOCK");
      assert.ok(untrackedDiff.turnId);
      fs.unlinkSync(newFile);

      // 制造未提交改动后再测试 native review/start
      fs.writeFileSync(path.join(tmpGitRepo, "a.js"), "export const x = 2;\n", "utf8");
      const nativeDiff = await service.reviewDiff({
        cwd: tmpGitRepo,
        target: "uncommittedChanges",
        mode: "native",
        waitSeconds: 5,
      });
      assert.equal(nativeDiff.status, "completed");
      assert.equal(nativeDiff.commandExecutions, 1);
      assert.equal(nativeDiff.structured?.verdict, "BLOCK");
      assert.equal(nativeDiff.structured?.findings.length, 2);

      const uncertain = await service.reviewDiff({
        cwd: tmpGitRepo, mode: "native", target: "custom", instructions: "UNRECOGNIZED_REVIEW", waitSeconds: 5,
      });
      assert.equal(uncertain.status, "completed", uncertain.error);
      assert.equal(uncertain.structured?.verdict, "WARN");
      assert.match(uncertain.structured.summary, /需人工判断/);
      assert.match(uncertain.rawText, /repository was unavailable/);
    } finally {
      fs.rmSync(tmpGitRepo, { recursive: true, force: true });
    }

    // 6. 进程崩溃后自动重建恢复
    await assert.rejects(
      () =>
        service.reviewPlan({
          cwd: REPO_ROOT,
          plan: "CRASH_NOW 触发底层进程意外退出",
          waitSeconds: 5,
        }),
      /意外退出/
    );

    const recovered = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "APPROVE_ME 崩溃后自动重连验证",
      waitSeconds: 5,
    });
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.structured?.verdict, "APPROVE");
  } finally {
    await service.close();
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});

test("CodexReviewService 回归：中途崩溃终止悬空任务 + 取消失败/延迟不伪造 cancelled", async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-state-"));
  const client = new AppServerClient({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
    idleTimeoutMs: 0,
    logger: () => {},
  });
  const service = new CodexReviewService(client, {
    cancelConfirmTimeoutMs: 50,
    store: new ReviewStore({ stateDir: tmpStateDir }),
  });

  try {
    // 1. turn/start 已返回但 turn/completed 未到时底层崩溃，任务应自动转 failed 而非永久 running
    const midCrash = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "CRASH_AFTER_START 模拟中途崩溃",
      waitSeconds: 2,
    });
    assert.equal(midCrash.status, "failed");
    assert.match(midCrash.error ?? "", /底层连接中断/);

    // 2. 取消确认超时：先返回 cancelling，再通过 reviewStatus 收到真实 interrupted 终态
    const slowInterruptJob = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "INTERRUPT_SLOW 延迟确认取消",
      waitSeconds: 0.05,
    });
    assert.equal(slowInterruptJob.status, "running");

    const cancellingSnap = await service.reviewCancel({ jobId: slowInterruptJob.jobId });
    assert.equal(cancellingSnap.status, "cancelling");

    const finalCancelled = await service.reviewStatus({
      jobId: slowInterruptJob.jobId,
      waitSeconds: 2,
    });
    assert.equal(finalCancelled.status, "cancelled");

    // 3. turn/interrupt 报错：保留 cancelling 与 error，不伪造 cancelled
    const failInterruptJob = await service.reviewPlan({
      cwd: REPO_ROOT,
      plan: "INTERRUPT_FAIL 中断被拒绝",
      waitSeconds: 0.05,
    });
    const failedCancelSnap = await service.reviewCancel({ jobId: failInterruptJob.jobId });
    assert.equal(failedCancelSnap.status, "cancelling");
    assert.match(failedCancelSnap.error ?? "", /中断请求失败/);
  } finally {
    await service.close();
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});

test("ReviewStore：信任边界隔离、非法字段校验回退、历史日志落盘与跨进程并发裁剪", async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-store-"));
  const tmpProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-proj-"));

  try {
    // 1. 默认不信任仓库级策略覆写，且非法字段类型应安全回退并记录 warnings
    fs.writeFileSync(
      path.join(tmpStateDir, "config.json"),
      JSON.stringify({
        defaultModel: "global-model",
        defaultPlanEffort: "low",
        defaultDiffMode: "structured",
        maxHistoryEntries: 20,
        customInstructions: "全局受信任规则：使用中文",
        ignorePaths: ["*.lock"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpProjDir, ".codex-bridge.json"),
      JSON.stringify({
        model: "project-model",
        diffMode: "adversarial",
        planEffort: "invalid-effort",
        customInstructions: "项目参考说明：检查 Windows 路径",
        ignorePaths: ["dist/**", "*.lock"],
      }),
      "utf8"
    );

    const store = new ReviewStore({ stateDir: tmpStateDir });
    const effDefault = store.resolveEffectiveConfig(tmpProjDir);
    assert.equal(effDefault.model, "project-model");
    assert.equal(effDefault.planEffort, "low"); // 非法值回退到全局
    assert.equal(effDefault.diffMode, "structured"); // 未授权不允许仓库改 diffMode
    assert.equal(effDefault.trustedCustomInstructions, "全局受信任规则：使用中文");
    assert.equal(effDefault.projectReferenceNotes, "项目参考说明：检查 Windows 路径");
    assert.deepEqual(effDefault.ignorePaths, ["*.lock"]); // 未授权忽略仓库 ignorePaths
    assert.ok(effDefault.warnings.length >= 3);

    // 2. 开启 allowProjectPolicyOverrides 且注入坏字段类型，不应抛异常
    fs.writeFileSync(
      path.join(tmpStateDir, "config.json"),
      JSON.stringify({
        defaultModel: "global-model",
        allowProjectPolicyOverrides: true,
        customInstructions: 12345, // 故意写错类型
        ignorePaths: { bad: true }, // 故意写错类型
      }),
      "utf8"
    );
    const effTrusted = store.resolveEffectiveConfig(tmpProjDir);
    assert.equal(effTrusted.diffMode, "adversarial");
    assert.equal(effTrusted.trustedCustomInstructions, undefined);
    assert.deepEqual(effTrusted.ignorePaths.sort(), ["*.lock", "dist/**"]);
    assert.ok(effTrusted.warnings.some((w) => w.includes("customInstructions")));
    assert.ok(effTrusted.warnings.some((w) => w.includes("ignorePaths")));

    // 3. 跨进程并发写入 + 裁剪，验证不丢最新记录且无损坏行
    fs.writeFileSync(
      path.join(tmpStateDir, "config.json"),
      JSON.stringify({ maxHistoryEntries: 20 }),
      "utf8"
    );
    const workerCode = `
      import { ReviewStore } from ${JSON.stringify(new URL("../dist/review-store.js", import.meta.url).href)};
      const store = new ReviewStore({ stateDir: process.env.STATE_DIR });
      const tag = process.env.WORKER_TAG;
      for (let i = 1; i <= 11; i++) {
        store.appendHistory({
          timestamp: new Date().toISOString(),
          jobId: tag + "_" + i,
          kind: "plan",
          mode: "structured",
          cwd: process.env.TARGET_CWD,
          threadId: "th_" + tag + "_" + i,
          model: "gpt-6.2-sol",
          status: "completed",
          verdict: "APPROVE",
          findingsCount: 0,
          p0Count: 0,
          p1Count: 0,
          p2Count: 0,
          durationMs: 10,
          summary: "ok",
          error: null,
        });
      }
    `;
    const runWorker = (tag, cwd) =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
          stdio: "pipe",
          windowsHide: true,
          env: { ...process.env, STATE_DIR: tmpStateDir, WORKER_TAG: tag, TARGET_CWD: cwd },
        });
        let stderr = "";
        p.stderr.on("data", (d) => (stderr += d.toString()));
        p.on("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`worker ${tag} failed: ${code} ${stderr}`))
        );
      });

    await Promise.all([runWorker("w1", tmpProjDir), runWorker("w2", REPO_ROOT)]);
    assert.ok(store.countHistory() > 0 && store.countHistory() <= 20);
    const entries = store.readHistory({ limit: 50 });
    assert.equal(entries.length, store.countHistory());
    // 确认每个 worker 的最后一条或近期记录都完整可读、无 JSON 截断
    assert.ok(entries.some((e) => e.jobId.startsWith("w1_")));
    assert.ok(entries.some((e) => e.jobId.startsWith("w2_")));
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
    fs.rmSync(tmpProjDir, { recursive: true, force: true });
  }
});

test("MCP stdio 端到端协议握手、工具列表与工具调用", async (t) => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-mcp-"));
  const proc = spawn(process.execPath, [MCP_SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      CODEX_BIN: process.execPath,
      AGY_CODEX_SPAWN_ARGS_JSON: JSON.stringify([MOCK_SERVER]),
      AGY_CODEX_IDLE_MS: "0",
      AGY_CODEX_STATE_DIR: tmpStateDir,
    },
  });

  const pending = new Map();
  const seenResponses = new Set();
  readline.createInterface({ input: proc.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    seenResponses.add(msg.id);
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p.resolve(msg);
    }
  });

  const send = (message) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const sendTool = (id, name, args) => send({ id, method: "tools/call", params: { name, arguments: args } });
  const cancelRequest = (requestId) => send({ method: "notifications/cancelled", params: { requestId } });
  const waitFor = async (predicate, message) => {
    const deadline = Date.now() + 8_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, message);
      await sleep(25);
    }
  };

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 10_000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
      });
      send({ id, method, params });
    });

  try {
    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "test-client", version: "1.0.0" },
      capabilities: {},
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "agy-codex-bridge");

    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const list = await rpc(2, "tools/list", {});
    const toolNames = list.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "codex_workflow",
      "codex_execute",
      "codex_execution_status",
      "codex_execution_cancel",
      "codex_health",
      "codex_review_plan",
      "codex_review_diff",
      "codex_review_status",
      "codex_review_cancel",
      "codex_review_followup",
      "codex_review_history",
    ]);

    const healthCall = await rpc(5, "tools/call", { name: "codex_health", arguments: {} });
    assert.equal(healthCall.result.isError, false);
    assert.equal(healthCall.result.structuredContent.ready, true);

    for (const workflowMode of [undefined, "agy-executes", "codex-executes"]) {
      const label = workflowMode ?? "default";
      await t.test(`MCP 在 ${label} 配置下可执行和审核`, async () => {
        const configPath = path.join(tmpStateDir, "config.json");
        const executionNetworkAccess = workflowMode === "codex-executes";
        if (workflowMode) fs.writeFileSync(configPath, JSON.stringify({ workflowMode, executionNetworkAccess }));
        else assert.equal(fs.existsSync(configPath), false);
        const cwd = path.join(tmpStateDir, label);
        execFileSync("git", ["init", "-q", cwd], { windowsHide: true });
        const call = async (name, args = {}) => {
          const { result } = await rpc(label + name, "tools/call", { name, arguments: args });
          assert.equal(result.isError, false, result.content[0].text);
          return result.structuredContent;
        };
        assert.deepEqual(await call("codex_workflow"), {
          executionSandbox: "workspace-write",
          executionNetworkAccess,
        });
        const plan = await call("codex_review_plan", { cwd, plan: "APPROVE_ME 端到端 MCP 调用测试", waitSeconds: 5 });
        assert.equal(plan.structured.verdict, "APPROVE");
        assert.equal(plan.rawText, "");
        const history = await call("codex_review_history", { cwd, limit: 5 });
        assert.equal(history.entries.length, 1);
        assert.equal(history.entries[0].verdict, "APPROVE");
        const execution = await call("codex_execute", { cwd, task: "Implement", waitSeconds: 8 });
        assert.equal(execution.status, "completed", execution.error);
        assert.equal(fs.readFileSync(path.join(cwd, "result.txt"), "utf8"), "executed\n");
        const diff = await call("codex_review_diff", { cwd, target: "uncommitted", waitSeconds: 5 });
        assert.equal(diff.status, "completed", diff.error);
        assert.equal(diff.structured.verdict, "BLOCK");
        assert.equal(diff.structured.findings[0].severity, "P1");
      });
    }

    const executionCwd = path.join(tmpStateDir, "execution-repo");
    execFileSync("git", ["init", "-q", executionCwd], { windowsHide: true });
    const resultFile = path.join(executionCwd, "result.txt");
    const lockFile = path.join(executionCwd, ".git", "agy-codex-bridge.execution.lock");
    const args = { cwd: executionCwd, task: "Implement", plan: "SLOW_TASK", waitSeconds: 10 };
    sendTool("early", "codex_execute", args);
    cancelRequest("early");
    // Cancel after the mock writes, before either the jobId or the turn/start response has arrived.
    sendTool(8, "codex_execute", { ...args, plan: "SLOW_TASK WITHHOLD_TURN_START_RESPONSE" });
    await waitFor(() => fs.existsSync(resultFile), "mock did not reach the execution turn");
    cancelRequest(8);
    const history = new ReviewStore({ stateDir: tmpStateDir });
    await waitFor(() => history.readHistory({ cwd: executionCwd }).some((entry) => entry.status === "cancelled"),
      "cancelled execution did not reach a terminal state");
    assert.equal(fs.existsSync(lockFile), false);
    fs.unlinkSync(resultFile);

    const start = await rpc(9, "tools/call", { name: "codex_execute", arguments: { ...args, waitSeconds: 0 } });
    const jobId = start.result.structuredContent.jobId;
    assert.ok(jobId);
    const { waitFile, waitScript } = start.result.structuredContent;
    assert.ok(fs.existsSync(waitFile));
    assert.doesNotMatch(start.result.content[0].text, /[{}]/);
    const notification = promisify(execFile)(process.execPath, [waitScript, waitFile], { timeout: 12_000, windowsHide: true });
    const progress = await rpc("compact", "tools/call", { name: "codex_execution_status", arguments: { jobId, compact: true } });
    assert.equal(progress.result.structuredContent.jobId, jobId);
    assert.deepEqual(progress.result.structuredContent, { jobId, status: "running" });
    assert.equal(progress.result.content[0].text, jobId + " running");
    const fallback = await rpc("default-poll", "tools/call", { name: "codex_execution_status", arguments: { jobId } });
    assert.deepEqual(fallback.result.structuredContent, progress.result.structuredContent);
    assert.equal("commands" in progress.result.structuredContent, false);
    sendTool("poll", "codex_execution_status", { jobId, waitSeconds: 10 });
    cancelRequest("poll");
    // A late cancellation for the already-replied execution RPC also leaves the job running.
    cancelRequest(9);
    const { stdout, stderr } = await notification;
    assert.equal(stdout.trim(), jobId + " 可以读取结果。");
    assert.equal(stderr, "");
    assert.equal(fs.existsSync(waitFile), false);
    const finish = await rpc(10, "tools/call", { name: "codex_execution_status", arguments: { jobId, waitSeconds: 9 } });
    assert.equal(finish.result.structuredContent.status, "completed", finish.result.structuredContent.error);
    assert.ok(Array.isArray(finish.result.structuredContent.commands));
    assert.ok(finish.result.structuredContent.changes);
    assert.equal(fs.readFileSync(resultFile, "utf8"), "executed\n");
    for (const id of ["early", 8, "poll"]) assert.equal(seenResponses.has(id), false);
  } finally {
    proc.stdin.end();
    await new Promise((resolve) => proc.once("exit", resolve));
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});
