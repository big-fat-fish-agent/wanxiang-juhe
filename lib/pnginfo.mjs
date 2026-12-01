// 从 PNG / WebP / JPEG 里读生成参数（等效 spell.novelai.dev 做的事）
// PNG: tEXt / iTXt / zTXt 里的 parameters / Comment / prompt / workflow
// WebP: EXIF 里的 UserComment（部分工具会写）
// JPEG: EXIF UserComment（A1111 的 "parameters" 有时写在 EXIF 里）

import zlib from 'node:zlib';

const TEXT_KEYS = [
  'parameters',
  'prompt',
  'comment',
  'description',
  'sd-metadata',
  'workflow',
  'invokeai_metadata',
  'dream',
  'software',
];

/** 列出 PNG 里所有块的类型（诊断用） */
export function pngChunks(buffer) {
  if (buffer.length < 8 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
  const out = [];
  let off = 8;
  while (off + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('ascii', off + 4, off + 8);
    out.push(type);
    if (type === 'IEND') break;
    off += 12 + len;
  }
  return [...new Set(out)];
}

/** 读 PNG 所有文本块 */
function readPngTexts(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  const out = {};
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);
    try {
      if (type === 'tEXt') {
        const zero = data.indexOf(0);
        if (zero > 0) {
          const key = data.toString('latin1', 0, zero).toLowerCase();
          out[key] = data.toString('utf8', zero + 1);
        }
      } else if (type === 'zTXt') {
        const zero = data.indexOf(0);
        if (zero > 0) {
          const key = data.toString('latin1', 0, zero).toLowerCase();
          const body = data.subarray(zero + 1);
          try {
            out[key] = zlib.inflateSync(body.subarray(1)).toString('utf8');
          } catch {
            /* 压缩块坏了就跳过 */
          }
        }
      } else if (type === 'iTXt') {
        const zero = data.indexOf(0);
        if (zero > 0) {
          const key = data.toString('latin1', 0, zero).toLowerCase();
          // iTXt: keyword\0 compFlag compMethod langTag\0 translatedKeyword\0 text
          let p = zero + 1;
          const compFlag = data[p];
          p += 2;
          const langEnd = data.indexOf(0, p);
          if (langEnd < 0) {
            off = dataEnd + 4;
            continue;
          }
          const transEnd = data.indexOf(0, langEnd + 1);
          if (transEnd < 0) {
            off = dataEnd + 4;
            continue;
          }
          const textBuf = data.subarray(transEnd + 1);
          try {
            const text = compFlag ? zlib.inflateSync(textBuf).toString('utf8') : textBuf.toString('utf8');
            out[key] = text;
          } catch {
            /* 跳过 */
          }
        }
      } else if (type === 'IEND') {
        break;
      }
    } catch {
      /* 单个块出错不影响其他 */
    }
    off = dataEnd + 4;
  }
  return out;
}

/** 从 EXIF 里抠 UserComment（WebP/JPEG） */
function readExifUserComment(buf) {
  const idx = buf.indexOf(Buffer.from('UserComment', 'latin1'));
  if (idx < 0) return '';
  // 后面跳过 8 字节的字符集标记（ASCII\0\0\0 或 UNICODE\0）
  let p = idx + 'UserComment'.length;
  const head = buf.subarray(p, p + 8).toString('latin1');
  p += 8;
  const rest = buf.subarray(p);
  if (/^UNICODE/i.test(head)) {
    // UTF-16BE
    let s = '';
    for (let i = 0; i + 1 < rest.length; i += 2) {
      const code = rest.readUInt16BE(i);
      if (code === 0) break;
      s += String.fromCharCode(code);
    }
    return s;
  }
  const end = rest.indexOf(0);
  return rest.toString('utf8', 0, end > 0 ? end : rest.length);
}

/** A1111 格式：prompt\nNegative prompt: xxx\nSteps: 20, Sampler: ..., Model: ... */
function parseA1111(text) {
  const lines = String(text || '').split(/\r?\n/);
  const paramLine = lines.find((l) => /^(Steps|Sampler|CFG scale|Seed):/i.test(l.trim()));
  const negIdx = lines.findIndex((l) => /^Negative prompt:/i.test(l.trim()));
  let prompt = '';
  let negative = '';
  if (negIdx >= 0) {
    prompt = lines.slice(0, negIdx).join('\n').trim();
    negative = lines
      .slice(negIdx)
      .join('\n')
      .replace(/^Negative prompt:\s*/i, '')
      .split(/\r?\n(?=Steps?:)/i)[0]
      .trim();
  } else {
    prompt = lines.slice(0, lines.indexOf(paramLine) >= 0 ? lines.indexOf(paramLine) : lines.length).join('\n').trim();
  }
  const params = {};
  if (paramLine) {
    for (const part of paramLine.split(',')) {
      const m = part.match(/^\s*([^:]+):\s*(.+)$/);
      if (m) params[m[1].trim().toLowerCase()] = m[2].trim();
    }
    // 采样器名里常带调度器（Euler a Karras），单独提出来
    const sampler = String(params.sampler || '');
    const sched = String(params['schedule type'] || params.scheduler || '');
    if (!sched) {
      const hit = sampler.match(/\b(Karras|Exponential|Polyexponential|SGM Uniform|Uniform|Simple|DDIM|Beta)\b/i);
      if (hit) params.scheduler = hit[1];
    }
    if (!params.scheduler && sched) params.scheduler = sched;
    // 引导重调
    const rescale = params['cfg rescale'] || params['cfg_rescale'] || params['guidance rescale'];
    if (rescale) params.rescale = rescale;
  }
  return { kind: 'a1111', prompt, negative, params, model: params.model || '', characters: [] };
}

/** NovelAI：Comment 里是 JSON */
export function infoFromNovelAIJson(o) {
  if (!o || typeof o !== 'object') return null;

  // NovelAI V4：真正的多角色写在 v4_prompt.caption.char_captions 里
  const v4p = o.v4_prompt?.caption || null;
  const v4n = o.v4_negative_prompt?.caption || null;
  const prompt = String(v4p?.base_caption || o.prompt || o.desc || '');
  const negative = String(v4n?.base_caption || o.uc || o.negative_prompt || '');

  const charNeg = Array.isArray(v4n?.char_captions) ? v4n.char_captions : [];
  const characters = (Array.isArray(v4p?.char_captions) ? v4p.char_captions : []).map((c, i) => ({
    caption: String(c?.char_caption || ''),
    negative: String(charNeg[i]?.char_caption || ''),
    centers: (Array.isArray(c?.centers) ? c.centers : []).map((p) => ({
      x: Number(p?.x),
      y: Number(p?.y),
    })),
  }));

  const params = {
    steps: o.steps,
    sampler: o.sampler,
    scale: o.scale,
    seed: o.seed,
    width: o.width,
    height: o.height,
    model: o.model || o.sm || '',
    scheduler: o.noise_schedule || o.scheduler || '',
    rescale: o.cfg_rescale,
  };
  if (params.width && params.height) params.size = params.width + 'x' + params.height;
  for (const k of Object.keys(params)) if (params[k] === undefined || params[k] === null || params[k] === '') delete params[k];
  delete params.width;
  delete params.height;
  return {
    kind: 'novelai',
    prompt,
    negative,
    params,
    model: String(params.model || ''),
    characters,
  };
}

function parseNovelAI(json) {
  let o;
  try {
    o = JSON.parse(json);
  } catch {
    return null;
  }
  return infoFromNovelAIJson(o);
}

/** ComfyUI：workflow 是节点图 */
function parseComfy(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const prompts = [];
  const models = new Set();
  for (const node of Object.values(o)) {
    const cls = node?.class_type || '';
    const inputs = node?.inputs || {};
    if (/CLIPTextEncode/i.test(cls) && typeof inputs.text === 'string') prompts.push(inputs.text);
    if (/CheckpointLoader/i.test(cls) && inputs.ckpt_name) models.add(String(inputs.ckpt_name));
  }
  if (!prompts.length && !models.size) return null;
  return {
    kind: 'comfyui',
    prompt: prompts[0] || '',
    negative: prompts[1] || '',
    params: {},
    model: [...models][0] || '',
    characters: [],
  };
}

/**
 * 统一入口：给一段图片字节，返回 { ok, kind, prompt, negative, params, model, raw }
 */
export function parseGenerationInfo(buffer) {
  const texts = readPngTexts(buffer);
  const sources = [];

  if (texts) {
    for (const key of TEXT_KEYS) {
      if (texts[key]) sources.push([key, texts[key]]);
    }
  }
  // 不是 PNG 或 PNG 里没有，就看 EXIF
  if (!sources.length) {
    const uc = readExifUserComment(buffer);
    if (uc) sources.push(['exif', uc]);
  }

  for (const [key, text] of sources) {
    const t = String(text || '').trim();
    if (!t) continue;
    // NovelAI / ComfyUI 是 JSON
    if (/^[\[{]/.test(t)) {
      const nai = parseNovelAI(t);
      if (nai) return { ok: true, ...nai, raw: t, source: key };
      const comfy = parseComfy(t);
      if (comfy) return { ok: true, ...comfy, raw: t, source: key };
      continue;
    }
    // A1111 文本
    if (/Steps:|Sampler:|Negative prompt:/i.test(t)) {
      return { ok: true, ...parseA1111(t), raw: t, source: key };
    }
    // 有的只写 prompt
    if (key === 'prompt' || key === 'description' || key === 'parameters') {
      return { ok: true, kind: 'prompt-only', prompt: t, negative: '', params: {}, model: '', characters: [], raw: t, source: key };
    }
  }

  return {
    ok: false,
    chunks: texts ? Object.keys(texts) : null,
    pngChunks: pngChunks(buffer),
    error: texts
      ? '这张图的 pnginfo 里没有生成参数（可能被压缩或抹掉了）'
      : '这张图不是 PNG，或 pnginfo 已损毁，无法解析',
  };
}
