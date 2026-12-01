// 当日热门标签：三个源各取「最新/日榜」一批作品，按每个源内部的占比归一化后合并
import { getConfig } from './config.mjs';
import { lookupMany } from './tags.mjs';

const CACHE_MS = 10 * 60 * 1000;
let cache = { at: 0, value: null };
const UA_QQ = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36 QQBrowser/22.3.7007.400';
const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

// 几乎每张图都带、没有信息量的标签
const NOISE = new Set(
  ('1girl 1boy 2girls 2boys 3girls multiple_girls multiple_boys solo solo_focus highres absurdres ' +
    'commentary commentary_request translated english_commentary bad_pixiv_id bad_id ' +
    'long_hair short_hair medium_hair hair_between_eyes looking_at_viewer simple_background ' +
    'white_background grey_background black_background blurry depth_of_field ' +
    'breasts large_breasts medium_breasts small_breasts nipples ' +
    'male_focus smile open_mouth closed_eyes half-closed_eyes ' +
    'full_body upper_body cowboy_shot close-up portrait ' +
    'signature watermark artist_name web_address dated ' +
    'original pixiv_trend pixiv_pixiv').split(/\s+/)
);

const buckets = new Map(); // source -> { posts, tags: Map(name -> count) }

function bucket(src) {
  if (!buckets.has(src)) buckets.set(src, { posts: 0, tags: new Map() });
  return buckets.get(src);
}

function addPost(src, tags) {
  const b = bucket(src);
  b.posts += 1;
  const seen = new Set();
  for (const t of tags || []) {
    const name = (typeof t === 'string' ? t : t.name || t.tag || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    b.tags.set(name, (b.tags.get(name) || 0) + 1);
  }
}

async function fromDanbooru() {
  const cfg = getConfig();
  const headers = {
    'user-agent': cfg.danbooru?.userAgent || UA_QQ,
    accept: 'application/json',
    ...(cfg.danbooru?.cookie ? { cookie: cfg.danbooru.cookie } : {}),
  };
  for (let page = 1; page <= 3; page += 1) {
    const res = await fetch(`https://danbooru.donmai.us/posts.json?limit=100&page=${page}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return;
    const list = await res.json();
    if (!list?.length) break;
    for (const p of list) addPost('danbooru', String(p.tag_string || '').split(/\s+/).filter(Boolean));
  }
}

async function fromGelbooru() {
  const cfg = getConfig();
  const key = cfg.gelbooru?.apiKey || '';
  const user = cfg.gelbooru?.userId || '';
  const auth = key ? `&api_key=${encodeURIComponent(key)}${user ? `&user_id=${encodeURIComponent(user)}` : ''}` : '';
  const host = key ? 'https://gelbooru.com' : 'https://safebooru.org';
  for (let pid = 0; pid < 3; pid += 1) {
    const url = `${host}/index.php?page=dapi&s=post&q=index&json=1&limit=100&pid=${pid}&sort=id%3Adesc${auth}`;
    const res = await fetch(url, { headers: { 'user-agent': UA_QQ }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return;
    const json = await res.json();
    const list = Array.isArray(json) ? json : json?.post || [];
    if (!list.length) break;
    for (const p of list) addPost('gelbooru', String(p.tags || '').split(/\s+/).filter(Boolean));
  }
}

async function fromPixiv() {
  const cfg = getConfig();
  const headers = {
    'user-agent': UA_CHROME,
    referer: 'https://www.pixiv.net/',
    accept: 'application/json',
    ...(cfg.pixiv?.cookie ? { cookie: cfg.pixiv.cookie } : {}),
  };
  const res = await fetch('https://www.pixiv.net/ranking.php?mode=daily&content=illust&p=1&format=json', {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return;
  const json = await res.json();
  let list = json.contents || [];
  if (!list.length) {
    const d = await fetch('https://www.pixiv.net/ajax/illust/discovery?mode=all&lang=zh', { headers, signal: AbortSignal.timeout(15000) });
    if (!d.ok) return;
    const dj = await d.json();
    list = dj.body?.illusts || [];
    for (const p of list) addPost('pixiv', (p.tags || []).map((t) => t.tag || t));
    return;
  }
  for (const p of list) addPost('pixiv', p.tags || []);
}

export async function dailyHotTags(limit = 10, force = false) {
  if (!force && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;

  buckets.clear();
  await Promise.all([fromDanbooru().catch(() => {}), fromGelbooru().catch(() => {}), fromPixiv().catch(() => {})]);

  // 每个源内部先算占比，再等权相加，避免"抓得多"的源刷屏
  const merged = new Map();
  for (const [src, b] of buckets) {
    if (!b.posts) continue;
    for (const [name, count] of b.tags) {
      const share = count / b.posts; // 0..1
      const rec = merged.get(name) || { name, score: 0, count: 0, sources: [] };
      rec.score += share * 1000;
      rec.count += count;
      rec.sources.push(src);
      merged.set(name, rec);
    }
  }

  // 先取候选，再按「角色/版权优先」排序，避免全是 shirt / holding 这种通用词
  let cand = [...merged.values()]
    .filter((r) => !NOISE.has(r.name) && r.count >= 2)
    .map((r) => ({ ...r, score: Math.round(r.score * (1 + (r.sources.length - 1) * 0.8)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 120);

  try {
    const zh = lookupMany(cand.map((x) => x.name)) || {};
    for (const r of cand) {
      r.cn = zh[r.name]?.cn || '';
      r.cat = zh[r.name]?.cat ?? null;
    }
  } catch {
    /* 词库没加载也能用 */
  }

  const isChar = (r) => r.cat === 3 || r.cat === 4; // 版权 / 角色
  const chars = cand.filter(isChar).sort((a, b) => b.score - a.score);
  const others = cand.filter((r) => !isChar(r)).sort((a, b) => b.score - a.score);
  const picked = chars.slice(0, limit);
  // 角色/版权够 5 个就只用它们，避免混进 shirt 这类通用词
  if (picked.length < limit && picked.length < 5) picked.push(...others.slice(0, limit - picked.length));
  const ranked = picked.map((r) => ({
    name: r.name,
    count: r.count,
    score: r.score,
    sources: r.sources,
    cn: r.cn,
    cat: r.cat,
  }));
  const items = ranked;

  const value = {
    items,
    posts: Object.fromEntries([...buckets].map(([k, v]) => [k, v.posts])),
    updatedAt: new Date().toISOString(),
  };
  cache = { at: Date.now(), value };
  return value;
}
