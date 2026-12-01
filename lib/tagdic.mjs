// P站标签三语词典（本地缓存）
// 结构：{ "アークナイツ": { "cn": "明日方舟", "en": "Arknights" }, ... }
// 作用：合并过一次就落地，下次查同一条标签不用再联网。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';

const FILE = path.join(DATA_DIR, 'pixiv-tag-dict.json');
let dict = null;

export function norm(v) {
  return String(v || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s_-]+/g, '')
    .trim()
    .toLowerCase();
}

export function dictLoad() {
  if (dict) return dict;
  try {
    dict = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!dict || typeof dict !== 'object') dict = {};
    // 过滤掉「翻译等于标签本身」的脏数据
    for (const [ja, v] of Object.entries(dict)) {
      const cn = String(v?.cn || '');
      const en = String(v?.en || '');
      const same = (x) => x && x.toLowerCase() === ja.toLowerCase();
      const nc = same(cn) ? '' : cn;
      const ne = same(en) ? '' : en;
      if (!nc && !ne) delete dict[ja];
      else dict[ja] = { cn: nc, en: ne };
    }
  } catch {
    dict = {};
  }
  return dict;
}

export function dictSave() {
  if (!dict) return;
  try {
    fs.writeFileSync(FILE, JSON.stringify(dict), 'utf8');
  } catch {
    /* 写不了就算了，内存里还能用 */
  }
}

/** 收录一条：ja → { cn, en } */
export function dictPut(ja, { cn = '', en = '' } = {}) {
  const key = String(ja || '').trim();
  if (!key) return;
  dictLoad();
  const old = dict[key] || {};
  const same = (x) => x && x.toLowerCase() === key.toLowerCase();
  // 翻译和标签本身一样（等于没翻译）就不存，避免把英文词塞进中文位造成误匹配
  const keepCn = cn && !same(cn) ? cn : old.cn && !same(old.cn) ? old.cn : '';
  const keepEn = en && !same(en) ? en : old.en && !same(old.en) ? old.en : '';
  if (!keepCn && !keepEn) return;
  if (keepCn === (old.cn || '') && keepEn === (old.en || '')) return;
  dict[key] = { cn: keepCn, en: keepEn };
  dictSave();
}

/** 用中文名或英文名反查日文标签；命中即返回 ja */
export function dictLookup({ cn = '', en = '' } = {}) {
  dictLoad();
  const wantCn = norm(cn);
  const wantEn = norm(en);
  if (!wantCn && !wantEn) return '';
  for (const [ja, v] of Object.entries(dict)) {
    if (wantCn && norm(v.cn) === wantCn) return ja;
    if (wantEn && norm(v.en) === wantEn) return ja;
  }
  return '';
}

export function dictSize() {
  return Object.keys(dictLoad()).length;
}

/** 词典里已有多少条（给界面显示用） */
export function dictInfo() {
  return { count: dictSize() };
}
