// 图片反推（PixAI Tagger v1.0）—— HF Space: IdlecloudX/Image_Inversion
// 走 Gradio 的 upload + queue/join + queue/data(SSE) 协议，无需 Job API 的密钥，
// 也支持本地文件上传（Job API 只接受白名单域名的公网图片链接）。

import crypto from 'node:crypto';
import { fetchRaw, SourceError } from './net.mjs';

const BASE = 'https://idlecloudx-image-inversion.hf.space';
const SEP = '逗号'; // 空间的下拉框只接受 逗号 / 换行 / 空格
const MAX_WAIT_MS = 240000;

const cache = new Map(); // sha1 -> { t, value }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseSummary(summary) {
  const map = new Map();
  for (const part of String(summary || '').split(',')) {
    const m = part.trim().match(/^(.+?)\/\*(.+?)\*\/$/);
    if (m) map.set(m[1].trim(), m[2].trim());
    else if (part.trim()) map.set(part.trim(), '');
  }
  return map;
}

const CAT_MAP = { general: 0, character: 4, copyright: 3, style: 5, meta: 5 };

function buildTags(metadata, cnMap) {
  const tags = [];
  const groups = metadata?.tags || {};
  for (const [group, list] of Object.entries(groups)) {
    if (!list || typeof list !== 'object') continue;
    const cat = CAT_MAP[group];
    if (cat === undefined) continue;
    for (const [name, score] of Object.entries(list)) {
      tags.push({
        name,
        cn: cnMap.get(name) || '',
        score: typeof score === 'number' ? score : null,
        cat,
        group,
      });
    }
  }
  tags.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return tags;
}

async function upload(buffer, filename, type) {
  const form = new FormData();
  form.append('files', new Blob([buffer], { type: type || 'image/png' }), filename || 'input.png');
  const res = await fetch(`${BASE}/gradio_api/upload?upload_id=${crypto.randomUUID().replace(/-/g, '')}`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) throw new SourceError(`图片上传到反推空间失败 (${res.status})`, 502);
  const json = await res.json();
  const p = Array.isArray(json) ? json[0] : json;
  if (!p) throw new SourceError('反推空间没有返回文件路径', 502);
  return p;
}

/** 用 SSE 读取队列直到完成 */
async function waitJob(sessionHash, onProgress) {
  const res = await fetch(`${BASE}/gradio_api/queue/data?session_hash=${sessionHash}`, {
    headers: { Accept: 'text/event-stream' },
    signal: AbortSignal.timeout(MAX_WAIT_MS),
  });
  if (!res.ok || !res.body) throw new SourceError(`反推队列连接失败 (${res.status})`, 502);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const started = Date.now();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split('\n\n');
    buf = frames.pop() ?? '';
    for (const frame of frames) {
      const line = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line.slice(6));
      } catch {
        continue;
      }
      if (msg.msg === 'estimation' && onProgress) onProgress({ phase: 'queue', rank: msg.rank, eta: msg.rank_eta });
      if (msg.msg === 'process_starts' && onProgress) onProgress({ phase: 'running' });
      if (msg.msg === 'process_completed') {
        if (!msg.success) {
          const detail = msg.output?.error || '推理失败';
          throw new SourceError(String(detail).slice(0, 200), 502);
        }
        return { data: msg.output?.data || [], elapsed: Date.now() - started };
      }
    }
    if (Date.now() - started > MAX_WAIT_MS) break;
  }
  throw new SourceError('反推超时（空间繁忙或排队过长），请稍后重试', 504);
}

/**
 * @param {Buffer} buffer 图片字节
 * @param {{filename?:string, mime?:string, generalThreshold?:number, characterThreshold?:number, onProgress?:Function}} opts
 */
export async function invertImage(buffer, opts = {}) {
  const {
    filename = 'input.png',
    mime = 'image/png',
    generalThreshold = 0.17,
    characterThreshold = 0.27,
    onProgress,
  } = opts;

  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const hit = cache.get(hash);
  if (hit && Date.now() - hit.t < 30 * 60 * 1000) {
    return { ...hit.value, cached: true };
  }

  const path = await upload(buffer, filename, mime);
  if (onProgress) onProgress({ phase: 'uploaded' });

  const sessionHash = crypto.randomUUID().replace(/-/g, '');
  const payload = {
    data: [
      { path, meta: { _type: 'gradio.FileData' } },
      Number(generalThreshold),
      Number(characterThreshold),
      true, // 显示置信度
      true, // 通用标签
      true, // 角色标签
      true, // IP 标签
      SEP,
      true, // 显示中文
    ],
    fn_index: 0,
    trigger_id: null,
    session_hash: sessionHash,
  };

  const join = await fetch(`${BASE}/gradio_api/queue/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  if (!join.ok) throw new SourceError(`反推任务提交失败 (${join.status})`, 502);
  await join.json();

  const { data, elapsed } = await waitJob(sessionHash, onProgress);
  // 输出顺序：按钮、Markdown、通用HTML、角色HTML、IP HTML、汇总文本框、3×state、元数据 JSON
  const summary = data?.[5]?.value || '';
  const metadata = data?.[9] || {};
  const cnMap = parseSummary(summary);
  const tags = buildTags(metadata, cnMap);

  const value = {
    tags,
    summary,
    model: metadata.model || 'pixai-labs/pixai-tagger-v1.0',
    device: metadata.device || '',
    total: tags.length,
    elapsed,
    cached: false,
  };
  cache.set(hash, { t: Date.now(), value });
  if (cache.size > 30) cache.delete(cache.keys().next().value);
  return value;
}

/** 下载任意外部图片（用于把站内作品的图交给反推） */
export async function fetchImage(url, referer, extraHeaders = {}) {
  const res = await fetchRaw(url, {
    timeout: 30000,
    maxBytes: 24 * 1024 * 1024,
    retries: 1,
    headers: {
      Referer: referer || '',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      ...extraHeaders,
    },
  });
  if (res.status >= 400) throw new SourceError(`图片下载失败 (${res.status})`, 502);
  const type = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  if (!type.startsWith('image/')) throw new SourceError('目标不是图片', 415);
  const ext = type.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
  return { buffer: res.buffer, mime: type, filename: `input.${ext}` };
}
