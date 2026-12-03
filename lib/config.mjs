import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const CACHE_DIR = path.join(ROOT, '.cache');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(CACHE_DIR, 'img'), { recursive: true });

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  proxyMode: 'auto',
  port: 8787,
  proxy: '',
  sources: { pixiv: true, gelbooru: true, danbooru: true },
  pixiv: {
    // 图片是否走第三方镜像（i.pixiv.re）：官方 pximg 被限流时可开
    mirror: false,
    cookie: '', userAgent: '', refreshToken: '', appUser: '', browserFallback: false, imageCookie: '' },
  gelbooru: {
    cookie: '', apiKey: '', userId: '', host: '' }, // host 留空 = gelbooru.com
  danbooru: { base: 'https://danbooru.donmai.us', cookie: '', login: '', apiKey: '', reader: true, userAgent: '' },
  filters: { rating: 'all', pageSize: 42, hideBlocked: true },
  cacheAutoClear: false, // 关闭网页时是否清空图片缓存（默认不清）
  customTags: [],
  pixivTags: [], // P站词库里收藏的标签 [{ tag, cn }] // 自定常用标签（只存标签名，展示时再查词库拿中文/数量）
  blacklist: [],
  // 后台三语融合：启动后慢速跑，用户有请求时让路
};

let config = structuredClone(DEFAULT_CONFIG);

export function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    config = deepMerge(structuredClone(DEFAULT_CONFIG), raw);
  } catch {
    config = structuredClone(DEFAULT_CONFIG);
  }
  return config;
}

export function getConfig() {
  return config;
}

export function saveConfig(patch) {
  const next = deepMerge(structuredClone(config), patch || {});
  // 空字符串表示"清除该密钥"
  config = next;
  // 写之前留一份备份，避免一次异常保存把自定义标签/凭证写没了
  try {
    if (fs.existsSync(CONFIG_FILE)) fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + '.bak');
  } catch {
    /* 备份失败不影响主流程 */
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  return config;
}

/** 给前端看的配置（不含明文密钥） */
export function publicConfig() {
  const c = structuredClone(config);
  c.pixiv.cookieSet = Boolean(c.pixiv.cookie);
  c.pixiv.cookie = '';
  c.pixiv.imageCookieSet = Boolean(c.pixiv.imageCookie);
  c.pixiv.imageCookie = '';
  c.danbooru.cookieSet = Boolean(c.danbooru.cookie);
  c.danbooru.cookie = '';
  c.danbooru.apiKeySet = Boolean(c.danbooru.apiKey);
  c.danbooru.apiKey = '';
  c.gelbooru.keySet = Boolean(c.gelbooru.apiKey);
  c.gelbooru.cookieSet = Boolean(c.gelbooru.cookie);
  c.gelbooru.cookie = '';
  c.gelbooru.apiKey = '';
  // userId 不是密钥，原样回传（之前脱敏成 *** 再保存会把配置写坏）
  return c;
}

function deepMerge(base, patch) {
  if (patch === null || patch === undefined) return base;
  if (Array.isArray(patch)) return patch;
  if (typeof patch !== 'object') return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(base?.[k] ?? {}, v) : v;
  }
  return out;
}
