// 数据源：内置站点 + 用户自定义站点，支持「点开网站 → 抓 Cookie → 探活」
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { getConfig, saveConfig } from './config.mjs';
import { tagStatus } from './tags.mjs';
import { captureFromBrowser, openManaged, browserStatus, closeBrowser } from './cdp.mjs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

export const BUILTIN = [
  {
    id: 'idlecloud',
    name: '词库 AItag',
    short: '词库',
    url: 'https://tag.idlecloud.cc',
    domain: 'tag.idlecloud.cc',
    note: '33.6 万条标签字典',
  },
  { id: 'pixiv', name: 'P站 Pixiv', short: 'P站', url: 'https://www.pixiv.net', domain: 'pixiv.net', note: '匿名可搜，Cookie 解锁 R18' },
  {
    id: 'gelbooru',
    name: 'G站 Gelbooru',
    short: 'G站',
    url: 'https://gelbooru.com',
    domain: 'gelbooru.com',
    note: 'API Key 或 safebooru 兜底',
    probe: 'https://gelbooru.com/index.php?page=dapi&s=post&q=index&limit=1&json=1',
  },
  {
    id: 'danbooru',
    name: 'D站 Danbooru',
    short: 'D站',
    url: 'https://danbooru.donmai.us',
    domain: 'danbooru.donmai.us',
    note: '需要 cf_clearance Cookie',
    probe: 'https://danbooru.donmai.us/posts.json?limit=1',
  },
];

const HOSTS = [
  { key: 'qq', label: 'QQ 浏览器', dir: path.join(process.env.LOCALAPPDATA || '', 'Tencent', 'QQBrowser', 'User Data') },
  { key: 'chrome', label: 'Chrome', dir: path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data') },
  { key: 'edge', label: 'Edge', dir: path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data') },
];

function customList() {
  const cfg = getConfig();
  if (!Array.isArray(cfg.datasources)) cfg.datasources = [];
  return cfg.datasources;
}

export function listDatasources() {
  const cfg = getConfig();
  const tags = tagStatus();
  const items = [];

  items.push({
    id: 'idlecloud',
    kind: 'builtin',
    name: '词库 AItag',
    url: 'https://tag.idlecloud.cc',
    domain: 'tag.idlecloud.cc',
    ok: Boolean(tags.loaded),
    tone: tags.loaded ? 'ok' : tags.error ? 'bad' : 'warn',
    status: tags.loaded ? '可用' : tags.error ? '加载失败' : '加载中',
    note: tags.loaded ? `${(tags.count || 0).toLocaleString()} 条标签` : tags.error || '词库未就绪',
    canCapture: false,
    canRemove: false,
    direct: true,
  });

  // P站 走 App API，没存 refresh_token 就是没登录，搜不了
  const pixivLoggedIn = Boolean(cfg.pixiv?.refreshToken);
  items.push({
    id: 'pixiv',
    kind: 'builtin',
    name: 'P站 Pixiv',
    url: 'https://www.pixiv.net',
    domain: 'pixiv.net',
    ok: pixivLoggedIn,
    tone: pixivLoggedIn ? 'ok' : 'bad',
    status: pixivLoggedIn ? '已登录' : '未登录',
    note: pixivLoggedIn
      ? cfg.pixiv?.cookie
        ? 'App API + Cookie'
        : 'App API'
      : '设置 → P站 → 填 refresh_token',
    canCapture: true,
    canRemove: false,
    cookieSet: Boolean(cfg.pixiv?.cookie),
    // 只有登录后才有 App API 通道
    direct: pixivLoggedIn,
    appLoggedIn: pixivLoggedIn,
    appUser: cfg.pixiv?.appUser || '',
  });

  const gelHasKey = Boolean(cfg.gelbooru?.apiKey && cfg.gelbooru?.userId);
  const gelHasCookie = Boolean(cfg.gelbooru?.cookie);
  const gelHost = gelHasKey ? 'gelbooru.com' : 'safebooru.org';
  items.push({
    id: 'gelbooru',
    kind: 'builtin',
    name: 'G站 Gelbooru',
    url: 'https://gelbooru.com',
    domain: 'gelbooru.com',
    ok: true,
    // 有 Key / Cookie 才是全量 gelbooru；都没有会退到 safebooru（能用，但只有全年龄）
    tone: gelHasKey || gelHasCookie ? 'ok' : 'warn',
    status: gelHasKey ? '带 Key' : gelHasCookie ? '带 Cookie' : '兜底站',
    note: gelHasKey
      ? 'gelbooru.com 全量（API Key）'
      : gelHasCookie
        ? 'gelbooru.com 全量（Cookie 登录）'
        : 'safebooru.org（仅全年龄）',
    canCapture: true,
    canRemove: false,
    apiKeySet: Boolean(cfg.gelbooru?.apiKey),
    userId: cfg.gelbooru?.userId || '',
    cookieSet: gelHasCookie,
    // 有 Key 走 gelbooru.com；没 Key 自动退 safebooru.org，两条路都能直连
    direct: true,
  });

  const danCookie = Boolean(cfg.danbooru?.cookie);
  const danHasKey = Boolean(cfg.danbooru?.apiKey && cfg.danbooru?.login);
  items.push({
    id: 'danbooru',
    kind: 'builtin',
    name: 'D站 Danbooru',
    url: 'https://danbooru.donmai.us',
    domain: 'danbooru.donmai.us',
    ok: danCookie || danHasKey,
    tone: danCookie || danHasKey ? 'ok' : 'bad',
    login: cfg.danbooru?.login || '',
    apiKeySet: Boolean(cfg.danbooru?.apiKey),
    cookieSet: danCookie,
    direct: Boolean(cfg.danbooru?.cookie) || danHasKey,
    status: danHasKey ? '带 Key' : danCookie ? '带 Cookie' : '未配置',
    note: danHasKey
      ? 'danbooru.donmai.us 全量（API Key）'
      : danCookie
        ? 'danbooru.donmai.us 全量（Cookie 登录）'
        : '需要 cf_clearance',
    canCapture: true,
    canRemove: false,
  });

  for (const ds of customList()) {
    items.push({
      id: ds.id,
      kind: 'custom',
      name: ds.name,
      url: ds.url,
      domain: ds.domain || safeHost(ds.url),
      ok: ds.ok === true,
      tone: ds.ok === true ? 'ok' : ds.ok === false ? 'bad' : 'warn',
      status: ds.ok === true ? '可用' : ds.ok === false ? '不可用' : '未检测',
      note: ds.note || (ds.checkedAt ? `检测于 ${ds.checkedAt}` : '尚未检测'),
      canCapture: true,
      canRemove: true,
      cookieSet: Boolean(ds.cookie),
      login: ds.login || '',
      apiKeySet: Boolean(ds.apiKey),
      direct: ds.ok === true || Boolean(ds.cookie),
    });
  }

  return { items, canAdd: true };
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function addDatasource(name, url) {
  const cleanName = String(name || '').trim().slice(0, 40);
  const cleanUrl = String(url || '').trim();
  if (!cleanName) throw new Error('名称不能为空');
  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw new Error('网址格式不对，要 http:// 或 https:// 开头');
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('只支持 http / https');
  const list = customList();
  if (list.some((d) => d.url === cleanUrl || d.name === cleanName)) throw new Error('已存在同名或同网址的数据源');
  const item = {
    id: 'ds-' + crypto.randomBytes(4).toString('hex'),
    name: cleanName,
    url: cleanUrl,
    domain: parsed.hostname,
    cookie: '',
    ok: null,
    note: '',
    checkedAt: '',
    createdAt: new Date().toISOString(),
  };
  list.push(item);
  saveConfig({ datasources: list });
  return item;
}

export function removeDatasource(id) {
  const list = customList();
  const next = list.filter((d) => d.id !== id);
  if (next.length === list.length) throw new Error('找不到这个数据源');
  saveConfig({ datasources: next });
  return { removed: id };
}

function builtinConfigTarget(id) {
  if (id === 'gelbooru') return { group: 'gelbooru', field: 'cookie' };
  // P站 的 Cookie 只作兜底（R18 图/限流时用），搜索仍走 App API
  if (id === 'pixiv') return { group: 'pixiv', field: 'cookie' };
  if (id === 'danbooru') return { group: 'danbooru', field: 'cookie' };
  return null;
}

/** 只贴了一个裸 Value（没有 name=）时，按站点补成完整 Cookie */
function normalizeCookieValue(id, raw) {
  const value = String(raw || '').trim();
  if (!value) return value;
  if (value.includes('=')) return value; // 已经是 name=value 形式
  const cfg = getConfig();
  if (id === 'gelbooru') {
    const uid = cfg.gelbooru?.userId || '';
    return 'pass_hash=' + value + (uid ? '; user_id=' + uid : '');
  }
  if (id === 'danbooru') return '_danbooru2_session=' + value;
  if (id === 'pixiv') return 'PHPSESSID=' + value;
  return value;
}

export function setDatasourceCookie(id, cookie) {
  const value = normalizeCookieValue(id, cookie);
  const target = builtinConfigTarget(id);
  if (target) {
    saveConfig({ [target.group]: { [target.field]: value } });
    return { id, saved: true };
  }
  const list = customList();
  const ds = list.find((d) => d.id === id);
  if (!ds) throw new Error('找不到这个数据源');
  ds.cookie = value;
  saveConfig({ datasources: list });
  return { id, saved: true };
}

export function getDatasourceCookie(id) {
  const target = builtinConfigTarget(id);
  if (target) {
    const cfg = getConfig();
    return cfg[target.group]?.[target.field] || '';
  }
  return customList().find((d) => d.id === id)?.cookie || '';
}

export function probeUrlOf(id) {
  return BUILTIN.find((b) => b.id === id)?.probe || '';
}

export async function checkDatasource(id) {
  const all = listDatasources().items;
  const ds = all.find((d) => d.id === id);
  if (!ds) throw new Error('找不到这个数据源');
  const cookie = getDatasourceCookie(id);
  const started = Date.now();
  let ok = false;
  let note = '';
  try {
    // 内置站：有 API（Key / refresh_token）就先走 API，没有 API 再走 Cookie，
    // 两条都试过还不行才算失败；提示里写明走的是哪条
    if (id === 'pixiv' || id === 'gelbooru' || id === 'danbooru') {
      const { SOURCES } = await import('./sources.mjs');
      const conf = { ...(getConfig()[id] || {}) };
      const hasApi =
        id === 'pixiv' ? Boolean(conf.refreshToken) : Boolean(conf.apiKey && (conf.login || conf.userId));
      const hasCookie = Boolean(conf.cookie);
      const plans = [];
      if (hasApi) plans.push({ mode: 'API', cfg: conf });
      if (hasCookie) {
        plans.push({
          mode: 'Cookie',
          cfg: { ...conf, apiKey: '', login: '', userId: '', refreshToken: '', appUser: '' },
        });
      }
      if (!plans.length) plans.push({ mode: '匿名', cfg: conf });
      let lastErr = null;
      for (const plan of plans) {
        try {
          const res = await SOURCES[id].search({
            q: id === 'pixiv' ? '' : 'cat_ears',
            page: 1,
            limit: 20,
            cfg: plan.cfg,
          });
          const n = Array.isArray(res.posts) ? res.posts.length : 0;
          if (n > 0) {
            return { id, ok: true, note: `走${plan.mode} · HTTP 200 · ${Date.now() - started}ms · ${n} 张` };
          }
          lastErr = new Error('能连上但没返回内容');
        } catch (err) {
          lastErr = err;
        }
      }
      return {
        id,
        ok: false,
        note: `${plans.map((x) => x.mode).join(' / ')} 都没通：${lastErr?.message || '未知错误'}`,
      };
    }
    let target = BUILTIN.find((b) => b.id === id)?.probe || ds.probe || ds.url;
    // D站的 cf_clearance 和 UA 绑定，探测必须用存下来的那个 UA
    const ua = (id === 'danbooru' && getConfig().danbooru?.userAgent) || UA;
    const isJson = /\.json(\?|$)/.test(target);
    const res = await fetch(target, {
      redirect: 'follow',
      headers: {
        'user-agent': ua,
        accept: isJson ? 'application/json' : 'text/html,application/xhtml+xml',
        ...(cookie ? { cookie } : {}),
      },
      signal: AbortSignal.timeout(12000),
    });
    ok = res.status < 400;
    note = `HTTP ${res.status} · ${Date.now() - started}ms`;
  } catch (err) {
    ok = false;
    note = err.name === 'TimeoutError' ? '连接超时' : err.message;
  }
  if (ds.kind === 'custom') {
    const list = customList();
    const item = list.find((d) => d.id === id);
    if (item) {
      item.ok = ok;
      item.note = note;
      item.checkedAt = new Date().toLocaleString('zh-CN', { hour12: false });
      saveConfig({ datasources: list });
    }
  }
  return { id, ok, note };
}

/* --------------------------------------------------- Cookie 抓取（读本地浏览器库） */

function findProfiles(hostKey) {
  const host = HOSTS.find((h) => h.key === hostKey);
  if (!host || !host.dir || !fs.existsSync(host.dir)) return [];
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(host.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const base = path.join(host.dir, e.name);
    const localState = path.join(host.dir, 'Local State');
    for (const sub of ['Network\\Cookies', 'Cookies']) {
      const db = path.join(base, sub);
      if (fs.existsSync(db)) {
        out.push({ host: host.label, profile: e.name, db, localState });
        break;
      }
    }
  }
  return out;
}

function dpapiUnprotect(b64) {
  const script = `Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String('${b64}');$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');[Convert]::ToBase64String($p)`;
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  return Buffer.from(out.trim(), 'base64');
}

function decryptBlob(blob, key) {
  if (blob.length < 3) return '';
  const prefix = blob.subarray(0, 3).toString('latin1');
  if (prefix === 'v20') throw new Error('APP_BOUND');
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 老版本明文：只接受可打印内容，避免把二进制垃圾当成 Cookie 值
    const plain = blob.toString('utf8');
    return /^[\x20-\x7e]*$/.test(plain) ? plain : '';
  }
  const nonce = blob.subarray(3, 15);
  const body = blob.subarray(15);
  const tag = body.subarray(body.length - 16);
  const ct = body.subarray(0, body.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  const out = Buffer.concat([d.update(ct), d.final()]);
  return (out.length > 32 ? out.subarray(32) : out).toString('utf8');
}

export function readCookies(dbPath, localStatePath, domain) {
  const tmp = path.join(os.tmpdir(), `wx-cookies-${crypto.randomBytes(4).toString('hex')}.db`);
  let dbForRead = dbPath;
  let copied = false;
  try {
    fs.copyFileSync(dbPath, tmp);
    // WAL / SHM 也一起复制，否则 WAL 里的数据（含表结构）会丢
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.copyFileSync(dbPath + suffix, tmp + suffix);
      } catch {
        /* 没有就算了 */
      }
    }
    dbForRead = tmp;
    copied = true;
  } catch {
    // 浏览器占着数据库时直接只读打开原文件（SQLite 允许多个读连接）
  }
  const state = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const encKey = Buffer.from(state?.os_crypt?.encrypted_key || '', 'base64');
  if (encKey.subarray(0, 5).toString() !== 'DPAPI') throw new Error('浏览器密钥不是 DPAPI 格式（App-Bound 加密暂不支持）');
  const master = dpapiUnprotect(encKey.subarray(5).toString('base64'));

  const major = Number(process.versions.node.split('.')[0]);
  const flag = major >= 24 ? [] : ['--experimental-sqlite'];
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const p = process.argv[1];
    const rw = process.argv[3] === 'rw';
    let db;
    if (rw) {
      // 自己的临时副本：用可写方式打开，让 sqlite 先回放 -wal
      db = new DatabaseSync(p);
      try { db.exec('PRAGMA journal_mode=DELETE;'); } catch {}
    } else {
      db = new DatabaseSync(p, { readOnly: true });
    }
    const rows = db.prepare("SELECT host_key, name, encrypted_value FROM cookies WHERE host_key LIKE ?").all('%' + process.argv[2] + '%');
    const out = rows.map(r => ({ host: r.host_key, name: r.name, blob: Buffer.from(r.encrypted_value || []).toString('base64') }));
    console.log(JSON.stringify(out));
  `;
  const res = spawnSync(process.execPath, [...flag, '--input-type=module', '-e', script, dbForRead, domain, copied ? 'rw' : 'ro'], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (process.env.WX_CK_DEBUG) {
    console.log('[ck] copied=', copied, 'db=', dbForRead, 'status=', res.status, 'stdout=', String(res.stdout || '').slice(0, 120), 'stderr=', String(res.stderr || '').slice(0, 900));
    try {
      console.log('[ck] tmp 存在=', fs.existsSync(tmp), 'wal=', fs.existsSync(tmp + '-wal'));
    } catch {}
  }
  if (copied) {
    for (const p of [tmp, tmp + '-wal', tmp + '-shm']) {
      try {
        fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  }
  if (res.status !== 0) {
    const raw = String(res.stderr || '');
    if (/unable to open database file|database is locked/i.test(raw)) {
      throw new Error('数据库被浏览器占用（关掉浏览器再试）');
    }
    if (/ERR_OUT_OF_RANGE/i.test(raw)) throw new Error('Cookie 库里的时间字段超出 JS 数字范围（已在新版修掉，请更新）');
    if (/no such table/i.test(raw)) throw new Error('这个浏览器的 Cookie 表结构不支持');
    if (/Cannot find module|node:sqlite/i.test(raw)) throw new Error('当前 Node 版本不支持内置 sqlite');
    const tail = raw.replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error('读取 Cookie 数据库失败' + (tail ? '：' + tail : ''));
  }
  const rows = JSON.parse(res.stdout.trim() || '[]');
  const jar = {};
  let appBound = 0;
  for (const row of rows) {
    try {
      const value = decryptBlob(Buffer.from(row.blob, 'base64'), master);
      if (value && /^[\x20-\x7e]{1,4096}$/.test(value)) jar[row.name] = value;
    } catch (err) {
      if (err.message === 'APP_BOUND') appBound += 1;
    }
  }
  if (appBound && !Object.keys(jar).length) {
    const e = new Error('这个浏览器的 Cookie 用 App-Bound（v20）加密，读不出来');
    e.code = 'APP_BOUND';
    throw e;
  }
  return jar;
}

export function captureCookies(domain) {
  const errors = [];
  for (const hostKey of ['qq', 'chrome', 'edge']) {
    const profiles = findProfiles(hostKey);
    for (const p of profiles) {
      try {
        const jar = readCookies(p.db, p.localState, domain);
        const names = Object.keys(jar);
        if (names.length) {
          return {
            browser: p.host,
            cookie: names.map((n) => `${n}=${jar[n]}`).join('; '),
            count: names.length,
            names: names.slice(0, 12),
          };
        }
      } catch (err) {
        errors.push(`${p.host}/${p.profile}: ${err.message}`);
      }
    }
  }
  if (errors.length) {
    const uniq = [...new Set(errors)];
    const err = new Error(`没能自动抓到 Cookie：${uniq.slice(0, 3).join('；')}`);
    err.hint = '可以先关掉浏览器再试一次；仍失败就在弹窗里手动粘贴 Cookie。新版 Chrome 的 Cookie 是 App-Bound 加密，读不出来属于正常现象。';
    throw err;
  }
  throw new Error('本地浏览器里没有这个站点的 Cookie（先打开网站登录一次）');
}

export async function captureDatasource(id) {
  const ds = listDatasources().items.find((d) => d.id === id);
  if (!ds) throw new Error('找不到这个数据源');
  const domain = ds.domain || safeHost(ds.url);

  // 首选：直接读你本机浏览器的 Cookie 库（不开任何新窗口）
  let dbErr = null;
  try {
    const got = captureCookies(domain);
    if (/pixiv\.net$/i.test(domain) && !/PHPSESSID=/.test(got.cookie)) {
      throw new Error('抓到 ' + got.count + ' 个 Cookie，但没有 PHPSESSID（浏览器里没登录 P站，或者登录态没写进磁盘）');
    }
    setDatasourceCookie(id, got.cookie);
    const check = await checkDatasource(id);
    return { id, browser: got.browser, count: got.count, names: got.names, cookieLength: got.cookie.length, ...check };
  } catch (err) {
    dbErr = err;
  }

  // 退路：受控浏览器（读它内存里的 Cookie，含 httpOnly / v20 加密）
  // 只在真的需要时才启动，读完就关掉，不给你留一个多出来的浏览器
  const startedFresh = !browserStatus().running;
  try {
    const got = await captureFromBrowser(domain);
    setDatasourceCookie(id, got.cookie);
    // cf_clearance 之类和 UA 绑定，必须一起存（P站、D站都会被 Cloudflare 挑战）
    if (got.ua && (id === 'danbooru' || id === 'pixiv')) {
      saveConfig({ [id]: { userAgent: got.ua } });
    }
    const check = await checkDatasource(id);
    return { id, browser: '受控窗口', count: got.count, names: got.names, cookieLength: got.cookie.length, ...check };
  } catch (browserErr) {
    const err = new Error(`读取本机浏览器 Cookie 失败：${dbErr.message}；受控窗口也没成功：${browserErr.message}`);
    err.hint = '把 QQ浏览器 / Chrome 完全退出后再点一次「自动抓取 Cookie」，就能直接读它的 Cookie 库。';
    throw err;
  } finally {
    // 这次是为抓 Cookie 临时开的窗口，读完就关，避免留下一个独立浏览器
    if (startedFresh) closeBrowser();
  }
}
