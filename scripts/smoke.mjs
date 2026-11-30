import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mcpEntry = path.join(repoRoot, "dist", "mcp-server.js");
const withPlan = process.argv.includes("--with-plan");

const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-smoke-state-"));
const tmpCleanRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-smoke-repo-"));

execFileSync("git", ["-C", tmpCleanRepo, "init", "-b", "main"], { stdio: "ignore", windowsHide: true });
execFileSync("git", ["-C", tmpCleanRepo, "config", "user.email", "smoke@example.com"], { stdio: "ignore", windowsHide: true });
execFileSync("git", ["-C", tmpCleanRepo, "config", "user.name", "Smoke"], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(path.join(tmpCleanRepo, "README.md"), "# clean\n", "utf8");
execFileSync("git", ["-C", tmpCleanRepo, "add", "README.md"], { stdio: "ignore", windowsHide: true });
execFileSync("git", ["-C", tmpCleanRepo, "commit", "-m", "init"], { stdio: "ignore", windowsHide: true });

const proc = spawn(process.execPath, [mcpEntry], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: {
    ...process.env,
    AGY_CODEX_STATE_DIR: tmpStateDir,
  },
});

const pending = new Map();
readline.createInterface({ input: proc.stdout }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const entry = pending.get(msg.id);
  if (entry) {
    pending.delete(msg.id);
    entry.resolve(msg);
  }
});

let stderrBuf = "";
proc.stderr.on("data", (d) => {
  stderrBuf += d.toString("utf8");
});

function rpc(id, method, params = {}, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Smoke RPC timeout: ${method}`)), timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(t);
        resolve(v);
      },
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", "utf8");
  });
}

try {
  const init = await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    clientInfo: { name: "agy-codex-smoke", version: "0.1.0" },
    capabilities: {},
  });
  assert.equal(init.result.serverInfo.name, "agy-codex-bridge");
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const list = await rpc(2, "tools/list", {});
  assert.equal(list.result.tools.length, 11);
  console.log(`[smoke] 1/3 tools/list OK (${list.result.tools.length} tools)`);

  const health = await rpc(3, "tools/call", { name: "codex_health", arguments: {} });
  assert.equal(health.result.isError, false);
  const h = health.result.structuredContent;
  assert.equal(h.ready, true, `Codex 未就绪: ${JSON.stringify(h.notes)}`);
  console.log(
    `[smoke] 2/3 codex_health OK: ${h.binary?.version} (${h.binary?.source}), handshake=${h.handshakeMs}ms, defaultModel=${h.defaultModel}`
  );

  const noopDiff = await rpc(4, "tools/call", {
    name: "codex_review_diff",
    arguments: { cwd: tmpCleanRepo, target: "uncommittedChanges" },
  });
  assert.equal(noopDiff.result.isError, false);
  const d = noopDiff.result.structuredContent;
  assert.equal(d.mode, "short-circuit:uncommittedChanges");
  assert.equal(d.structured.verdict, "APPROVE");
  assert.equal(d.rawText, "");
  console.log(`[smoke] 3/3 clean-worktree short-circuit OK (${d.durationMs}ms)`);

  if (withPlan) {
    const plan = await rpc(5, "tools/call", {
      name: "codex_review_plan",
      arguments: {
        cwd: tmpCleanRepo,
        effort: "low",
        waitSeconds: 60,
        plan: "仅新增一条只读健康检查端点 GET /healthz 返回 { ok: true }。",
      },
    });
    assert.equal(plan.result.isError, false);
    const p = plan.result.structuredContent;
    assert.equal(p.status, "completed");
    assert.equal(p.rawText, "");
    console.log(`[smoke] +plan live review OK: verdict=${p.structured?.verdict} (${p.durationMs}ms)`);
  }
} finally {
  proc.stdin.end();
  await new Promise((r) => proc.once("exit", r));
  fs.rmSync(tmpStateDir, { recursive: true, force: true });
  fs.rmSync(tmpCleanRepo, { recursive: true, force: true });
  if (stderrBuf.trim()) {
    console.log(`[smoke] stderr tail: ${stderrBuf.trim().slice(-200)}`);
  }
}
