import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
// AGY runs this as a background command and receives its completion notification.
const file = process.argv[2] ?? "";
const marker = /^agy-(\d+)-(exec_[a-f0-9]{16})\.wait$/.exec(path.basename(file));
if (!marker || !path.isAbsolute(file))
    throw new Error("等待标记无效。");
const deadline = Date.now() + 35 * 60_000;
try {
    for (;;) {
        try {
            await fs.access(file);
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
            break;
        }
        if (Date.now() >= deadline)
            throw new Error("等待超过时限");
        process.kill(Number(marker[1]), 0);
        await sleep(2000);
    }
    console.log(marker[2] + " 可以读取结果。");
}
catch {
    console.error(marker[2] + " 本地等待已中断，请查询原任务状态。");
    process.exitCode = 1;
}
