// 受控浏览器：用 Chrome/Edge 开一个独立配置的窗口，通过 CDP 直接读它内存里的 Cookie。
// 好处：浏览器不用关，httpOnly / v20 加密的 Cookie 也能拿到（CDP 给的是明文）。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.mjs';

const DEBUG_PORT = 9333;
const PROFILE = path.join(DATA_DIR, 'browser-profile');

let proc = null;
let wsUrl = '';

/** QQ 浏览器优先（国内主流），其次 Chrome，最后 Edge */
const QQ_KNOWN = [
  'G:\\QQ浏览器\\QQBrowser\\QQBrowser.exe',
  'C:\\Program Files (x86)\\Tencent\\QQBrowser\\QQBrowser.exe',
  'C:\\Program Files\\Tencent\\QQBrowser\\QQBrowser.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Tencent', 'QQBrowser', 'QQBrowser.exe'),
];

const CHROME_KNOWN = [
  path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
];

const EDGE_KNOWN = [
  path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
];

function regQuery(key, value) {
  try {
    const out = execFileSync('reg', ['query', key, '/v', value], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const m = out.match(/REG_SZ\s+(.+?)\s*$/m) || out.match(/REG_EXPAND_SZ\s+(.+?)\s*$/m);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function findQQ() {
  for (const key of ['HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\QQBrowser', 'HKLM\\SOFTWARE\\Tencent\\QQBrowser']) {
    const exe = regQuery(key, 'Exe');
    if (exe && fs.existsSync(exe)) return exe;
    const dir = regQuery(key, 'InstallDir');
    if (dir) {
      const p = path.join(dir, 'QQBrowser.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  for (const p of QQ_KNOWN) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function findBrowser() {
  const qq = findQQ();
  if (qq) return { exe: qq, label: 'QQ 浏览器' };
  for (const p of CHROME_KNOWN) {
    try {
      if (p && fs.existsSync(p)) return { exe: p, label: 'Chrome' };
    } catch {
      /* ignore */
    }
  }
  for (const p of EDGE_KNOWN) {
    try {
      if (p && fs.existsSync(p)) return { exe: p, label: 'Edge' };
    } catch {
      /* ignore */
    }
  }
  return { exe: '', label: '' };
}

async function versionInfo(timeout = 2500) {
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function browserStatus() {
  const b = findBrowser();
  return { running: Boolean(proc && proc.exitCode === null) || Boolean(wsUrl), exe: b.exe, label: b.label, port: DEBUG_PORT };
}

export async function openManaged(url, opts = {}) {
  // 默认禁止：这个函数会弹出一个真实的浏览器窗口，只有「用户主动抓 Cookie」或
  // 设置里显式打开 browserFallback 时才允许
  if (!opts.force && getConfig().pixiv?.browserFallback !== true) {
    throw new Error('受控浏览器已禁用（会弹窗，默认关闭）');
  }
  // 已经在跑：直接开个新标签页
  const browser = findBrowser();
  const info = await versionInfo();
  if (info?.webSocketDebuggerUrl) {
    wsUrl = info.webSocketDebuggerUrl;
    try {
      await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    } catch {
      /* 旧版 Chrome 只支持 GET */
      try {
        await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(url)}`);
      } catch {
        /* ignore */
      }
    }
    return { ok: true, reused: true, exe: browser.exe, label: browser.label };
  }

  const exe = opts.exe || browser.exe;
  if (!exe) throw new Error('没找到 QQ 浏览器 / Chrome / Edge，无法打开受控窗口');
  // 默认用独立的临时配置；传了 userDataDir 就用用户自己的配置（带着他原有的登录）
  const userDataDir = opts.userDataDir || PROFILE;
  if (!opts.userDataDir) fs.mkdirSync(userDataDir, { recursive: true });
  const extraArgs = [];
  if (opts.profileDir) extraArgs.push(`--profile-directory=${opts.profileDir}`);
  proc = spawn(
    exe,
    [
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${userDataDir}`,
      ...extraArgs,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      url,
    ],
    { detached: false, stdio: 'ignore', windowsHide: false }
  );
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const info2 = await versionInfo(1200);
    if (info2?.webSocketDebuggerUrl) {
      wsUrl = info2.webSocketDebuggerUrl;
      return { ok: true, reused: false, exe, label: browser.label };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('受控浏览器启动超时（可能被杀软拦截）');
}

function cdpCall(method, params = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    if (!wsUrl) return reject(new Error('受控浏览器没在运行，先点「打开网站」'));
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error('CDP 超时'));
    }, timeout);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id !== 1) return;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (msg.error) reject(new Error(msg.error.message || 'CDP 调用失败'));
      else resolve(msg.result);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('连不上受控浏览器'));
    });
  });
}

export async function captureFromBrowser(domain, opts = {}) {
  const force = opts.force !== false;
  const info = await versionInfo();
  if (!info?.webSocketDebuggerUrl) throw new Error('受控浏览器没打开（先点「打开网站」）');
  wsUrl = info.webSocketDebuggerUrl;
  const result = await cdpCall('Storage.getCookies', {});
  let ua = '';
  try {
    const v = await cdpCall('Browser.getVersion', {});
    ua = v?.userAgent || '';
  } catch {
    /* 拿不到 UA 也不影响 Cookie */
  }
  const cookies = (result.cookies || []).filter((c) => {
    const d = String(c.domain || '').replace(/^\./, '');
    const target = domain.replace(/^www\./, '');
    return d === target || d.endsWith('.' + target) || target.endsWith(d);
  });
  if (!cookies.length) throw new Error('受控浏览器里还没有这个站点的 Cookie（在里面登录一次再抓）');
  const jar = new Map();
  for (const c of cookies) jar.set(c.name, c.value);
  return {
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    count: jar.size,
    names: [...jar.keys()].slice(0, 12),
    ua,
  };
}

export function closeBrowser() {
  if (proc && proc.exitCode === null) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }
  proc = null;
  wsUrl = '';
}

/* ------------------------------------------------------------------ 用真实浏览器发请求
 * Cloudflare 会拦 Node 的直接请求（429 + Just a moment），但同一个浏览器窗口
 * 只要过一次真人验证，页面里发的 fetch 就能正常拿到数据。
 * 这里就是"借浏览器的手"去请求：找到/打开 pixiv 页面 → 等挑战通过 → 在页面里 fetch。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pageList() {
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    return await res.json();
  } catch {
    return [];
  }
}

function evalInPage(pageWs, expression, timeout = 40000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(pageWs);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error('页面脚本执行超时'));
    }, timeout);
    ws.addEventListener('open', () =>
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        })
      )
    );
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id !== 1) return;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (msg.error) return reject(new Error(msg.error.message || '页面脚本执行失败'));
      const r = msg.result || {};
      if (r.exceptionDetails) return reject(new Error(r.exceptionDetails.text || '页面脚本抛错'));
      resolve(r.result?.value);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('连不上受控浏览器的页面'));
    });
  });
}

/** 确保有一个开在 pixiv 上的标签页，并等 Cloudflare 挑战过去 */
export async function ensurePixivPage({ waitMs = 30000, force = false } = {}) {
  await openManaged('https://www.pixiv.net/', { force });
  const deadline = Date.now() + waitMs;
  let page = null;
  while (Date.now() < deadline) {
    const list = await pageList();
    page = list.find((t) => t.type === 'page' && /pixiv\.net/.test(t.url || ''));
    if (page?.webSocketDebuggerUrl) break;
    await sleep(400);
  }
  if (!page?.webSocketDebuggerUrl) throw new Error('受控窗口里没有 pixiv 页面');

  // 挑战页标题是 "Just a moment..."，通过后会变成 pixiv 的标题
  for (let i = 0; i < Math.ceil(waitMs / 1000); i += 1) {
    const title = await evalInPage(page.webSocketDebuggerUrl, 'document.title', 8000).catch(() => '');
    if (title && !/just a moment|attention required/i.test(title)) return page.webSocketDebuggerUrl;
    await sleep(1000);
  }
  throw new Error('受控窗口里的 pixiv 验证没有通过（可能需要在窗口里手动点一下）');
}

/** 在真实浏览器页面里发一个同源请求，返回 {status, text} */
export async function fetchViaBrowser(url, { waitMs = 30000, closeAfter = true } = {}) {
  const pageWs = await ensurePixivPage({ waitMs, force: false });
  const expr = `(async () => {
    try {
      const r = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
      const text = await r.text();
      return JSON.stringify({ status: r.status, text });
    } catch (e) {
      return JSON.stringify({ status: 0, text: String(e && e.message) });
    }
  })()`;
  const raw = await evalInPage(pageWs, expr, 45000);
  const got = JSON.parse(raw);
  return got;
}
