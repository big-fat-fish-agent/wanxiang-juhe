// AItag 词库（tag.idlecloud.cc / 词屿）
// 数据：33.6 万条 Danbooru 标签 + 中文翻译 + 分类 + 使用量
// 用途：标签自动补全、中文翻译、分类着色、画师/角色识别

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CACHE_DIR, DATA_DIR } from './config.mjs';
import { fetchJSON, mapPool, SourceError } from './net.mjs';

export const AI_TAG_BASE = 'https://tag.idlecloud.cc/data/';
export const CATEGORY = {
  0: { key: 'general', label: '通用', color: 'general' },
  1: { key: 'artist', label: '画师', color: 'artist' },
  3: { key: 'copyright', label: '版权', color: 'copyright' },
  4: { key: 'character', label: '角色', color: 'character' },
  5: { key: 'meta', label: '元数据', color: 'meta' },
};

const CACHE_FILE = path.join(DATA_DIR, 'tag-index.json.gz');
const CLASSIFY_VERSION = 3; // 规则改动后 +1，用来让缓存里的分组失效重算
const index = new Map(); // name -> [cat, cn, count, group]
let loaded = false;
let loading = null;
let lastError = null;
let meta = { total: 0, updatedAt: '', revision: '' };

/* ---------------------------------------------------------------- 语义分组
 * 词库本身只有 Danbooru 的 5 个分类（general/artist/copyright/character/meta），
 * 这里用规则把 general 再拆成服装 / 动作 / 表情 / 场景 等，供「标签词库」按目录浏览。
 */
export const TAG_GROUPS = [
  { id: 'appearance', label: '人物外观', icon: '👤' },
  { id: 'clothing', label: '服装', icon: '👕' },
  { id: 'accessory', label: '配饰', icon: '💎' },
  { id: 'pose', label: '动作姿态', icon: '🏃' },
  { id: 'expression', label: '表情视线', icon: '😊' },
  { id: 'scene', label: '场景环境', icon: '🏞' },
  { id: 'camera', label: '视角构图', icon: '🎥' },
  { id: 'light', label: '光影色彩', icon: '💡' },
  { id: 'style', label: '风格媒介', icon: '🎨' },
  { id: 'object', label: '物品与生物', icon: '🐾' },
  { id: 'content', label: '内容题材', icon: '🔞' },
  { id: 'subject', label: '实体类型', icon: '🔢' },
  { id: 'copyright', label: '作品 / IP', icon: '📚' },
  { id: 'character', label: '角色', icon: '🧝' },
  { id: 'artist', label: '画师', icon: '✏️' },
  { id: 'meta', label: '元数据', icon: '🏷' },
  { id: 'other', label: '其他', icon: '❓' },
];

const RE_SUBJECT = /^(?:(\d+\+?)?(girl|boy|other)s?|solo|solo_focus|male_focus|female_focus|multiple_(girls|boys|others)|no_humans|absurdres|highres|lowres|bad_id|bad_pixiv_id|commentary_request|translation_request|english_commentary|commentary|translated|symbol|artist_name|character_name|twitter_username|dated|english_text|signature|watermark|username|logo)$/;
const RE_STYLE = /(art_style|^style|sketch|lineart|line_art|watercol|impasto|pixel_art|flat_color|flat_colour|cel_shading|retro_art|official_art|realistic|photorealistic|chibi|oekaki|vector|3d|render|comic|manga|4koma|screencap|screenshot|traditional_media|traditional_medium|photoshop|gradient_lineart)/;
const RE_LIGHT = /(light|shadow|glow|backlight|sunlight|dappled|lens_flare|chromatic|bloom|silhouette|depth_of_field|bokeh|blurry|monochrome|greyscale|grayscale|color|colour|palette|tone|contrast|saturation)/;
const RE_CAMERA = /(from_(above|below|behind|side)|looking_at_viewer|looking_back|cowboy_shot|portrait|close[-_]?up|upper_body|lower_body|full_body|dutch_angle|^pov|pov_|perspective|foreshortening|wide_shot|macro|framing|^profile$|three[-_]quarter|out_of_frame|multiple_views|panorama|^stitched$)/;
const RE_SCENE = /(outdoors|indoors|background|sky|cloud|sunset|sunrise|^night$|^day$|daytime|rain|snow|forest|beach|ocean|^sea$|underwater|mountain|city|street|room|bedroom|kitchen|classroom|school|office|cafe|library|^bed$|chair|table|window|^door$|garden|park|ruins|^space$|waterfall|river|lake|field|alley|rooftop|balcony|bathroom|shower|pool)/;
const RE_EXPRESSION = /(smile|smirk|grin|laugh|cry|tears|blush|angry|sad|surprised|expression|eyebrow|half-closed|closed_eyes|one_eye_closed|open_mouth|closed_mouth|parted_lips|stare|glare|blink|wink|pout|sigh|gasp|scared|nervous|embarrassed|aroused|orgasm|tongue_out|drool|sweat|shy|serious|emotion|teeth|fang|smug|flustered|light_smile|heavy_breathing|^:[a-z0-9]+$|^>_<|^;_|^@_@)/;
const RE_POSE = /(standing|sitting|kneel|lying|walking|running|jumping|dancing|leaning|crouch|squat|bending|stretching|hug|kiss|holding|hand_on|crossed|spread|^pose|looking|arms|legs|on_back|on_stomach|on_side|sleeping|eating|drinking|pointing|waving|salute|peace_sign|v_sign|carrying|riding|sitting_on|top[-_]down_bottom[-_]up|leaning_forward|arched_back|hand_up|hands_|legs_)/;
const RE_ACCESSORY = /(earring|necklace|bracelet|^ring$|jewelry|jewellery|hair_ornament|hairclip|hair_bow|hairband|glasses|sunglasses|^mask$|eyepatch|headphone|earphone|choker|crown|tiara|^veil$|^hat$|^cap$|^helmet$|^collar$|^neck_ring$|^halterneck$|pendant|brooch|watch|goggles|hair_ribbon|^ribbon$|ribbon$|scrunchie|hairpin|kanzashi|headwear|headdress|^bow$|_bow$|^hood$|nail_polish|earmuffs|scarf|^tie$|necktie|bowtie|belt)/;
const RE_CLOTHING = /(shirt|skirt|dress|uniform|pants|trousers|shorts|jacket|coat|sweater|hoodie|kimono|yukata|swimsuit|bikini|lingerie|^bra$|pant(y|ies)|underwear|sock|stocking|pantyhose|thighhigh|boot|shoe|sandal|glove|^suit$|armor|cloak|apron|frill|^lace$|cape|vest|blazer|corset|leotard|bodysuit|tracksuit|jersey|hanfu|cheongsam|qipao|maid|nurse|serafuku|sailor|pleated_skirt|sleeve|cuff|zipper|button|hem|wetsuit|poncho|tunic|cardigan|pajama|nightgown|robe|loincloth|sarong|garter|gym_uniform|sports_bra|midriff|outfit|costume|attire|footwear|apparel|clothes|clothing|crop_top|clothes_lift|high_heels|heels|nude|topless|naked)/;
const RE_APPEARANCE = /(hair|eyes|^eye|skin|breast|thigh|body|face|head|arm|hand|leg|foot|feet|navel|collarbone|shoulder|waist|hip|muscle|fat|pregnan|freckle|^mole$|makeup|teeth|tongue|lips|beard|moustache|eyebrow|eyelash|pupil|sclera|heterochromia|loli|shota|mature|muscular|chubby|tall|short_stature|androgynous|futanari|intersex|ears|horns|tail|wings|fang|fingernail|toes|belly|stomach|back|crotch|pubic|nipple|areola|penis|testicles|pussy|anus|clitoris|abs|scar|tattoo|piercing|beauty_mark|mole_under_eye|wrinkle|dimple|skin_tone|dark_skin|pale_skin|tan|tanlines|body_hair|ass|butt|ahoge|braid|bangs|sidelocks|ponytail|twintails|^bun$|halo)/;
const RE_CONTENT = /(^sex$|^sex_|_sex$|sex_from|nude|naked|topless|censored|mosaic|uncensored|^cum$|cum_|semen|vaginal|^anal$|^oral$|fellatio|penetration|^yuri$|^yaoi$|^hetero$|orgasm|masturbation|paizuri|footjob|group_sex|threesome|bondage|bdsm|ejaculation|ahegao|creampie|pantsu|upskirt|lingerie_|see[-_]through)/;
const RE_OBJECT = /(animal|dog|cat|bird|fish|insect|bug|spider|snake|dragon|flower|plant|tree|food|fruit|vegetable|cake|bread|drink|coffee|tea|beer|wine|weapon|sword|katana|gun|rifle|knife|spear|shield|book|phone|doll|plush|toy|car|bike|bicycle|motorcycle|train|airplane|ship|instrument|guitar|piano|violin|furniture|bottle|cup|glass|umbrella|bag|backpack|balloon|kite|flag|sign|poster|clock|ball|candy|apple|strawberry|mushroom|skull|bone|blood|fire|smoke|bubble|sparkle|^heart$|heart_\(symbol\))/;

export function classifyTag(name, cat) {
  if (cat === 3) return 'copyright';
  if (cat === 4) return 'character';
  if (cat === 1) return 'artist';
  if (cat === 5) return 'meta';
  const n = String(name || '');
  if (RE_SUBJECT.test(n)) return 'subject';
  if (RE_CONTENT.test(n)) return 'content';
  if (RE_STYLE.test(n)) return 'style';
  if (RE_CAMERA.test(n)) return 'camera';
  if (RE_LIGHT.test(n)) return 'light';
  if (RE_SCENE.test(n)) return 'scene';
  if (RE_EXPRESSION.test(n)) return 'expression';
  if (RE_POSE.test(n)) return 'pose';
  if (RE_ACCESSORY.test(n)) return 'accessory';
  if (RE_CLOTHING.test(n)) return 'clothing';
  if (RE_APPEARANCE.test(n)) return 'appearance';
  if (RE_OBJECT.test(n)) return 'object';
  return 'other';
}

export function tagStatus() {
  return { loaded, count: index.size, total: meta.total, updatedAt: meta.updatedAt, revision: meta.revision, error: lastError };
}

export function lookupTag(name) {
  const hit = index.get(String(name || '').toLowerCase());
  if (!hit) return null;
  return { name: String(name), cn: hit[1], cat: hit[0], count: hit[2] };
}

export function lookupMany(names) {
  const out = {};
  for (const n of names || []) {
    const hit = lookupTag(n);
    if (hit) out[n] = hit;
  }
  return out;
}

/** 标签搜索：前缀优先 → 包含 → 按使用量排序 */
export function searchTags(q, { limit = 30, cat = null } = {}) {
  const term = String(q || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!term) {
    // 空查询：返回热门标签
    const hot = [];
    for (const [name, v] of index) {
      if (cat !== null && v[0] !== Number(cat)) continue;
      hot.push([name, v]);
      if (hot.length > 4000) break;
    }
    return hot
      .sort((a, b) => b[1][2] - a[1][2])
      .slice(0, limit)
      .map(([name, v]) => ({ name, cn: v[1], cat: v[0], count: v[2] }));
  }
  const starts = [];
  const contains = [];
  const cjk = /[\u4e00-\u9fa5]/.test(term);
  for (const [name, v] of index) {
    if (cat !== null && v[0] !== Number(cat)) continue;
    let hitName = false;
    if (cjk) hitName = String(v[1] || '').includes(term);
    if (!hitName && name.includes(term)) {
      hitName = true;
      if (name.startsWith(term)) {
        starts.push({ name, cn: v[1], cat: v[0], count: v[2] });
        continue;
      }
    }
    if (hitName) contains.push({ name, cn: v[1], cat: v[0], count: v[2] });
    if (starts.length > limit * 4 && contains.length > limit * 4) break;
  }
  starts.sort((a, b) => b.count - a.count);
  contains.sort((a, b) => b.count - a.count);
  return [...starts, ...contains].slice(0, limit);
}

/** 中文/日文关键词 → 最匹配的英文标签（用于把中文搜索转译给 G/D 站） */
export function reverseLookup(term) {
  const q = String(term || '').trim().toLowerCase();
  if (!q) return null;
  let exact = null;
  let partial = null;
  for (const [name, v] of index) {
    const cn = String(v[1] || '').toLowerCase();
    if (!cn) continue;
    if (cn === q) {
      if (!exact || v[2] > exact.count) exact = { name, cn: v[1], cat: v[0], count: v[2] };
    } else if (!partial && cn.includes(q) && q.length >= 2) {
      partial = { name, cn: v[1], cat: v[0], count: v[2] };
    }
  }
  return exact || partial;
}

/** 按分类列出热门标签 */
export function topTags(cat, limit = 60) {
  return searchTags('', { limit, cat });
}

/* ------------------------------------------------------- 语义分组浏览 */

const buckets = new Map(); // groupId -> 按使用量排序的标签名数组
const bucketsByName = new Map(); // groupId -> 按名称排序的标签名数组
let allNames = null;
let allNamesByName = null;
let bucketsReady = false;
let catCounts = null;

function buildBuckets() {
  if (bucketsReady) return;
  for (const g of TAG_GROUPS) buckets.set(g.id, []);
  catCounts = {};
  for (const [name, v] of index) {
    const g = v[3] || 'other';
    if (!buckets.has(g)) buckets.set(g, []);
    buckets.get(g).push(name);
    catCounts[v[0]] = (catCounts[v[0]] || 0) + 1;
  }
  const byCount = (a, b) => (index.get(b)?.[2] || 0) - (index.get(a)?.[2] || 0);
  for (const arr of buckets.values()) arr.sort(byCount);
  allNames = [...index.keys()].sort(byCount);
  bucketsReady = true;
}

function nameSorted(group) {
  const key = group === 'all' ? '*' : group;
  if (key === '*') {
    if (!allNamesByName) allNamesByName = [...allNames].sort();
    return allNamesByName;
  }
  if (!bucketsByName.has(key)) bucketsByName.set(key, [...(buckets.get(group) || [])].sort());
  return bucketsByName.get(key);
}

export function groupSummary() {
  buildBuckets();
  const groups = TAG_GROUPS.map((g) => ({ ...g, count: buckets.get(g.id)?.length || 0 })).filter((g) => g.count > 0);
  const cats = Object.entries(CATEGORY)
    .map(([id, c]) => ({ id: Number(id), key: c.key, label: c.label, count: catCounts?.[id] || 0 }))
    .filter((c) => c.count > 0);
  return { total: index.size, groups, cats };
}

const toItem = (name) => {
  const v = index.get(name);
  return v ? { name, cn: v[1], cat: v[0], count: v[2], group: v[3] || 'other' } : null;
};

/** 按目录 + 关键词分页浏览 */
export function listByGroup({ group = 'all', q = '', page = 1, limit = 140, sort = 'count', cat = '' } = {}) {
  buildBuckets();
  const term = String(q || '').trim().toLowerCase();
  let list =
    sort === 'name' ? nameSorted(group) : group === 'all' ? allNames : buckets.get(group) || [];
  if (cat !== '' && cat !== null && cat !== undefined) {
    const catNum = Number(cat);
    list = list.filter((n) => (index.get(n)?.[0] ?? -1) === catNum);
  }
  if (term) {
    const cjk = /[\u4e00-\u9fa5]/.test(term);
    list = list.filter((name) => {
      if (name.includes(term)) return true;
      const v = index.get(name);
      return cjk && v ? String(v[1] || '').toLowerCase().includes(term) : false;
    });
  }
  const start = (Math.max(1, page) - 1) * limit;
  const slice = list.slice(start, start + limit);
  return {
    total: list.length,
    page,
    hasMore: start + limit < list.length,
    items: slice.map(toItem).filter(Boolean),
  };
}

export async function ensureTags({ force = false } = {}) {
  if (loaded) return tagStatus();
  if (loading) return loading;
  loading = (async () => {
    try {
      if (!force && fs.existsSync(CACHE_FILE)) {
        const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(CACHE_FILE)).toString('utf8'));
        meta = raw.meta || meta;
        const stale = raw.version !== CLASSIFY_VERSION;
        for (const [name, v] of raw.tags) {
          index.set(name, stale || v.length < 4 ? [v[0], v[1], v[2], classifyTag(name, v[0])] : v);
        }
        loaded = true;
        lastError = null;
        if (stale) {
          try {
            fs.writeFileSync(
              CACHE_FILE,
              zlib.gzipSync(Buffer.from(JSON.stringify({ meta, version: CLASSIFY_VERSION, tags: [...index] })), { level: 6 })
            );
          } catch {
            /* 写缓存失败不影响使用 */
          }
        }
        return tagStatus();
      }
      const manifest = await fetchJSON(AI_TAG_BASE + 'manifest.json', { timeout: 20000 });
      meta = { total: manifest.total || 0, updatedAt: manifest.updated_at || '', revision: manifest.revision || '' };
      const chunks = manifest.chunks || [];
      await mapPool(chunks, 4, async (file) => {
        const rows = await fetchJSON(AI_TAG_BASE + file, { timeout: 60000, maxBytes: 32 * 1024 * 1024 });
        for (const row of rows) {
          if (!row || !row[0]) continue;
          const name = String(row[0]).toLowerCase();
          index.set(name, [row[1] | 0, row[2] || '', row[3] | 0, classifyTag(name, row[1] | 0)]);
        }
      });
      loaded = true;
      lastError = null;
      const payload = JSON.stringify({ meta, version: CLASSIFY_VERSION, tags: [...index] });
      fs.writeFileSync(CACHE_FILE, zlib.gzipSync(Buffer.from(payload), { level: 6 }));
      return tagStatus();
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw new SourceError('AItag 词库加载失败：' + lastError, 0, '检查网络或代理');
    } finally {
      loading = null;
    }
  })();
  return loading;
}
