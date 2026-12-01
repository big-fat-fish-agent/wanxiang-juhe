// 统一网络层：超时、UA、重试、错误归一化。
// 若进程启动时配置了代理，由 server.mjs 设置 NODE_USE_ENV_PROXY=1，fetch 会自动走 HTTP(S)_PROXY。

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class SourceError extends Error {
  constructor(message, status = 0, hint = '') {
    super(message);
    this.name = 'SourceError';
    this.status = status;
    this.hint = hint;
  }
}

/**
 * @param {string} url
 * @param {{headers?:Record<string,string>, timeout?:number, method?:string, body?:any, maxBytes?:number, retries?:number}} opts
 */
export async function fetchRaw(url, opts = {}) {
  const { headers = {}, timeout = 20000, method = 'GET', body, maxBytes = 16 * 1024 * 1024, retries = 1 } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        method,
        body,
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7',
          ...headers,
        },
      });
      const len = Number(res.headers.get('content-length') || 0);
      if (len && len > maxBytes) throw new SourceError(`响应过大 (${Math.round(len / 1048576)}MB)`, res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, buffer: buf, url: res.url };
    } catch (err) {
      lastErr = err;
      if (err?.name === 'AbortError') {
        lastErr = new SourceError(`请求超时（${timeout}ms）`, 0, '国内直连抓不到这个站，请打开代理（Clash 等）后重试');
      }
      if (attempt < retries) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new SourceError(String(lastErr));
}

export async function fetchJSON(url, opts = {}) {
  const res = await fetchRaw(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
  const text = res.buffer.toString('utf8');
  if (res.status >= 400) {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 160);
    throw new SourceError(`HTTP ${res.status}: ${snippet}`, res.status, res.status === 401 ? '需要 API Key' : '');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError(`返回的不是 JSON：${text.replace(/\s+/g, ' ').slice(0, 120)}`, res.status, '可能被 Cloudflare 拦截');
  }
}

export async function fetchText(url, opts = {}) {
  const res = await fetchRaw(url, opts);
  const text = res.buffer.toString('utf8');
  if (res.status >= 400) {
    throw new SourceError(`HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 160)}`, res.status);
  }
  return text;
}

/** 极简并发池 */
export async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let i = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return out;
}

/** TTL 内存缓存 */
export function memo(ttlMs, fn) {
  const store = new Map();
  return async (...args) => {
    const key = JSON.stringify(args);
    const hit = store.get(key);
    if (hit && Date.now() - hit.t < ttlMs) return hit.v;
    const v = await fn(...args);
    store.set(key, { t: Date.now(), v });
    if (store.size > 400) store.delete(store.keys().next().value);
    return v;
  };
}
