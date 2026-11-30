import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { createConnection, createServer } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { CodexExecutionService } from "./execution-service.js";
import { clampWaitMs } from "./review-service.js";
import { ReviewStore } from "./review-store.js";
const validId = /^exec_[a-f0-9]{16}$/;
class ExitedWorkerError extends Error {
}
function activePath(store, id) {
    if (!validId.test(id))
        throw new Error("执行任务编号无效。");
    return path.join(store.stateDir, "active-executions", id + ".json");
}
// The OS stops accepting connections when the worker dies, even if its PID is reused.
function workerSocket(id) {
    return process.platform === "win32" ? `\\\\.\\pipe\\agy-codex-${id}` : `/tmp/agy-codex-${id}.sock`;
}
async function confirmWorker(job, recordPath) {
    const lost = () => new ExitedWorkerError("后台执行进程已退出或无法确认身份，请核对工作区和执行锁。");
    if (job.identity === "socket") {
        await new Promise((resolve, reject) => {
            const socket = createConnection(workerSocket(job.jobId));
            socket.once("connect", () => { socket.destroy(); resolve(); });
            socket.once("error", () => reject(lost()));
            socket.setTimeout(2000, () => { socket.destroy(); reject(lost()); });
        });
        return;
    }
    // Older workers did not publish a socket. Check both their command line and launch time.
    const { mtimeMs } = await fs.stat(recordPath);
    const exec = promisify(execFile);
    let command;
    let started;
    try {
        if (process.platform === "win32") {
            const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
                `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${job.pid}'; if (!$p) { exit 1 }; ` +
                    "[Console]::WriteLine(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()); [Console]::Write($p.CommandLine)"], { windowsHide: true, timeout: 5000 });
            const [time, ...args] = result.stdout.trim().split(/\r?\n/);
            started = Number(time);
            command = args.join(" ");
        }
        else {
            const result = await exec("ps", ["-ww", "-p", String(job.pid), "-o", "lstart=", "-o", "args="], { env: { ...process.env, LC_ALL: "C" }, timeout: 5000 });
            const line = result.stdout.trim();
            started = Date.parse(line.slice(0, 24));
            command = line.slice(24).trim();
        }
    }
    catch {
        throw lost();
    }
    if (!(started <= mtimeMs) || !/[\\/]background-execution\.js"?\s+"?--worker"?$/.test(command))
        throw lost();
}
async function readActive(store, id, cwd) {
    try {
        const job = JSON.parse(await fs.readFile(activePath(store, id), "utf8"));
        if (job.jobId !== id || !Number.isSafeInteger(job.pid) || job.pid <= 0)
            throw new Error("执行任务记录损坏。");
        if (cwd && path.relative(cwd, job.cwd) !== "")
            return undefined;
        try {
            process.kill(job.pid, 0);
        }
        catch (error) {
            if (error.code === "ESRCH")
                throw new ExitedWorkerError("后台执行进程已退出，请核对工作区和执行锁。");
            throw error;
        }
        await confirmWorker(job, activePath(store, id));
        return job;
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    }
}
export class BackgroundExecution {
    store;
    options;
    local;
    recent = new Map();
    constructor(store, options) {
        this.store = store;
        this.options = options;
        this.local = new CodexExecutionService(store, options);
    }
    async execute(input, signal) {
        signal?.throwIfAborted();
        // Choose the recovery and patch lifetime once, at dispatch.
        if (this.store.loadGlobalConfig().enableHistoryLog === false)
            return this.local.execute(input, signal, false);
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--worker"], {
            detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        const stop = () => { if (child.connected)
            child.send?.({ cancel: true }, () => { }); };
        signal?.addEventListener("abort", stop, { once: true });
        try {
            const initial = await new Promise((resolve, reject) => {
                child.on("error", reject);
                child.once("exit", () => reject(new Error("后台进程在交接前退出，请按工作区查询原任务。")));
                child.on("message", (msg) => {
                    if (msg.error)
                        reject(new Error(msg.error));
                    if (msg.job)
                        resolve(msg.job);
                    if (msg.result) {
                        this.recent.set(msg.result.jobId, msg.result);
                        if (this.recent.size > 30)
                            this.recent.delete(this.recent.keys().next().value);
                    }
                });
                child.send?.({ input, options: this.options, stateDir: this.store.stateDir }, (err) => { if (err)
                    reject(err); });
            });
            if (initial.finishedAt || !input.waitSeconds)
                return initial;
            return await this.status(initial.jobId, input.waitSeconds, signal);
        }
        finally {
            signal?.removeEventListener("abort", stop);
            child.unref();
            child.channel?.unref();
        }
    }
    async status(id, waitSeconds = 0, signal) {
        const end = Date.now() + clampWaitMs(waitSeconds);
        for (;;) {
            const job = await this.findBackgroundJob(id);
            if (!job)
                return this.local.status(id, Math.max(0, (end - Date.now()) / 1000), signal);
            if (job.finishedAt || Date.now() >= end || signal?.aborted)
                return job;
            await sleep(Math.min(200, end - Date.now()), undefined, { signal });
        }
    }
    async cancel(id) {
        const job = await this.findBackgroundJob(id);
        if (!job)
            return this.local.cancel(id);
        if (job.finishedAt)
            return job;
        const cancelFile = activePath(this.store, id) + ".cancel";
        await fs.writeFile(cancelFile, "", { mode: 0o600 });
        try {
            return await this.status(id, 5);
        }
        finally {
            const active = await readActive(this.store, id).catch((error) => {
                if (!(error instanceof ExitedWorkerError))
                    throw error;
            });
            if (!active)
                await fs.rm(cancelFile, { force: true });
        }
    }
    finished(id) {
        return this.recent.get(id) ?? this.local.readFinishedJob(id);
    }
    async findBackgroundJob(id) {
        const result = this.finished(id);
        if (result)
            return result;
        try {
            return await readActive(this.store, id);
        }
        catch (error) {
            if (error instanceof ExitedWorkerError) {
                // The worker may have saved the result between the first lookup and the PID check.
                const saved = this.finished(id);
                if (saved)
                    return saved;
            }
            throw error;
        }
    }
    async activeIn(cwd) {
        const root = await fs.realpath(cwd);
        const dir = path.join(this.store.stateDir, "active-executions");
        const files = await fs.readdir(dir).catch((err) => {
            if (err.code === "ENOENT")
                return [];
            throw err;
        });
        const ids = new Set();
        for (const file of files.filter((f) => /^exec_[a-f0-9]{16}\.json$/.test(f))) {
            const id = file.slice(0, -5);
            try {
                if (await readActive(this.store, id, root) && !this.finished(id))
                    ids.add(id);
            }
            catch (error) {
                // Discovery can skip exited workers without changing their workspace locks.
                if (!(error instanceof ExitedWorkerError))
                    throw error;
            }
        }
        for (const id of this.local.activeIn(root))
            ids.add(id);
        return [...ids];
    }
    close() { return this.local.close(); }
    stopOnHostExit() { this.local.stopOnHostExit(); }
}
async function worker(message) {
    const store = new ReviewStore({ stateDir: message.stateDir });
    const service = new CodexExecutionService(store, message.options);
    const controller = new AbortController();
    let id;
    const cancel = () => { controller.abort(); if (id)
        void service.cancel(id).catch(() => { }); };
    process.on("message", (msg) => { if (msg.cancel)
        cancel(); });
    process.once("SIGTERM", cancel);
    process.once("SIGINT", cancel);
    process.once("exit", () => service.stopOnHostExit());
    const send = (data) => { if (process.connected)
        process.send?.(data, () => { }); };
    let file;
    const identity = createServer((socket) => socket.end());
    try {
        await fs.mkdir(path.join(store.stateDir, "active-executions"), { recursive: true, mode: 0o700 });
        let job = await service.execute({ ...message.input, waitSeconds: 0 }, controller.signal, true);
        id = job.jobId;
        if (!job.finishedAt) {
            await new Promise((resolve, reject) => {
                identity.once("error", reject);
                identity.listen(workerSocket(job.jobId), resolve);
            });
            file = activePath(store, id);
            const record = { jobId: id, cwd: job.cwd, status: job.status, finishedAt: null, pid: process.pid, identity: "socket", waitFile: job.waitFile };
            await fs.writeFile(file + ".tmp", JSON.stringify(record), { flag: "wx", mode: 0o600 });
            await fs.rename(file + ".tmp", file);
        }
        send({ job });
        let publishedStatus = job.status;
        while (!job.finishedAt) {
            if (file && await fs.stat(file + ".cancel").then(() => true, (err) => {
                if (err.code === "ENOENT")
                    return false;
                throw err;
            }))
                job = await service.cancel(id);
            if (!job.finishedAt)
                job = await service.status(id, 0.25);
            if (file && !job.finishedAt && publishedStatus !== job.status) {
                await fs.writeFile(file + ".tmp", JSON.stringify({ jobId: id, cwd: job.cwd, status: job.status,
                    finishedAt: null, pid: process.pid, identity: "socket", waitFile: job.waitFile }), { mode: 0o600 });
                await fs.rename(file + ".tmp", file);
                publishedStatus = job.status;
            }
        }
        send({ result: job });
    }
    catch (err) {
        send({ error: err.message });
    }
    finally {
        await service.close();
        if (identity.listening)
            identity.close();
        if (file)
            for (const suffix of ["", ".tmp", ".cancel"])
                await fs.rm(file + suffix, { force: true });
        if (process.connected)
            process.disconnect();
    }
}
if (process.argv[2] === "--worker" && process.send && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.once("message", worker);
}
