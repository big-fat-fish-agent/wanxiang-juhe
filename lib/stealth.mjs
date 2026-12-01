import zlib from 'node:zlib';
import { infoFromNovelAIJson } from './pnginfo.mjs';

/**
 * NovelAI 的「隐形 pnginfo」：把 gzip 后的 JSON 藏在 alpha 通道最低位里。
 * 顺序是 x 优先（for x, for y → alpha[y*width+x] & 1），每 8 位拼成一个字节，高位在前。
 * 魔数 "stealth_pngcomp"，随后 4 字节长度（位数），再后面是 gzip 数据。
 */

/** 解 PNG（8 位深，支持 RGBA / GA / RGB / 灰度 / 调色板），返回 { width, height, alpha: Uint8Array|null } */
function decodePngAlpha(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  const idat = [];
  let palette = null;
  let trns = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) return null;
  const bpp = channels;
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 0xff;
    }
  }
  let alpha = new Uint8Array(width * height);
  if (colorType === 6) {
    for (let i = 0; i < width * height; i += 1) alpha[i] = out[i * 4 + 3];
  } else if (colorType === 4) {
    for (let i = 0; i < width * height; i += 1) alpha[i] = out[i * 2 + 1];
  } else if (colorType === 3 && palette) {
    // 调色板图：tRNS 给每个索引一个 alpha
    for (let i = 0; i < width * height; i += 1) alpha[i] = trns ? trns[out[i]] ?? 255 : 255;
  } else if ((colorType === 2 || colorType === 0) && trns) {
    // 真彩/灰度 + 单一透明色：没有逐像素 alpha，直接放弃
    alpha = null;
  } else {
    alpha = null;
  }
  return { width, height, alpha };
}

/** 从 alpha 最低位里读出隐形 pnginfo；读不到返回 null */
export function extractStealthPngInfo(buf) {
  const img = decodePngAlpha(buf);
  if (!img || !img.alpha) return null;
  const { width, height, alpha } = img;
  const bits = [];
  // x 优先，和 spell 的实现一致
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) bits.push(alpha[y * width + x] & 1);
  }
  const readBytes = (start, count) => {
    const out = Buffer.alloc(count);
    for (let i = 0; i < count; i += 1) {
      let byte = 0;
      for (let k = 0; k < 8; k += 1) {
        const idx = (start + i) * 8 + k;
        if (idx >= bits.length) return out.subarray(0, i);
        byte = (byte << 1) | bits[idx];
      }
      out[i] = byte;
    }
    return out;
  };
  // 魔数 15 字节，长度 4 字节，数据紧随其后
  const MAGIC_GZ = 'stealth_pngcomp';
  const MAGIC_RAW = 'stealth_pnginfo';
  const magic = readBytes(0, MAGIC_GZ.length).toString('latin1');
  if (magic !== MAGIC_GZ && magic !== MAGIC_RAW) return null;
  const lenBuf = readBytes(MAGIC_GZ.length, 4);
  if (lenBuf.length < 4) return null;
  const bitLen = lenBuf.readInt32BE(0);
  if (bitLen <= 0 || bitLen > 200_000_000) return null;
  const byteLen = Math.floor(bitLen / 8);
  const body = readBytes(MAGIC_GZ.length + 4, byteLen);
  try {
    if (magic === MAGIC_RAW) return JSON.parse(body.toString('utf8'));
    return JSON.parse(zlib.gunzipSync(body).toString('utf8'));
  } catch {
    return null;
  }
}


/**
 * 把隐形 pnginfo 的元数据转成统一结果。
 * NovelAI 存的是 { Description, Software, Source, "Generation time", Comment }，
 * 其中 Comment 是完整 JSON（含 v4_prompt 的多角色信息）。
 */
export function stealthInfo(buf) {
  const meta = extractStealthPngInfo(buf);
  if (!meta) return null;

  const commentText = typeof meta.Comment === 'string' ? meta.Comment : '';
  if (commentText) {
    try {
      const info = infoFromNovelAIJson(JSON.parse(commentText));
      if (info) {
        info.kind = 'novelai';
        info.source = 'stealth';
        info.software = meta.Software || 'NovelAI';
        info.modelSource = meta.Source || '';
        info.generationTime = meta['Generation time'] || '';
        return info;
      }
    } catch {
      /* Comment 不是 JSON，落到下面的纯文本分支 */
    }
  }

  const desc = String(meta.Description || '').trim();
  if (!desc) return null;
  return {
    ok: true,
    kind: 'description',
    source: 'stealth',
    prompt: desc,
    negative: '',
    params: meta['Generation time'] ? { '生成耗时': meta['Generation time'] } : {},
    model: meta.Source || meta.Software || '',
    characters: [],
    software: meta.Software || '',
  };
}
