// 万象聚合 · 唤醒器（waker）
// 常驻一个很小的代理进程：有人访问 http://127.0.0.1:8787 时才拉起真正的 server.mjs（跑到 8788），
// 页面关掉（或长时间没人访问）就把 server.mjs 关掉，避免那 150MB 常驻内存。

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proxyStatus } from './lib/proxy.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_PORT = Number(process.env.WAKER_PORT || 8787);
const CHILD_PORT = Number(process.env.WAKER_CHILD_PORT || 8788);
const IDLE_MS = Number(process.env.WAKER_IDLE_MS || 300000); // 没人访问多久后关闭子进程
const BYE_GRACE = 300; // 收到“页面关闭”后等这么久，确认没有别的标签页就立刻停
const STALE_MS = 45000; // 超过这么久没心跳就当作标签页已经没了（崩溃 / 强杀）

let child = null;
let childProxy = ''; // 子进程启动时注入的代理（空 = 直连）
let inflight = 0; // 正在处理的请求数（有请求时绝不重启子进程）

// 日志落盘，出问题时能查（超过 512KB 自动截断）
const LOG_FILE = path.join(DIR, 'data', 'waker.log');
function fileLog(line) {
  try {
    const st = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE) : null;
    if (st && st.size > 512 * 1024) fs.writeFileSync(LOG_FILE, '');
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* 日志失败不影响运行 */
  }
}
let starting = null;
let lastActivity = Date.now();
let byeTimer = null;
const pages = new Map(); // sid -> 最后心跳时间

const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const log = (...a) => {
  const line = `[${stamp()}] ` + a.join(' ');
  console.log(line);
  fileLog(line);
};

function childAlive() {
  return Boolean(child && child.exitCode === null);
}

async function waitReady(timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!childAlive()) throw new Error('子进程启动后立即退出');
    try {
      const r = await fetch(`http://127.0.0.1:${CHILD_PORT}/api/status`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('子进程启动超时');
}

function ensureChild() {
  if (childAlive()) return Promise.resolve();
  if (starting) return starting;
  starting = (async () => {
    log('唤醒服务进程…');
    const nodeExe = process.execPath;
    // NODE_USE_ENV_PROXY 只在 Node 启动前生效，运行中改 process.env 没用，必须在这里注入
    let proxyUrl = '';
    try {
      const st = await proxyStatus(false);
      proxyUrl = st?.healthy ? st.effective || '' : '';
    } catch {
      proxyUrl = '';
    }
    const env = { ...process.env, PORT: String(CHILD_PORT) };
    if (proxyUrl) {
      env.NODE_USE_ENV_PROXY = '1';
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
      env.http_proxy = proxyUrl;
      env.https_proxy = proxyUrl;
      log('走代理：' + proxyUrl);
    } else {
      delete env.NODE_USE_ENV_PROXY;
      delete env.HTTP_PROXY;
      delete env.HTTPS_PROXY;
      delete env.http_proxy;
      delete env.https_proxy;
      log('直连（未检测到可用代理）');
    }
    childProxy = proxyUrl;
    child = spawn(nodeExe, ['server.mjs'], {
      cwd: DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (d) => fileLog('  ' + String(d).trimEnd()));
    child.stderr.on('data', (d) => fileLog('  [err] ' + String(d).trimEnd()));
    child.on('exit', (code, signal) => {
      log(`服务进程退出（code=${code}${signal ? ', signal=' + signal : ''}）`);
      child = null;
      childProxy = '';
    });
    await waitReady();
    log('服务进程已就绪');
  })().finally(() => {
    starting = null;
  });
  return starting;
}

function stopChild(reason, force = false) {
  if (!childAlive()) return;
  if (inflight > 0 && !force) {
    log(`还有 ${inflight} 个请求在跑，先不重启`);
    return;
  }
  log(`关闭服务进程：${reason}`);
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  child = null;
}

function scheduleStopIfIdle() {
  clearTimeout(byeTimer);
  byeTimer = setTimeout(() => {
    if (pages.size > 0) return;
    stopChild('页面已关闭');
  }, BYE_GRACE);
}

let proxyCheckedAt = 0;
let proxyNow = null;

async function currentProxy() {
  if (Date.now() - proxyCheckedAt < 30000 && proxyNow !== null) return proxyNow;
  proxyCheckedAt = Date.now();
  try {
    const st = await proxyStatus(false);
    proxyNow = st?.healthy ? st.effective || '' : '';
  } catch {
    proxyNow = '';
  }
  return proxyNow;
}

setInterval(async () => {
  // 清掉长时间没心跳的标签页（浏览器崩溃或被强杀时收不到 bye）
  const now = Date.now();
  for (const [sid, seen] of pages) {
    if (now - seen > STALE_MS) pages.delete(sid);
  }
  if (!childAlive()) return;
  if (pages.size > 0) return;
  const idle = now - lastActivity;
  if (idle > IDLE_MS) {
    stopChild(`空闲 ${Math.round(idle / 1000)}s`);
    return;
  }
  // 代理开/关变化后，没人用时重启子进程，让新代理（或直连）立刻生效
  let nowProxy = '';
  try {
    nowProxy = await currentProxy();
  } catch (err) {
    log('巡检出错：' + (err?.message || err));
    return;
  }
  if (nowProxy !== childProxy && idle > 15000 && pages.size === 0) {
    stopChild(nowProxy ? '代理已就绪，重启以启用' : '代理已关闭，重启为直连');
  }
}, 5000);

/* ------------------------------------------------------------- 代理转发 */

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function proxy(req, res) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_HEADERS.includes(k.toLowerCase())) headers[k] = v;
  }
  headers.host = `127.0.0.1:${CHILD_PORT}`;
  const up = http.request(
    { host: '127.0.0.1', port: CHILD_PORT, method: req.method, path: req.url, headers },
    (upRes) => {
      const out = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (!HOP_HEADERS.includes(k.toLowerCase())) out[k] = v;
      }
      res.writeHead(upRes.statusCode || 502, out);
      upRes.pipe(res);
    }
  );
  up.setTimeout(300000, () => up.destroy(new Error('上游超时')));
  up.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: '服务未就绪：' + err.message } }));
    } else {
      res.end();
    }
  });
  req.pipe(up);
}

/* ------------------------------------------------------------- 唤醒器接口 */

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 4096) data = data.slice(0, 4096);
    });
    req.on('end', () => resolve(data.trim()));
    req.on('error', () => resolve(''));
  });
}

async function handleWaker(req, res, url) {
  lastActivity = Date.now();
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  if (url.startsWith('/__waker/ping')) {
    const sid = (await readBody(req)).slice(0, 64);
    if (sid) pages.set(sid, Date.now());
    clearTimeout(byeTimer);
    return json(200, { ok: true, pages: pages.size, awake: childAlive() });
  }
  if (url.startsWith('/__waker/bye')) {
    const sid = (await readBody(req)).slice(0, 64);
    if (sid) pages.delete(sid);
    if (pages.size === 0) scheduleStopIfIdle();
    return json(200, { ok: true, pages: pages.size });
  }
  if (url.startsWith('/__waker/state')) {
    return json(200, {
      pages: pages.size,
      sids: [...pages.entries()].map(([sid, seen]) => `${sid}:${Math.round((Date.now() - seen) / 1000)}s`),
      awake: childAlive(),
      idleFor: Math.round((Date.now() - lastActivity) / 1000),
      childPort: CHILD_PORT,
      idleTimeoutSec: Math.round(IDLE_MS / 1000),
    });
  }
  return json(404, { error: 'unknown waker endpoint' });
}

/* ------------------------------------------------------------- 主服务 */

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/__waker/')) return handleWaker(req, res, url);

  lastActivity = Date.now();
  inflight += 1;
  res.on('close', () => {
    inflight = Math.max(0, inflight - 1);
  });
  try {
    await ensureChild();
  } catch (err) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: '唤醒失败：' + err.message } }));
    return;
  }
  proxy(req, res);
});

// 同上：唤醒器这一层也要比浏览器更久
server.keepAliveTimeout = 72000;
server.headersTimeout = 73000;
server.listen(PUBLIC_PORT, '127.0.0.1', () => {
  log(`唤醒器已就绪 http://127.0.0.1:${PUBLIC_PORT}`);
  log(`服务进程按需启动（内部端口 ${CHILD_PORT}），空闲 ${Math.round(IDLE_MS / 1000)}s 或页面关闭后自动退出`);
});
// 端口被占 = 已经有一个唤醒器在跑，这个重复实例直接退出，别赖着
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    log(`端口 ${PUBLIC_PORT} 已被占用（多半是另一个唤醒器），这个重复实例退出`);
    process.exit(0);
  }
  log('唤醒器监听出错：' + (err?.stack || err));
});

function shutdown() {
  log('唤醒器退出，顺便关掉服务进程');
  stopChild('唤醒器退出');
  process.exit(0);
}
// 唤醒器自己不能挂：任何未捕获异常都记录下来继续跑
process.on('uncaughtException', (err) => log('未捕获异常：' + (err?.stack || err)));
process.on('unhandledRejection', (err) => log('未处理的 Promise 拒绝：' + (err?.stack || err)));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
