// 代理探测：优先读 Windows 系统代理，其次扫本机常见代理端口。
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { getConfig } from './config.mjs';

const COMMON_PORTS = [
  { port: 7890, name: 'Clash' },
  { port: 7897, name: 'Clash Verge' },
  { port: 7891, name: 'Clash(mixed)' },
  { port: 1080, name: 'SS / SOCKS' },
  { port: 10808, name: 'v2rayN' },
  { port: 10809, name: 'v2rayN(http)' },
  { port: 2080, name: 'Netch' },
  { port: 8080, name: '通用 HTTP' },
  { port: 8889, name: 'ClashX' },
  { port: 6152, name: 'Surge' },
];

function regQuery(key, value) {
  try {
    const out = execFileSync('reg', ['query', key, '/v', value], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    const m = out.match(/REG_SZ\s+(.+?)\s*$/m) || out.match(/REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

/** Windows 系统代理 */
export function systemProxy() {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const enabledRaw = regQuery(key, 'ProxyEnable');
  const enabled = /^0x0*1$/i.test(enabledRaw) || enabledRaw === '1';
  let server = regQuery(key, 'ProxyServer') || '';
  if (!server) return { enabled: false, server: '', url: '' };
  // 可能形如 "http=127.0.0.1:7890;https=127.0.0.1:7890"
  if (server.includes('=')) {
    const parts = Object.fromEntries(
      server
        .split(';')
        .map((s) => s.split('='))
        .filter((p) => p.length === 2)
    );
    server = parts.https || parts.http || Object.values(parts)[0] || '';
  }
  if (!/^\d+\.\d+\.\d+\.\d+:\d+$/.test(server) && !/^[a-z0-9.-]+:\d+$/i.test(server)) {
    return { enabled, server, url: '' };
  }
  return { enabled, server, url: enabled ? `http://${server}` : '' };
}

function probePort(port, timeout = 220) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, '127.0.0.1');
  });
}

export async function scanPorts() {
  const results = await Promise.all(
    COMMON_PORTS.map(async (p) => ({ ...p, open: await probePort(p.port) }))
  );
  return results;
}

/** 真连一下代理：TCP 能连不代表能用，必须发一个真实请求 */
export function probeProxyHealth(proxyUrl, timeout = 2500) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(proxyUrl);
    } catch {
      return resolve(false);
    }
    const port = Number(u.port || 80);
    const sock = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
    sock.connect(port, u.hostname, () => {
      sock.write('GET http://cp.cloudflare.com/generate_204 HTTP/1.1\r\nHost: cp.cloudflare.com\r\nConnection: close\r\n\r\n');
    });
    sock.once('data', (buf) => {
      const head = String(buf).split('\r\n')[0] || '';
      const code = Number((head.match(/HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
      done(code >= 200 && code < 500);
    });
    sock.once('close', () => done(false));
  });
}

let cache = { at: 0, value: null };

export async function proxyStatus(force = false) {
  if (!force && cache.value && Date.now() - cache.at < 8000) return cache.value;
  const cfg = getConfig();
  const mode = cfg.proxyMode || (cfg.proxy ? 'manual' : 'auto');
  const sys = systemProxy();
  const ports = await scanPorts();
  const open = ports.filter((p) => p.open);
  const detected = sys.url || (open.length ? `http://127.0.0.1:${open[0].port}` : '');
  const configured = String(cfg.proxy || '').trim();

  const healthy = detected ? await probeProxyHealth(detected) : false;
  let effective = '';
  let source = '直连';
  if (mode === 'manual' && configured) {
    effective = configured;
    source = '手动';
  } else if (mode === 'direct') {
    effective = '';
    source = '直连';
  } else if (detected && healthy) {
    effective = detected;
    source = sys.url ? '系统代理' : `本机 ${open[0].name}`;
  }

  const value = {
    mode,
    system: sys,
    ports,
    openPorts: open.map((p) => p.port),
    detected,
    configured,
    effective,
    source,
    healthy,
    // 检测到代理端口但连不上（比如 Clash 挂了）
    proxyDown: Boolean(detected) && !healthy,
    // 想走代理却找不到可用代理 → 前端提示用户开代理
    needProxy: !effective && mode !== 'direct',
  };
  cache = { at: Date.now(), value };
  return value;
}

/** 启动时算一次，供设置环境变量用 */
export async function resolveProxyForBoot() {
  const st = await proxyStatus(true);
  return { url: st.effective, source: st.source, needProxy: st.needProxy };
}
