// 各站适配器：统一成 Post 结构
// { source, id, title, pageUrl, thumb, preview, full, width, height, rating, score,
//   favorites, artist:{name,id,url}, createdAt, tags:[{name,cn,cat,count}], extra }

import { fetchJSON, fetchRaw, fetchText, SourceError, memo } from './net.mjs';
import { lookupMany, lookupTag } from './tags.mjs';
import { fetchViaBrowser, captureFromBrowser, closeBrowser } from './cdp.mjs';
import { saveConfig, getConfig } from './config.mjs';
import { appStatus, appSearch, appDetail, appTagsForWord, appUserIllusts, appSearchUser } from './pixivapp.mjs';

const RATING_LABEL = { g: '全年龄', s: '敏感', q: '敏感', e: 'R18' };
export function ratingLabel(r) {
  return RATING_LABEL[r] || '未知';
}

// 万象聚合没有视频播放器：mp4/webm 等视频帖一律不进读取/展示范围
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|avi|flv|wmv|mpe?g|ogv)(?:[?#]|$)/i;
export function isVideoUrl(u) {
  return VIDEO_EXT_RE.test(String(u || ''));
}
export function isVideoPost(p) {
  if (!p) return false;
  if (p.extra?.isVideo) return true;
  const ext = String(p.extra?.fileExt || '').toLowerCase().replace(/^\./, '');
  if (ext && /^(mp4|m4v|webm|mov|mkv|avi|flv|wmv|mpe?g|ogv)$/.test(ext)) return true;
  return isVideoUrl(p.full) || isVideoUrl(p.preview) || isVideoUrl(p.thumb);
}

/** 给标签补中文与分类 */
export function enrichTags(names, extraCn = {}) {
  const dict = lookupMany(names);
  return names
    .filter(Boolean)
    .map((raw) => {
      const name = String(raw).trim();
      const hit = dict[name] || dict[name.toLowerCase()];
      return { name, cn: hit?.cn || extraCn[name] || '', en: hit?.name || '', cat: hit?.cat ?? 0, count: hit?.count ?? 0 };
    });
}

/** Gelbooru 系接口对无结果/中文标签会返回空 body，按"无结果"处理 */
async function gelbooruJSON(url, headers, timeout = 25000) {
  const res = await fetchRaw(url, { headers, timeout, retries: 0 });
  const text = res.buffer.toString('utf8').trim();
  if (res.status >= 400) throw new SourceError(`HTTP ${res.status}`, res.status, 'G站可能需要 API Key');
  if (!text) return { empty: true };
  try {
    return { data: JSON.parse(text) };
  } catch {
    throw new SourceError('G站返回了非 JSON 内容', res.status, '可能被站点限流，请稍后再试');
  }
}

const PIXIV_HEADERS = {
  Referer: 'https://www.pixiv.net/',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8',
  'sec-ch-ua': '"Chromium";v="138", "Not)A;Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'x-requested-with': 'XMLHttpRequest',
};

/* 每个请求现拼：UA 用抓 Cookie 时记下的那个（Cloudflare 的 cf_clearance 和 UA 绑定） */
/* 包一层：Cloudflare 挑战 / 429 时给出可操作的提示 */
async function pixivFetchJSON(url, opts = {}) {
  try {
    return await fetchJSON(url, opts);
  } catch (err) {
    const msg = String(err?.message || '');
    if (!/HTTP 429|HTTP 503|Just a moment|challenge/i.test(msg)) throw err;
    // 受控浏览器会弹出一个真实的 P站 窗口，默认不开；只有配置里显式打开才用
    if (getConfig().pixiv?.browserFallback !== true) throw cfHint();
    try {
      const got = await fetchViaBrowser(url, { waitMs: 25000 });
      if (got.status >= 400) throw cfHint();
      // 顺手把浏览器里刚过验证的 Cookie + UA 存下来，之后直连也能过一段时间
      try {
        const cap = await captureFromBrowser('pixiv.net');
        if (cap?.cookie) saveConfig({ pixiv: { cookie: cap.cookie, ...(cap.ua ? { userAgent: cap.ua } : {}) } });
      } catch {
        /* 存不下也不影响这次结果 */
      }
      return JSON.parse(got.text);
    } catch (e) {
      const hint = cfHint();
      hint.message = hint.message + '（自动用受控浏览器重试也失败：' + e.message + '）';
      throw hint;
    } finally {
      // 不管成没成，都把这个受控窗口关掉，免得留在任务栏里
      try {
        await closeBrowser();
      } catch {
        /* 关不掉就算了 */
      }
    }
  }
}

function pixivHeaders(cfg = {}) {
  const ua = cfg.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
  return { ...PIXIV_HEADERS, 'user-agent': ua, ...(cfg.cookie ? { Cookie: cfg.cookie } : {}) };
}

/* Cloudflare 的挑战页 / 限流 */
function isCloudflareBlock(status, text) {
  const t = String(text || '');
  return status === 429 || status === 503 || /Just a moment|cf-chl|challenge-platform/i.test(t);
}

function cfHint() {
  const err = new SourceError('P站被 Cloudflare 拦了（需要一次真人验证）', 429);
  err.hint = '到左侧「数据源 → P站」点「打开网站」，在里面过一次验证/登录，再点「自动抓取 Cookie」';
  return err;
}

/* ------------------------------------------------------------------ Pixiv */
const pixivMaster = (thumb) =>
  String(thumb || '')
    .replace('/c/250x250_80_a2/', '/')
    .replace('/c/540x540_70/', '/')
    .replace('_square1200.jpg', '_master1200.jpg');

/* 系列（合集）：搜索接口不返回 seriesId，只能逐个作品查详情
   /ajax/illust/{id} → seriesNavData.seriesId
   /ajax/series/{id} → illustSeries[0].total / title / 封面 */
const _seriesCache = new Map();
const _seriesMetaCache = new Map();
const trimCache = (m, max = 3000) => {
  if (m.size > max) m.delete(m.keys().next().value);
};

export function pixivSeriesFor(id) {
  const key = String(id);
  if (!_seriesCache.has(key)) {
    _seriesCache.set(key, loadSeriesFor(key));
    trimCache(_seriesCache);
  }
  return _seriesCache.get(key);
}

async function loadSeriesFor(id, cfg = {}) {
  try {
    const j = await pixivFetchJSON(`https://www.pixiv.net/ajax/illust/${id}`, { headers: pixivHeaders(cfg), timeout: 15000 });
    const sn = j.body?.seriesNavData;
    if (!sn || !sn.seriesId) return null;
    const meta = await pixivSeriesMeta(sn.seriesId);
    return {
      seriesId: String(sn.seriesId),
      order: sn.order ?? null,
      title: meta?.title || sn.title || '',
      total: meta?.total ?? null,
      cover: meta?.cover || '',
      url: `https://www.pixiv.net/series/${sn.seriesId}`,
      author: j.body?.userName || meta?.author || '',
    };
  } catch {
    return null;
  }
}

export function pixivSeriesMeta(seriesId) {
  const key = String(seriesId);
  if (!_seriesMetaCache.has(key)) {
    _seriesMetaCache.set(key, loadSeriesMeta(key));
    trimCache(_seriesMetaCache);
  }
  return _seriesMetaCache.get(key);
}

async function loadSeriesMeta(seriesId, cfg = {}) {
  try {
    const j = await pixivFetchJSON(`https://www.pixiv.net/ajax/series/${seriesId}?p=1&lang=zh`, {
      headers: pixivHeaders(cfg),
      timeout: 15000,
    });
    const s = j.body?.illustSeries?.[0] || {};
    return {
      title: s.title || '',
      total: s.total ?? j.body?.page?.total ?? null,
      cover: s.url ? String(s.url).replace('/c/782x410_80_a2_g5/', '/') : '',
      author: s.userName || '',
    };
  } catch {
    return null;
  }
}

export const pixiv = {
  key: 'pixiv',
  label: 'P站',
  color: '#0096fa',
  ratingOf(item) {
    if (item.xRestrict === 1 || item.xRestrict === 2) return 'e';
    return 'g';
  },
  async search({ q, page = 1, sort = 'new', cookie = '', cfg = {}, limit = 0, artist = '', artistId = '', beforeId = '', offsetHint = 0 }) {
    cookie = cookie || cfg.cookie || '';
    const word = (q || '').trim();
    // P站 只有一条路：App API。网页接口 + Cookie 的方式已下线
    if (!appStatus().loggedIn) {
      const err = new SourceError('P站 还没登录 App API', 401);
      err.hint = '设置 → P站 Pixiv → App API，粘贴手机导出的 refresh_token 后保存';
      throw err;
    }
    // 作者模式：有 user_id 直接拉他的作品；只有名字就先搜作者再拉
    if (artistId) return appUserIllusts({ userId: artistId, page, sort, limit: limit || 30 });
    if (artist) {
      const users = await appSearchUser({ word: artist });
      const hit = users.find((u) => u.name.toLowerCase() === artist.toLowerCase()) || users[0];
      if (hit?.id) return appUserIllusts({ userId: hit.id, page, sort, limit: limit || 30 });
      return appSearch({ word: artist, page, sort, limit: limit || 30 });
    }
    return appSearch({ word, page, sort, limit: limit || 30, beforeId, offsetHint });
    const order = sort === 'popular' ? 'popular_d' : 'date_d';
    const url =
      `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(word)}` +
      `?word=${encodeURIComponent(word)}&order=${order}&mode=all&p=${page}&s_mode=s_tag&type=all&lang=zh`;
    const json = await pixivFetchJSON(url, {
      timeout: 25000,
      headers: pixivHeaders(cfg),
    });
    if (json.error) throw new SourceError(json.message || 'P站返回错误', 0);
    const body = json.body || {};
    const data = body.illustManga?.data || [];
    const tr = body.tagTranslation || {};
    const cnMap = Object.fromEntries(Object.entries(tr).map(([k, v]) => [k, v?.zh || '']));
    const posts = data.map((it) => {
      const thumb = it.url || '';
      return {
        source: 'pixiv',
        id: String(it.id),
        title: it.title || '',
        pageUrl: `https://www.pixiv.net/artworks/${it.id}`,
        thumb,
        preview: pixivMaster(thumb),
        full: '',
        width: it.width || 0,
        height: it.height || 0,
        rating: this.ratingOf(it),
        score: null,
        favorites: null,
        artist: {
          name: it.userName || '',
          id: String(it.userId || ''),
          url: it.userId ? `https://www.pixiv.net/users/${it.userId}` : '',
        },
        createdAt: it.createDate || '',
        tags: enrichTags(it.tags || [], cnMap),
        extra: { pageCount: it.pageCount || 1, ai: it.aiType === 2, isAI: it.aiType === 2 },
      };
    });
    const total = body.illustManga?.total || 0;
    return { posts, total, hasMore: posts.length > 0 && page < 100 && page * 60 < Math.min(total, 6000) };
  },
  /** 没有关键词时抓全站：最新走「发现」流，热门走日榜 */
  async siteFeed({ page = 1, sort = 'new', cookie = '', cfg = {} }) {
    cookie = cookie || cfg.cookie || '';
    const headers = pixivHeaders(cfg);
    const toPost = (it) => ({
      source: 'pixiv',
      id: String(it.id || it.illust_id),
      title: it.title || '',
      pageUrl: `https://www.pixiv.net/artworks/${it.id || it.illust_id}`,
      thumb: it.url || '',
      preview: pixivMaster(it.url || ''),
      full: '',
      width: it.width || 0,
      height: it.height || 0,
      rating: it.xRestrict === 1 || it.xRestrict === 2 ? 'e' : 'g',
      score: null,
      favorites: null,
      artist: {
        name: it.userName || it.user_name || '',
        id: String(it.userId || it.user_id || ''),
        url: it.userId || it.user_id ? `https://www.pixiv.net/users/${it.userId || it.user_id}` : '',
      },
      createdAt: it.createDate || it.date || '',
      tags: enrichTags((it.tags || []).map((t) => (typeof t === 'string' ? t : t.tag))),
      extra: { pageCount: it.pageCount || 1, ai: it.aiType === 2, isAI: it.aiType === 2 },
    });

    if (sort === 'popular') {
      const url = `https://www.pixiv.net/ranking.php?mode=daily&content=illust&p=${page}&format=json`;
      const json = await pixivFetchJSON(url, { headers, timeout: 25000 });
      const list = json.contents || [];
      const posts = list.map(toPost);
      return { posts, total: 0, hasMore: list.length > 0 && page < 5 };
    }

    const url = 'https://www.pixiv.net/ajax/illust/discovery?mode=all&lang=zh';
    const json = await pixivFetchJSON(url, { headers, timeout: 25000 });
    if (json.error) throw new SourceError(json.message || 'P站发现页不可用', 0);
    const list = json.body?.illusts || json.body?.recommend?.illusts || [];
    const posts = list.map(toPost);
    return { posts, total: posts.length, hasMore: false };
  },

  async detail({ id, cookie = '', cfg = {} }) {
    cookie = cookie || cfg.cookie || '';
    if (!appStatus().loggedIn) {
      const err = new SourceError('P站 还没登录 App API', 401);
      err.hint = '设置 → P站 Pixiv → App API，粘贴 refresh_token 后保存';
      throw err;
    }
    return appDetail(id);
    const headers = pixivHeaders(cfg);
    const json = await pixivFetchJSON(`https://www.pixiv.net/ajax/illust/${id}`, { headers, timeout: 20000 });
    if (json.error) throw new SourceError('P站作品不存在或受限', 0);
    const b = json.body;
    let pages = [];
    try {
      const pj = await fetchJSON(`https://www.pixiv.net/ajax/illust/${id}/pages?lang=zh`, { headers, timeout: 15000 });
      if (!pj.error) pages = (pj.body || []).map((p) => p.urls?.original || p.urls?.regular || '');
    } catch {
      /* 多图接口可能需要登录，退化为单图 */
    }
    // 详情页的标签带 romaji / 英文译名 / 画师名，可换算出分类
    const enriched = (b.tags?.tags || []).map((t) => {
      const en = String(t.translation?.en || '').trim();
      const byName = lookupTag(t.tag);
      const byEn = !byName && en ? lookupTag(en.toLowerCase().replace(/\s+/g, '_')) : null;
      const byRomaji = !byName && !byEn && t.romaji ? lookupTag(String(t.romaji).toLowerCase()) : null;
      const hit = byName || byEn || byRomaji;
      return {
        name: t.tag,
        cn: hit?.cn || en || '',
        en: en || hit?.name || '',
        cat: hit?.cat ?? 0,
        count: hit?.count ?? 0,
      };
    });
    return {
      source: 'pixiv',
      id: String(b.illustId),
      title: b.illustTitle || '',
      pageUrl: `https://www.pixiv.net/artworks/${b.illustId}`,
      thumb: b.urls?.thumb || '',
      preview: b.urls?.regular || b.urls?.small || '',
      full: b.urls?.original || '',
      pages,
      width: b.width,
      height: b.height,
      rating: b.xRestrict === 1 || b.xRestrict === 2 ? 'e' : 'g',
      score: null,
      favorites: b.bookmarkCount ?? null,
      views: b.viewCount ?? null,
      likes: b.likeCount ?? null,
      artist: {
        name: b.userName || '',
        id: String(b.userId || ''),
        url: b.userId ? `https://www.pixiv.net/users/${b.userId}` : '',
      },
      createdAt: b.createDate || '',
      description: b.description || '',
      tags: enriched,
      extra: { pageCount: b.pageCount || 1, ai: b.aiType === 2, isAI: b.aiType === 2 },
    };
  },
  async probe(cookie = '', cfg = {}) {
    // P站 只认 App API
    if (!appStatus().loggedIn) return { ok: false, note: '还没登录 App API' };
    try {
      await appSearch({ word: 'test', page: 1, sort: 'new', limit: 1 });
      return { ok: true, note: 'App API 已登录' };
    } catch (err) {
      return { ok: false, note: err.message };
    }
  },
};

/* --------------------------------------------------------------- Gelbooru */

/** Gelbooru 的 dapi 会把标签做 HTML 转义（&gt; / &#039; / &amp;），这里还原 */
function unescapeHtml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function normalizeGelbooruItem(it, host) {
  const tags = String(it.tags || '')
    .split(/\s+/)
    .filter(Boolean)
    .map(unescapeHtml);
  const rating = it.rating === 'general' ? 'g' : it.rating === 'sensitive' ? 's' : it.rating === 'questionable' ? 'q' : it.rating === 'explicit' ? 'e' : 'g';
  return {
    source: 'gelbooru',
    id: String(it.id),
    title: '',
    pageUrl: `https://${host}/index.php?page=post&s=view&id=${it.id}`,
    thumb: it.preview_url || '',
    preview: it.sample_url || it.file_url || '',
    full: it.file_url || '',
    width: it.width || 0,
    height: it.height || 0,
    rating,
    score: typeof it.score === 'number' ? it.score : Number(it.score) || null,
    favorites: null,
    artist: { name: '', id: '', url: '' },
    createdAt: it.change ? new Date(it.change * 1000).toISOString() : '',
    md5: it.hash || '',
    tags: enrichTags(tags),
    extra: {
      owner: it.owner || '',
      source: it.source || '',
      hash: it.hash || '',
      fileExt: (String(it.file_url || '').match(/\.([a-z0-9]+)(?:[?#]|$)/i) || [])[1]?.toLowerCase() || '',
      isAnimated:
        /\.gif(?:[?#]|$)/i.test(String(it.file_url || '')) ||
        tags.some((t) => /^(animated|animated_gif|looping_animation|ugoira)$/i.test(String(t))),
    },
  };
}

let gelbooruSlowUntil = 0;
let gelRateLimitedUntil = 0;

export const gelbooru = {
  key: 'gelbooru',
  label: 'G站',
  color: '#f0a30a',
  hostOf(cfg) {
    if (cfg?.host) return cfg.host;
    return 'safebooru.org';
  },
  async fetchDapi(cfg, params, timeout, mode = '') {
    // 只走 safebooru（免 Key、仅全年龄）：R18 内容交给 P站 / D站
    const p = new URLSearchParams(params);
    p.delete('api_key');
    p.delete('user_id');
    const r = await gelbooruJSON(`https://safebooru.org/index.php?${p}`, { Referer: 'https://safebooru.org/' }, Math.max(timeout, 20000));
    return { ...r, host: 'safebooru.org', limited: false };
  },
  async search({ q, page = 1, cfg = {}, limit = 42, gmode = '' }) {
    // G站本家慢的时候能到十几秒，给足 20 秒
    const timeout = 20000;
    const { data: json, empty, host } = await this.fetchDapi(cfg, {
      page: 'dapi',
      s: 'post',
      q: 'index',
      json: '1',
      limit: String(Math.min(100, Math.max(20, limit))),
      pid: String(page - 1),
      tags: q || '',
    }, timeout, gmode);
    if (empty) return { posts: [], total: 0, hasMore: false, note: note || '无匹配结果', warning: note };
    const list = Array.isArray(json) ? json : json?.post || [];
    const posts = list.map((it) => normalizeGelbooruItem(it, host)).filter((p) => !isVideoPost(p));
    // 是否还有下一页按过滤前的原始条数判断，避免一页里视频多时提前停翻页
    return { posts, total: null, hasMore: list.length >= Math.min(100, Math.max(20, limit)), note: '' };
  },
  async detail({ id, cfg = {} }) {
    const { data: json, empty, host } = await this.fetchDapi(
      cfg,
      { page: 'dapi', s: 'post', q: 'index', json: '1', id: String(id) },
      20000
    );
    const list = empty ? [] : Array.isArray(json) ? json : json?.post || [];
    if (!list.length) throw new SourceError('G站没有这张图', 404);
    const post = normalizeGelbooruItem(list[0], host);
    if (isVideoPost(post)) throw new SourceError('视频内容不在万象聚合的读取范围', 400);
    post.pages = [post.full];
    return post;
  },
  async probe(cfg = {}) {
    try {
      const { host, fallback, keyError } = await this.fetchDapi(cfg, {
        page: 'dapi',
        s: 'post',
        q: 'index',
        json: '1',
        limit: '1',
        tags: 'cat_ears',
      }, 9000);
      return { ok: true, note: 'safebooru.org（仅全年龄）' };
    } catch (err) {
      return { ok: false, note: err.message };
    }
  },
};

/* --------------------------------------------------------------- Danbooru */

/**
 * D站接口被 Cloudflare 拦截时，退回 r.jina.ai 的读取代理（它自带浏览器环境能过盾）。
 * 返回内容形如：
 *   Title: ...
 *   URL Source: ...
 *   Markdown Content:
 *   [{...}]
 */
async function danbooruJSON(url, cfg = {}) {
  const login = String(cfg.login || '').trim();
  const key = String(cfg.apiKey || '').trim();
  const ua = `WanxiangJuhe/1.0 (by ${login || 'anonymous'})`;

  const attempt = async (headers, target = url) => fetchJSON(target, { timeout: 25000, headers });

  const withQuery = (base) => {
    const u = new URL(base);
    u.searchParams.set('login', login);
    u.searchParams.set('api_key', key);
    return u.toString();
  };

  // 认证顺序：
  // 1) HTTP Basic（新版推荐）——注意不能同时带会话 Cookie，否则 D站 会判 401
  // 2) 旧式 query 参数（login+api_key）
  // 3) 只带 Cookie（Cloudflare 过盾用，匿名读）
  let lastErr;
  if (login && key) {
    try {
      return await attempt({ 'User-Agent': ua, Authorization: 'Basic ' + Buffer.from(`${login}:${key}`, 'utf8').toString('base64') });
    } catch (e) {
      lastErr = e;
    }
    try {
      return await attempt({ 'User-Agent': ua }, withQuery(url));
    } catch (e) {
      lastErr = e;
    }
  }
  if (cfg.cookie) {
    try {
      return await attempt({ 'User-Agent': ua, Cookie: cfg.cookie });
    } catch (e) {
      lastErr = e;
    }
  }
  // 都没成：按原逻辑判定是否 Cloudflare 拦截，再用读代理兜底
  const err = lastErr || new SourceError('D站请求失败');
  const blocked = err.status === 403 || /Just a moment|cloudflare|403/i.test(err.message);
  if (!blocked || cfg.reader === false) {
    if (/401/.test(String(err.message))) {
      throw new SourceError('D站认证失败：用户名或 API Key 不对（HTTP 401）', 401, '设置 → D站 里重新填登录名和 API Key');
    }
    throw err;
  }
  const text = await fetchText('https://r.jina.ai/' + url, { timeout: 60000, retries: 1 });
  const body = text.includes('Markdown Content:') ? text.split('Markdown Content:').pop().trim() : text.trim();
  try {
    return JSON.parse(body);
  } catch {
    throw new SourceError('D站被 Cloudflare 拦截，读代理也未能解析', 403, '填 Cookie 或换一个能过盾的代理');
  }
}

function normalizeDanbooruItem(it) {
  const tags = [
    ...String(it.tag_string_artist || '').split(' '),
    ...String(it.tag_string_copyright || '').split(' '),
    ...String(it.tag_string_character || '').split(' '),
    ...String(it.tag_string_general || '').split(' '),
  ].filter(Boolean);
  const rating = ['g', 's', 'q', 'e'].includes(it.rating) ? it.rating : 'g';
  // 有些 D站帖没有存媒体（file_url 等全空），source 直接指向 Pixiv 原图；
  // 这时从 pximg 地址推导出可用的缩略图 / master1200 预览图，避免卡片空白。
  const pximgFromSource = (size) => {
    try {
      const u = new URL(String(it.source || ''));
      if (!/(^|\.)pximg\.net$/i.test(u.hostname) || !u.pathname.includes('/img-original/')) return '';
      const masterPath = u.pathname
        .replace('/img-original/', '/img-master/')
        .replace(/\.(png|jpe?g|webp|gif|avif)$/i, '_master1200.jpg');
      return size === 'thumb' ? `${u.origin}/c/360x360_70${masterPath}` : `${u.origin}${masterPath}`;
    } catch {
      return '';
    }
  };
  const pxThumb = pximgFromSource('thumb');
  const pxPreview = pximgFromSource('preview');
  return {
    source: 'danbooru',
    id: String(it.id),
    title: '',
    pageUrl: `https://danbooru.donmai.us/posts/${it.id}`,
    thumb: it.preview_file_url || pxThumb || '',
    preview: it.large_file_url || it.file_url || pxPreview || '',
    full: it.file_url || it.source || '',
    width: it.image_width || 0,
    height: it.image_height || 0,
    rating,
    score: it.score ?? null,
    favorites: it.fav_count ?? null,
    artist: { name: String(it.tag_string_artist || '').split(' ')[0] || '', id: '', url: '' },
    createdAt: it.created_at || '',
    md5: it.md5 || '',
    parentId: it.parent_id ? String(it.parent_id) : '',
    tags: enrichTags(tags),
    extra: {
      source: it.source || '',
      pool: it.pool_string || '',
      fileExt: String(it.file_ext || '').toLowerCase(),
      isAnimated:
        String(it.file_ext || '').toLowerCase() === 'gif' ||
        /(^|\s)(animated|animated_gif|looping_animation|ugoira)(\s|$)/i.test(
          `${it.tag_string_meta || ''} ${it.tag_string || ''}`
        ),
    },
  };
}

/** 用 api_key 反查自己的登录名（D站 /profile.json 需要认证，正好可以验证 Key） */
/**
 * 用「用户名 + API Key」走 HTTP Basic 问一次 /profile.json：
 * 顺便验证 Key 是否有效，并返回 id / 名字 / 等级
 */
export async function danbooruWhoami(cfg = {}) {
  const base = (cfg.base || 'https://danbooru.donmai.us').replace(/\/$/, '');
  const key = String(cfg.apiKey || '').trim();
  if (!key) return null;
  const json = await danbooruJSON(base + '/profile.json', cfg);
  const name = json?.name || json?.current_user?.name || '';
  if (!name) return null;
  return { name: String(name), id: json?.id || json?.current_user?.id || '', level: json?.level ?? null };
}

export const danbooru = {
  key: 'danbooru',
  label: 'D站',
  color: '#b4693c',
  async search({ q, page = 1, sort = 'new', cfg = {}, limit = 40 }) {
    const base = (cfg.base || 'https://danbooru.donmai.us').replace(/\/$/, '');
    // 匿名 D站一条查询最多 2 个标签（TagLimitError），多出来的直接截掉并给出说明
    const rawTags = String(q || '').trim().split(/\s+/).filter(Boolean);
    // order:score / order:rank 这类排序元标签也占匿名 2 个标签的名额，
    // 所以优先保留排序条件，再拿稀有标签补足剩下的名额；否则翻页排序会失效。
    const orderTags = rawTags.filter((t) => /^order:/i.test(t));
    const realTags = rawTags.filter((t) => !/^order:/i.test(t));
    let tags = [...orderTags, ...realTags];
    let note = '';
    if (tags.length > 2) {
      // 在剩余名额里挑最稀有的标签去查，命中率比"取前两个"高得多
      const countOf = (n) => lookupTag(n)?.count ?? Number.MAX_SAFE_INTEGER;
      const keepOrder = orderTags.slice(0, 1);
      const room = Math.max(0, 2 - keepOrder.length);
      const kept = realTags.slice().sort((a, b) => countOf(a) - countOf(b)).slice(0, room);
      tags = [...keepOrder, ...kept];
      note = `D站匿名最多 2 个标签，这里只用「${tags.join(' + ')}」${sort !== 'new' ? '（已保留排序条件）' : ''}`;
    }
    const params = new URLSearchParams({
      limit: String(Math.min(200, Math.max(20, limit))),
      page: String(page),
      tags: tags.join(' '),
    });
    const json = await danbooruJSON(`${base}/posts.json?${params}`, cfg);
    if (!Array.isArray(json)) throw new SourceError('D站返回格式异常', 0);
    const raw = json.filter((it) => it && it.id && !it.is_banned && !it.is_deleted);
    const posts = raw.map(normalizeDanbooruItem).filter((p) => !isVideoPost(p));
    // 按源站原始返回条数判断下一页：删帖/屏蔽/视频过滤掉一两条不代表已经到底
    return { posts, total: null, hasMore: json.length >= Math.min(200, Math.max(20, limit)), note };
  },
  async detail({ id, cfg = {} }) {
    const base = (cfg.base || 'https://danbooru.donmai.us').replace(/\/$/, '');
    const it = await danbooruJSON(`${base}/posts/${id}.json`, cfg);
    if (!it || !it.id) throw new SourceError('D站没有这张图', 404);
    const post = normalizeDanbooruItem(it);
    if (isVideoPost(post)) throw new SourceError('视频内容不在万象聚合的读取范围', 400);
    post.pages = [post.full];
    post.description = it.artist_commentary?.[0]?.translated_description || it.artist_commentary?.[0]?.original_description || '';
    return post;
  },
  async probe(cfg = {}) {
    const base = (cfg.base || 'https://danbooru.donmai.us').replace(/\/$/, '');
    const login = String(cfg.login || '').trim();
    const key = String(cfg.apiKey || '').trim();
    try {
      if (login && key) {
        const me = await danbooruWhoami(cfg);
        if (me?.name) return { ok: true, note: `已登录 ${me.name}${me.id ? ' (id ' + me.id + ')' : ''} · HTTP Basic 认证` };
        return { ok: false, note: 'API Key 无效或登录名不对', hint: '到 D站 头像 → My Account → Profile 底部重新复制 API Key' };
      }
      await fetchJSON(`${base}/posts.json?limit=1&tags=cat_ears`, {
        timeout: 9000,
        retries: 0,
        headers: {
          ...(cfg.cookie ? { Cookie: cfg.cookie } : {}),
          'User-Agent': `WanxiangJuhe/1.0 (by ${login || 'anonymous'})`,
        },
      });
      return { ok: true, note: cfg.cookie ? '匿名 + Cookie 直连（建议填 API Key）' : '匿名可用（建议填 API Key，能搜更多标签）' };
    } catch (err) {
      const blocked = /403|Just a moment/i.test(err.message);
      if (blocked && cfg.reader !== false) {
        return {
          ok: true,
          note: cfg.cookie
            ? 'Cookie 已过期，暂走读代理'
            : '被 Cloudflare 挡了，暂走读代理',
        };
      }
      return { ok: false, note: err.message };
    }
  },
};

export const SOURCES = { pixiv, gelbooru, danbooru };

/** P站 tag 表：按关键词取「相关标签」（P站搜索页底部那排） */
export async function pixivRelatedTags(word, cfg = {}) {
  // P站 只有 App API 这一条路
  if (!appStatus().loggedIn) {
    const err = new SourceError('P站 还没登录 App API', 401);
    err.hint = '设置 → P站 Pixiv → App API，粘贴 refresh_token 后保存';
    throw err;
  }
  return appTagsForWord(word, 40);
  const w = encodeURIComponent(word);
  const url = `https://www.pixiv.net/ajax/search/artworks/${w}?word=${w}&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh`;
  const json = await pixivFetchJSON(url, { timeout: 25000, headers: pixivHeaders(cfg) });
  const body = json.body || {};
  const tr = body.tagTranslation || {};
  const out = [];
  const push = (tag, cn) => {
    const t = String(tag || '').trim();
    if (!t || out.some((x) => x.tag === t)) return;
    out.push({ tag: t, cn: String(cn || tr[t]?.zh || '').trim() });
  };
  for (const r of body.relatedTags || []) push(r.tag, r.translation || r.tag_translation);
  for (const [tag, v] of Object.entries(tr)) push(tag, v?.zh);
  return out;
}

/** P站 tag 表：没有关键词时给日榜里出现最多的标签 */
export async function pixivRankingTags(cfg = {}) {
  const url = 'https://www.pixiv.net/ranking.php?mode=daily&content=illust&p=1&format=json';
  const json = await pixivFetchJSON(url, { timeout: 25000, headers: pixivHeaders(cfg) });
  const counts = new Map();
  for (const item of json.contents || []) {
    for (const tag of item.tags || []) {
      const t = String(tag || '').trim();
      if (!t) continue;
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 60)
    .map(([tag, n]) => ({ tag, cn: '', count: n }));
}

export const cachedProbe = memo(60_000, async (source, cfg) => SOURCES[source].probe(cfg));
