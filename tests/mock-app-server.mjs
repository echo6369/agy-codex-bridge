import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

let threadSeq = 1;
let turnSeq = 1;
const activeTimers = new Map();
const serverReqLog = [];
const executionThreads = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n", "utf8");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendNotif(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // 客户端对我们发出的 ServerRequest 的回复
  if (msg.id !== undefined && !msg.method) {
    serverReqLog.push(msg);
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "initialized") return;

  if (method === "initialize") {
    sendResult(id, {
      userAgent: "mock-codex-app-server/0.171.0-test",
      codexHome: "/mock/.codex",
      platformFamily: "windows",
      platformOs: "windows",
    });
    return;
  }

  if (method === "account/read") {
    // 复现 Phase 0 实测场景：requiresOpenaiAuth=false 且 account=null
    sendResult(id, { requiresOpenaiAuth: false, account: null });
    return;
  }

  if (method === "model/list") {
    sendResult(id, {
      data: [
        {
          id: "gpt-6.2-sol",
          isDefault: true,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
      ],
    });
    return;
  }

  if (method === "command/exec") {
    const [bin, ...args] = params.command ?? [];
    if (params.sandboxPolicy?.type !== "readOnly" || params.sandboxPolicy.networkAccess !== false ||
        bin !== "git" || !args.includes("--no-optional-locks") || !args.includes("core.fsmonitor=false")) {
      send({ jsonrpc: "2.0", id, error: { code: -32001, message: "incorrect Git preflight sandbox" } });
      return;
    }
    try {
      const stdout = execFileSync(bin, args, {
        cwd: params.cwd, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      sendResult(id, { exitCode: 0, stdout });
    } catch (error) {
      sendResult(id, { exitCode: error.status ?? 1, stdout: "" });
    }
    return;
  }

  if (method === "thread/start") {
    const executionSandbox =
      params.sandbox === "workspace-write" || params.sandbox === "danger-full-access"
        ? params.sandbox
        : null;
    const threadId = `mock-${executionSandbox ? "execution" : "thread"}-${threadSeq++}`;
    const networkAccess = params.config?.sandbox_workspace_write?.network_access === true;
    if (executionSandbox) executionThreads.set(threadId, { cwd: params.cwd, sandbox: executionSandbox, networkAccess });
    sendResult(id, {
      thread: { id: threadId },
      model: params.model || "gpt-6.2-sol",
      modelProvider: "mock",
      cwd: params.cwd || process.cwd(),
      approvalPolicy: params.approvalPolicy || "never",
      approvalsReviewer: "user",
      sandbox: executionSandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : executionSandbox === "workspace-write"
          ? { type: "workspaceWrite", networkAccess, writableRoots: [params.cwd] }
          : { type: "readOnly", networkAccess: false },
    });
    sendNotif("thread/started", { thread: { id: threadId } });
    return;
  }

  if (method === "turn/start") {
    const threadId = params.threadId;
    const text = params.input?.[0]?.text || "";

    if (text.includes("CRASH_NOW")) {
      process.stderr.write("mock fatal crash triggered\n");
      process.exit(2);
    }

    const turnId = `mock-turn-${turnSeq++}`;
    const executionInfo = executionThreads.get(threadId);
    const executionCwd = executionInfo?.cwd;
    let executionResult = null;
    if (executionInfo) {
      const validSandbox = executionInfo.sandbox === "danger-full-access"
        ? params.sandboxPolicy?.type === "dangerFullAccess" && params.approvalPolicy === "never"
        : params.sandboxPolicy?.type === "workspaceWrite" &&
          params.sandboxPolicy.networkAccess === executionInfo.networkAccess &&
          params.approvalPolicy === "never" &&
          params.sandboxPolicy.writableRoots?.join() === executionInfo.cwd;
      if (!validSandbox) {
        send({ jsonrpc: "2.0", id, error: { code: -32001, message: "incorrect execution sandbox" } });
        return;
      }
    }
    if (!text.includes("WITHHOLD_TURN_START_RESPONSE")) {
      sendResult(id, { turn: { id: turnId, status: "inProgress" } });
    }
    sendNotif("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });

    if (text.includes("CRASH_AFTER_START")) {
      setTimeout(() => {
        process.stderr.write("mock crash mid-turn\n");
        process.exit(3);
      }, 60);
      return;
    }

    if (text.includes("TRIGGER_APPROVAL_REQUEST")) {
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "item/fileChange/requestApproval",
        params: { threadId, turnId, itemId: "fc-1" },
      });
    }
    if (executionCwd) {
      const target = path.join(executionCwd, "result.txt");
      executionResult = {
        outcome: fs.existsSync(target) ? "unchanged" : "implemented",
        summary: "Implemented the plan and ran the test command.",
      };
      if (text.includes("EXECUTION_BLOCKED")) {
        executionResult = { outcome: "blocked", summary: "Could not write the requested file." };
      } else {
        fs.writeFileSync(target, "executed\n");
      }
      if (text.includes("CHANGE_DIRTY")) fs.appendFileSync(path.join(executionCwd, "tracked.txt"), "execution edit\n");
      if (text.includes("BACKGROUND_TASK")) {
        const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore", windowsHide: true,
        });
        fs.writeFileSync(path.join(executionCwd, "worker.pid"), String(worker.pid));
        worker.unref();
        if (text.includes("CRASH_WITH_WORKER")) process.exit(3);
      }
      sendNotif("item/completed", {
        threadId, turnId, item: { type: "commandExecution", command: "test command", exitCode: 0 },
      });
    }

    const interruptMode = text.includes("INTERRUPT_FAIL")
      ? "fail"
      : text.includes("INTERRUPT_SLOW")
        ? "slow"
        : "normal";

    const delayMs =
      text.includes("SLOW_TASK") || interruptMode !== "normal" ? 4000 : 30;
    const timer = setTimeout(() => {
      activeTimers.delete(turnId);
      const resultObj = {
        verdict: text.includes("APPROVE_ME") ? "APPROVE" : "BLOCK",
        summary: text.includes("APPROVE_ME")
          ? "方案逻辑清晰，未发现阻断性问题。"
          : "发现 1 个高优先级安全缺陷，建议先修复。",
        findings: text.includes("APPROVE_ME")
          ? []
          : [
              {
                severity: "P1",
                file: "(plan)",
                line: "",
                issue: "缺少重试上限可能导致死循环。",
                suggestion: "增加最大重试轮数与超时熔断。",
              },
            ],
      };

      sendNotif("item/completed", {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage",
          id: `msg-${turnId}`,
          text: executionCwd ? JSON.stringify(executionResult)
            : text.includes("INVALID_STRUCTURED") ? "I could not inspect the files."
              : JSON.stringify(resultObj),
        },
      });
      sendNotif("turn/completed", {
        threadId,
        turn: { id: turnId, status: "completed" },
      });
    }, delayMs);

    activeTimers.set(turnId, { timer, threadId, interruptMode });
    return;
  }

  if (method === "review/start") {
    const threadId = params.threadId;
    const turnId = `mock-review-turn-${turnSeq++}`;
    sendResult(id, {
      reviewThreadId: threadId,
      turn: { id: turnId, status: "inProgress" },
    });
    sendNotif("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });

    const timer = setTimeout(() => {
      activeTimers.delete(turnId);
      const reviewText = [
        "Native review detected a regression in math.js.",
        "",
        "Full review comments:",
        "",
        "- [P1] Return quotient instead of product — src/math.js:2-2",
        "  divide() multiplies instead of dividing.",
        "",
        "- [P2] Restore zero-division guard — src/math.js:1-3",
        "  Throw Error when divisor is 0.",
      ].join("\n");

      sendNotif("item/completed", {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: { type: "commandExecution", id: "cmd-1", exitCode: 0 },
      });
      sendNotif("item/completed", {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: { type: "exitedReviewMode", id: "exit-1", review:
          params.target?.instructions === "UNRECOGNIZED_REVIEW"
            ? "I could not complete the review because the repository was unavailable."
            : reviewText },
      });
      sendNotif("turn/completed", {
        threadId,
        turn: { id: turnId, status: "completed" },
      });
    }, 30);

    activeTimers.set(turnId, { timer, threadId });
    return;
  }

  if (method === "turn/interrupt") {
    const entry = activeTimers.get(params.turnId);
    if (entry) {
      if (entry.interruptMode === "fail") {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32001, message: "mock interrupt temporarily rejected" },
        });
        return;
      }
      clearTimeout(entry.timer);
      activeTimers.delete(params.turnId);
      sendResult(id, {});
      const delay = entry.interruptMode === "slow" ? 200 : 15;
      setTimeout(() => {
        sendNotif("turn/completed", {
          threadId: entry.threadId,
          turn: { id: params.turnId, status: "interrupted" },
        });
      }, delay);
    } else {
      sendResult(id, {});
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Unknown mock method: ${method}` },
  });
});

rl.on("close", () => {
  for (const { timer } of activeTimers.values()) clearTimeout(timer);
  process.exit(0);
});
