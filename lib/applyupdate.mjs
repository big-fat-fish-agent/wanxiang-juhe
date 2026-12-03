// 一键更新执行器：由 server 在下载+解压后拉起，负责停旧服务、覆盖文件、重启
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const [srcDir, root, parentPid] = process.argv.slice(2);
const logPath = path.join(root, 'data', 'update.log');
const say = (m) => {
  try {
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${m}\n`);
  } catch {}
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  say(`applyupdate start: src=${srcDir} root=${root} pid=${parentPid || '-'}`);
  await sleep(900);
  if (parentPid) {
    try {
      execFileSync('taskkill', ['/PID', String(parentPid), '/F', '/T'], { stdio: 'ignore' });
      say('已结束旧服务进程');
    } catch {
      say('旧进程已退出或无法结束，继续');
    }
  }
  await sleep(600);
  for (const d of ['public', 'lib', 'tools', 'assets']) {
    const dst = path.join(root, d);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
      say(`清空 ${d}`);
    }
  }
  for (const d of ['public', 'lib', 'tools', 'assets']) {
    const s = path.join(srcDir, d);
    if (fs.existsSync(s)) {
      fs.cpSync(s, path.join(root, d), { recursive: true, force: true });
    }
  }
  for (const f of ['server.mjs', 'waker.mjs', 'package.json', 'README.md', 'update.ps1', '一键更新.bat']) {
    const s = path.join(srcDir, f);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(root, f));
  }
  const dd = path.join(srcDir, 'data');
  if (fs.existsSync(dd)) {
    for (const f of ['config.default.json', 'tag-categories.json', 'tag-index.json.gz']) {
      const s = path.join(dd, f);
      if (fs.existsSync(s)) fs.copyFileSync(s, path.join(root, 'data', f));
    }
  }
  say('文件覆盖完成，准备重启');
  // 先敲一下唤醒器，让它按需拉起新的 server.mjs；唤醒器不在就直接拉起
  let woken = false;
  for (let i = 0; i < 20; i += 1) {
    try {
      await fetch('http://127.0.0.1:8787/api/version', { signal: AbortSignal.timeout(1500) });
      woken = true;
      break;
    } catch {
      await sleep(500);
    }
  }
  if (!woken) {
    const starter = path.join(root, 'waker.mjs');
    const file = fs.existsSync(starter) ? starter : path.join(root, 'server.mjs');
    const child = spawn(process.execPath, [file], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    say(`唤醒器没响应，已直接拉起 ${path.basename(file)} (pid ${child.pid})`);
  } else {
    say('已通过唤醒器重启服务');
  }
  try {
    fs.rmSync(srcDir, { recursive: true, force: true });
  } catch {}
  process.exit(0);
}

main().catch((e) => {
  say('applyupdate 失败: ' + (e && e.message));
  process.exit(1);
});
