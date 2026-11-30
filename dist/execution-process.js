import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);
function quoteWindowsArg(arg) {
    return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}
function signalGroup(pid, signal) {
    try {
        process.kill(-pid, signal);
        return true;
    }
    catch (error) {
        if (error.code === "ESRCH")
            return false;
        throw error;
    }
}
async function groupIsStopped(pid) {
    if (!signalGroup(pid, 0))
        return true;
    // Orphaned zombies can retain their PGID in containers until PID 1 reaps them.
    const { stdout } = await exec("ps", ["-A", "-o", "pgid=", "-o", "stat="], { timeout: 1000 });
    const members = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/))
        .filter(([group]) => Number(group) === pid);
    return members.length > 0 && members.every(([, status]) => status?.startsWith("Z"));
}
export class ExecutionProcess {
    child;
    scratch;
    exited;
    constructor(child, scratch) {
        this.child = child;
        this.scratch = scratch;
        this.exited = new Promise((resolve) => {
            child.once("exit", resolve);
            child.once("error", () => { if (!child.pid)
                resolve(null); });
        });
    }
    static spawn(binPath, args, env) {
        if (process.platform !== "win32") {
            return new ExecutionProcess(spawn(binPath, args, { env, detached: true }));
        }
        const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
        const script = fileURLToPath(new URL("./windows-execution-job.ps1", import.meta.url));
        fs.accessSync(script, fs.constants.R_OK);
        const isBatch = /\.(cmd|bat)$/i.test(binPath);
        const application = isBatch ? path.join(systemRoot, "System32", "cmd.exe") : binPath;
        const argv = [binPath, ...args].map(quoteWindowsArg).join(" ");
        const commandLine = isBatch ? `${quoteWindowsArg(application)} /d /s /c "${argv}"` : argv;
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-job-"));
        try {
            const child = spawn(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:AGY_CODEX_JOB_SCRIPT)))"], {
                windowsHide: true,
                env: {
                    ...env,
                    AGY_CODEX_JOB_SCRIPT: script,
                    AGY_CODEX_JOB_APPLICATION: application,
                    AGY_CODEX_JOB_COMMAND_LINE: commandLine,
                    AGY_CODEX_JOB_STOP_PATH: path.join(scratch, "stop"),
                    AGY_CODEX_JOB_HOST_PID: String(process.pid),
                },
            });
            return new ExecutionProcess(child, scratch);
        }
        catch (error) {
            fs.rmSync(scratch, { recursive: true, force: true });
            throw error;
        }
    }
    async close() {
        const { child } = this;
        child.stdin.end();
        try {
            if (this.scratch) {
                if (child.exitCode === null && child.signalCode === null) {
                    await fs.promises.writeFile(path.join(this.scratch, "stop"), "");
                }
                const timeout = new AbortController();
                try {
                    const result = await Promise.race([this.exited, sleep(7000, null, { signal: timeout.signal })]);
                    if (child.pid && result !== 0) {
                        this.stopOnHostExit();
                        throw new Error("Windows Job Object 未确认执行进程组已退出。");
                    }
                }
                finally {
                    timeout.abort();
                }
                return;
            }
            const pid = child.pid;
            if (!pid)
                return;
            const timeout = new AbortController();
            try {
                await Promise.race([this.exited, sleep(1000, null, { signal: timeout.signal })]);
            }
            finally {
                timeout.abort();
            }
            signalGroup(pid, "SIGKILL");
            const deadline = Date.now() + 4000;
            while (!(await groupIsStopped(pid))) {
                if (Date.now() >= deadline)
                    throw new Error("未能确认 Codex 执行进程组已退出。");
                await sleep(25);
            }
        }
        finally {
            if (this.scratch)
                await fs.promises.rm(this.scratch, { recursive: true, force: true }).catch(() => { });
        }
    }
    stopOnHostExit() {
        const pid = this.child.pid;
        if (!pid)
            return;
        try {
            if (this.scratch)
                this.child.kill("SIGKILL"); // Closing the supervisor's job handle kills its members.
            else
                signalGroup(pid, "SIGKILL");
        }
        catch {
            // Last resort on host exit. The execution lock remains on disk.
        }
    }
}
