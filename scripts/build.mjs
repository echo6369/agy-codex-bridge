import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "dist");
const check = process.argv.includes("--check");
const output = check ? fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-build-")) : dist;

try {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", output], {
    cwd: root, stdio: "inherit", windowsHide: true,
  });
  const jobScript = "windows-execution-job.ps1";
  fs.copyFileSync(path.join(root, "src", jobScript), path.join(output, jobScript));
  if (check) {
    const generated = new Set(fs.readdirSync(output));
    const distributed = new Set(fs.readdirSync(dist));
    const mismatches = [...new Set([...generated, ...distributed])].filter((file) =>
      !generated.has(file) || !distributed.has(file) ||
      !fs.statSync(path.join(dist, file)).isFile() ||
      !fs.readFileSync(path.join(output, file)).equals(fs.readFileSync(path.join(dist, file))),
    );
    if (mismatches.length) {
      console.error("dist/ 与源码构建结果不同，请运行 npm run build 并清理过期文件：" + mismatches.join(", "));
      process.exitCode = 1;
    }
  }
} finally {
  if (check) fs.rmSync(output, { recursive: true, force: true });
}
