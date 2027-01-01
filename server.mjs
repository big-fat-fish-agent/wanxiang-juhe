import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { once } from 'node:events';

import { ROOT, CACHE_DIR, DATA_DIR, getConfig, loadConfig, saveConfig, publicConfig } from './lib/config.mjs';
import {
  SOURCES,
  enrichTags,
  pixiv,
  gelbooru,
  danbooru,
  pixivSeriesFor,
  pixivRelatedTags,
  pixivRankingTags,
} from './lib/sources.mjs';
import { loginUrl, exchangeCode, appStatus, testRefreshToken, findPixivTag, pixivTagDictSize } from './lib/pixivapp.mjs';
import { ensureTags, searchTags, topTags, tagStatus, lookupTag, lookupMany, reverseLookup, CATEGORY, groupSummary, listByGroup } from './lib/tags.mjs';
import { fetchRaw, fetchJSON, SourceError, mapPool } from './lib/net.mjs';
import { invertImage, fetchImage } from './lib/inversion.mjs';
import { parseGenerationInfo } from './lib/pnginfo.mjs';
import { stealthInfo } from './lib/stealth.mjs';
import { danbooruWhoami, isVideoPost } from './lib/sources.mjs';
import {
  listDatasources,
  addDatasource,
  removeDatasource,
  setDatasourceCookie,
  checkDatasource,
  captureDatasource,
  captureCookies,
  readCookies,
  probeUrlOf,
} from './lib/datasources.mjs';
import { openManaged, browserStatus, captureFromBrowser, closeBrowser } from './lib/cdp.mjs';
import { proxyStatus, resolveProxyForBoot } from './lib/proxy.mjs';
import { dailyHotTags } from './lib/hot.mjs';

loadConfig();
const cfg = getConfig();

/* 代理：Node 24+ 支持 NODE_USE_ENV_PROXY，让全局 fetch 走 HTTP(S)_PROXY */
let bootProxy = { url: '', source: '直连', needProxy: false };
try {
  bootProxy = // 注意：NODE_USE_ENV_PROXY 必须在 Node 进程启动前设置才生效，
// 这里的运行时设置只对「本进程自己再 fork 的子进程」有意义；
// 真正的注入点在 waker.mjs 的 spawn（见 ensureChild）。
await resolveProxyForBoot();
} catch {
  /* 探测失败就直连 */
}
if (bootProxy.url) {
  process.env.NODE_USE_ENV_PROXY = '1';
  process.env.HTTP_PROXY = bootProxy.url;
  process.env.HTTPS_PROXY = bootProxy.url;
} else {
  // 系统里可能残留了指向已关闭代理的环境变量，必须显式清掉，否则所有请求都会立刻失败
  delete process.env.NODE_USE_ENV_PROXY;
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
}

const PORT = Number(process.env.PORT || cfg.port || 8787);
const PUBLIC_DIR = path.join(ROOT, 'public');
const FAV_FILE = path.join(DATA_DIR, 'favorites.json');
const IMG_DIR = path.join(CACHE_DIR, 'img');
let imgCacheIndex = null; // 文件名索引：避免每个图片请求都 readdirSync 整个缓存目录

function rebuildImgCacheIndex() {
  imgCacheIndex = new Map();
  let files = [];
  try {
    files = fs.readdirSync(IMG_DIR);
  } catch {
    return;
  }
  for (const f of files) {
    const m = /^([0-9a-f]{40})\.[a-z0-9]+$/i.exec(f);
    if (m) imgCacheIndex.set(m[1], f);
  }
}

function imgCacheFind(hash) {
  if (!imgCacheIndex) rebuildImgCacheIndex();
  return imgCacheIndex.get(hash) || null;
}

function imgCacheRemember(hash, ext) {
  if (!imgCacheIndex) rebuildImgCacheIndex();
  imgCacheIndex.set(hash, `${hash}.${ext}`);
}
let tagCatCache = { mtime: 0, data: null };

/* ------------------------------------------------------------ 小工具 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  };
  // 搜索结果等大 JSON 走 gzip，减少传输和解析开销
  if (body.length > 1024 && /\bgzip\b/i.test(String(res.req?.headers?.['accept-encoding'] || ''))) {
    const zipped = gzipSync(body, { level: 6 });
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': zipped.length, Vary: 'Accept-Encoding' });
    return res.end(zipped);
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(res, status, message, hint = '') {
  sendJSON(res, status, { error: { message, hint } });
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new SourceError('上传文件过大（上限 30MB）', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function splitBuffer(buf, sep) {
  const out = [];
  let pos = 0;
  let i;
  while ((i = buf.indexOf(sep, pos)) !== -1) {
    out.push(buf.slice(pos, i));
    pos = i + sep.length;
  }
  out.push(buf.slice(pos));
  return out;
}

/** 极简 multipart 解析：够用于单个图片字段 + 若干文本字段 */
function parseMultipart(buf, boundary) {
  const parts = splitBuffer(buf, Buffer.from('--' + boundary));
  const files = [];
  const fields = {};
  for (const raw of parts) {
    let part = raw;
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2);
    if (!part.length || part.slice(0, 2).toString() === '--') continue;
    const sep = part.indexOf('\r\n\r\n');
    if (sep === -1) continue;
    const head = part.slice(0, sep).toString('utf8');
    const body = part.slice(sep + 4);
    const nameMatch = head.match(/name="([^"]*)"/i);
    const fileMatch = head.match(/filename="([^"]*)"/i);
    const typeMatch = head.match(/Content-Type:\s*([^\r\n]+)/i);
    const name = nameMatch ? nameMatch[1] : '';
    if (fileMatch) {
      files.push({ field: name, filename: fileMatch[1], mime: typeMatch ? typeMatch[1].trim() : 'image/png', data: body });
    } else {
      fields[name] = body.toString('utf8');
    }
  }
  return { files, fields };
}

/* 每个源的最小请求间隔，避免被 ban */
const lastCall = new Map();
async function throttle(key, gap = 350) {
  const now = Date.now();
  const prev = lastCall.get(key) || 0;
  const wait = prev + gap - now;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall.set(key, Date.now());
}

const REFERERS = {  pixiv: 'https://www.pixiv.net/',
  gelbooru: 'https://gelbooru.com/',
  safebooru: 'https://safebooru.org/',
  danbooru: 'https://danbooru.donmai.us/',
};

function refererFor(url, source) {
  if (source && REFERERS[source]) return REFERERS[source];
  try {
    const host = new URL(url).hostname;
    return IMG_HOSTS.find((r) => r.test.test(host))?.referer || '';
  } catch {
    return '';
  }
}

/** 接受纯 Cookie，也接受 DevTools 里 "Copy as cURL" 的整段内容 */
function normalizeCookie(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  const fromCurl =
    s.match(/-H\s+['"]cookie:\s*([^'"]+)['"]/i) ||
    s.match(/-b\s+['"]([^'"]+)['"]/i) ||
    s.match(/^\s*cookie:\s*([^\r\n]+)/i) ||
    s.match(/cookie:\s*([^\r\n'"]+)/i);
  if (fromCurl) s = fromCurl[1];
  s = s
    .replace(/^\s*cookie:\s*/i, '')
    .replace(/[\r\n]+/g, '; ')
    .replace(/;\s*;/g, ';')
    .replace(/\s*;\s*/g, '; ')
    .trim()
    .replace(/^;+|;+$/g, '')
    .trim();
  return s;
}

/**
 * G站凭证清洗：用户经常把 "&api_key=xxx&user_id=123" 整段粘进 API Key 输入框，
 * 这里自动拆出真正的 key 与 user_id，避免把整串当成 key 而收到 401。
 */
function parseGelbooruCred(input) {
  const s = String(input || '').trim();
  if (!s || !/api_key|user_id/i.test(s)) return null;
  const qs = s.replace(/^[?&]+/, '').replace(/^.*?\?/, '');
  const params = new URLSearchParams(qs);
  const apiKey = (params.get('api_key') || '').trim();
  const userId = (params.get('user_id') || '').trim();
  if (!apiKey) return null;
  return { apiKey: apiKey.replace(/^&|&$/g, ''), userId };
}

/* ------------------------------------------------------------ 图片缓存 */

function imgCacheStats() {
  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        files += 1;
        try {
          bytes += fs.statSync(p).size;
        } catch {
          /* 并发删除时忽略 */
        }
      }
    }
  };
  walk(IMG_DIR);
  return { files, bytes, dir: IMG_DIR };
}

function clearImgCache() {
  const before = imgCacheStats();
  let removed = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) {
          walk(p);
          fs.rmdirSync(p);
        } else {
          fs.unlinkSync(p);
          removed += 1;
        }
      } catch {
        /* 被占用就跳过 */
      }
    }
  };
  walk(IMG_DIR);
  fs.mkdirSync(IMG_DIR, { recursive: true });
  imgCacheIndex = null;
  return { removed, freedBytes: before.bytes, files: before.files };
}

/* ------------------------------------------------------------ 图片反推 */
async function handleInvert(req, res) {
  const ct = String(req.headers['content-type'] || '');
  let buffer;
  let mime = 'image/png';
  let filename = 'input.png';
  let gTh = 0.17;
  let cTh = 0.27;
  let origin = 'upload';

  if (ct.startsWith('multipart/form-data')) {
    const boundary = ct.match(/boundary=([^;]+)/)?.[1];
    if (!boundary) return sendError(res, 400, '缺少 multipart boundary');
    const raw = await readRawBody(req);
    const { files, fields } = parseMultipart(raw, boundary);
    const file = files.find((f) => f.field === 'image') || files[0];
    if (!file) return sendError(res, 400, '没有收到图片');
    buffer = file.data;
    mime = file.mime;
    filename = file.filename || 'input.png';
    if (fields.gTh) gTh = Number(fields.gTh);
    if (fields.cTh) cTh = Number(fields.cTh);
  } else {
    const body = await readBody(req);
    if (!body?.url && !(body?.source && body?.id)) return sendError(res, 400, '缺少 url 或 source+id');
    let url = body.url;
    if (!url && body.source && body.id) {
      const conf = getConfig();
      const post =
        body.source === 'pixiv'
          ? await pixiv.detail({ id: body.id, cookie: conf.pixiv.cookie })
          : body.source === 'gelbooru'
            ? await gelbooru.detail({ id: body.id, cfg: conf.gelbooru })
            : await danbooru.detail({ id: body.id, cfg: conf.danbooru });
      url = post.preview || post.full;
    }
    const img = await fetchImage(url, refererFor(url, body.source));
    buffer = img.buffer;
    mime = img.mime;
    filename = img.filename;
    origin = url;
    if (body.gTh) gTh = Number(body.gTh);
    if (body.cTh) cTh = Number(body.cTh);
  }

  if (!buffer?.length) return sendError(res, 400, '图片为空');
  const result = await invertImage(buffer, {
    filename,
    mime,
    generalThreshold: Number.isFinite(gTh) ? gTh : 0.17,
    characterThreshold: Number.isFinite(cTh) ? cTh : 0.27,
  });
  return sendJSON(res, 200, { ...result, origin });
}

/* ------------------------------------------------------------ 收藏 */

function readFavorites() {
  try {
    return JSON.parse(fs.readFileSync(FAV_FILE, 'utf8'));
  } catch {
    return [];
  }
}
function writeFavorites(list) {
  fs.writeFileSync(FAV_FILE, JSON.stringify(list, null, 2), 'utf8');
}

/* ------------------------------------------------------------ 图片代理 */

const IMG_HOSTS = [
  { test: /(^|\.)pximg\.net$/, referer: 'https://www.pixiv.net/' },
  { test: /(^|\.)gelbooru\.com$/, referer: 'https://gelbooru.com/' },
  { test: /(^|\.)safebooru\.org$/, referer: 'https://safebooru.org/' },
  { test: /(^|\.)donmai\.us$/, referer: 'https://danbooru.donmai.us/' },
  { test: /(^|\.)idlecloud\.cc$/, referer: 'https://tag.idlecloud.cc/' },
];

/* 图片代理并发上限：别一次向上游开太多连接，否则每张都变慢 */
const IMG_FETCH_MAX = 24;
let imgFetching = 0;
const imgQueue = [];
function imgSlot() {
  const release = () => {
    imgFetching -= 1;
    const next = imgQueue.shift();
    if (next) next();
  };
  if (imgFetching < IMG_FETCH_MAX) {
    imgFetching += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve) => {
    imgQueue.push(() => {
      imgFetching += 1;
      resolve(release);
    });
  });
}

async function proxyImage(req, res, target, srcHint, maxBytes = 0) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return sendError(res, 400, '无效的图片地址');
  }
  if (url.protocol !== 'https:') return sendError(res, 400, '只允许 https 图片');
  const rule = IMG_HOSTS.find((r) => r.test.test(url.hostname));
  if (!rule) return sendError(res, 403, '不允许的图片域名: ' + url.hostname);

  const hash = crypto.createHash('sha1').update(target).digest('hex');
  const hit = imgCacheFind(hash);
  if (hit) {
    const file = path.join(IMG_DIR, hit);
    const ext = path.extname(hit).slice(1) || 'jpg';
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return sendError(res, 404, '缓存文件不存在');
    }
    if (maxBytes && size > maxBytes) return sendError(res, 413, '图片太大，跳过加载高清');
    res.writeHead(200, {
      'Content-Type': MIME['.' + ext] || 'image/jpeg',
      'Content-Length': size,
      'Cache-Control': 'public, max-age=604800, immutable',
    });
    // 流式返回，避免每次缓存命中都把几 MB 图片整个读进内存阻塞事件循环
    const stream = fs.createReadStream(file);
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
    stream.pipe(res);
    return;
  }

  // 三站图床各自独立（无法统一），这里按「该站最快的域名」抓，失败再换备用域名
  const pixivMirror = (() => {
    try {
      return getConfig().pixiv?.mirror === true;
    } catch {
      return false;
    }
  })();
  const mirrorOf = (u) => {
    const out = [];
    const h = u.hostname;
    if (h.endsWith('pximg.net') && pixivMirror) out.push(new URL(u.href.replace(h, 'i.pixiv.re')));
    if (h.endsWith('pximg.net')) out.push(new URL(u.href.replace(h, 'i.pixiv.re')));
    if (h === 'cdn.donmai.us') out.push(new URL(u.href.replace(h, 'static1.donmai.us')));
    if (/^img\d\.gelbooru\.com$/.test(h)) {
      for (const n of [1, 2, 3, 4]) {
        const m = `img${n}.gelbooru.com`;
        if (m !== h) out.push(new URL(u.href.replace(h, m)));
      }
    }
    if (h === 'safebooru.org' || h.endsWith('.safebooru.org')) out.push(new URL(u.href.replace(h, 'img4.gelbooru.com')));
    return out;
  };

  try {
    const conf = getConfig();
    const isDonmai = url.hostname.endsWith('donmai.us');
    const mirrors = mirrorOf(url);
    // 开了第三方镜像：镜像优先，官方 pximg 作为兜底
    const candidates = pixivMirror && url.hostname.endsWith('pximg.net') ? [...mirrors, url] : [url, ...mirrors];
    let lastErr = null;
    let tooLarge = false;
    for (const cand of candidates) {
      const release = await imgSlot();
      try {
        const isDonmaiCand = cand.hostname.endsWith('donmai.us');
        const baseHeaders = {
          Referer: IMG_HOSTS.find((r) => r.test.test(cand.hostname))?.referer || rule.referer,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          ...(cand.hostname.endsWith('pximg.net') && conf.pixiv.cookie ? { Cookie: conf.pixiv.cookie } : {}),
        };
        // D站 图床：先匿名（公开图通常放行），失败再带 Cookie 过盾；
        // 注意 UA 用客户端标识，别伪装浏览器，否则 CF 更容易直接挑战
        const clientUA = `WanxiangJuhe/1.0 (by ${conf.danbooru?.login || 'anonymous'})`;
        const attempts = isDonmaiCand
          ? [
              { ...baseHeaders, 'User-Agent': clientUA },
              ...(conf.danbooru.cookie
                ? [{ ...baseHeaders, 'User-Agent': clientUA, Cookie: conf.danbooru.cookie }]
                : []),
            ]
          : [{ ...baseHeaders, 'User-Agent': clientUA }];
        for (const headers of attempts) {
          let up = null;
          try {
            up = await fetch(cand.href, {
              headers,
              redirect: 'follow',
              signal: AbortSignal.timeout(30000),
            });
          } catch (e) {
            lastErr = e;
            continue;
          }
          if (!up.ok) {
            lastErr = new Error(`图片源返回 ${up.status}`);
            try {
              await up.body?.cancel();
            } catch {
              /* ignore */
            }
            continue;
          }
          // Cloudflare 挑战页也是 200，但类型是 text/html，要当失败处理
          const ct = String(up.headers.get('content-type') || '');
          if (/text\/html/i.test(ct)) {
            lastErr = new Error('图床返回 Cloudflare 挑战页');
            try {
              await up.body?.cancel();
            } catch {
              /* ignore */
            }
            continue;
          }
          const type = ct.split(';')[0] || 'image/jpeg';
          const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg';
          const clen = Number(up.headers.get('content-length') || 0) || 0;
          if (maxBytes && clen && clen > maxBytes) {
            lastErr = new Error('图片太大');
            tooLarge = true;
            try {
              await up.body?.cancel();
            } catch {
              /* ignore */
            }
            break;
          }
          // 首次下载的图片边写缓存边流式发给浏览器，不用整张等完才开始显示
          const finalFile = path.join(IMG_DIR, `${hash}.${ext}`);
          const tmpFile = path.join(IMG_DIR, `${hash}.${ext}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
          const fileStream = fs.createWriteStream(tmpFile);
          let fileError = null;
          fileStream.on('error', (e) => {
            fileError = e;
          });
          const srcStream = Readable.fromWeb(up.body);
          let bytes = 0;
          let clientClosed = false;
          const onClose = () => {
            if (!res.writableEnded) clientClosed = true;
          };
          res.on('close', onClose);
          const outHeaders = {
            'Content-Type': type,
            'Cache-Control': 'public, max-age=604800, immutable',
          };
          if (clen) outHeaders['Content-Length'] = clen;
          res.writeHead(200, outHeaders);
          let streamErr = null;
          try {
            for await (const chunk of srcStream) {
              if (clientClosed) throw new Error('客户端已断开');
              bytes += chunk.length;
              if (maxBytes && bytes > maxBytes) throw Object.assign(new Error('图片太大'), { tooLarge: true });
              if (!res.write(chunk)) await once(res, 'drain');
              if (!fileStream.write(chunk)) await once(fileStream, 'drain');
              if (fileError) throw fileError;
            }
            await new Promise((resolve, reject) => fileStream.end((err) => (err ? reject(err) : resolve())));
            if (fileError) throw fileError;
          } catch (e) {
            streamErr = e;
          } finally {
            res.removeListener('close', onClose);
          }
          if (streamErr) {
            try {
              fileStream.destroy();
            } catch {
              /* ignore */
            }
            try {
              fs.unlinkSync(tmpFile);
            } catch {
              /* ignore */
            }
            lastErr = streamErr;
            if (streamErr.tooLarge) tooLarge = true;
            // 已经发过 200 响应头，只能断开让浏览器的图片走失败处理
            try {
              res.destroy();
            } catch {
              /* ignore */
            }
            return;
          }
          try {
            fs.renameSync(tmpFile, finalFile);
          } catch {
            try {
              fs.unlinkSync(tmpFile);
            } catch {
              /* ignore */
            }
          }
          imgCacheRemember(hash, ext);
          res.end();
          return;
        }
      } finally {
        release();
      }
      if (tooLarge) break;
    }
    if (tooLarge) return sendError(res, 413, '图片太大，跳过加载高清');
    throw lastErr || new Error('图床全部失败');
  } catch (err) {
    if (/响应过大/.test(String((err && err.message) || ''))) return sendError(res, 413, '图片太大，跳过加载高清');
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    sendError(res, 502, '图片下载失败：' + err.message);
  }
}

/* ------------------------------------------------------------ 搜索聚合 */

function ratingPass(post, filter) {
  if (!filter || filter === 'all') return true;
  const r = post.rating;
  // 与卡片展示的三档一致：g=全年龄；s/q 都显示为敏感；e=R18
  if (filter === 'g' || filter === 'safe') return r === 'g';
  if (filter === 's') return r === 's' || r === 'q';
  if (filter === 'e' || filter === 'nsfw') return r === 'e';
  return true;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 屏蔽词按「标签精确匹配」判断（标签名或中文译名完全相等），
 * 不再用子串匹配——否则 BL 会把 black / blue / blush / blindfold 全部误杀。
 */
function blacklisted(post, words) {
  if (!words.length) return false;
  const names = new Set();
  for (const t of post.tags || []) {
    if (t.name) names.add(String(t.name).toLowerCase());
    if (t.cn) names.add(String(t.cn).toLowerCase());
  }
  const title = String(post.title || '').toLowerCase();
  return words.some((w) => {
    const k = String(w || '').trim().toLowerCase();
    if (!k) return false;
    if (names.has(k)) return true;
    // 标题里按整词匹配，避免 bluebird → BL
    return new RegExp(`(^|[^a-z0-9])${escapeRe(k)}([^a-z0-9]|$)`, 'i').test(title);
  });
}

/** 历史点赞量：每个站用自己的累计指标排序，不做跨站统一换算 */
const LIKE_SORT = {
  // P站：累计收藏数（total_bookmarks）
  pixiv: (a, b) => (Number(b.favorites) || 0) - (Number(a.favorites) || 0),
  // G站：累计评分（score）
  gelbooru: (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0),
  // D站：累计评分（score），同分再看收藏数（fav_count）
  danbooru: (a, b) =>
    (Number(b.score) || 0) - (Number(a.score) || 0) ||
    (Number(b.favorites) || 0) - (Number(a.favorites) || 0),
};

function sortPosts(posts, sort, source) {
  if (sort === 'likes') {
    const cmp = LIKE_SORT[source];
    return cmp ? posts.sort(cmp) : posts;
  }
  if (sort === 'popular') {
    return posts.sort((a, b) => (b.favorites || b.score || 0) - (a.favorites || a.score || 0));
  }
  return posts.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/** 各站结果轮流交错，避免聚合页被单一站点刷屏 */
/** AI 作品判定：P站官方标记优先，G/D 站看标签 */
const AI_TAG_RE = /^(ai|ai[-_ ]?(generated|assisted|art|illustration)|generated[-_ ]?by[-_ ]?ai|生成ai|aiイラスト)$/i;
function isAiPost(p) {
  return Boolean(p.extra?.isAI || p.extra?.ai || (p.tags || []).some((t) => AI_TAG_RE.test(String(t.name || ''))));
}

function interleave(results, sort) {
  const buckets = results.map((r) => sortPosts([...(r.posts || [])], sort, r.source));
  const out = [];
  let alive = true;
  while (alive) {
    alive = false;
    for (const b of buckets) {
      const p = b.shift();
      if (p) {
        out.push(p);
        alive = true;
      }
    }
  }
  return out;
}

const SRC_ATTEMPTS = 3;
const SRC_TRY_TIMEOUT = 20000;

function withTryTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const err = new Error(`${label} 20 秒内没有响应`);
      err.timeout = true;
      reject(err);
    }, ms);
    promise.then(
      (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); },
      (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); }
    );
  });
}

async function searchSource(source, opts) {
  const conf = getConfig();
  const started = Date.now();
  let lastErr = null;
  // 分段请求（gmode）只试 2 次：翻页不该等 5×20 秒
  const attempts = opts && opts.gmode ? 1 : SRC_ATTEMPTS;
  let tried = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    tried = attempt;
    await throttle(source);
    try {
      const out = await withTryTimeout(
        (async () => {
          if (source === 'pixiv') return pixiv.search({ ...opts, cookie: conf.pixiv.cookie });
          if (source === 'gelbooru') return gelbooru.search({ ...opts, cfg: conf.gelbooru });
          if (source === 'danbooru') return danbooru.search({ ...opts, cfg: conf.danbooru });
          throw new SourceError('未知数据源 ' + source);
        })(),
        SRC_TRY_TIMEOUT,
        source
      );
      // 兜底：任何来源返回的视频帖都不进入前端读取范围
      if (Array.isArray(out.posts)) out.posts = out.posts.filter((p) => !isVideoPost(p));
      return { source, ok: true, ms: Date.now() - started, ...out };
    } catch (err) {
      lastErr = err;
      const msg = String((err && err.message) || '');
      if (/40[13]|unauthor|forbidden|api_key/i.test(msg)) break;
      if (err && (err.status === 401 || err.status === 403)) break;
      // 超时不反复等：一次 20 秒已经够久，紧接着重试只会让页面更慢
      if (err && err.timeout) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return {
    source,
    ok: false,
    ms: Date.now() - started,
    attempts: tried,
    error: `连接失败（已尝试 ${tried} 次）`,
    hint: lastErr && lastErr.timeout ? '等待 20 秒仍没连上，检查代理/网络后再试' : (lastErr && lastErr.hint) || '检查代理或网络',
    posts: [],
  };
}

function normCn(v) {
  return String(v || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

/* -------------------------------------------------- 两套标签，彻底分开
 * customTags：标签词库的标签 [{ cn, en }]，只给 G/D 站用
 * pixivTags ：P站 的标签     [{ cn, tag }]，只给 P站 用
 * 两边互不合并，选了一边就不能选另一边。
 */
function normalizeCustomTags() {
  const conf = getConfig();
  const raw = Array.isArray(conf.customTags) ? conf.customTags : [];
  const pixRaw = Array.isArray(conf.pixivTags) ? conf.pixivTags : [];
  const lib = [];
  const pix = [];
  let dirty = false;

  const pushLib = (en, cn = '') => {
    const name = String(en || '').trim().toLowerCase();
    if (!name) return;
    if (lib.some((x) => x.en === name)) return;
    lib.push({ cn: String(cn || '').trim(), en: name });
  };
  const pushPix = (tag, cn = '') => {
    const name = String(tag || '').trim();
    if (!name) return;
    if (pix.some((x) => x.tag === name)) return;
    pix.push({ cn: String(cn || '').trim(), tag: name });
  };

  for (const item of raw) {
    if (typeof item === 'string') {
      pushLib(item, lookupTag(item)?.cn || '');
      dirty = true;
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    // 兼容之前的三语结构：英文进词库，日文进 P站
    if (item.en) pushLib(item.en, item.cn || '');
    if (item.ja) {
      pushPix(item.ja, item.cn || '');
      dirty = true;
    }
  }
  for (const item of pixRaw) {
    const tag = typeof item === 'string' ? item : item?.tag;
    const cn = typeof item === 'string' ? '' : item?.cn;
    if (tag) pushPix(tag, cn);
    dirty = true;
  }

  // 旧数据是空的、算出来也是空的就什么都不写；只有真的变了才保存，避免误清空
  const libChanged = JSON.stringify(lib) !== JSON.stringify(raw.map((x) => (typeof x === 'string' ? { cn: '', en: x.toLowerCase() } : { cn: x.cn || '', en: String(x.en || '').toLowerCase() })));
  const pixChanged = JSON.stringify(pix) !== JSON.stringify(pixRaw.map((x) => (typeof x === 'string' ? { cn: '', tag: x } : { cn: x.cn || '', tag: x.tag })));
  if (dirty && (libChanged || pixChanged) && !(lib.length === 0 && raw.length > 0) && !(pix.length === 0 && pixRaw.length > 0)) {
    saveConfig({ customTags: lib, pixivTags: pix });
  }
  return { lib, pix };
}

/* 挂起的抓取任务：浏览器开着时点了「自动获取」，等它退出后再读 Cookie 库 */
let pendingCookieCapture = null;
function startPendingCapture(reason = '') {
  if (pendingCookieCapture) return pendingCookieCapture;
  pendingCookieCapture = { startedAt: Date.now(), reason, done: false, result: null, tries: 0 };
  const tick = async () => {
    const job = pendingCookieCapture;
    if (!job || job.done || job.result) return;
    job.tries += 1;
    // 浏览器还开着就继续等（最多 30 分钟）
    const alive = ['QQBrowser.exe', 'chrome.exe', 'msedge.exe']
      .flatMap((n) => listProcs(n))
      .filter((p) => !String(p.cmd || '').includes('remote-debugging-port=9333'));
    if (alive.length || Date.now() - job.startedAt > 30 * 60 * 1000) {
      if (Date.now() - job.startedAt > 30 * 60 * 1000) {
        job.result = { ok: false, error: '等了 30 分钟浏览器还没退出，放弃了' };
      } else {
        setTimeout(tick, 3000).unref?.();
      }
      return;
    }
    try {
      const got = captureCookies('pixiv.net');
      saveConfig({ pixiv: { imageCookie: got.cookie } });
      job.result = { ok: true, count: got.count, browser: got.browser };
      console.log('[pixiv] 浏览器退出后已自动抓取下载 Cookie：' + got.count + ' 个');
    } catch (err) {
      job.result = { ok: false, error: err.message };
    }
  };
  setTimeout(tick, 2000).unref?.();
  return pendingCookieCapture;
}

/** 列出某个 exe 的进程（pid + 命令行），Windows 用 wmic/tasklist */
function listProcs(exeName) {
  try {
    const out = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const j = JSON.parse(String(out).trim() || '[]');
    const arr = Array.isArray(j) ? j : [j];
    return arr.map((x) => ({ pid: x.ProcessId, cmd: x.CommandLine || '' }));
  } catch {
    return [];
  }
}

/** 用你现有浏览器打开一个标签页：同配置再启动一次会被已有实例接管，等于在当前窗口开新页 */
function openTabInUserBrowser(profile, url) {
  const exe = findBrowserExe(profile.label);
  if (!exe) return false;
  try {
    spawn(exe, [`--user-data-dir=${profile.root}`, `--profile-directory=${profile.profile}`, url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    }).unref();
    return true;
  } catch {
    return false;
  }
}

/** 按浏览器名字找可执行文件 */
function findBrowserExe(label) {
  const local = process.env.LOCALAPPDATA || '';
  const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const candidates = [];
  if (/QQ/.test(label)) {
    candidates.push(
      'G:\\QQ浏览器\\QQBrowser\\QQBrowser.exe',
      path.join(local, 'Tencent/QQBrowser/Application/QQBrowser.exe'),
      path.join(pf, 'Tencent/QQBrowser/QQBrowser.exe'),
      path.join(pf86, 'Tencent/QQBrowser/QQBrowser.exe')
    );
  } else if (/Chrome/.test(label)) {
    candidates.push(
      path.join(pf, 'Google/Chrome/Application/chrome.exe'),
      path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
      path.join(local, 'Google/Chrome/Application/chrome.exe')
    );
  } else if (/Edge/.test(label)) {
    candidates.push(
      path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
      path.join(pf, 'Microsoft/Edge/Application/msedge.exe')
    );
  }
  return candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || '';
}

/* 自定标签的所有写操作串行化，避免并发写把别人的条目覆盖掉 */
let customTagLock = Promise.resolve();
function withCustomTagLock(fn) {
  const run = customTagLock.then(fn, fn);
  customTagLock = run.catch(() => {});
  return run;
}

/** 词库标签（带中文与使用量） */
function customTagItems() {
  const { lib } = normalizeCustomTags();
  return lib.map((e) => {
    const hit = e.en ? lookupTag(e.en) : null;
    return { ...e, count: hit?.count || 0, label: e.cn || (hit && hit.cn) || e.en };
  });
}

/** P站 标签（带显示名） */
function pixivTagItems() {
  const { pix } = normalizeCustomTags();
  return pix.map((e) => ({ ...e, label: e.cn || e.tag }));
}


function mergeCustomTag(entry) {
  return customTagItems();
}

/* 自定常用标签：只存名字，返回时补上中文/数量 */

/* ------------------------------------------------------------ 路由 */

/** 用系统默认浏览器打开网址（Windows 的 start，Linux/macOS 的 xdg-open/open） */
function openInDefaultBrowser(url) {
  try {
    if (process.platform === 'win32') {
      // 空标题参数是必须的：start "网址" 会把网址当成窗口标题
      execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      execFile('open', [url], () => {});
    } else {
      execFile('xdg-open', [url], () => {});
    }
    return { launched: true };
  } catch (err) {
    return { launched: false, error: err.message };
  }
}

/* 多标签筛选很少结果时，改成「满足任一」把同标签的图铺满：
   决定按查询记住，保证翻页时口径一致 */
const relaxCache = new Map();

/* 搜索结果内存缓存：同一组查询 90 秒内直接返回，
   这样来回点标签、关掉再点回来、退回首页时都不用重新等源站 */
const searchCache = new Map();
const SEARCH_CACHE_TTL = 5 * 60 * 1000; // 5 分钟：同一关键词来回切标签不必反复打源站
const SEARCH_CACHE_MAX = 300;
/* 项目库最新版本：成功缓存 6 小时，失败 30 分钟（别每次开页面都去打 GitHub） */
const updateCache = new Map();

function searchCacheKey(sp) {
  return [...sp.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => k + '=' + v)
    .join('&');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    /* 静态资源 */
    if (!pathname.startsWith('/api/')) {
      const rel = pathname === '/' ? '/index.html' : pathname;
      const file = path.join(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        return sendError(res, 404, '页面不存在: ' + pathname);
      }
      const ext = path.extname(file);
      const data = fs.readFileSync(file);
      const noStore = ['.html', '.js', '.css'].includes(ext);
      const textType = /^(text\/|application\/(json|javascript)|image\/svg)/i.test(MIME[ext] || '');
      const useGzip = data.length > 1024 && textType && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
      const body = useGzip ? gzipSync(data, { level: 6 }) : data;
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': noStore ? 'no-store' : 'public, max-age=3600',
        ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      });
      return res.end(body);
    }

    /* ---------------- API ---------------- */

    /* 全自动：直接读本机浏览器的 Cookie 库，拿 P站 的登录 Cookie（只用于下载原图） */
    if (pathname === '/api/pixiv-image-cookie/capture' && req.method === 'POST') {
      try {
        const got = captureCookies('pixiv.net');
        saveConfig({ pixiv: { imageCookie: got.cookie } });
        return sendJSON(res, 200, {
          ok: true,
          browser: got.browser,
          count: got.count,
          names: got.names,
          cookieSet: true,
        });
      } catch (err) {
        return sendJSON(res, 200, { ok: false, error: err.message, hint: err.hint || '' });
      }
    }

    /* 用「你自己的浏览器配置」开一个窗口：登录状态直接沿用，抓完就关 */
    if (pathname === '/api/pixiv-image-cookie/window' && req.method === 'POST') {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const body = await readBody(req);
      const mode = body?.mode === 'temp' ? 'temp' : 'mine';

      // 找用户自己的浏览器配置（有 Cookies 库、最近改过的优先）
      const local = process.env.LOCALAPPDATA || '';
      const roots = [
        ['QQ 浏览器', path.join(local, 'Tencent/QQBrowser/User Data'), 'QQBrowser.exe'],
        ['Chrome', path.join(local, 'Google/Chrome/User Data'), 'chrome.exe'],
        ['Edge', path.join(local, 'Microsoft/Edge/User Data'), 'msedge.exe'],
      ];
      const profiles = [];
      for (const [label, root] of roots) {
        if (!fs.existsSync(root)) continue;
        for (const name of fs.readdirSync(root)) {
          const db = path.join(root, name, 'Network', 'Cookies');
          const legacy = path.join(root, name, 'Cookies');
          const file = fs.existsSync(db) ? db : fs.existsSync(legacy) ? legacy : null;
          if (!file) continue;
          try {
            profiles.push({ label, root, profile: name, mtime: fs.statSync(file).mtimeMs });
          } catch {
            /* 读不到就跳过 */
          }
        }
      }
      // 优先 QQ 浏览器：Chrome 127+ 的 Cookie 是 v20 App-Bound 加密，读不出来
      const priority = (p) => (/QQ/.test(p.label) ? 0 : /Edge/.test(p.label) ? 1 : 2);
      profiles.sort((a, b) => priority(a) - priority(b) || b.mtime - a.mtime);
      const mine = profiles[0] || null;

      let opened = false;
      try {
        // 清掉遗留的调试窗口（只动带 remote-debugging-port=9333 的那一组）
        for (const p of listProcs('QQBrowser.exe').concat(listProcs('chrome.exe'), listProcs('msedge.exe'))) {
          if (String(p.cmd || '').includes('remote-debugging-port=9333')) {
            try {
              execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], () => {});
            } catch {
              /* ignore */
            }
          }
        }
        if (browserStatus().running) {
          return sendJSON(res, 200, { ok: false, error: '上次的受控窗口还开着，等它关掉再试' });
        }

        // 用你自己的配置时：浏览器如果开着，就把 P站 开到你当前浏览器里，并挂起「退出后自动抓」
        if (mode === 'mine' && mine) {
          const exeName = /QQ/.test(mine.label) ? 'QQBrowser.exe' : /Chrome/.test(mine.label) ? 'chrome.exe' : 'msedge.exe';
          const alive = listProcs(exeName).filter((p) => !String(p.cmd || '').includes('remote-debugging-port=9333'));
          if (alive.length) {
            const openedTab = openTabInUserBrowser(mine, 'https://www.pixiv.net/');
            startPendingCapture('mine-open');
            return sendJSON(res, 200, {
              ok: true,
              pending: true,
              openedTab,
              browser: mine.label + ' · ' + mine.profile,
              message: openedTab
                ? '已在你的浏览器里开了 P站 标签页；把这个浏览器完全退出后会自动抓取并保存'
                : '没能打开浏览器标签页；但已挂起任务，浏览器退出后会自动抓取',
            });
          }
        }
        const opts = { force: true };
        if (mode === 'mine') {
          if (!mine) return sendJSON(res, 200, { ok: false, error: '没找到你自己的浏览器配置（QQ 浏览器 / Chrome / Edge 都没装？）' });
          const browserExe = findBrowserExe(mine.label);
          if (!browserExe) return sendJSON(res, 200, { ok: false, error: '没找到 ' + mine.label + ' 的程序路径' });
          opts.exe = browserExe;
          opts.userDataDir = mine.root;
          opts.profileDir = mine.profile;
        }
        opened = true;
        await openManaged('https://www.pixiv.net/', opts);

        // 自己的配置一般已登录，几秒内就能拿到 PHPSESSID
        let got = null;
        const rounds = mode === 'mine' ? 15 : 60;
        for (let i = 0; i < rounds; i += 1) {
          await sleep(1000);
          try {
            const c = await captureFromBrowser('pixiv.net');
            if (c && /PHPSESSID=/.test(c.cookie)) {
              got = c;
              break;
            }
          } catch {
            /* 还没就绪 */
          }
        }
        if (!got) {
          return sendJSON(res, 200, {
            ok: false,
            error:
              mode === 'mine'
                ? '没读到 P站 的 PHPSESSID：可能是你的浏览器没登录 P站，或者浏览器还开着导致没有真的用上你的配置'
                : '没等到登录，窗口里登录后再点一次',
          });
        }
        saveConfig({ pixiv: { imageCookie: got.cookie } });
        return sendJSON(res, 200, {
          ok: true,
          count: got.count,
          names: got.names,
          browser: mode === 'mine' ? mine.label + ' · ' + mine.profile : '临时窗口',
        });
      } catch (err) {
        return sendJSON(res, 200, {
          ok: false,
          error: err.message,
          hint: '如果你想用自己浏览器里的登录，请先把它完全退出，再点一次',
        });
      } finally {
        if (opened) {
          try {
            await closeBrowser();
          } catch {
            /* 关不掉就算了 */
          }
        }
      }
    }

    /* 导入用户手动复制出来的 Cookies 数据库文件（可连同 -wal 一起导入） */
    if (pathname === '/api/pixiv-image-cookie/import-file' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 80 * 1024 * 1024) return sendError(res, 413, '文件超过 80MB');
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      if (!raw.length) return sendError(res, 400, '没有收到文件');

      // 两种进法：单个二进制，或 { main, wal } 的 base64 JSON（连同 WAL 一起导入）
      let mainBuf = raw;
      let walBuf = null;
      if (String(req.headers['content-type'] || '').includes('application/json')) {
        try {
          const j = JSON.parse(raw.toString('utf8'));
          mainBuf = Buffer.from(String(j.main || ''), 'base64');
          if (j.wal) walBuf = Buffer.from(String(j.wal), 'base64');
        } catch {
          return sendJSON(res, 200, { ok: false, error: 'JSON 解析失败' });
        }
      }
      if (mainBuf.subarray(0, 15).toString('latin1') !== 'SQLite format 3') {
        return sendJSON(res, 200, { ok: false, error: '这不是 Cookies 数据库文件（开头不是 SQLite format 3）' });
      }

      const dir = path.join(DATA_DIR, 'tmpck-' + crypto.randomBytes(4).toString('hex'));
      try {
        fs.mkdirSync(dir, { recursive: true });
        const mainPath = path.join(dir, 'Cookies');
        fs.writeFileSync(mainPath, mainBuf);
        if (walBuf) fs.writeFileSync(mainPath + '-wal', walBuf);

        const local = process.env.LOCALAPPDATA || '';
        const statePaths = [
          path.join(local, 'Tencent/QQBrowser/User Data/Local State'),
          path.join(local, 'Google/Chrome/User Data/Local State'),
          path.join(local, 'Microsoft/Edge/User Data/Local State'),
        ].filter((p) => {
          try {
            return fs.existsSync(p);
          } catch {
            return false;
          }
        });

        let lastErr = null;
        for (const st of statePaths) {
          try {
            const got = readCookies(mainPath, st, 'pixiv.net');
            const names = Object.keys(got || {});
            if (!names.length) throw new Error('文件里没有 pixiv.net 的 Cookie（可能拷的时候浏览器还开着，数据还在 Cookies-wal 里）');
            const cookie = names.map((k) => k + '=' + got[k]).join('; ');
            if (!/PHPSESSID=/.test(cookie)) throw new Error('这份文件里的 pixiv Cookie 不含 PHPSESSID（可能没在浏览器里登录 P站）');
            saveConfig({ pixiv: { imageCookie: cookie } });
            return sendJSON(res, 200, { ok: true, count: names.length, state: path.basename(path.dirname(st)) });
          } catch (err) {
            lastErr = err;
          }
        }
        const msg = (lastErr && lastErr.message) || '解析失败';
        return sendJSON(res, 200, { ok: false, error: msg });
      } finally {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }

    if (pathname === '/api/pixiv-image-cookie/pending' && req.method === 'GET') {
      return sendJSON(res, 200, {
        pending: Boolean(pendingCookieCapture && !pendingCookieCapture.result),
        tries: pendingCookieCapture?.tries || 0,
        startedAt: pendingCookieCapture?.startedAt || 0,
        result: pendingCookieCapture?.result || null,
        imageCookieSet: Boolean(getConfig().pixiv?.imageCookie),
      });
    }

    /* ---------------- P站 App API（之前的路由被误删，重新加回来） ---------------- */
    if (pathname === '/api/pixiv-app/status' && req.method === 'GET') {
      return sendJSON(res, 200, { ...appStatus(), dictSize: pixivTagDictSize() });
    }
    if (pathname === '/api/pixiv-app/login' && req.method === 'GET') {
      return sendJSON(res, 200, loginUrl());
    }
    if (pathname === '/api/pixiv-app/token' && req.method === 'POST') {
      const body = await readBody(req);
      // 没填 token 就测当前已保存的会话（「测试连接」常用这个）
      const token = String(body?.refreshToken || body?.token || '').trim() || (getConfig().pixiv?.refreshToken || '');
      if (!token) return sendJSON(res, 400, { ok: false, error: '缺少 refresh_token' });
      try {
        const hit = await testRefreshToken(token);
        saveConfig({ pixiv: { refreshToken: hit.refreshToken || token, appUser: hit.user || '' } });
        return sendJSON(res, 200, { ok: true, user: hit.user || '', name: hit.name || '', ...appStatus() });
      } catch (err) {
        return sendJSON(res, 400, { ok: false, error: err.message });
      }
    }
    if (pathname === '/api/pixiv-app/refresh-token' && req.method === 'POST') {
      const body = await readBody(req);
      const token = String(body?.refreshToken || '').trim();
      if (!token) return sendJSON(res, 400, { ok: false, error: '缺少 refresh_token' });
      try {
        const hit = await testRefreshToken(token);
        saveConfig({ pixiv: { refreshToken: hit.refreshToken || token, appUser: hit.user || '' } });
        return sendJSON(res, 200, { ok: true, user: hit.user || '' });
      } catch (err) {
        return sendJSON(res, 400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/version' && req.method === 'GET') {
      return sendJSON(res, 200, { build: '1.0.18', node: process.version, cwd: process.cwd() });
    }

    /* 检测项目库有没有新版本：服务端去问 GitHub，避免浏览器端被墙/被代理坑 */
    if (pathname === '/api/update-check' && req.method === 'GET') {
      const hit = updateCache.get('latest');
      const ttl = hit && hit.ok ? 6 * 3600 * 1000 : 30 * 60 * 1000;
      if (hit && Date.now() - hit.at < ttl) return sendJSON(res, 200, hit.data);
      let data;
      try {
        const rel = await fetchJSON('https://api.github.com/repos/big-fat-fish-agent/wanxiang-juhe/releases/latest?cb=' + Date.now(), {
          timeout: 12000,
          retries: 0,
          headers: { Accept: 'application/vnd.github+json' },
        });
        data = {
          ok: true,
          latest: String(rel.tag_name || '').replace(/^v/i, ''),
          name: rel.name || '',
          url: rel.html_url || 'https://github.com/big-fat-fish-agent/wanxiang-juhe/releases',
          download: rel.assets?.[0]?.browser_download_url || '',
          publishedAt: rel.published_at || '',
        };
      } catch (e) {
        data = { ok: false, latest: '', url: '', error: String(e?.message || e) };
      }
      updateCache.set('latest', { at: Date.now(), ok: data.ok, data });
      return sendJSON(res, 200, data);
    }

    /* 一键更新：由服务端拉起 update.ps1（它会停服务→覆盖→重启），页面轮询版本后自动刷新 */
    if (pathname === '/api/update-apply' && req.method === 'POST') {
      if (process.platform !== 'win32') return sendError(res, 400, '一键更新目前只支持 Windows');
      const applyScript = path.join(ROOT, 'lib', 'applyupdate.mjs');
      if (!fs.existsSync(applyScript)) return sendError(res, 400, '缺少 lib/applyupdate.mjs（请用最新分发包）');
      const logPath = path.join(DATA_DIR, 'update.log');
      const say = (m) => {
        try {
          fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${m}\n`);
        } catch {
          /* 日志写不了就跳过 */
        }
      };
      try {
        say('=== 收到一键更新请求 ===');
        // 1) 问 GitHub 要最新 release 的 zip（带时间戳绕开 CDN 缓存）
        const rel = await fetchJSON('https://api.github.com/repos/big-fat-fish-agent/wanxiang-juhe/releases/latest?cb=' + Date.now(), {
          timeout: 20000,
          retries: 1,
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'wanxiang-juhe-updater' },
        });
        const asset = (rel?.assets || []).find((x) => String(x.name || '').endsWith('.zip'));
        if (!asset) return sendError(res, 502, '最新 release 里没有 zip');
        say(`最新包 ${asset.name} ${asset.size} 字节`);
        const dl = await fetch(asset.browser_download_url + '?cb=' + Date.now(), {
          headers: { 'User-Agent': 'wanxiang-juhe-updater' },
          signal: AbortSignal.timeout(180000),
        });
        if (!dl.ok) throw new Error('下载失败 HTTP ' + dl.status);
        const buf = Buffer.from(await dl.arrayBuffer());
        const tmpDir = path.join(DATA_DIR, 'update-staging');
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.mkdirSync(tmpDir, { recursive: true });
        const zipPath = path.join(tmpDir, 'update.zip');
        fs.writeFileSync(zipPath, buf);
        // 2) 解压（用系统 Expand-Archive，同步等待完成）
        const extractDir = path.join(tmpDir, 'pkg');
        const ps = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
        const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 180000, windowsHide: true });
        if (r.status !== 0) {
          say('解压失败: ' + String(r.stderr || r.error || ''));
          return sendError(res, 500, '解压失败：' + String(r.stderr || r.error || '').slice(0, 120));
        }
        let srcDir = extractDir;
        if (!fs.existsSync(path.join(srcDir, 'server.mjs'))) {
          const inner = fs.readdirSync(extractDir).find((d) => fs.existsSync(path.join(extractDir, d, 'server.mjs')));
          if (inner) srcDir = path.join(extractDir, inner);
        }
        if (!fs.existsSync(path.join(srcDir, 'server.mjs'))) return sendError(res, 500, '压缩包里没找到 server.mjs');
        say('解压完成，启动执行器');
        // 3) 拉起执行器：它负责杀旧进程、覆盖文件、重启（独立进程，不受本次请求影响）
        const child = spawn(process.execPath, [applyScript, srcDir, ROOT, String(process.pid)], {
          cwd: ROOT,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
        sendJSON(res, 200, { ok: true, started: true, version: String(rel.tag_name || '').replace(/^v/i, ''), note: '正在覆盖并重启，页面会自动刷新' });
        // 把端口让出来给执行器覆盖文件，随后由它唤醒服务
        setTimeout(() => process.exit(0), 800);
        return;
      } catch (e) {
        say('一键更新失败: ' + e.message);
        return sendError(res, 500, '一键更新失败：' + e.message);
      }
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      const conf = getConfig();
      const probes = await Promise.all(
        ['pixiv', 'gelbooru', 'danbooru'].map(async (s) => {
          const arg = s === 'pixiv' ? conf.pixiv.cookie : s === 'gelbooru' ? conf.gelbooru : conf.danbooru;
          const info = await SOURCES[s].probe(arg);
          return [s, info];
        })
      );
      const tags = tagStatus();
      return sendJSON(res, 200, {
        sources: Object.fromEntries(probes),
        tags,
        config: publicConfig(),
        serverTime: new Date().toISOString(),
      });
    }

    // 用户有请求 → 后台融合让路

    if (pathname === '/api/search' && req.method === 'GET') {
      // 搜索框里的 / 也当多标签分隔符（@作者 模式保持原样）
      const rawQ = (url.searchParams.get('q') || '').trim();
      const q = rawQ.startsWith('@') ? rawQ : rawQ.replace(/\//g, ' ').replace(/\s+/g, ' ');
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      // 作者模式：点作者名进来，或搜索框里用 @名字
      const artist = (url.searchParams.get('artist') || '').trim();
      const artistId = (url.searchParams.get('artistId') || '').trim();
      const sortParam = url.searchParams.get('sort');
      const sort = sortParam === 'popular' || sortParam === 'likes' ? sortParam : 'new';
  // P站 翻页锚点：客户端把当前已加载的最小作品 id 传上来，服务端只返回比它更早的
  const pbefore = String(url.searchParams.get('pbefore') || '').replace(/\D/g, '');
  // P站 已加载数量：服务端从附近 offset 开始扫，避免每次都从第 0 页找起
  const poff = Math.max(0, Number(String(url.searchParams.get('poff') || '').replace(/\D/g, '')) || 0);
      const rating = url.searchParams.get('rating') || 'all';
      // AI 作品过滤：all=默认全部 / hide=不显示 AI / only=只看 AI
      const aiMode = ['hide', 'only'].includes(url.searchParams.get('ai')) ? url.searchParams.get('ai') : 'all';
      // 分类里选中的标签：源站各有标签数上限（D站匿名只有 2 个），
      // 所以这里拿全量条件对结果再过滤一遍，保证显示的图真的符合所有选中项
      let ftags = (url.searchParams.get('ftags') || '')
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);

      // 整串本身就是一个标签时（例如 "blue archive" → blue_archive），按单个标签搜，
      // 不要拆成两个词去做 AND
      let wordQ = q;
      const phrase = q.replace(/\s+/g, '_');
      if (q && /\s/.test(q) && lookupTag(phrase)) {
        wordQ = phrase;
        ftags = [phrase.toLowerCase()];
      }
      // 只给 P站用的标签（P站词库收藏/勾选的日文标签）
      const ptags = (url.searchParams.get('ptags') || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const requested = (url.searchParams.get('sources') || 'pixiv,gelbooru,danbooru')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => ['pixiv', 'gelbooru', 'danbooru'].includes(s));
      const conf = getConfig();
      const sources = requested.filter((s) => conf.sources[s] !== false);
      const started = Date.now();

      // 同一组查询直接吃内存缓存（90 秒），避免来回点标签时反复等源站
      const noCache = url.searchParams.get('nocache') === '1';
      const cacheKey = searchCacheKey(url.searchParams);
      const cacheHit = noCache ? null : searchCache.get(cacheKey);
      if (cacheHit && Date.now() - cacheHit.at < SEARCH_CACHE_TTL) {
        return sendJSON(res, 200, { ...cacheHit.data, cached: true });
      }

      // 中文/日文关键词 → 英文标签，供 G/D 站使用（P站仍用原文）
      let altQ = q;
      let altNote = '';
      if (q && /[\u3040-\u30ff\u4e00-\u9fa5]/.test(q)) {
        const best = reverseLookup(q);
        if (best && best.name && best.name.toLowerCase() !== q.toLowerCase()) {
          altQ = best.name;
          altNote = `已转译 ${best.name}`;
        }
      }

      // 两套标签彻底分开：ftags 是词库标签（G/D 用），ptags 是 P站 标签（P站 用）
      const { lib, pix } = normalizeCustomTags();
      const libSelected = ftags.map((key) => lib.find((x) => x.en === key) || { en: key, cn: '' });
      const pixSelected = ptags.map((key) => pix.find((x) => x.tag === key) || { tag: key, cn: '' });

      // 命中判定：一张图带上该标签的任一种写法（英文/日文/中文）就算命中
      const aliasOfLib = (x) => [x.en, x.cn].filter(Boolean).map((v) => String(v).toLowerCase());
      const aliasOfPix = (x) => [x.tag, x.cn].filter(Boolean).map((v) => String(v).toLowerCase());
      const conditions = [
        ...libSelected.map((x) => aliasOfLib(x)),
        ...pixSelected.map((x) => aliasOfPix(x)),
      ].filter((a) => a.length);

      const matchCount = (p) => {
        if (!conditions.length) return 0;
        const names = new Set((p.tags || []).map((t) => String(t.name || t).toLowerCase()));
        let n = 0;
        for (const aliases of conditions) {
          if (aliases.some((a) => names.has(a))) n += 1;
        }
        return n;
      };

      const enTags = libSelected.map((x) => x.en).filter(Boolean);
      const pixTags = pixSelected.map((x) => x.tag).filter(Boolean);

      // P站 只认它自己的标签；G/D 只认词库的英文标签
      const commonLib = libSelected.length
        ? [...libSelected].sort((x, y) => (lookupTag(y.en)?.count ?? 0) - (lookupTag(x.en)?.count ?? 0))[0]
        : null;
      const commonTag = commonLib ? commonLib.en : '';
      const commonPixTag = pixTags[0] || '';

      const wantRelax = url.searchParams.get('relax') === '1' && conditions.length >= 2;

      const runFetch = async (override) =>
        Promise.all(
          sources.map(async (source) => {
            // 分级筛选与站点能力不匹配时直接跳过，别白请求、也别显示成加载失败
            if (source === 'gelbooru' && (rating === 's' || rating === 'e')) {
              return { source, ok: true, skipped: true, ms: 0, posts: [], total: 0, hasMore: false, note: 'safebooru 仅全年龄，当前分级已跳过' };
            }
            if (source === 'pixiv' && rating === 's') {
              return { source, ok: true, skipped: true, ms: 0, posts: [], total: 0, hasMore: false, note: 'P站没有敏感分级，当前分级已跳过' };
            }
            // 只选了词库标签（G/D 专用）时，P站没有任何查询条件，拉回来也会被标签过滤掉
            if (source === 'pixiv' && !q && !pixTags.length && libSelected.length) {
              return { source, ok: true, skipped: true, ms: 0, posts: [], total: 0, hasMore: false, note: '当前只选了词库标签（仅配 G/D 站），P站已跳过' };
            }
            // 只选了 P站 标签时，G/D 同理没有可用查询条件
            if (source !== 'pixiv' && !q && !libSelected.length && pixTags.length) {
              return { source, ok: true, skipped: true, ms: 0, posts: [], total: 0, hasMore: false, note: '当前只选了 P站 标签，该站已跳过' };
            }
            let useQ;
            if (source === 'pixiv') {
              // P站：搜索词 + 所有选中标签的日文/中文/英文写法
              const words = [q, ...pixTags].filter(Boolean);
              useQ = override && override.pix ? override.pix : words.join(' ');
            } else {
              // G/D：只吃英文标签，中文/日文会被源站忽略
              useQ =
                override && override.booru
                  ? override.booru
                  : q
                    ? wordQ === q && altQ !== q
                      ? altQ
                      : wordQ
                    : enTags.join(' ');
            }
            // 选中多个标签时条件很严，单页 40 条往往被筛空；给每站放大到 100 条
            const perSourceLimit = conditions.length ? 100 : undefined;
            // 只看 AI：直接把 AI 标签拼进搜索，按当前排序去搜 AI 作品本身（不是筛现有结果）
            if (aiMode === 'only') {
              const aiTag = source === 'pixiv' ? 'AI' : source === 'danbooru' ? 'ai-generated' : 'ai_generated';
              useQ = [useQ, aiTag].filter(Boolean).join(' ');
            }
            // 作者模式：G/D 站直接把作者名当标签拼进查询
            if (artist && source !== 'pixiv') useQ = [useQ, artist].filter(Boolean).join(' ');
            // 热门：D站用官方 HOT（order:rank）；G站没有官方 HOT，用评分门槛 score:>=50 近似
            if (sort === 'popular' && source === 'danbooru') {
              useQ = [useQ, 'order:rank'].filter(Boolean).join(' ');
            }
            if (sort === 'popular' && source === 'gelbooru') {
              useQ = [useQ, 'score:>=50'].filter(Boolean).join(' ');
            }
            // 历史点赞量：用各站原生的累计热度排序；P站没有该排序参数，由适配器按收藏数本地排
            if (sort === 'likes' && source === 'danbooru') {
              useQ = [useQ, 'order:score'].filter(Boolean).join(' ');
            }
            if (sort === 'likes' && source === 'gelbooru') {
              useQ = [useQ, 'sort:score'].filter(Boolean).join(' ');
            }
            // D站分级：能塞进匿名 2 标签限制时直接用原生 rating: 查询，避免取回一大堆再本地筛
            if (source === 'danbooru' && (rating === 'e' || rating === 'g')) {
              const parts = useQ.split(/\s+/).filter(Boolean);
              const hasOrder = parts.some((t) => /^order:/i.test(t));
              const hasRating = parts.some((t) => /^rating:/i.test(t));
              const realCount = parts.filter((t) => !/^(order|rating):/i.test(t)).length;
              if (!hasRating && realCount + (hasOrder ? 1 : 0) < 2) {
                useQ = [useQ, rating === 'e' ? 'rating:explicit' : 'rating:general'].filter(Boolean).join(' ');
              }
            }
            // 三站每页配额拉平（各 20 张）：避免某一站数量压过其它站，整页只剩它
            // 分级筛选会筛掉一部分结果，单页多取一点候选，避免翻好几页才凑够一屏
            const perLimit = aiMode === 'only' && source !== 'pixiv' ? 100 : conditions.length || rating !== 'all' ? 60 : 20;
            const gmode = source === 'gelbooru' ? String(url.searchParams.get('gmode') || '') : '';
            const aiTagName = source === 'pixiv' ? 'AI' : source === 'danbooru' ? 'ai-generated' : 'ai_generated';
            const aiTagAdded = aiMode === 'only' && useQ.split(' ').includes(aiTagName);
            let r = await searchSource(source, { q: useQ, page, sort, limit: perLimit, artist, artistId, gmode, beforeId: source === 'pixiv' ? pbefore : '', offsetHint: source === 'pixiv' ? poff : 0 });
            // 只看 AI：D/G 站把 ai 标签拼进查询有时会查空（标签别名不同），退回普通查询再按 AI 标记筛
            if (aiTagAdded && !r.posts.length) {
              const qNoAi = useQ.split(' ').filter((t) => t && t !== aiTagName).join(' ');
              try {
                const alt = await searchSource(source, { q: qNoAi, page, sort, limit: perLimit, artist, artistId, gmode, beforeId: source === 'pixiv' ? pbefore : '', offsetHint: source === 'pixiv' ? poff : 0 });
                if (alt.posts.length) r = alt;
              } catch {
                /* 保持原结果 */
              }
            }
            if (!r.posts.length && source !== 'gelbooru') {
              await new Promise((z) => setTimeout(z, 300));
              r = await searchSource(source, { q: useQ, page, sort, limit: perLimit, artist, artistId, gmode, beforeId: source === 'pixiv' ? pbefore : '', offsetHint: source === 'pixiv' ? poff : 0 });
            }
            // 只看 AI：D/G 站标签别名不统一——先按 AI 标签查，查不到就退回普通查询后按标签匹配
            if (aiMode === 'only' && source !== 'pixiv' && !r.posts.length) {
              const qNoAi = useQ.split(' ').filter((t) => t && t !== aiTagName).join(' ');
              try {
                const wide = await searchSource(source, { q: qNoAi, page, sort, limit: 60, artist, artistId, gmode });
                const aiOnly = (wide.posts || []).filter(isAiPost);
                if (aiOnly.length) r = { ...wide, posts: aiOnly.slice(0, 20) };
              } catch {
                /* 保持原结果 */
              }
            }
            if (aiMode === 'only') {
              // P/G 已经用 AI 标签查出来了，直接截断；D 站的标签别名不稳，再按标记筛一遍
              r.posts = source === 'danbooru' ? (r.posts || []).filter(isAiPost).slice(0, 20) : (r.posts || []).slice(0, 20);
            }
            if (altNote && source !== 'pixiv' && useQ === altQ) r.note = altNote;
            if (sort === 'popular' && source === 'gelbooru' && Array.isArray(r.posts) && r.posts.length) {
              r.posts = r.posts.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
              r.note = 'G站 HOT：评分 ≥50，按 score 排序';
            }
            return r;
          })
        );

      const postProcess = (rs) => {
        let list = interleave(rs, sort);
        if (conf.filters?.hideBlocked !== false) {
          const words = Array.isArray(conf.blacklist) ? conf.blacklist : [];
          list = list.filter((p) => !blacklisted(p, words));
        }
        return list.filter((p) => ratingPass(p, rating));
      };

      let strictCount = 0;
      let relaxed = wantRelax;
      let results = await runFetch(
        relaxed && conditions.length
          ? { booru: commonTag, pix: [q, commonPixTag].filter(Boolean).join(' ') }
          : null
      );
      let posts = postProcess(results);

      if (conditions.length >= 2 && !relaxed) {
        // 严格模式下告诉前端"同时满足的只有多少张"，让用户自己决定要不要放宽
        strictCount = posts.filter((p) => matchCount(p) === conditions.length).length;
      }

      if (conditions.length) {
        posts = posts
          .map((p) => ({ p, n: matchCount(p) }))
          .filter((x) => (relaxed ? x.n > 0 : x.n === conditions.length))
          .sort((a, b) => (relaxed ? b.n - a.n : 0))
          .map((x) => x.p);
        if (relaxCache.size > 500) relaxCache.clear();
      }
      // 作者模式：只留下这个作者的作品（避免标签搜索把别人的图也带进来）
      if (artist || artistId) {
        const want = artist.toLowerCase();
        // G/D 站的 artist 字段常常是空的，作者名要从 tag 分类里的「画师」标签取
        const nameOf = (p) => String(
          p.artist?.name ||
          (p.tags || []).find((t) => Number(t.cat) === 1)?.name ||
          ''
        ).toLowerCase();
        posts = posts.filter((p) => {
          const a = nameOf(p);
          const id = String(p.artist?.id || '');
          if (artistId) return id ? id === artistId : Boolean(want) && a.includes(want);
          return want ? a === want || a.includes(want) : true;
        });
      }
      posts = posts.map((p) => ({ ...p, uid: `${p.source}:${p.id}` }));
      // 同一站同一条帖子只保留一次（源站分页重叠时会出现重复）
      const seenUid = new Set();
      posts = posts.filter((p) => (seenUid.has(p.uid) ? false : (seenUid.add(p.uid), true)));

      // 标出 AI 作品：P站用官方 aiType，G/D 站看标签；再按前端的三联开关过滤
      posts = posts.map((p) => ({ ...p, ai: isAiPost(p) }));
      if (aiMode === 'hide') posts = posts.filter((p) => !p.ai);
      else if (aiMode === 'only') posts = posts.filter((p) => p.ai);

      const perSource = {};
      for (const r of results) {
        perSource[r.source] = {
          ok: r.ok,
          count: (r.posts || []).length,
          ms: r.ms,
          error: r.error || '',
          hint: r.hint || '',
          note: r.note || '',
          skipped: r.skipped || false,
        };
      }
      const payload = {
        posts,
        page,
        hasMore: results.some((r) => r.hasMore),
        sources: perSource,
        took: Date.now() - started,
        query: q,
        relaxed,
        strictCount,
        matchedTags: ftags,
      };
      if (searchCache.size > SEARCH_CACHE_MAX) searchCache.clear();
      if (!noCache) searchCache.set(cacheKey, { at: Date.now(), data: payload });
      return sendJSON(res, 200, payload);
    }

    if (pathname === '/api/detail' && req.method === 'GET') {
      const source = url.searchParams.get('source');
      const id = url.searchParams.get('id');
      if (!SOURCES[source]) return sendError(res, 400, '未知数据源');
      if (!id) return sendError(res, 400, '缺少 id');
      const conf = getConfig();
      await throttle(source);
      const post =
        source === 'pixiv'
          ? await pixiv.detail({ id, cookie: conf.pixiv.cookie })
          : source === 'gelbooru'
            ? await gelbooru.detail({ id, cfg: conf.gelbooru })
            : await danbooru.detail({ id, cfg: conf.danbooru });
      if (isVideoPost(post)) return sendError(res, 404, '视频内容不在万象聚合的读取范围');
      return sendJSON(res, 200, { post: { ...post, uid: `${source}:${id}` } });
    }

    if (pathname === '/api/tags/search' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const limit = Math.min(100, Number(url.searchParams.get('limit') || 30));
      const cat = url.searchParams.get('cat');
      await ensureTags().catch(() => {});
      const items = searchTags(q, { limit, cat: cat === null || cat === '' ? null : Number(cat) });
      return sendJSON(res, 200, { items, total: tagStatus().count, query: q });
    }

    if (pathname === '/api/tags/groups' && req.method === 'GET') {
      await ensureTags().catch(() => {});
      return sendJSON(res, 200, groupSummary());
    }

    if (pathname === '/api/tags/browse' && req.method === 'GET') {
      await ensureTags().catch(() => {});
      return sendJSON(
        res,
        200,
        listByGroup({
          group: url.searchParams.get('group') || 'all',
          q: url.searchParams.get('q') || '',
          page: Number(url.searchParams.get('page') || 1),
          limit: Math.min(400, Number(url.searchParams.get('limit') || 140)),
          sort: url.searchParams.get('sort') === 'name' ? 'name' : 'count',
          cat: url.searchParams.get('cat') ?? '',
        })
      );
    }

    if (pathname === '/api/tags/top' && req.method === 'GET') {
      const cat = url.searchParams.get('cat');
      const limit = Math.min(120, Number(url.searchParams.get('limit') || 60));
      await ensureTags().catch(() => {});
      return sendJSON(res, 200, { items: topTags(cat === null ? null : Number(cat), limit), total: tagStatus().count });
    }

    
/* -------------------------------------------------- 自定常用标签（三语合并）
 * 一条 = { cn, en, ja }：cn 中文名、en 词库英文标签、ja P站日文标签。
 * 合并规则：cn / en / ja 任一相同就视为同一条，把缺的字段补上。 */
    /* ---------------- 自定常用标签：词库与 P站 彻底分开 ---------------- */
    if (pathname === '/api/custom-tags' && req.method === 'GET') {
      await ensureTags().catch(() => {});
      return sendJSON(res, 200, { items: customTagItems() });
    }

    if (pathname === '/api/custom-tags' && req.method === 'POST') {
      await ensureTags().catch(() => {});
      const body = await readBody(req);
      const action = body?.action === 'remove' ? 'remove' : 'add';
      let en = String(body?.en || '').trim().toLowerCase();
      const cn = String(body?.cn || '').trim();
      if (!en) return sendJSON(res, 400, { error: '缺少词库标签名' });

      const { lib } = normalizeCustomTags();
      if (action === 'remove') {
        saveConfig({ customTags: lib.filter((x) => x.en !== en) });
        return sendJSON(res, 200, { items: customTagItems() });
      }
      const hit = lookupTag(en);
      if (!hit) return sendJSON(res, 404, { error: '词库里没有这个标签：' + en });
      en = hit.name;
      if (!lib.some((x) => x.en === en)) lib.push({ cn: cn || hit.cn || '', en });
      saveConfig({ customTags: lib });
      return sendJSON(res, 200, { items: customTagItems() });
    }

    /* P站词库：GET 查（关键词 → 相关标签 / 无关键词 → 日榜热门），POST 收藏 */
    if (pathname === '/api/pixiv-tags' && req.method === 'GET') {
      const word = (url.searchParams.get('q') || '').trim();
      const conf2 = getConfig();
      try {
        const items = word ? await pixivRelatedTags(word, conf2.pixiv) : await pixivRankingTags(conf2.pixiv);
        return sendJSON(res, 200, { items, saved: pixivTagItems(), mode: word ? 'related' : 'ranking' });
      } catch (err) {
        return sendJSON(res, 200, { items: [], saved: pixivTagItems(), error: err.message, hint: err.hint || '' });
      }
    }

    if (pathname === '/api/pixiv-tags' && req.method === 'POST') {
      const body = await readBody(req);
      const action = body?.action === 'remove' ? 'remove' : 'add';
      const tag = String(body?.tag || '').trim();
      const cn = String(body?.cn || '').trim();
      if (!tag) return sendJSON(res, 400, { error: '缺少 P站 标签名' });

      const { pix } = normalizeCustomTags();
      if (action === 'remove') {
        saveConfig({ pixivTags: pix.filter((x) => x.tag !== tag) });
        return sendJSON(res, 200, { saved: pixivTagItems() });
      }
      if (!pix.some((x) => x.tag === tag)) pix.push({ cn, tag });
      saveConfig({ pixivTags: pix });
      return sendJSON(res, 200, { saved: pixivTagItems() });
    }

    if (pathname === '/api/tags/lookup' && req.method === 'GET') {
      const names = (url.searchParams.get('names') || '').split(',').filter(Boolean);
      await ensureTags().catch(() => {});
      return sendJSON(res, 200, { tags: lookupMany(names), categories: CATEGORY });
    }

    if (pathname === '/api/tags/sync' && req.method === 'POST') {
      const info = await ensureTags({ force: true });
      return sendJSON(res, 200, { ok: true, tags: info });
    }

    if (pathname === '/api/tag-categories' && req.method === 'GET') {
      const file = path.join(DATA_DIR, 'tag-categories.json');
      if (!fs.existsSync(file)) return sendJSON(res, 200, { groups: [] });
      const stat = fs.statSync(file);
      if (!tagCatCache.data || tagCatCache.mtime !== stat.mtimeMs) {
        try {
          tagCatCache = { mtime: stat.mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
        } catch {
          tagCatCache = { mtime: stat.mtimeMs, data: { groups: [] } };
        }
      }
      await ensureTags().catch(() => {});
      const groups = (tagCatCache.data.groups || [])
        .map((g) => {
          const tags = (g.tags || [])
            .map((name) => {
              const hit = lookupTag(name);
              return { name, cn: hit?.cn || '', count: hit?.count ?? 0 };
            })
            .filter((t) => t.count > 0);
          return { ...g, tags, total: tags.reduce((s, t) => s + t.count, 0) };
        })
        .filter((g) => g.tags.length);
      return sendJSON(res, 200, { groups, updatedAt: tagCatCache.data.updatedAt || '' });
    }

    if (pathname === '/api/series' && req.method === 'GET') {
      const ids = (url.searchParams.get('ids') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 80);
      const entries = await mapPool(ids, 4, async (id) => {
        try {
          return [id, await pixivSeriesFor(id)];
        } catch {
          return [id, null];
        }
      });
      return sendJSON(res, 200, { items: Object.fromEntries(entries.filter(([id, v]) => v)) });
    }

    if (pathname === '/api/invert' && req.method === 'POST') {
      return handleInvert(req, res);
    }

    /* 魔法解析：上传的图片直接解析（同样只在内存里过一遍） */
    if (pathname === '/api/pnginfo' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 30 * 1024 * 1024) return sendError(res, 413, '图片超过 30MB');
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      if (!buffer.length) return sendError(res, 400, '没有收到图片数据');
      let info = parseGenerationInfo(buffer);
      if (!info.ok) {
        const st = stealthInfo(buffer);
        if (st) info = { ...st, ok: true };
      }
      return sendJSON(res, 200, { ...info, bytes: buffer.length });
    }

    /* 法术解析：下载原图 → 读 pnginfo → 解析 SD / NovelAI 参数（全程内存，不落盘） */
    if (pathname === '/api/pnginfo' && req.method === 'GET') {
      const cid = (url.searchParams.get('id') || '').trim();
      const date = (url.searchParams.get('date') || '').trim();
      const source = (url.searchParams.get('source') || '').trim();
      const raw = url.searchParams.get('url') || '';

      // P站 的 master1200 是压缩过的 JPG；原图在 img-original 下，能用上传时间拼出来
      const candidates = [];
      if (/^https?:\/\//i.test(raw)) candidates.push(raw);
      if (source === 'pixiv' && cid && date) {
        const m = date.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
        if (m) {
          const base = `https://i.pximg.net/img-original/img/${m[1]}/${m[2]}/${m[3]}/${m[4]}/${m[5]}/${m[6]}/${cid}_p0`;
          candidates.push(base + '.png', base + '.jpg');
        }
      }
      // D站 的 md5 可以直接拿原图（通常是 PNG，带 pnginfo）
      const md5 = (url.searchParams.get('md5') || '').trim();
      if (source === 'danbooru' && /^[0-9a-f]{32}$/i.test(md5)) {
        candidates.push(`https://danbooru.donmai.us/original/${md5}`, `https://danbooru.donmai.us/original/${md5}.png`);
      }
      // G站 的 sample 路径换成 images 就是原图
      if (source === 'gelbooru' && /\/samples\//i.test(raw)) {
        candidates.push(raw.replace(/\/samples\//i, '/images/'));
      }
      if (/^https?:\/\//i.test(raw) && /\.jpe?g(\?|$)/i.test(raw)) candidates.push(raw.replace(/\.jpe?g(\?|$)/i, '.png$1'));

      if (!candidates.length) return sendError(res, 400, '缺少图片地址');

      // P站 的 R18 原图对匿名请求会返回洗掉元数据的副本；这里可以带一个专用 Cookie
      const conf3 = getConfig();
      const imgHeaders = {};
      const pixCookie = conf3.pixiv?.imageCookie || conf3.pixiv?.cookie || '';
      if (source === 'pixiv' && pixCookie) {
        imgHeaders.Cookie = pixCookie;
        imgHeaders['user-agent'] =
          conf3.pixiv.userAgent ||
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
      }
      const tried = [];
      for (const target of candidates) {
        try {
          const got = await fetchImage(target, refererFor(target, source), imgHeaders);
          let info = parseGenerationInfo(got.buffer);
        if (!info.ok) {
          const st = stealthInfo(got.buffer);
          if (st) info = { ...st, ok: true };
        }
          if (info.ok) return sendJSON(res, 200, { ...info, bytes: got.buffer.length, mime: got.mime, tried });
          tried.push({
            url: target,
            why: info.error,
            sha256: crypto.createHash('sha256').update(got.buffer).digest('hex'),
            bytes: got.buffer.length,
            chunks: info.pngChunks || null,
            mime: got.mime,
            bytes: got.buffer.length,
          });
        } catch (err) {
          tried.push({ url: target, why: err.message });
        }
      }
      const last = tried[tried.length - 1] || {};
      const withChunks = [...tried].reverse().find((t) => t.chunks);
      return sendJSON(res, 200, {
        ok: false,
        pngChunks: withChunks?.chunks || null,
        sha256: withChunks?.sha256 || null,
        bytes: withChunks?.bytes || null,
        triedSummary: tried.map((t) => ({ url: t.url, why: t.why, mime: t.mime, bytes: t.bytes })),
        error:
          tried.some((t) => t.mime && /png/i.test(t.mime))
            ? 'pnginfo 已损毁，无法解析（这张 PNG 里没有可读的生成参数）'
            : '这张图不是 PNG（原站只留下 JPG），pnginfo 已损毁，无法解析',
        tried,
      });
    }

    if (pathname === '/api/img' && req.method === 'GET') {
      const target = url.searchParams.get('u');
      if (!target) return sendError(res, 400, '缺少参数 u');
      const maxRaw = Number(url.searchParams.get('max'));
      const maxBytes = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(maxRaw, 40 * 1024 * 1024) : 0;
      return proxyImage(req, res, target, url.searchParams.get('src') || '', maxBytes);
    }

    if (pathname === '/api/cache/stats' && req.method === 'GET') {
      return sendJSON(res, 200, imgCacheStats());
    }

    if (pathname === '/api/cache/clear' && req.method === 'POST') {
      return sendJSON(res, 200, clearImgCache());
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return sendJSON(res, 200, { config: publicConfig(), tags: tagStatus() });
    }

    /* ---------------------------------------------------------- 数据源 */

    if (pathname === '/api/tags/hot' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit')) || 10));
      const hot = await dailyHotTags(limit, url.searchParams.has('force'));
      return sendJSON(res, 200, hot);
    }

    if (pathname === '/api/proxy/status' && req.method === 'GET') {
      const st = await proxyStatus(url.searchParams.has('force'));
      return sendJSON(res, 200, { ...st, boot: bootProxy });
    }

    if (pathname === '/api/datasources' && req.method === 'GET') {
      return sendJSON(res, 200, listDatasources());
    }

    if (pathname === '/api/datasources' && req.method === 'POST') {
      const body = await readBody(req);
      const item = addDatasource(body?.name, body?.url);
      return sendJSON(res, 200, { ok: true, item, list: listDatasources() });
    }

    if (pathname === '/api/datasources' && req.method === 'DELETE') {
      const id = url.searchParams.get('id') || '';
      const r = removeDatasource(id);
      return sendJSON(res, 200, { ok: true, ...r, list: listDatasources() });
    }

    if (pathname === '/api/datasources/cookie' && req.method === 'POST') {
      const body = await readBody(req);
      setDatasourceCookie(body?.id, body?.cookie);
      const check = body?.id === 'idlecloud' ? { ok: true } : await checkDatasource(body.id);
      return sendJSON(res, 200, { ok: true, check, list: listDatasources() });
    }

    if (pathname === '/api/datasources/api' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body?.id || '');
      const login = String(body?.login || '').trim();
      const apiKey = String(body?.apiKey || '').trim();

      if (id === 'gelbooru') {
        const userId = String(body?.userId || '').trim();
        // 允许把 "&api_key=xxx&user_id=123" 整段粘进 API Key 框
        let key = apiKey;
        let uid = userId;
        if (/api_key|user_id/i.test(key)) {
          try {
            const params = new URLSearchParams(key.replace(/^\?/, ''));
            if (params.get('api_key')) key = String(params.get('api_key')).trim();
            if (params.get('user_id') && !uid) uid = String(params.get('user_id')).trim();
          } catch {
            /* 按原样存 */
          }
        }
        const patch = { gelbooru: {} };
        if (body?.apiKey !== undefined) patch.gelbooru.apiKey = key;
        if (body?.userId !== undefined) patch.gelbooru.userId = uid;
        if (uid && !getConfig().gelbooru?.host) patch.gelbooru.host = 'gelbooru.com';
        saveConfig(patch);
        return sendJSON(res, 200, { ok: true, list: listDatasources() });
      }

      if (id === 'danbooru') {
        const patch = { danbooru: {} };
        let resolvedLogin = login;
        // 只填了 Key 没填登录名：用 Key 反查用户名（D站 两个参数都要，缺一个等于没认证）
        if (body?.apiKey !== undefined && apiKey && !login) {
          try {
            const who = await danbooruWhoami({ base: getConfig().danbooru?.base, apiKey });
            if (who?.name) resolvedLogin = who.name;
          } catch {
            /* 反查失败就让用户自己填 */
          }
        }
        if (body?.login !== undefined || resolvedLogin) patch.danbooru.login = resolvedLogin;
        if (body?.apiKey !== undefined) patch.danbooru.apiKey = apiKey;
        saveConfig(patch);
        const check = await checkDatasource('danbooru').catch((e) => ({ ok: false, message: e.message }));
        const saved = getConfig().danbooru || {};
        const hint = saved.apiKey && !saved.login
          ? 'API Key 已保存，但 D站 的 Basic 认证需要「登录名 + API Key」，还缺登录名'
          : '';
        return sendJSON(res, 200, {
          ok: true,
          loginResolved: Boolean(resolvedLogin),
          login: saved.login || '',
          hint,
          check,
          list: listDatasources(),
        });
      }

      // 自定数据源：存在 datasources[] 里
      const list = Array.isArray(getConfig().datasources) ? getConfig().datasources : [];
      const ds = list.find((d) => d.id === id);
      if (!ds) return sendError(res, 404, '找不到这个数据源');
      if (body?.login !== undefined) ds.login = login;
      if (body?.apiKey !== undefined) ds.apiKey = apiKey;
      saveConfig({ datasources: list });
      return sendJSON(res, 200, { ok: true, list: listDatasources() });
    }

    if (pathname === '/api/datasources/check' && req.method === 'POST') {
      const body = await readBody(req);
      const check = await checkDatasource(body?.id);
      return sendJSON(res, 200, { ok: true, check, list: listDatasources() });
    }


    if (pathname === '/api/datasources/open' && req.method === 'POST') {
      const body = await readBody(req);
      const ds = listDatasources().items.find((d) => d.id === body?.id);
      if (!ds) return sendError(res, 404, '找不到这个数据源');
      // 用系统默认浏览器打开（就在你现在的浏览器里开一个新标签页），
      // 不再启动带独立 profile 的受控浏览器
      const opened = openInDefaultBrowser(ds.url);
      return sendJSON(res, 200, { ok: true, mode: 'default', url: ds.url, ...opened });
    }

    if (pathname === '/api/datasources/browser' && req.method === 'GET') {
      return sendJSON(res, 200, browserStatus());
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      const patch = await readBody(req);
      // 允许直接粘贴浏览器 "Copy as cURL" 的内容，自动抽出 Cookie
      if (patch?.danbooru?.cookie) patch.danbooru.cookie = normalizeCookie(patch.danbooru.cookie);
      if (patch?.pixiv?.cookie) patch.pixiv.cookie = normalizeCookie(patch.pixiv.cookie);
      // G站：允许整段粘贴 "&api_key=...&user_id=..."，自动拆成两个字段
      if (patch?.gelbooru) {
        const g = patch.gelbooru;
        if (g.apiKey === '***') delete g.apiKey;
        if (g.userId === '***') delete g.userId;
        const parsed = parseGelbooruCred(g.apiKey);
        if (parsed) {
          g.apiKey = parsed.apiKey;
          if (parsed.userId && !g.userId) g.userId = parsed.userId;
        }
      }
      const before = JSON.stringify([getConfig().proxy, getConfig().proxyMode]);
      saveConfig(patch);
      const after = JSON.stringify([getConfig().proxy, getConfig().proxyMode]);
      return sendJSON(res, 200, {
        ok: true,
        config: publicConfig(),
        restartRequired: before !== after,
      });
    }

    if (pathname === '/api/favorites' && req.method === 'GET') {
      return sendJSON(res, 200, { items: readFavorites().filter((f) => !isVideoPost(f)) });
    }

    if (pathname === '/api/favorites' && req.method === 'POST') {
      const body = await readBody(req);
      if (isVideoPost(body)) return sendError(res, 400, '视频内容不在万象聚合的读取范围');
      const list = readFavorites();
      const key = String(body.uid || `${body.source}:${body.id}`);
      const idx = list.findIndex((f) => f.uid === key);
      if (idx >= 0) list.splice(idx, 1);
      else list.unshift({ ...body, uid: key, savedAt: new Date().toISOString() });
      writeFavorites(list);
      return sendJSON(res, 200, { items: list.filter((f) => !isVideoPost(f)), toggled: idx >= 0 ? 'removed' : 'added' });
    }

    if (pathname === '/api/favorites/remove' && req.method === 'POST') {
      const body = await readBody(req);
      const list = readFavorites().filter((f) => f.uid !== body.uid);
      writeFavorites(list);
      return sendJSON(res, 200, { items: list });
    }

    return sendError(res, 404, '接口不存在: ' + pathname);
  } catch (err) {
    console.error('[api]', pathname, err);
    const status = err instanceof SourceError ? (err.status >= 400 && err.status < 600 ? err.status : 502) : 500;
    return sendError(res, status, err.message || '服务器内部错误', err.hint || '');
  }
});

// 保持连接比浏览器更久，避免浏览器复用到已关闭的 socket（会表现为 Failed to fetch）
server.keepAliveTimeout = 72000;
server.headersTimeout = 73000;
server.requestTimeout = 300000;
server.headersTimeout = 65000;

// 标签融合已取消：词库标签与 P站 标签彻底分开，各自独立保存

server.listen(PORT, '127.0.0.1', () => {
  console.log(`booru-hub 已启动: http://127.0.0.1:${PORT}`);
  // 预热「当日热门标签」，免得第一次打开首页卡几秒
  setTimeout(() => dailyHotTags(10).catch(() => {}), 8000);
  console.log(`代理: ${bootProxy.url || '直连'}${bootProxy.source && bootProxy.url ? '（' + bootProxy.source + '）' : ''}`);
  ensureTags()
    .then((s) => console.log(`AItag 词库就绪: ${s.count} 条标签`))
    .catch((e) => console.warn('AItag 词库加载失败（可稍后重试）:', e.message));
});

/* ------------------------------------------------ 进程级兜底
 * Node 默认遇到未捕获异常 / 未处理的 Promise 拒绝会直接退出，
 * 那样所有在途请求都会被浏览器报成 "Failed to fetch"。这里改成记录 + 继续服务。 */
const ERR_LOG = path.join(DATA_DIR, 'server-error.log');
function logError(tag, err) {
  const line = `[${new Date().toISOString()}] ${tag}: ${(err && (err.stack || err.message)) || err}\n`;
  try {
    if (fs.existsSync(ERR_LOG) && fs.statSync(ERR_LOG).size > 256 * 1024) fs.writeFileSync(ERR_LOG, '');
    fs.appendFileSync(ERR_LOG, line);
  } catch {
    /* ignore */
  }
  console.error(line.trim());
}
process.on('uncaughtException', (err) => logError('未捕获异常', err));
process.on('unhandledRejection', (err) => logError('未处理的 Promise 拒绝', err));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 被占用，请在 data/config.json 里改 port，或用 PORT=xxxx 启动`);
    process.exit(1);
  }
  throw err;
});
