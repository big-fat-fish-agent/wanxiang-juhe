// P站 App API 客户端（Pixez / pixivpy 走的那条路）
// 关键点：app-api.pixiv.net 和 oauth.secure.pixiv.net 不在 Cloudflare 的浏览器挑战后面，
// 用 App 的 UA + OAuth access_token 就能直接拿到 JSON，不需要 cf_clearance。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, saveConfig, DATA_DIR } from './config.mjs';
import { fetchJSON, SourceError } from './net.mjs';
import { dictLoad, dictPut, dictLookup, norm as dictNorm } from './tagdic.mjs';

const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const REDIRECT_URI = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback';
const APP_UA = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)';

const APP_HEADERS = {
  'User-Agent': APP_UA,
  'App-OS': 'android',
  'App-OS-Version': '11',
  'App-Version': '5.0.234',
  Accept: 'application/json',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

/** 第一步：生成 PKCE 登录链接（verifier 暂存在内存，10 分钟内有效） */
const pending = new Map();

const VERIFIER_FILE = path.join(DATA_DIR, 'pixiv-oauth.json');

function readVerifierFile() {
  try {
    const j = JSON.parse(fs.readFileSync(VERIFIER_FILE, 'utf8'));
    return Array.isArray(j) ? j : [j];
  } catch {
    return [];
  }
}

function writeVerifierFile(list) {
  try {
    fs.writeFileSync(VERIFIER_FILE, JSON.stringify(list.slice(-5)), 'utf8');
  } catch {
    /* 存不下也不影响同一次运行内的登录 */
  }
}

export function loginUrl() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  pending.set(verifier, Date.now());
  writeVerifierFile([...readVerifierFile(), { verifier, at: Date.now() }].filter((x) => Date.now() - x.at < 60 * 60_000));
  for (const [k, t] of pending) if (Date.now() - t > 10 * 60_000) pending.delete(k);
  const url =
    'https://app-api.pixiv.net/web/v1/login?' +
    new URLSearchParams({
      code_challenge: challenge,
      code_challenge_method: 'S256',
      client: 'pixiv-android',
    }).toString();
  return { url, verifier };
}

function pickVerifiers() {
  const now = Date.now();
  const out = [];
  for (const [v, t] of pending) if (now - t <= 60 * 60_000) out.unshift(v);
  // 进程重启过也别丢：把文件里近一小时的都加上
  const list = readVerifierFile().filter((x) => x && x.verifier && now - x.at <= 60 * 60_000);
  for (let i = list.length - 1; i >= 0; i -= 1) if (!out.includes(list[i].verifier)) out.push(list[i].verifier);
  return out;
}

/** 第二步：用授权码换 refresh_token（用户把跳转后的地址或 code 贴回来） */
export async function exchangeCode(input) {
  const raw = String(input || '').trim();
  // 用户粘的可能是登录页地址（post-redirect / code_challenge），这里说清楚要哪个
  if (/post-redirect|code_challenge|accounts\.pixiv\.net/i.test(raw) && !/[?&]code=/.test(raw)) {
    throw new SourceError(
      '这串是登录页/跳转页地址，不是回调地址。请先在打开的页面里完成登录，等地址栏变成 .../callback?code=xxxx 那种，再把整串粘过来',
      0
    );
  }
  const m = raw.match(/[?&]code=([^&\s]+)/);
  const code = m ? decodeURIComponent(m[1]) : raw;
  if (!code) throw new SourceError('没有拿到授权码', 0);
  const verifiers = pickVerifiers();
  if (!verifiers.length) {
    throw new SourceError('登录链接已过期（超过 1 小时），请回到设置重新点一次「打开 P站 登录页」', 0);
  }

  let json = null;
  let lastErr = '';
  // 用户手上的登录链接可能是前几次生成的，逐个 verifier 试一遍
  for (const verifier of verifiers) {
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      include_policy: 'true',
      redirect_uri: REDIRECT_URI,
    });
    try {
      json = await fetchJSON('https://oauth.secure.pixiv.net/auth/token', {
        method: 'POST',
        headers: { ...APP_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        timeout: 20000,
      });
    } catch (err) {
      lastErr = err.message;
      continue;
    }
    if (json?.response?.refresh_token) break;
  }
  if (!json?.response?.refresh_token) {
    throw new SourceError(
      '换 token 失败：' + (json?.errors?.system?.message || json?.error || lastErr || '未知错误'),
      0
    );
  }
  const r = json.response;
  saveConfig({ pixiv: { refreshToken: r.refresh_token, appUser: r.user?.account || '' } });
  accessToken = r.access_token || '';
  accessExpire = Date.now() + ((r.expires_in || 3600) - 60) * 1000;
  return { user: r.user?.account || '', name: r.user?.name || '' };
}

let accessToken = '';
let accessExpire = 0;

/** 拿 access_token（过期就用 refresh_token 续） */
async function getAccessToken() {
  if (accessToken && Date.now() < accessExpire) return accessToken;
  const rt = getConfig().pixiv?.refreshToken;
  if (!rt) throw new SourceError('P站 App API 还没登录', 401);

  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    include_policy: 'true',
    refresh_token: rt,
  });
  const json = await fetchJSON('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: { ...APP_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    timeout: 20000,
  });
  const r = json?.response;
  if (!r?.access_token) throw new SourceError('P站 token 续期失败，需要重新登录', 401);
  accessToken = r.access_token;
  accessExpire = Date.now() + ((r.expires_in || 3600) - 60) * 1000;
  if (r.refresh_token) saveConfig({ pixiv: { refreshToken: r.refresh_token } });
  return accessToken;
}

/** 调 App API */
async function appGet(path, params = {}, extraHeaders = {}) {
  const token = await getAccessToken();
  const qs = new URLSearchParams(params).toString();
  const url = `https://app-api.pixiv.net${path}${qs ? '?' + qs : ''}`;
  return fetchJSON(url, {
    headers: { ...APP_HEADERS, ...extraHeaders, Authorization: `Bearer ${token}` },
    timeout: 20000,
  });
}

/* ---------------------------------------------------------------- 数据整形 */

const masterUrl = (u) => String(u || '').replace('/c/540x540_70/', '/').replace('_square1200.jpg', '_master1200.jpg');

function toPost(it) {
  const imgs = it.image_urls || {};
  // 缩略图降一档：网格里只显示 ~250px，用 360 就够，省一半流量
  const small = (u) => String(u || '').replace(/\/c\/(\d+)x(\d+)_(\d+)(?:_(\w+))?\//, (m, w, h, q, f) => `/c/360x360_${q}${f ? '_' + f : ''}/`);
  const thumb = small(imgs.square_medium || imgs.medium || imgs.square_1200 || '');
  const preview = imgs.large || imgs.medium || '';
  return {
    source: 'pixiv',
    id: String(it.id),
    title: it.title || '',
    pageUrl: `https://www.pixiv.net/artworks/${it.id}`,
    thumb,
    preview: masterUrl(preview),
    full: masterUrl(preview),
    width: it.width || 0,
    height: it.height || 0,
    // Pixiv x_restrict：1=R-18，2=R-18G；两档都归入 R18
    rating: it.x_restrict === 1 || it.x_restrict === 2 ? 'e' : 'g',
    score: null,
    favorites: it.total_bookmarks ?? null,
    artist: {
      name: it.user?.name || '',
      id: String(it.user?.id || ''),
      url: it.user?.id ? `https://www.pixiv.net/users/${it.user.id}` : '',
    },
    createdAt: it.create_date || '',
    tags: (it.tags || []).map((t) => ({
      name: t.name,
      cn: t.translated_name || '',
      cat: 0,
      count: 0,
    })),
    extra: {
      pageCount: it.page_count || 1,
      ai: it.illust_ai_type === 2,
      isAI: it.illust_ai_type === 2,
      illustType: it.illust_type ?? it.illustType ?? it.type ?? 0,
      isUgoira: isUgoiraIllust(it),
      isAnimated: isUgoiraIllust(it),
    },
  };
}

// 动图（うごイラ）需要视频/逐帧播放器，万象聚合不读取
function isUgoiraIllust(it) {
  if (!it) return false;
  const t = it.illust_type ?? it.illustType ?? it.type;
  return Number(t) === 2 || String(t || '').toLowerCase() === 'ugoira' || Boolean(it.ugoira_meta);
}
function readableIllusts(list) {
  // 动图（うごイラ）也保留读取，只在封面打「动图」标签；真正的视频由 isVideoPost 过滤
  return list || [];
}

/* ---------------------------------------------------------------- 对外接口 */

export function appStatus() {
  const c = getConfig().pixiv || {};
  return { loggedIn: Boolean(c.refreshToken), user: c.appUser || '' };
}

/**
 * 历史点赞量：P站没有公开的累计点赞排序参数，这里先拿 popularity 候选池，
 * 再按每个作品的总收藏数（total_bookmarks，累计值）降序排，作为 P站 自己的“历史点赞”口径。
 */
async function appSearchLikes({ word = '', page = 1, limit = 30 } = {}) {
  const perPage = 30;
  const want = Math.max(1, limit || perPage);
  // 每页多取几倍候选（最多 4 个 API 页），避免只在当前 30 条里排序
  const pages = Math.max(1, Math.min(4, Math.ceil(want / perPage) * 3));
  const offset = (page - 1) * pages * perPage;
  const all = [];
  const seen = new Set();
  // 多页并行拉取，避免候选池把等待时间乘上页数
  const jsons = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      appGet('/v1/search/illust', {
        word,
        search_target: 'partial_match_for_tags',
        sort: 'popular_desc',
        filter: 'for_android',
        offset: String(offset + i * perPage),
      }).catch((err) => {
        if (!word) return null;
        throw err;
      })
    )
  );
  let hasMore = jsons.some((j) => j && j.next_url);
  for (const json of jsons) {
    if (!json) continue;
    const rawList = json.illusts || [];
    for (const it of readableIllusts(rawList)) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      all.push(it);
    }
  }
  if (!all.length && !word) {
    // 空关键词兜底：拿日榜候选再按累计收藏数重排
    const json = await appGet('/v1/illust/ranking', {
      mode: 'day',
      filter: 'for_android',
      offset: String((page - 1) * perPage),
    });
    for (const it of readableIllusts(json.illusts)) all.push(it);
    hasMore = all.length >= perPage;
  }
  all.sort((a, b) => (Number(b.total_bookmarks) || 0) - (Number(a.total_bookmarks) || 0));
  return { posts: all.slice(0, want).map(toPost), total: 0, hasMore };
}

/** 搜索作品：word 为空时返回推荐流 */
export async function appSearch({ word = '', page = 1, sort = 'new', limit = 30, beforeId = '', offsetHint = 0 } = {}) {
  if (sort === 'likes') return appSearchLikes({ word, page, limit });
  const perPage = 30;
  const pages = Math.max(1, Math.min(4, Math.ceil(limit / perPage)));
  const offset = (page - 1) * (pages * perPage);
  if (!word) {
    // 空关键词：
    //  · 最热 → 当日排行榜 /v1/illust/ranking?mode=day（全站当日榜，offset 翻页）
    //  · 最新 → search/illust date_desc，从「已加载数量」开始连续扫，凑够本页为止
    if (sort === 'popular') {
      const off = (page - 1) * perPage;
      const json = await appGet('/v1/illust/ranking', { mode: 'day', filter: 'for_android', offset: String(off) });
      const rawList = json.illusts || [];
      const list = readableIllusts(rawList);
      return {
        posts: list.slice(0, limit || perPage).map(toPost),
        total: 0,
        hasMore: rawList.length >= perPage && off + perPage < 500,
      };
    }
    let off = Number(offsetHint) > 0 ? Number(offsetHint) : (page - 1) * perPage;
    const out = [];
    const seen = new Set();
    const want = limit || perPage;
    const pageCount = Math.max(1, Math.min(4, Math.ceil(want / perPage)));
    const jsons = await Promise.all(
      Array.from({ length: pageCount }, (_, i) =>
        appGet('/v1/search/illust', {
        word: '',
        search_target: 'partial_match_for_tags',
        sort: 'date_desc',
        filter: 'for_android',
        offset: String(off + i * perPage),
        })
      )
    );
    let hasMore = jsons.some((j) => j && j.next_url);
    for (const json of jsons) {
      const rawList = json.illusts || [];
      for (const it of readableIllusts(rawList)) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        out.push(it);
      }
    }
    return { posts: out.slice(0, want).map(toPost), total: 0, hasMore };
  }
  const all = [];
  const seen = new Set();
  const jsons = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      appGet('/v1/search/illust', {
      word,
      search_target: 'partial_match_for_tags',
      sort: sort === 'popular' ? 'popular_desc' : 'date_desc',
      filter: 'for_android',
      offset: String(offset + i * perPage),
      })
    )
  );
  let hasMore = jsons.some((j) => j && j.next_url);
  for (const json of jsons) {
    const rawList = json.illusts || [];
    for (const it of readableIllusts(rawList)) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      all.push(it);
    }
  }
  return { posts: all.slice(0, limit).map(toPost), total: 0, hasMore };
}

export async function appDetail(id) {
  const json = await appGet('/v1/illust/detail', { illust_id: String(id) });
  const it = json.illust;
  if (!it) throw new SourceError('P站没有这张图', 404);
  const post = toPost(it);
  post.pages = (it.meta_pages || []).map((p) => masterUrl(p.image_urls?.large || p.image_urls?.medium || '')).filter(Boolean);
  if (!post.pages.length) post.pages = [post.full];
  post.description = it.caption || '';
  return post;
}

/** 用 refresh_token 换一次 access_token，顺便验证它是否有效 */
export async function testRefreshToken(token) {
  // 先看现有会话能不能用：能拉到一个作品就说明 token 没问题。
  // 这样测连接不再依赖 oauth.secure.pixiv.net（那个域经常被墙，测起来会误报）
  try {
    const cur = getConfig().pixiv || {};
    const same = cur.refreshToken && (!token || token === cur.refreshToken);
    if (same) {
      await appGet('/v1/illust/new', { filter: 'for_android' });
      return { user: cur.appUser || '', name: '', refreshToken: token || cur.refreshToken };
    }
  } catch { /* 会话不可用，再去 OAuth 验一遍 */ }
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    include_policy: 'true',
    refresh_token: token,
  });
  const json = await fetchJSON('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: { ...APP_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    timeout: 20000,
  });
  const r = json?.response;
  if (!r?.access_token) {
    throw new SourceError('这个 refresh_token 无效：' + (json?.errors?.system?.message || json?.error || '未知错误'), 0);
  }
  return { user: r.user?.account || '', name: r.user?.name || '', refreshToken: r.refresh_token || token };
}

/** 用 App 搜索聚合某个关键词周围的热门标签（避免网页接口被 Cloudflare 拦） */
export async function appTagsForWord(word, limit = 40, lang = 'zh', pages = 3) {
  const counts = new Map();
  const cnOf = new Map();
  const seen = new Set();
  for (let page = 1; page <= pages; page += 1) {
    const json = await appGet(
      '/v1/search/illust',
      {
        word,
        search_target: 'partial_match_for_tags',
        sort: 'popular_desc',
        filter: 'for_android',
        offset: String((page - 1) * 30),
      },
      lang === 'en' ? { 'Accept-Language': 'en-US,en;q=0.9' } : {}
    );
    const list = json.illusts || [];
    if (!list.length) break;
    for (const it of list) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      for (const t of it.tags || []) {
        const name = String(t.name || '').trim();
        if (!name) continue;
        counts.set(name, (counts.get(name) || 0) + 1);
        if (t.translated_name && !cnOf.has(name)) cnOf.set(name, t.translated_name);
      }
    }
  }
  return [...counts.entries()]
    .filter(([name]) => name !== word)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, cn: cnOf.get(tag) || '', count }));
}

/** 给定中文名/英文名，去 P站 找对应的日文标签（用于三语自动合并） */
export async function findPixivTag({ cn = '', en = '', light = false } = {}) {
  const cnBare = String(cn || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  const parens = [...String(cn || '').matchAll(/[（(]([^）)]+)[）)]/g)].map((m) => m[1].trim());
  const aliases = [...new Set([cn, cnBare, ...parens, en].map(dictNorm).filter(Boolean))];
  const words = [...new Set([cn, cnBare, ...parens, en].filter(Boolean))];

  // ① 本地词典直接命中，不发请求
  const local = dictLookup({ cn, en });
  if (local) return local;
  if (!words.length) return '';

  // ② 联网：同一个词用中文、英文各查一次，拼出 ja → {cn, en}
  for (const word of words) {
    let zhList = [];
    let enList = [];
    try {
      zhList = await appTagsForWord(word, light ? 30 : 60, 'zh', light ? 1 : 3);
    } catch {
      continue;
    }
    // 中文列表里能直接对上的话，就不必再查一次英文
    const quick = dictLookup({ cn, en }) || zhList.find((x) => aliases.includes(dictNorm(x.tag) || dictNorm(x.cn)));
    if (quick) {
      for (const it of zhList) dictPut(it.tag, { cn: it.cn });
      return typeof quick === 'string' ? quick : quick.tag;
    }
    try {
      enList = await appTagsForWord(word, light ? 30 : 60, 'en', light ? 1 : 3);
    } catch {
      enList = [];
    }
    const zhMap = new Map(zhList.map((x) => [x.tag, x.cn]));
    const enMap = new Map(enList.map((x) => [x.tag, x.cn]));
    for (const tag of new Set([...zhMap.keys(), ...enMap.keys()])) {
      dictPut(tag, { cn: zhMap.get(tag) || '', en: enMap.get(tag) || '' });
    }
    const hit = dictLookup({ cn, en });
    if (hit) return hit;
    // 兜底：直接拿别名和两个列表比
    const direct = [...zhList, ...enList].find((x) => aliases.includes(dictNorm(x.tag)));
    if (direct) return direct.tag;
  }
  return '';
}

export function pixivTagDictSize() {
  return Object.keys(dictLoad()).length;
}

/** 某个作者的全部作品（user_id） */
export async function appUserIllusts({ userId, page = 1, sort = 'new', limit = 30 } = {}) {
  const perPage = 30;
  const json = await appGet('/v1/user/illusts', {
    user_id: String(userId),
    type: 'illust',
    filter: 'for_android',
    offset: String((page - 1) * perPage),
  });
  const list = readableIllusts(json.illusts);
  // 作者作品页没有“历史点赞”原生排序，按总收藏数本地重排
  if (sort === 'likes') {
    list.sort((a, b) => (Number(b.total_bookmarks) || 0) - (Number(a.total_bookmarks) || 0));
  }
  return { posts: list.map(toPost).slice(0, limit || 30), total: 0, hasMore: Boolean(json.next_url) };
}

/** 按名字找作者（拿 user_id），找不到返回空数组 */
export async function appSearchUser({ word = '' } = {}) {
  try {
    const json = await appGet('/v1/search/user', { word, filter: 'for_android' });
    const list = json.user_previews || [];
    return list
      .map((u) => ({ id: String(u.user?.id || ''), name: u.user?.name || '' }))
      .filter((u) => u.id);
  } catch {
    return [];
  }
}
