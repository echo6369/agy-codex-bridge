import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "agy-codex-bridge");

const filesToCopy = ["plugin.json", "mcp_config.json", "package.json", "README.md"];
const dirsToCopy = ["dist", "skills", "agents", "rules", "assets"];

/**
 * 递归同步单个子目录：原地覆盖新文件，并删除目标中已不存在于源目录的过期文件/空目录。
 * 这样既不会删除顶层插件目录（规避 Windows 下运行中 MCP 进程占用 cwd 报 EPERM），也能杜绝旧产物残留。
 */
function syncDirExact(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  // 1. 清理目标目录中的过期条目
  for (const dstEntry of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!srcNames.has(dstEntry.name)) {
      fs.rmSync(path.join(dstDir, dstEntry.name), { recursive: true, force: true });
    }
  }

  // 2. 递归同步当前目录
  for (const entry of srcEntries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (fs.existsSync(dstPath) && !fs.statSync(dstPath).isDirectory()) {
        fs.rmSync(dstPath, { force: true });
      }
      syncDirExact(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

// 若此前存在符号链接/目录联接，先解除再建真实目录（AGY 在 Windows 下会跳过 NTFS Junction）
if (fs.existsSync(targetDir)) {
  const stat = fs.lstatSync(targetDir);
  if (stat.isSymbolicLink()) {
    fs.unlinkSync(targetDir);
  }
}

fs.mkdirSync(targetDir, { recursive: true });

for (const file of filesToCopy) {
  const src = path.join(repoRoot, file);
  const dst = path.join(targetDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dst);
  } else if (fs.existsSync(dst)) {
    fs.rmSync(dst, { force: true });
  }
}

for (const dir of dirsToCopy) {
  const src = path.join(repoRoot, dir);
  const dst = path.join(targetDir, dir);
  if (fs.existsSync(src)) {
    syncDirExact(src, dst);
  } else if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }
}

console.log(`[install:local] 已精确同步插件到: ${targetDir}`);
