/* 万象聚合 · 前端逻辑 */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  /** 图片挂了：换成占位符并提示可能原因（每页只提示一次） */
  let imgWarned = false;
  window.wxImgFail = (el) => {
    if (!el || el.dataset.failed) return;
    el.dataset.failed = '1';
    el.style.visibility = 'hidden';
    const box = el.parentElement;
    if (box && !box.querySelector('.img-fail')) {
      const d = document.createElement('div');
      d.className = 'img-fail';
      d.textContent = '图片加载失败';
      d.title = '可能原因：需要代理但没开 / 图片已删除 / 源站限流';
      box.appendChild(d);
    }
    if (!imgWarned) {
      imgWarned = true;
      toast('部分图片加载失败：多半是代理没开或被源站限流（点图片可在原站打开）', 6000);
    }
  };
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const CAT = {
    0: { key: 'general', label: '通用' },
    1: { key: 'artist', label: '画师' },
    3: { key: 'copyright', label: '版权' },
    4: { key: 'character', label: '角色' },
    5: { key: 'meta', label: '元数据' },
  };
  const CAT_ORDER = [1, 3, 4, 0, 5];
  // 卡片角标只显示三档：全年龄（绿）/ 敏感（黄）/ R18（红）；D/G 站的 q（擦边）归入敏感。
  const RATING_TEXT = { g: '全年龄', s: '敏感', q: '敏感', e: 'R18' };
  const RATING_LEVEL = { g: 'g', s: 's', q: 's', e: 'e' };
  const ratingLevel = (r) => RATING_LEVEL[r] || 'g';
  const ratingTag = (r) => {
    const lvl = ratingLevel(r);
    const text = RATING_TEXT[lvl];
    return `<span class="rating-tag ${lvl}" title="内容分级：${esc(text)}">${esc(text)}</span>`;
  };
  const SRC = {
    pixiv: { label: 'P站', cls: 'pixiv' },
    gelbooru: { label: 'G站', cls: 'gelbooru' },
    danbooru: { label: 'D站', cls: 'danbooru' },
  };

  const state = {
    view: 'search',
    q: '',
    author: null, // {name, id}：作者模式
    authorPrevQ: '', // 进作者模式前搜索框里的词，退出时还原
    updateInfo: null, // 项目库最新版本 { latest, local, download, url }
    aiFilter: 'all', // AI 作品过滤：all / hide / only
    page: 1,
    sort: 'new',
    rating: 'all',
    sources: new Set(['pixiv', 'gelbooru', 'danbooru']),
    posts: [],
    hasMore: false,
    loading: false,
    current: null,
    viewerList: [],
    viewerIdx: 0,
    collectionInfo: null,
    pages: [],
    pageIdx: 0,
    favorites: [],
    status: null,
    wb: { tab: 'positive', pos: [], neg: [], nai: true },
    invert: { file: null, url: '', result: null, running: false, timer: null },
    density: localStorage.getItem('bh_density') || 'dense',
    sideCollapsed: localStorage.getItem('wx_side_collapsed') === '1',
    uiScale: (() => {
      const v = Number(localStorage.getItem('wx_ui_font'));
      return [0.9, 1, 1.12, 1.25].includes(v) ? v : 1;
    })(),
    series: {},
    seriesTried: new Set(),
    postGroups: new Map(),
    dsList: [],
    srcId: '',
    autoRefresh: localStorage.getItem('wx_autorefresh') !== '0',
    refreshing: false,
    refreshTimer: null,
    pendingNew: [],
    tagCat: null,
    recent: JSON.parse(localStorage.getItem('bh_recent') || '[]'),
    tagSel: {}, // 分类里选中的标签 { groupId: [tag...] }
  };

  /* ------------------------------------------------------------ 基础 */

  // 本地服务和唤醒器都可能正在冷启动 / 重启，网络层失败自动重试几次
  const isNetworkError = (err) =>
    err &&
    (err.name === 'TypeError' ||
      /Failed to fetch|NetworkError|Load failed|network|fetch failed/i.test(String(err.message || '')));

  async function api(path, opts = {}) {
    const tries = Math.max(1, opts.retries ?? 4); // 传 0 也要至少试一次，否则 lastErr 是 undefined
    let lastErr;
    for (let i = 0; i < tries; i += 1) {
      try {
        const res = await fetch(path, {
          headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
          signal: opts.signal || AbortSignal.timeout(90000),
          ...opts,
        });
        let json = {};
        try {
          json = await res.json();
        } catch {
          /* ignore */
        }
        if (!res.ok) {
          const err = new Error(json?.error?.message || `HTTP ${res.status}`);
          err.hint = json?.error?.hint || '';
          err.status = res.status;
          // 503 = 唤醒器正在拉起服务进程，等一下再试
          if (res.status === 503 && i < tries - 1) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 900 * (i + 1)));
            continue;
          }
          throw err;
        }
        return json;
      } catch (err) {
        if (err.status) throw err; // 业务错误不重试
        if (!isNetworkError(err) || i === tries - 1) {
          if (isNetworkError(err)) {
            const e = new Error('连不上本地服务');
            e.hint = '唤醒器可能没在跑：双击「运行.bat」启动，然后点右上角「刷新」重试';
            e.network = true;
            throw e;
          }
          throw err;
        }
        lastErr = err;
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, i))); // 400/800/1600/3200ms 退避
      }
    }
    throw lastErr;
  }

  let toastTimer;
  function toast(msg, ms = 2200) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), ms);
  }

  // 统一走服务端代理（带 Referer/Cookie，且有磁盘缓存）；D站再额外保留浏览器直连兜底
  function imgUrl(url, src) {
    if (!url) return '';
    return `/api/img?u=${encodeURIComponent(url)}&src=${encodeURIComponent(src || '')}`;
  }
  // 卡片封面高清化：只加载各站的高清预览图（不是原图），超过 6MB 由服务端直接拒绝
  const HD_MAX_BYTES = 6 * 1024 * 1024;
  const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|avi|flv|wmv|mpe?g|ogv)(?:[?#]|$)/i;
  const isVideoUrl = (u) => VIDEO_EXT_RE.test(String(u || ''));
  const ANIMATED_TAG_RE = /^(animated|animated_gif|looping_animation|ugoira)$/i;
  const isAnimatedPost = (p) =>
    Boolean(
      p &&
        (p.extra?.isAnimated ||
          p.extra?.isUgoira ||
          /\.gif(?:[?#]|$)/i.test(String(p.full || p.preview || p.thumb || '')) ||
          (p.tags || []).some((t) => ANIMATED_TAG_RE.test(String(t.name || t))))
    );
  const hdBlocked = (u) => isVideoUrl(u) || /\.gif(?:[?#]|$)/i.test(String(u || ''));
  const hdImgUrl = (url, src) => (url ? `${imgUrl(url, src)}&max=${HD_MAX_BYTES}` : '');
  const debounce = (fn, ms) => {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  };
  const fmtDate = (s) => {
    if (!s) return '';
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return String(s).slice(0, 10);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const tagClass = (cat) => CAT[cat]?.key || 'general';
  const tagLabel = (cat) => CAT[cat]?.label || '通用';

  function tagChip(t, opts = {}) {
    const cls = tagClass(t.cat);
    const cn = t.cn ? `<i>${esc(t.cn)}</i>` : '';
    const count = opts.count && t.count ? `<i>${Number(t.count).toLocaleString()}</i>` : '';
    return `<span class="tag ${cls}" data-tag="${esc(t.name)}" title="${esc(tagLabel(t.cat))}${t.count ? ' · ' + t.count : ''}"><b>${esc(t.name)}</b>${cn}${count}</span>`;
  }

  /* ------------------------------------------------------------ 导航 */

  /** 侧栏收窄：只留 LOGO / 图标 / 数据源状态灯 */
  function applySidebar() {
    const bar = document.querySelector('.sidebar');
    if (!bar) return;
    bar.classList.toggle('collapsed', state.sideCollapsed);
    const btn = document.getElementById('sideToggle');
    if (btn) {
      const tip = state.sideCollapsed ? '展开侧栏' : '收起侧栏（只留图标）';
      btn.title = tip;
      btn.setAttribute('aria-label', tip);
      const label = btn.querySelector('.side-toggle-label');
      if (label) label.textContent = state.sideCollapsed ? '展开侧栏' : '收起侧栏';
    }
  }

  function toggleSidebar() {
    state.sideCollapsed = !state.sideCollapsed;
    localStorage.setItem('wx_side_collapsed', state.sideCollapsed ? '1' : '0');
    applySidebar();
    // 收窄时把 title 去掉，只留 data-tip 的自定义提示，避免两个提示叠着出现
    renderSources();
  }

  /** 界面字体大小：只缩放 UI（侧栏/顶栏/设置/弹窗），作品卡片不动 */
  const UI_SCALES = [0.9, 1, 1.12, 1.25];
  function applyUiScale() {
    const z = UI_SCALES.includes(state.uiScale) ? state.uiScale : 1;
    document.documentElement.style.setProperty('--ui-zoom', String(z));
    $$('#cfgUiFont button').forEach((b) => b.classList.toggle('on', Number(b.dataset.scale) === z));
  }

  function setUiScale(v) {
    const z = UI_SCALES.includes(v) ? v : 1;
    state.uiScale = z;
    localStorage.setItem('wx_ui_font', String(z));
    applyUiScale();
  }

  function switchView(view) {
    state.view = view;
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    ['search', 'invert', 'spell', 'tags', 'fav', 'settings', 'about'].forEach((v) => {
      $(`#view-${v}`).classList.toggle('hidden', v !== view);
    });
    if (view === 'tags') loadTagView();
    if (view === 'fav') renderFavorites();
    if (view === 'settings') { loadSettings(); showBuild(); }
  }

  /* ------------------------------------------------------------ 搜索 */

  // 搜索框里的词 + 分类里选中的标签，一起当成搜索条件
  function filterTags() {
    // 'pixiv' 组的标签只给 P站 用，不进 G/D 的筛选条件
    return Object.entries(state.tagSel)
      .filter(([k]) => k !== 'pixiv')
      .flatMap(([, v]) => v);
  }

  /** P站 词库里勾选的标签 */
  function pixivTags() {
    return state.tagSel.pixiv || [];
  }

  /** 搜索框里用空格或 / 分开的纯英文/下划线词，按「多个标签同时搜索」处理 */
  function typedTags() {
    const words = String(state.q || '').trim().split(/[\s/]+/).filter(Boolean);
    if (words.length < 2) return [];
    const looksLikeTag = (w) => /^[a-z0-9_()'.\-]+$/i.test(w);
    return words.every(looksLikeTag) ? words : [];
  }
  function effectiveQuery() {
    // 多标签判定统一把 / 当分隔符；@作者 模式原样保留，避免改坏作者名
    const raw = String(state.q || '').trim();
    const typed = raw && !raw.startsWith('@') ? raw.replace(/\//g, ' ').replace(/\s+/g, ' ') : raw;
    return [typed, ...filterTags()].filter(Boolean).join(' ').trim();
  }

  function searchParams(page, pbOverride) {
    const params = new URLSearchParams({
      q: effectiveQuery(),
      page: String(page),
      sort: state.sort,
      rating: state.rating,
      sources: [...state.sources].join(','),
      ftags: [...typedTags(), ...filterTags()].join(','),
      relax: state.relaxAny ? '1' : '',
      ptags: pixivTags().join(','),
      artist: state.author?.name || '',
      artistId: state.author?.id || '',
      ai: state.aiFilter === 'all' ? '' : state.aiFilter,
    });
    // P站 翻页锚点：带上当前已加载的最小 P站 作品 id，服务端只给比它更早的
    // P站 偏移：按「页」推进（每页 20 张），不用「已加载数量」——
    // 一旦某页全是重复图，已加载数量就不涨，会导致后面每页都取同一段。
    if (page > 1) params.set('poff', String((page - 1) * 20));
    return params;
  }

  /** 退回首页默认流：清掉关键词与翻页状态，重新拉一次默认内容 */
  function backToHome() {
    state.q = '';
    state.author = null;
    state.page = 0;
    state.posts = [];
    state.lastQuery = null;
    switchView('search');
    const grid = $('#grid');
    if (grid) grid.scrollTop = 0;
    window.scrollTo({ top: 0, behavior: 'instant' });
    doSearch();
  }

  // 搜索正在跑的时候再点标签，不能直接丢掉，排到这次结束之后
  function queueSearch() {
    state.page = 0;
    state.relaxAny = false;
    state.holdAppendUntil = Date.now() + 1500;
    if (state.loading) {
      // 先把正在跑的那轮掐掉，免得新条件要等它跑完（尤其 G站 本家要十几秒）
      try { state.searchAbort?.abort(); } catch { /* 忽略 */ }
      state.pendingSearch = true;
      return;
    }
    doSearch();
  }

  /* 搜索结果缓存：点标签、取消标签、回主页时先把上次的结果铺出来，再偷偷刷新 */
  const resultCache = new Map(); // key -> { at, data }
  const RESULT_CACHE_TTL = 10 * 60 * 1000; // 10 分钟后算过期
  const RESULT_CACHE_MAX = 60;
  // 缓存结构变了就改这个版本号，旧缓存自动作废（比如给结果加了 ai 标记）
  const RESULT_CACHE_VERSION = 'v3-ai' // v3：旧缓存可能缺源，直接作废;
  /** 后台预取：从 from 到 to 页，串行推进（P站 锚点必须逐页更新），只填缓存不渲染 */
  const prefetchBusy = new Set();
  function prefetchAhead(from, to) {
    const pages = [];
    for (let pg = from; pg <= to; pg += 1) if (!prefetchBusy.has(pg)) pages.push(pg);
    let pb = 0;
    const ids = state.posts
      .filter((p) => p.source === 'pixiv')
      .map((p) => Number(p.id) || 0)
      .filter((n) => n > 0);
    if (ids.length) pb = Math.min(...ids);
    const step = () => {
      const pg = pages.shift();
      if (pg === undefined) return;
      prefetchBusy.add(pg);
      const hit = cacheGet(pg);
      if (hit && cacheUsable(hit)) {
        prefetchBusy.delete(pg);
        const hitMin = Math.min(
          ...hit.posts.filter((x) => x.source === 'pixiv').map((x) => Number(x.id) || 0),
          pb || Infinity
        );
        if (Number.isFinite(hitMin) && hitMin > 0) pb = hitMin;
        step();
        return;
      }
      api('/api/search?' + searchParams(pg, pb), { retries: 0, signal: AbortSignal.timeout(180000) })
        .then((d) => {
          cachePut(pg, d);
          const pids = (d.posts || [])
            .filter((x) => x.source === 'pixiv')
            .map((x) => Number(x.id) || 0)
            .filter((n) => n > 0);
          if (pids.length) pb = Math.min(...pids);
        })
        .catch(() => {})
        .finally(() => {
          prefetchBusy.delete(pg);
          setTimeout(step, 400);
        });
    };
    step();
  }
  const prefetchPageCache = new Map();

  function cacheKeyOf(page) {
    return RESULT_CACHE_VERSION + '|' + page + '|' + searchParams(page).toString();
  }
  function cacheGet(page) {
    const k = cacheKeyOf(page);
    const hit = resultCache.get(k);
    if (!hit) return null;
    if (Date.now() - hit.at > RESULT_CACHE_TTL) {
      resultCache.delete(k);
      return null;
    }
    return hit.data;
  }
  // 有源失败就不写缓存：否则之后翻页会拿到「只有 G站」的残缺页
  function sourcesAllOk(data) {
    const src = data && data.sources;
    if (!src) return true;
    return Object.values(src).every((s) => !s || s.ok !== false);
  }

  function cacheUsable(data) {
    if (!data) return false;
    const src = Object.values(data.sources || {}).filter((x) => x && x.ok);
    if (!src.length) return false;
    const filled = src.filter((x) => Number(x.count) > 0).length;
    return filled >= Math.min(2, src.length);
  }

  function cachePut(page, data) {
    if (!sourcesAllOk(data) || !cacheUsable(data)) return;
    resultCache.set(cacheKeyOf(page), { at: Date.now(), data });
    if (resultCache.size > RESULT_CACHE_MAX) {
      const drop = [...resultCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
      for (const [k] of drop) resultCache.delete(k);
    }
  }
  function cacheClear() {
    resultCache.clear();
  }

  /** 把一份结果铺到界面上：缓存快照和刚抓回来的新结果都走这里 */
  function applyData(data, { page, append, fromCache = false, beforeCards = 0 }) {
    state.page = page;
    if (append) {
      // 翻页时可能和上一页重叠（源站结果有插入/删除），按 uid 去重，避免同一张图出现两次
      const seen = new Set(state.posts.map((p) => p.uid));
      state.posts = state.posts.concat((data.posts || []).filter((p) => !seen.has(p.uid)));
    } else {
      state.posts = data.posts || [];
    }
    state.hasMore = Boolean(data.hasMore);

    const failedList = Object.entries(data.sources || {})
      .filter(([, v]) => !v.ok)
      .map(([k, v]) => ({
        key: k,
        label: SRC[k]?.label || k,
        text: (v.error || v.note || '失败') + (v.hint ? ' · ' + v.hint : ''),
        hint: v.hint || '',
      }));
    // 只有一两个源失败时直接把原因写出来，省得去猜；多个失败就收成一个药丸
    const failed = failedList.map((x) => x.label + '：' + x.text);
    const pills = failedList.length
      ? failedList.length <= 2
        ? failedList
            .map(
              (x) => `<span class="pill bad" title="${esc(x.text)}">${esc(x.label)}：${esc(x.text.slice(0, 46))}${x.text.length > 46 ? '…' : ''}</span>`
            )
            .join('')
        : `<span class="pill bad" title="${esc(failed.join('\n'))}">${failedList.length} 个源失败</span>`
      : '';
    // 源没挂但降级了（例如 G站 太慢临时改用 safebooru）：用黄色药丸说清楚
    const notePills = Object.entries(data.sources || {})
      .filter(([, v]) => v.ok && v.note && !v.skipped)
      .map(
        ([k, v]) =>
          `<span class="pill warn" title="${esc(v.note)}">${esc(SRC[k]?.label || k)}：${esc(String(v.note).slice(0, 40))}${String(v.note).length > 40 ? '…' : ''}</span>`
      )
      .join('');
    const endMark = state.hasMore ? '' : ' · 已到底';
    // 同时满足的太少（或放宽模式下补了不少）：给个可点的说明
    const picked = filterTags().length;
    let relaxPill = '';
    if (data.relaxed) {
      relaxPill = '<span class="pill warn" title="当前显示的是「满足任一标签」的结果，同时满足多个标签的排在前面">已放宽：满足任一标签</span>';
    } else if (picked >= 2 && Number(data.strictCount || 0) < 24) {
      relaxPill = `<button class="pill warn" id="relaxBtn" title="同时满足这几个标签的只有 ${data.strictCount || 0} 张，点一下改成「满足任一标签」继续刷">只有 ${data.strictCount || 0} 张同时满足 · 点此放宽</button>`;
    }
    const cachedPill = fromCache ? '<span class="pill">缓存 · 正在刷新</span>' : '';
    const SRC_NAME = { pixiv: 'P站', danbooru: 'D站', gelbooru: 'G站' };
    const perSrc = ['pixiv', 'danbooru', 'gelbooru']
      .filter((k) => state.sources.has(k))
      .map((k) => {
        const info = (data.sources || {})[k] || {};
        const n = (data.posts || []).filter((x) => x.source === k).length;
        const failed = info.ok === false;
        const skipped = Boolean(info.skipped);
        const label = failed ? '加载失败' : skipped ? '已跳过' : n > 0 ? '加载完成' : '无匹配';
        const cls = failed ? 'bad' : skipped ? '' : n > 0 ? 'good' : '';
        const why = info.error || info.note || '';
        const tip = `${SRC_NAME[k]} ${label} · 这一页返回 ${n} 张${why ? ' · ' + why : ''}`;
        return `<span class="pill ${cls}" title="${esc(tip)}">${SRC_NAME[k]} ${label}</span>`;
      })
      .join('');
    $('#statusline').innerHTML = `${cachedPill}${perSrc}${pills}${notePills}${relaxPill}<span>共 ${state.posts.length} 张 · 第 ${page} 页 · ${data.took}ms${endMark}</span>`;
    const rb = $('#relaxBtn');
    if (rb) {
      rb.addEventListener('click', () => {
        state.relaxAny = true;
        state.page = 0;
        state.posts = [];
        doSearch();
      });
    }

    const allFailed = Object.values(data.sources || {}).every((v) => !v.ok);
    if (allFailed && !fromCache) {
      const why = Object.values(data.sources || {}).map((v) => v.error || v.note).filter(Boolean)[0] || '';
      toast('三个源都没抓到（' + why + '）：检查代理是否开着，或到「设置 → 网络 / 代理」重新检测', 7000);
    }
    for (const post of state.posts) if (!post._pg) post._pg = page;
    state.posts = sortPostsAll(state.posts);
    // AI 过滤已在服务端完成（ai=hide/only），前端不再二次筛，避免把服务端筛好的 AI 图又丢掉
    renderCards($('#grid'), state.posts);
    $('#empty').hidden = state.posts.length > 0;
    // 选了多个分类标签却没结果：提示是"条件太严"，不是"没连上"
    if (!state.posts.length && filterTags().length) {
      $('#empty').innerHTML =
        `<b>没有同时满足这 ${filterTags().length} 个标签的作品</b>` +
        '<span>标签是「且」的关系，去掉一两个再试；D站匿名账号最多同时用 2 个标签。</span>';
    }
    $('#loadMoreBtn').hidden = !state.hasMore;
    updateGridEnd();
    renderQuickTags(!state.q);
    renderFilterBar();
    updateSearchLimit();
    if (state.q) pushRecent(state.q);
    // 这一页几乎没进新卡片（筛选把结果筛掉了），自动再翻一页
    if (append && state.hasMore) {
      const added = cardCount() - beforeCards;
      if (added >= gridCols()) state.fillBudget = 0; // 正常加载，额度重置
      // 哨兵还停在可视范围内（说明没铺满屏幕），继续往下翻
      const sent = $('#scrollSentinel');
      const stillVisible = sent && sent.getBoundingClientRect().top < window.innerHeight + 900;
      if (added < gridCols() || stillVisible) scheduleFill();
    }
  }

  /**
   * 分段加载：三站各发各的，谁先回来先把卡片塞进网格，不用等齐。
     * append=true 时是翻页：保留已有卡片，把新一批按段补在后面。
   */
  async function stagedLoad(page, append = false, signal = null) {
    const base = searchParams(page);
    // 每段都只查一个源：searchParams 里本来就带 sources，必须覆盖而不是追加
    const urlFor = (src, gmode) => {
      const p = new URLSearchParams(base.toString());
      p.set('sources', src);
      if (gmode) p.set('gmode', gmode);
      else p.delete('gmode');
      if (state.forceFresh) p.set('nocache', '1');
      return '/api/search?' + p.toString();
    };
    const jobs = [];
    if (state.sources.has('pixiv')) jobs.push({ key: 'pixiv', label: 'P站', url: urlFor('pixiv') });
    if (state.sources.has('danbooru')) jobs.push({ key: 'danbooru', label: 'D站', url: urlFor('danbooru') });
    if (state.sources.has('gelbooru')) {
      // 只走 gelbooru.com 本家，不再有 safebooru 那一段
      jobs.push({ key: 'gslow', label: 'G站', url: urlFor('gelbooru', 'slow') });
    }
    const slowJobs = jobs.filter((j) => j.slow);
    const fastJobs = jobs.filter((j) => !j.slow);
    const acc = {
      slowPending: slowJobs.length,
      added: {},
      base: append ? state.posts.slice() : [],
      seen: new Set(append ? state.posts.map((p) => p.uid) : []),
      posts: [],
      sources: {},
      errors: [],
      done: 0,
      need: fastJobs.length,
      hasMore: false,
      finished: {},
    };
    acc.posts = acc.base.slice();
    const startedAt = Date.now();
    const paint = (initial = false) => {
      state.page = page;
      acc.posts = sortPostsAll(acc.posts);
      state.posts = acc.posts;
      state.hasMore = acc.hasMore;
      // 第一帧别把旧卡片清空：等第一个源回来再换，避免白屏一闪
      if (!initial) renderCards($('#grid'), state.posts);
      $('#empty').hidden = state.posts.length > 0;
      $('#loadMoreBtn').hidden = !state.hasMore;
      updateGridEnd();
      renderFilterBar();
      renderHomeCats(true);
      const all = acc.done >= acc.need && acc.slowPending === 0;
      const steps = jobs
        .map((j) => `<span class="pill${acc.finished[j.key] ? ' good' : ''}">${esc(j.label)}${acc.finished[j.key] ? ' ✓' : ' …'}</span>`)
        .join('');
      const errPills = acc.errors
        .map((e) => `<span class="pill bad" title="${esc(e.text)}">${esc(e.label)}：${esc(String(e.text).slice(0, 30))}</span>`)
        .join('');
      $('#statusline').innerHTML =
        `${all ? '<span class="pill good">完全加载完成</span>' : '<span class="pill">分段加载中</span>'}${steps}${errPills}` +
        `<span>共 ${state.posts.length} 张 · 第 ${page} 页 · ${Date.now() - startedAt}ms${all && !state.hasMore ? ' · 已到底' : ''}</span>`;
    };
    paint(true);
    await Promise.all(
      fastJobs.map(async (job) => {
        try {
          const ctrl = new AbortController();
          const onAbort = () => ctrl.abort();
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          // 翻页时 G站本家别拖太久：9 秒没回来就先收工，安全站的结果已经在了
          const limitMs = job.slow && append ? 9000 : 130000;
          const timer = setTimeout(() => ctrl.abort(), limitMs);
          let data;
          try {
            data = await api(job.url, { retries: 1, signal: ctrl.signal });
          } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
          }
          const srcKey = job.key === 'gslow' ? 'gelbooru' : job.key;
          if (data.sources?.[srcKey]) acc.sources[srcKey] = data.sources[srcKey];
          const fresh = (data.posts || []).filter((p) => !acc.seen.has(p.uid));
          for (const p of fresh) acc.seen.add(p.uid);
          acc.posts.push(...fresh);
          acc.added[job.key] = fresh.length;
          acc.hasMore = acc.hasMore || Boolean(data.hasMore);
        } catch (err) {
          // 主动取消（切了开关/标签）不算错误
          if (!(signal && signal.aborted)) acc.errors.push({ label: job.label, text: (err && err.message) || '失败' });
        } finally {
          acc.done += 1;
          acc.finished[job.key] = true;
          paint();
        }
      })
    );
    // 某一站这一页内容太少（翻页错位 / 源站抽风），自动再补 1-2 页，
    // 避免出现「几十张里清一色只有某站」
    if (append) {
      for (const job of fastJobs) {
        for (let extra = 1; extra <= 2; extra += 1) {
          if (signal && signal.aborted) break;
          if ((acc.added[job.key] || 0) >= 10) break;
          try {
            const u = new URL(job.url, location.origin);
            u.searchParams.set('page', String(Number(u.searchParams.get('page') || page) + extra));
            // P站 用的是锚点（pbefore），补页时必须把锚点更新成「当前已加载的最小 id」，
            // 否则服务端每次都返回同一批
            if (job.key === 'pixiv') {
              const ids = acc.posts
                .filter((x) => x.source === 'pixiv')
                .map((x) => Number(x.id) || 0)
                .filter((n) => n > 0);
              if (ids.length) u.searchParams.set('pbefore', String(Math.min(...ids)));
            }
            const data = await api(u.pathname + u.search, { retries: 1, signal: AbortSignal.timeout(job.key === 'pixiv' ? 20000 : 9000) });
            const srcKey = job.key === 'gslow' ? 'gelbooru' : job.key;
            if (data.sources?.[srcKey]) acc.sources[srcKey] = data.sources[srcKey];
            const fresh = (data.posts || []).filter((p) => !acc.seen.has(p.uid));
            for (const p of fresh) acc.seen.add(p.uid);
            acc.posts.push(...fresh);
            acc.added[job.key] = (acc.added[job.key] || 0) + fresh.length;
            acc.hasMore = acc.hasMore || Boolean(data.hasMore);
          } catch {
            /* 补不到就算了 */
          }
        }
      }
    }
    paint();

    // 慢任务（G站本家）后台继续：先把「加载下一页」按钮放开，回来了再插进正确位置
    slowJobs.forEach((job) => {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const limitMs = append ? 9000 : 25000;
      const timer = setTimeout(() => ctrl.abort(), limitMs);
      api(job.url, { retries: 1, signal: ctrl.signal })
        .then((data) => {
          const srcKey = 'gelbooru';
          if (data.sources?.[srcKey]) acc.sources[srcKey] = data.sources[srcKey];
          const fresh = (data.posts || []).filter((p) => !acc.seen.has(p.uid));
          for (const p of fresh) acc.seen.add(p.uid);
          acc.posts.push(...fresh);
          acc.hasMore = acc.hasMore || Boolean(data.hasMore);
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          acc.slowPending = Math.max(0, acc.slowPending - 1);
          acc.finished[job.key] = true;
          if (!signal || !signal.aborted) paint();
        });
    });
    cachePut(page, {
      posts: acc.posts, // 已按 sort 混排
      page,
      hasMore: acc.hasMore,
      sources: acc.sources,
      took: Date.now() - startedAt,
      relaxed: false,
      strictCount: 0,
      staged: true,
    });
    if (acc.posts.length) renderQuickTags(!state.q);
    window.__stageInfo = { page, append, posts: acc.posts.length, done: acc.done, need: acc.need, errors: acc.errors, finished: acc.finished, hasMore: acc.hasMore };
  }

  async function doSearch({ append = false } = {}) {
    // 搜索条件变了（关键词或筛选）就强制回到第 1 页，避免把新条件的结果接在旧结果后面
    const qNow = effectiveQuery();
    if (state.lastQuery !== qNow) {
      state.lastQuery = qNow;
      append = false;
    }
    if (state.loading) {
      if (append) state.pendingAppend = true;
      return;
    }

    const page = append ? state.page + 1 : 1;
    // 有缓存就先把图铺出来（点标签 / 取消标签几乎立刻有画面），再去后台刷新
    const cached = cacheGet(page);
    // 翻页时如果预取过，直接用，不再等网络
    if (cached && append && cacheUsable(cached)) {
      applyData(cached, { page, append: true, fromCache: true });
      ensureSeriesInfo();
      return;
    }
    if (cached && !append) applyData(cached, { page, append: false, fromCache: true });

    // 多个源 → 分段加载；翻页也一样分段（不然第 2 页的 G站 又只剩 safe）
    // AI 过滤时走合并请求：服务端会多翻几页专门找 AI 作品，分段反而拿不到
    // 不再用步进：首屏和翻页都走「三站一次请求」，等三站都回来才渲染
    const staged = false;
    // 新一轮搜索开始：给这一轮一个可中止的信号，切开关/改标签时能立刻停掉旧请求
    state.searchAbort = new AbortController();
    const searchSignal = state.searchAbort.signal;
    state.loading = true;
    // 卡死保护：万一请求一直不回来，别让界面无限转圈
    const watchdog = setTimeout(() => {
      if (!state.loading) return;
      state.loading = false;
      const b = $('#loadMoreBtn');
      if (b) b.disabled = false;
      try { toast('这次加载卡住了，已自动恢复；再滑一下或点「加载下一页」重试', 6000); } catch { /* 忽略 */ }
    }, 160000);
    const beforeCards = cardCount();
    if (!append) state.fillBudget = 0;
    if (!append && !cached) {
      $('#statusline').innerHTML = staged
        ? '<span class="pill">分段加载中…</span>'
        : '<span class="pill">搜索中…</span>';
    }
    $('#loadMoreBtn').disabled = true;

    try {
      if (staged) {
        await stagedLoad(page, append, searchSignal);
      } else {
        // 搜索最多等 60 秒、失败重试 2 次，避免上游卡住时一直转圈
        let data = await api('/api/search?' + searchParams(page), { retries: 2, signal: AbortSignal.timeout(180000) });
        const sourceMissing = (src, d = data) => {
          const info = (d.sources || {})[src];
          if (!info) return true;
          if (info.skipped) return false; // 主动跳过不是失败
          return info.ok === false;
        };
        let missing = [...state.sources].filter((k) => sourceMissing(k, data));
        // 原子请求里某个站没回来：单独补拉这个站（最多两轮），把结果并进这一页
        for (let round = 0; append && missing.length && round < 2; round += 1) {
          await new Promise((r) => setTimeout(r, 400));
          for (const src of missing) {
            try {
              const p2 = searchParams(page);
              p2.set('sources', src);
              p2.set('nocache', '1');
              const one = await api('/api/search?' + p2, { retries: 1, signal: AbortSignal.timeout(120000) });
              const fresh = (one.posts || []).filter((x) => !(data.posts || []).some((y) => y.uid === x.uid));
              if (fresh.length) {
                data.posts = [...(data.posts || []), ...fresh];
                data.sources = data.sources || {};
                data.sources[src] = one.sources?.[src] || { ok: true, count: fresh.length };
              }
            } catch {
              /* 补不到就继续下一轮 */
            }
          }
          missing = [...state.sources].filter((k) => sourceMissing(k, data));
        }
        if (append && missing.length) {
          // 这一页只回来一个站：再要一次（换 nocache），仍不行就照实渲染
          const retryParams = searchParams(page);
          retryParams.set('nocache', '1');
          retryParams.set('retry', '1');
          try {
            const again = await api('/api/search?' + retryParams, { retries: 1, signal: AbortSignal.timeout(180000) });
            if (![...state.sources].some((k) => sourceMissing(k, again))) data = again;
            else toast('这一页缺了 ' + missing.map((k) => (k === 'pixiv' ? 'P站' : k === 'danbooru' ? 'D站' : 'G站')).join('/') + '（多半是源站限流），已重试一次', 4500);
          } catch {
            /* 保持原结果 */
          }
        }
        // 翻页时按「真正新增」判断：某站虽然回来了 20 张但全是已加载过的（去重后 0 张），
        // 就继续往后多要几页这个站，保证这一页它真有点新东西
        if (append) {
          const have = new Set(state.posts.map((x) => x.uid));
          for (const src of state.sources) {
            if (data.sources?.[src]?.skipped) continue;
            let fresh = (data.posts || []).filter((x) => x.source === src && !have.has(x.uid)).length;
            if (fresh >= 5) continue;
            for (let extra = 1; extra <= 3 && fresh < 5; extra += 1) {
              try {
                const q = searchParams(page + extra);
                q.set('sources', src);
                q.set('nocache', '1');
                const one = await api('/api/search?' + q, { retries: 1, signal: AbortSignal.timeout(120000) });
                const add = (one.posts || []).filter(
                  (x) => !have.has(x.uid) && !(data.posts || []).some((y) => y.uid === x.uid)
                );
                if (!add.length) continue;
                for (const x of add) have.add(x.uid);
                data.posts = [...(data.posts || []), ...add];
                data.sources = data.sources || {};
                data.sources[src] = { ...(one.sources?.[src] || {}), ok: true, count: Number(data.sources[src]?.count || 0) + add.length };
                fresh += add.length;
              } catch {
                /* 继续下一页 */
              }
            }
          }
        }
        cachePut(page, data);
        applyData(data, { page, append, fromCache: false, beforeCards });
      }
    } catch (err) {
      const msg = err.network ? `${err.message}` : `搜索失败：${err.message}`;
      const hint = err.hint ? `<span class="pill">${esc(err.hint)}</span>` : '';
      if (!cached) {
        $('#statusline').innerHTML = `<span class="pill bad">${esc(msg)}</span>${hint}`;
        toast('搜索失败：' + err.message);
      } else {
        // 缓存已经铺上了，刷新失败就别清屏，提示一句就行
        $('#statusline').innerHTML =
          `<span class="pill">缓存</span><span class="pill bad">刷新失败：${esc(err.message)}</span>${hint}`;
      }
    } finally {
      clearTimeout(watchdog);
      state.loading = false;
      $('#loadMoreBtn').disabled = false;
      // 加载期间用户又点了筛选/搜索：现在补跑
      // 手动刷新的「不吃缓存」标记在这一轮真正跑完后清掉
      state.forceFresh = false;
      if (state.pendingAppend) {
        state.pendingAppend = false;
        setTimeout(() => doSearch({ append: true }), 0);
      }
      if (state.pendingSearch) {
        state.pendingSearch = false;
        setTimeout(() => doSearch(), 0);
      }
    }
    if (!append) ensureRows(5).then(() => ensureSeriesInfo());
    else ensureSeriesInfo();
    // 后台被动预取：首屏后预取 5 页；翻页后只补 2 页（避免和用户的下一次翻页抢带宽/触发限流）
    const ahead = append ? 2 : state.rating !== 'all' ? 2 : 5;
    setTimeout(() => prefetchAhead(page + 1, page + ahead), append ? 600 : 300);
    // 开着 AI 过滤但这一轮没凑够 100 张：自动继续翻页补
    if (state.aiFilter !== 'all' && !state.loading) fillAi();
  }
  /** 到底了就说清楚：没结果 / 就这么多 / 放宽后也就这些 */
  function updateGridEnd() {
    const el = $('#gridEnd');
    if (!el) return;
    const n = state.posts.length;
    if (state.hasMore || !n) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    if (state.relaxAny) {
      el.textContent = `已经到底了 · 放宽后共 ${n} 张（满足任一标签）`;
    } else if (filterTags().length >= 2) {
      el.textContent = `已经到底了 · 同时满足这 ${filterTags().length} 个标签的只有 ${n} 张`;
    } else {
      el.textContent = `已经到底了 · 共 ${n} 张`;
    }
  }

  /* 首屏至少 5 行：填满当前屏幕所需行数就停，不再硬凑 60 张卡 */
  function gridCols() {
    const tpl = getComputedStyle($('#grid')).gridTemplateColumns;
    const n = tpl.split(/\s+/).filter(Boolean).length;
    return n || 1;
  }
  function cardCount() {
    return groupEntries(state.posts).length;
  }
  async function ensureRows(min = 5) {
    let guard = 0;
    let emptyStreak = 0;
    // 筛选很严时，前面几页可能被筛成空页，不能一遇到空页就停
    while (!state.loading && state.hasMore && guard < 12) {
      const cards = cardCount();
      if (Math.ceil(cards / gridCols()) >= min) break;
      guard += 1;
      const before = state.posts.length;
      await doSearch({ append: true });
      if (state.posts.length === before) {
        emptyStreak += 1;
        if (emptyStreak >= 4) break;
      } else {
        emptyStreak = 0;
      }
    }
  }

  /** 一页几乎没进新卡片时，自动再往后翻一页，避免筛选后"卡住不加载" */
  function scheduleFill() {
    if (state.view !== 'search' || !state.hasMore) return;
    if ((state.fillBudget || 0) >= 6) return;
    state.fillBudget = (state.fillBudget || 0) + 1;
    setTimeout(() => {
      if (!state.loading && state.hasMore && state.view === 'search') doSearch({ append: true });
    }, 220);
  }

  /* 滑到底自动续加载 */
  function setupInfiniteScroll() {
    const sentinel = $('#scrollSentinel');
    if (!sentinel || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (state.view !== 'search' || state.loading || !state.hasMore) return;
        doSearch({ append: true });
      },
      { rootMargin: '900px 0px' }
    );
    io.observe(sentinel);
  }

  /* 关网页就清图片缓存 + 通知唤醒器关服务：下次打开重新唤醒 */
  const PAGE_SID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  function wakerPing() {
    // 只在页面可见时心跳：切到后台就不再保活，让唤醒器把服务进程收掉
    if (document.visibilityState !== 'visible') return;
    try {
      fetch('/__waker/ping', { method: 'POST', body: PAGE_SID, keepalive: true }).catch(() => {});
    } catch {
      /* 没有唤醒器时忽略 */
    }
  }
  wakerPing();
  setInterval(wakerPing, 12000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wakerPing();
  });
  window.addEventListener('pagehide', () => {
    // 默认不清缓存（cacheAutoClear 默认 false），只有用户显式打开才清
    if (state.cacheAutoClear) {
      try {
        // keepalive 让请求在页面关闭后继续跑完（sendBeacon 遇到大目录清理容易被掐）
        fetch('/api/cache/clear', { method: 'POST', keepalive: true }).catch(() => {});
      } catch {
        /* 忽略 */
      }
      try {
        resultCache.clear();
      } catch {
        /* 忽略 */
      }
    }
    try {
      navigator.sendBeacon('/__waker/bye', PAGE_SID);
    } catch {
      /* 忽略 */
    }
  });

  // 启动就把「关闭网页自动清缓存」同步到内存，避免非设置页关闭时开关失效
  api('/api/settings')
    .then((d) => {
      state.cacheAutoClear = d?.config?.cacheAutoClear === true;
    })
    .catch(() => {});

  function applyDensity() {    document.body.classList.toggle('dense', state.density === 'dense');
    document.body.classList.toggle('comfort', state.density === 'comfort');
    const btn = $('#densityBtn');
    if (btn) btn.textContent = state.density === 'dense' ? '紧密' : '舒适';
    localStorage.setItem('bh_density', state.density);
  }

  let quickCache = null;
  let catCache = null;

  const fmtCount = (n) => {
    if (!n) return '';
    if (n >= 10000) {
      const r = Math.round((n / 10000) * 10) / 10;
      return (r >= 10 ? Math.round(r) : r.toFixed(1)) + '万';
    }
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  };

  /** 自定常用标签 · 上半区：标签词库的标签（只给 G/D 站用） */
  const CUSTOM_TAG_DESC = '从标签词库钉的 · 只能配 G/D 站 · 网站限制最多选 2 个';
  function customGroup() {
    return {
      id: 'custom',
      title: '自定常用标签 · 词库',
      desc: CUSTOM_TAG_DESC,
      color: 'teal',
      mode: 'multi',
      tags: state.customTags,
    };
  }

  /** 自定常用标签 · 下半区：P站 词库的标签（只给 P站 用） */
  function pixivGroup() {
    return {
      id: 'pixiv',
      title: '自定常用标签 · P站',
      desc: '从 P站 词库钉的 · 只能配 P站',
      color: 'violet',
      mode: 'multi',
      tags: (state.pixivTags || []).map((x) => ({ name: x.tag, cn: x.cn, label: x.tag })),
    };
  }

  /** 从服务端拉一次自定标签（名字 + 中文 + 数量） */
  async function loadCustomTags() {
    try {
      const d = await api('/api/custom-tags');
      state.customTags = d.items || [];
    } catch {
      state.customTags = state.customTags || [];
    }
  }

  /** 已收藏的 P站标签 */
  async function loadPixivTags() {
    try {
      const d = await api('/api/pixiv-tags');
      state.pixivTags = d.saved || [];
    } catch {
      state.pixivTags = state.pixivTags || [];
    }
  }

  /** 加/删自定标签，刷新这一栏 */
  /** 加/删自定标签（三语合一：en 词库标签，ja P站标签，cn 中文名）；entry 可以是字符串或 {en,ja,cn} */
  async function changeCustomTag(entry, action) {
    const payload =
      typeof entry === 'string' ? { en: entry, action } : { en: entry.en, action };
    try {
      const d = await api('/api/custom-tags', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      state.customTags = d.items || [];
    } catch (err) {
      toast(err.message || '操作失败');
      return;
    }
    // 被删掉的标签如果正在参与筛选，也一起清掉
    const sel = state.tagSel.custom || [];
    const alive = new Set(state.customTags.map((t) => t.en).filter(Boolean));
    const next = sel.filter((n) => alive.has(n));
    if (next.length) state.tagSel.custom = next;
    else delete state.tagSel.custom;

    const pixAlive = new Set(state.customTags.map((t) => t.ja).filter(Boolean));
    state.pixivSel = (state.pixivSel || []).filter((n) => pixAlive.has(n));

    renderHomeCats(true);
    syncCatSelection();
    renderFilterBar();
    if (sel.length !== next.length) queueSearch();
  }

  let catSig = '';

  async function renderHomeCats() {
    const box = $('#homeTagCats');
    if (!box) return;
    // 标签分类常驻：不再跟搜索词/加载状态挂钩，开页就渲染
    if (!catCache) {
      // 先用上次存下来的分类顶上，避免刷新/切回来时分类整块消失
      try {
        const saved = JSON.parse(localStorage.getItem('wx_catgroups') || 'null');
        if (saved?.groups?.length) catCache = saved;
      } catch { /* 忽略坏缓存 */ }
      try {
        const fresh = await api('/api/tag-categories', { retries: 2 });
        if (fresh?.groups?.length) {
          catCache = fresh;
          try { localStorage.setItem('wx_catgroups', JSON.stringify(fresh)); } catch { /* 容量满了就算了 */ }
        } else if (!catCache) {
          catCache = { groups: [] };
        }
      } catch {
        // 请求失败不要用空数据覆盖已有分类
        if (!catCache) catCache = { groups: [] };
      }
      await loadCustomTags();
      await loadPixivTags();
    }
    if (!catCache?.groups?.length && !state.customTags.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const sig = JSON.stringify({
      g: (catCache?.groups || []).map((g) => [g.id, g.title, (g.tags || []).length]),
      c: (state.customTags || []).map((t) => t.en),
      // 自定 P站 标签列表本身也要进签名，否则「删除」后签名没变、界面不重绘（看起来删不掉）
      pt: (state.pixivTags || []).map((t) => t.tag || t).filter(Boolean),
      p: (state.pixivSel || []).slice().sort(),
    });
    if (sig === catSig && box.childElementCount) {
      syncCatSelection();
      trimCatRows();
      return;
    }
    catSig = sig;
    const customFull = (state.tagSel.custom || []).length >= 2;
    box.innerHTML =
      `<div class="cats-head"><b>标签分类</b><span>点标签叠加筛选，再点一次取消；年代只能选一个</span></div>` +
      [customGroup(), pixivGroup(), ...(catCache?.groups || [])]
        .map(
          (g) => `<div class="cat-row" data-color="${esc(g.color || 'teal')}" data-group="${esc(g.id)}">
            <div class="cat-label"><b>${esc(g.title)}</b><span title="${esc(g.desc || '')}">${esc(g.desc || '')}</span></div>
            <div class="cat-tags">${
              g.id === 'custom'
                ? (state.customTags || [])
                    .map((t) => {
                      const on = (state.tagSel.custom || []).includes(t.en);
                      const locked = customFull && !on;
                      return `<button class="cat-tag custom${on ? ' selected' : ''}${locked ? ' locked' : ''}" data-en="${esc(t.en || '')}" data-cn="${esc(t.cn || '')}" title="${esc(locked ? '已选满 2 个，先取消一个再选' : [t.cn, t.en].filter(Boolean).join(' / '))}"${locked ? ' disabled' : ''}><b>${esc(t.label || t.cn || t.en)}</b>${t.count ? `<i>${fmtCount(t.count)}</i>` : ''}<span class="untag" title="从这里移除">×</span></button>`;
                    })
                    .join('')
                : ''
            }${
              g.id !== 'custom'
                ? g.tags && g.tags.length
                  ? displayTags(g)
                      .map(
                        (t) =>
                          `<button class="cat-tag${isSelected(g.id, t.name) ? ' selected' : ''}" data-group="${esc(g.id)}" data-mode="${esc(g.mode || 'multi')}" data-tag="${esc(t.name)}" title="${esc(t.name)}"><b>${esc(t.cn || t.name)}</b><i>${fmtCount(t.count)}</i>${g.id === 'pixiv' ? '<span class="untag" title="从这里移除">×</span>' : ''}</button>`
                      )
                      .join('')
                  : ''
                : !(state.customTags || []).length
                ? '<span class="cat-empty">还没有标签，点右边的「＋ 添加」从标签词库挑</span>'
                : ''
            }</div>
            ${g.id === 'custom' ? '<button class="cat-add" data-add="index" title="从标签词库添加"><b>＋</b>添加</button>' : ''}
            ${g.id === 'pixiv' ? '<button class="cat-add" data-add="pixiv" title="从 P站 词库添加"><b>＋</b>添加</button>' : ''}
          </div>`
        )
        .join('');
    // 事件委托：整块只挂一次监听，避免 innerHTML 重绘后按钮丢事件（表现就是「删不掉」）
    if (!box.__wxCatBound) {
      box.__wxCatBound = true;
      box.addEventListener('click', (e) => {
        const un = e.target.closest('.untag');
        if (un) {
          e.preventDefault();
          e.stopPropagation();
          const chip = un.closest('.cat-tag');
          if (!chip) return;
          if (chip.dataset.group === 'pixiv') removePixivTag(chip.dataset.tag);
          else changeCustomTag(chip.dataset.en || '', 'remove');
          return;
        }
        const b = e.target.closest('.cat-tag');
        if (!b) {
          const add = e.target.closest('.cat-add');
          if (add) openTagPicker(add.dataset.add === 'pixiv' ? 'pixiv' : 'index');
          return;
        }
        if (b.dataset.en) {
          const wantOn = !b.classList.contains('selected');
          const cur = new Set(state.tagSel.custom || []);
          if (wantOn && cur.size >= 2) {
            toast('G/D 站标签最多选 2 个，先取消一个再选');
            return;
          }
          if (wantOn) {
            cur.add(b.dataset.en);
            delete state.tagSel.pixiv;
            state.pixivSel = [];
          } else {
            cur.delete(b.dataset.en);
          }
          if (cur.size) state.tagSel.custom = [...cur];
          else delete state.tagSel.custom;
          syncCatSelection();
          renderFilterBar();
          queueSearch();
          return;
        }
        toggleTag(b.dataset.group, b.dataset.mode, b.dataset.tag);
      });
    }
    syncCustomTagLimit();
    requestAnimationFrame(() => trimCatRows(box));
    setTimeout(() => trimCatRows(box), 120);
    if (!window.__catResizeBound) {
      window.__catResizeBound = true;
      let t = 0;
      window.addEventListener('resize', () => {
        clearTimeout(t);
        t = setTimeout(() => trimCatRows(), 160);
      });
    }
  }

  /** 一行放不下就裁掉：先按使用量从多到少排（年代保持时间顺序） */
  function displayTags(g) {
    const list = Array.isArray(g.tags) ? [...g.tags] : [];
    if (g.id === 'era') return list;
    return list.sort((x, y) => (y.count || 0) - (x.count || 0));
  }

  /** 把超出容器宽度的标签藏起来，保证每组只占一行 */
  function trimCatRows(scope = document) {
    const rows = scope.querySelectorAll('#homeTagCats .cat-tags');
    rows.forEach((row) => {
      const chips = [...row.querySelectorAll('.cat-tag')];
      chips.forEach((c) => (c.hidden = false));
      const rowRight = row.getBoundingClientRect().right;
      const limit = rowRight - 2;
      chips.forEach((chip) => {
        const r = chip.getBoundingClientRect();
        if (r.right > limit) chip.hidden = true;
      });
    });
  }

  function isSelected(group, tag) {
    return (state.tagSel[group] || []).includes(tag);
  }

  function toggleTag(group, mode, tag) {
    // 词库标签与 P站 标签互斥：选了这边就清掉那边
    if (group === 'pixiv') {
      delete state.tagSel.custom;
      delete state.pixivSel;
    } else if (group === 'custom') {
      delete state.tagSel.pixiv;
    }
    const cur = state.tagSel[group] || [];
    if (cur.includes(tag)) {
      state.tagSel[group] = cur.filter((x) => x !== tag);
    } else if (mode === 'single') {
      state.tagSel[group] = [tag]; // 单选：替换掉同组旧的
    } else {
      state.tagSel[group] = [...cur, tag];
    }
    if (!state.tagSel[group].length) delete state.tagSel[group];
    syncCatSelection();
    updateSearchLimit();
    renderFilterBar();
    // 有筛选条件就按条件搜，全部取消就回到首页默认流
    // 快速连点多个标签时合并成一次搜索，避免中途取消把前一个标签丢掉
    queueSearchSoon();
  }

  const queueSearchSoon = debounce(() => queueSearch(), 160);

  // 只更新按钮的高亮状态，不重建 DOM（避免滚动位置跳动）
  function syncCatSelection() {
    $$('#homeTagCats .cat-tag').forEach((b) => {
      // 自定常用标签没有 data-group，单独判断（含英文名与日文名两条通道）
      if (b.dataset.en || b.dataset.ja) {
        const on =
          (b.dataset.en && (state.tagSel.custom || []).includes(b.dataset.en)) ||
          (b.dataset.ja && (state.pixivSel || []).includes(b.dataset.ja));
        b.classList.toggle('selected', Boolean(on));
        return;
      }
      b.classList.toggle('selected', isSelected(b.dataset.group, b.dataset.tag));
    });
    syncCustomTagLimit();
  }

  /** D/G 站标签最多选 2 个：选满后置灰并禁用其余标签，只保留已选项可取消 */
  function syncCustomTagLimit() {
    const full = (state.tagSel.custom || []).length >= 2;
    $$('#homeTagCats .cat-tag.custom').forEach((b) => {
      const on = b.classList.contains('selected');
      const locked = full && !on;
      b.classList.toggle('locked', locked);
      b.disabled = locked;
      b.title = locked ? '已选满 2 个，先取消一个再选' : [b.dataset.cn, b.dataset.en].filter(Boolean).join(' / ');
    });
    const row = $('#homeTagCats .cat-row[data-group="custom"]');
    if (row) {
      row.classList.toggle('full', full);
      const desc = row.querySelector('.cat-label > span');
      if (desc) {
        desc.textContent = full ? '网站限制最多选 2 个 · 已选满，先取消一个才能继续选' : CUSTOM_TAG_DESC;
        desc.title = desc.textContent;
      }
    }
  }

  /** 选中/输入超过 2 个标签时，把 D站 的限制说清楚 */
  function updateSearchLimit() {
    const el = document.getElementById('searchLimit');
    if (!el) return;
    const n = [...typedTags(), ...filterTags()].length;
    if (n > 2) {
      el.textContent = `ⓘ 已选 ${n} 个标签：D站只能用到最稀少的 2 个`;
      el.classList.add('warn');
      el.title =
        'D站（Danbooru）匿名账号一条查询最多 2 个标签，多出来的会被丢掉。' +
        '所以「标签分类」这种多标签筛选在 D站上不准，精确筛选建议靠 G站，或直接在搜索框输两个标签。';
    } else {
      el.textContent = 'ⓘ D站限 2 个标签';
      el.classList.remove('warn');
      el.title =
        'D站（Danbooru）匿名账号一条查询最多 2 个标签，多出来的会被丢掉；' +
        '这类站点对标签数量有硬限制，不适合用多标签分类来查。';
    }
  }

  function renderFilterBar() {
    const bar = $('#filterBar');
    if (!bar) return;
    const picked = [];
    for (const g of catCache?.groups || []) {
      for (const t of state.tagSel[g.id] || []) {
        const hit = (g.tags || []).find((x) => (x.name || x) === t);
        picked.push({ group: g.id, tag: t, label: hit?.cn || t });
      }
    }
    const authorChip = state.author
      ? `<button class="fb-tag fb-author" title="点一下退出作者模式">作者：${esc(state.author.name)}<i>×</i></button>`
      : '';
    if (!picked.length && !state.author) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML =
      '<span class="fb-label">筛选</span>' +
      authorChip +
      picked
        .map(
          (p) =>
            `<button class="fb-tag" data-group="${esc(p.group)}" data-tag="${esc(p.tag)}" title="点一下取消">${esc(p.label)}<i>×</i></button>`
        )
        .join('') +
      '<button class="fb-clear">清空</button>';
    $$('.fb-tag', bar).forEach((b) =>
      b.addEventListener('click', () => toggleTag(b.dataset.group, 'multi', b.dataset.tag))
    );
    bar.querySelector('.fb-author')?.addEventListener('click', () => {
      state.author = null;
      renderFilterBar();
      queueSearch();
    });
    bar.querySelector('.fb-clear')?.addEventListener('click', () => {
      state.tagSel = {};
      state.author = null;
      syncCatSelection();
      renderFilterBar();
      queueSearch();
    });
  }

  async function renderQuickTags(show) {
    const box = $('#quickTags');
    renderHomeCats(show);
    if (!show) {
      box.hidden = true;
      return;
    }
    if (!quickCache) {
      try {
        const hot = await api('/api/tags/hot?limit=10');
        quickCache = (hot.items || []).map((t) => ({ name: t.name, cn: t.cn, count: t.count }));
      } catch {
        quickCache = [];
      }
    }
    if (!quickCache.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML =
      '<span class="label">热门标签</span>' +
      quickCache.map((t) => `<button class="quick-tag" data-tag="${esc(t.name)}">${esc(t.cn || t.name)}</button>`).join('');
    $$('.quick-tag', box).forEach((b) => b.addEventListener('click', () => searchTag(b.dataset.tag)));
  }

  /** 作者名 / 作者 ID / 作者主页地址：G/D 站的 artist 字段常为空，作者在「画师」类标签里 */
  function authorNameOf(p) {
    const tag = (p.tags || []).find((x) => Number(x.cat) === 1)?.name || '';
    return p.artist?.name || tag || '';
  }
  function authorIdOf(p) {
    return p.artist?.id || '';
  }
  function authorHomeOf(p) {
    const name = authorNameOf(p);
    if (!name) return '';
    const id = authorIdOf(p);
    if (p.source === 'pixiv') {
      return id
        ? `https://www.pixiv.net/users/${id}`
        : `https://www.pixiv.net/search/users?word=${encodeURIComponent(name)}`;
    }
    if (p.source === 'danbooru') return `https://danbooru.donmai.us/posts?tags=${encodeURIComponent(name)}`;
    return `https://gelbooru.com/index.php?page=post&s=list&tags=${encodeURIComponent(name)}`;
  }

  function cardHTML(p) {
    const meta = SRC[p.source] || { label: p.source, cls: '' };
    const artistTag = (p.tags || []).find((x) => Number(x.cat) === 1)?.name || '';
    const artistName = authorNameOf(p) || artistTag;
    const artistId = authorIdOf(p);
    const artist = artistName ? esc(artistName) : '';
    const artistHome = authorHomeOf(p);
    const date = fmtDate(p.createdAt);
    const tagTitle = (p.tags || []).slice(0, 3).map((t) => t.cn || t.name).join(' · ');
    // 底部标签也按 作品 → 角色 → 特征 排（画师在 meta 行显示，不重复放这里）
    const tagRank = (t) => (t.cat === 3 ? 0 : t.cat === 4 ? 1 : t.cat === 1 ? 9 : 2);
    const orderedTags = (p.tags || []).filter((t) => t.cat !== 1).sort((x, y) => tagRank(x) - tagRank(y));
    const active = [...typedTags(), ...filterTags()];
    const hitNames = active.filter((t) => (p.tags || []).some((x) => String(x.name).toLowerCase() === String(t).toLowerCase()));
    const hitSet = new Set(hitNames.map((x) => String(x).toLowerCase()));
    const hitChips = (p.tags || [])
      .filter((t) => hitSet.has(String(t.name).toLowerCase()))
      .map((t) => `<span class="mini-tag hl">${esc(t.cn || t.name)}</span>`)
      .join('');
    const restChips = orderedTags
      .filter((t) => !hitSet.has(String(t.name).toLowerCase()))
      .slice(0, 3)
      .map((t) => `<span class="mini-tag">${esc(t.cn || t.name)}</span>`)
      .join('');
    const tags = hitChips + restChips;
    const tagsClass = hitChips ? 'card-tags hit' : 'card-tags';
    // 站方给的分类：作品名 → 角色 → 特征
    const tCopy = (p.tags || []).find((t) => t.cat === 3);
    const tChar = (p.tags || []).find((t) => t.cat === 4);
    const tFeat = (p.tags || []).filter((t) => t.cat !== 1 && t.cat !== 3 && t.cat !== 4).slice(0, 3);
    const clsLine = [tCopy, tChar, ...tFeat]
      .filter(Boolean)
      .map((t) => t.cn || t.name)
      .join(' · ');
    const ownTitle = String(p.title || '').trim();
    const baseSrc = p.thumb || p.preview;
    const img = baseSrc && !isVideoUrl(baseSrc) ? imgUrl(baseSrc, p.source) : '';
    const hdSrc = p.preview || p.full || '';
    const imgHd = hdSrc && hdSrc !== baseSrc && !hdBlocked(hdSrc) ? hdImgUrl(hdSrc, p.source) : '';
    const animated = isAnimatedPost(p);
    const coverKey = p.uid || `${p.source}:${p.id}`;
    const fb = (p.tags || []).slice(0, 2).map((t) => t.cn || t.name).join(' · ');
    return `
      <article class="card" data-uid="${esc(p.source + ':' + p.id)}" data-source="${esc(p.source)}" data-id="${esc(p.id)}">
        <div class="card-img" data-fb="${esc(fb)}">
          <span class="badge ${meta.cls}">${meta.label}</span>
          ${ratingTag(p.rating)}
          ${animated ? '<span class="anim-tag">动图</span>' : ''}
          <span class="ph">◻</span>
          ${artist ? `<button type="button" class="card-author-btn" data-author="${esc(artistName)}" data-author-id="${esc(artistId)}" title="只看这个作者的作品">同作者</button>` : ''}
          ${img ? `<img loading="lazy" decoding="async" data-cover-key="${esc(coverKey)}" src="${img}"${imgHd ? ` data-hd="${esc(imgHd)}"` : ''} alt="" onerror="wxImgFail(this)" />` : ''}
        </div>
        <div class="card-body">
          ${ownTitle ? `<div class="card-title" title="${esc(ownTitle)}">${esc(ownTitle)}</div>` : ''}
          ${clsLine ? `<div class="card-cls" title="${esc(clsLine)}">${esc(clsLine)}</div>` : ''}
          <div class="card-meta">${artist ? `<a class="author-link" href="${esc(artistHome)}" target="_blank" rel="noopener noreferrer" title="打开作者主页">${artist}</a><span class="dot"></span>` : ''}<span>${date || ''}</span></div>
          <div class="${tagsClass}">${tags}</div>
        </div>
      </article>`;
  }

  /* 把同一 P站系列（共用一个 series 页面）的多个作品收成一张合集卡 */
  function seriesOf(p) {
    return p.source === 'pixiv' ? state.series[p.id] || null : null;
  }

  // D站/G站里同一件原作的多个分页：它们共用同一个 source 链接（通常是 pixiv 作品页）
  const IMG_EXT_RE = /\.(jpg|jpeg|png|gif|webp|avif)(\?|$)/i;
  // 只认「作品/帖子页」形态的链接，避免把画师主页、图床直链也当成同一件图合并
  const WORK_URL_RE =
    /(pixiv\.net\/(?:en\/)?artworks\/\d+|pixiv\.net\/member_illust\.php|(?:x|twitter)\.com\/[^/]+\/status\/\d+|deviantart\.com\/.+\/art\/|artstation\.com\/artwork|weibo\.com\/\d+\/|bilibili\.com\/opus\/\d+|fanbox\.cc\/.+\/posts\/\d+|patreon\.com\/posts\/\d+|\/posts?\/[0-9a-z_-]{5,}|\/artwork\/[0-9a-z_-]{4,}|\/status\/\d+|\/illust\/\d+|\/p\/[0-9a-z_-]{6,})/i;
  function originOf(p) {
    if (p.source === 'pixiv') return '';
    const raw = String(p.extra?.source || '').trim();
    if (!/^https?:\/\//i.test(raw)) return '';
    if (IMG_EXT_RE.test(raw)) return '';
    if (!WORK_URL_RE.test(raw)) return '';
    return raw.replace(/[?#].*$/, '');
  }

  function groupEntries(posts) {
    const bySeries = new Map();
    for (const p of posts) {
      const info = seriesOf(p);
      if (!info?.seriesId) continue;
      if (!bySeries.has(info.seriesId)) bySeries.set(info.seriesId, { info, members: [] });
      bySeries.get(info.seriesId).members.push(p);
    }

    /* D站/G站：同一个原始帖子（source 链接相同）或同一组父子帖（parent_id 相同）
       都视为「共用一个网页」，用并查集合并成一组。 */
    const uf = new Map();
    const find = (x) => {
      let r = x;
      while (uf.get(r) && uf.get(r) !== r) r = uf.get(r);
      let c = x;
      while (uf.get(c) && uf.get(c) !== c) { const n = uf.get(c); uf.set(c, r); c = n; }
      return r;
    };
    const union = (a, b) => {
      if (!uf.has(a)) uf.set(a, a);
      if (!uf.has(b)) uf.set(b, b);
      const ra = find(a), rb = find(b);
      if (ra !== rb) uf.set(ra, rb);
    };
    for (const p of posts) if (!uf.has(p.uid)) uf.set(p.uid, p.uid);

    const byId = new Map(posts.map((p) => [p.id, p]));
    const byOrigin = new Map();
    for (const p of posts) {
      const o = originOf(p);
      if (o) {
        if (!byOrigin.has(o)) byOrigin.set(o, []);
        byOrigin.get(o).push(p);
        union(p.uid, byOrigin.get(o)[0].uid);
      }
      // 父子帖：子帖 parent_id 指向父帖 id
      if (p.parentId) {
        const parentPost = byId.get(p.parentId);
        if (parentPost) union(p.uid, parentPost.uid);
        else {
          const key = 'parent:' + p.parentId;
          if (!uf.has(key)) uf.set(key, key);
          union(p.uid, key);
        }
      }
    }

    const clusters = new Map();
    for (const p of posts) {
      const root = find(p.uid);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(p);
    }
    state.postGroups = new Map();
    for (const [root, members] of clusters) {
      if (members.length < 2) continue;
      const key = originOf(members[0]) || root;
      members.sort((a, b) => {
        const pa = a.parentId ? 1 : 0;
        const pb = b.parentId ? 1 : 0;
        if (pa !== pb) return pa - pb; // 父帖（整图）排最前
        return Number(a.id) - Number(b.id);
      });
      state.postGroups.set(key, members);
      state.postGroups.set(root, members);
    }

    const used = new Set();
    const seenMd5 = new Set();
    const out = [];
    const emitted = new Set();
    for (const p of posts) {
      // 完全同一张图（同站同 md5）只留一张
      if (p.md5) {
        const key = p.source + ':' + p.md5;
        if (seenMd5.has(key)) continue;
        seenMd5.add(key);
      }
      const root = find(p.uid);
      const members = clusters.get(root);
      if (members && members.length > 1) {
        if (emitted.has(root)) continue;
        emitted.add(root);
        out.push({ kind: 'posts', key: originOf(members[0]) || root, members });
        continue;
      }
      const info = seriesOf(p);
      const g = info?.seriesId ? bySeries.get(info.seriesId) : null;
      if (g && g.members.length > 1) {
        if (used.has(g.info.seriesId)) continue;
        used.add(g.info.seriesId);
        g.members.sort(
          (a, b) => (state.series[a.id]?.order ?? 1e9) - (state.series[b.id]?.order ?? 1e9)
        );
        out.push({ kind: 'collection', series: g.info, members: g.members });
      } else if ((p.extra?.pageCount || 1) > 1) {
        out.push({ kind: 'pages', post: p, count: p.extra.pageCount });
      } else {
        out.push({ kind: 'post', post: p });
      }
    }
    return out;
  }

  function collectionCardHTML(entry) {
    const isSeries = entry.kind === 'collection';
    const isPosts = entry.kind === 'posts';
    const series = isSeries ? entry.series : null;
    const post = isSeries ? entry.members[0] : isPosts ? entry.members[0] : entry.post;
    const count = isSeries ? series.total || entry.members.length : isPosts ? entry.members.length : entry.count;
    const cover = isSeries ? series.cover || post.thumb || post.preview : post.thumb || post.preview;
    const coverHdSrc = post.preview || post.full || '';
    const coverHd = coverHdSrc && coverHdSrc !== cover && !hdBlocked(coverHdSrc) ? hdImgUrl(coverHdSrc, post.source) : '';
    const cAnim = isAnimatedPost(post);
    const cKey = post.uid || `${post.source}:${post.id}`;
    const title = isSeries ? series.title || '未命名合集' : post.title || `#${post.id}`;
    const cCopy = (post.tags || []).find((t) => t.cat === 3);
    const cChar = (post.tags || []).find((t) => t.cat === 4);
    const cFeat = (post.tags || []).filter((t) => t.cat !== 1 && t.cat !== 3 && t.cat !== 4).slice(0, 3);
    const cLine = [cCopy, cChar, ...cFeat]
      .filter(Boolean)
      .map((t) => t.cn || t.name)
      .join(' · ');
    const cTitle = String(post.title || (isSeries ? series.title : '') || '').trim();
    // 没有标题的合集（D/G 同源组等）用分类行当标题，保证标题前始终能显示「合集」标记
    const titleText = cTitle || cLine || `合集 ${count} 张`;
    const clsText = cTitle ? cLine : '';
    // 命中当前筛选的标签，绿色高亮展示
    const cActive = [...typedTags(), ...filterTags()].map((x) => String(x).toLowerCase());
    const cHitChips = (post.tags || [])
      .filter((t) => cActive.includes(String(t.name).toLowerCase()))
      .map((t) => `<span class="mini-tag hl">${esc(t.cn || t.name)}</span>`)
      .join('');
    const author = isSeries ? series.author : post.artist?.name || '';
    const attr = isSeries
      ? `data-series="${esc(series.seriesId)}"`
      : isPosts
        ? `data-posts="${esc(entry.key)}"`
        : `data-pages="${esc(post.uid)}"`;
    return `
      <article class="card collection" ${attr} title="${esc(title)}">
        <div class="card-img">
          <span class="collection-count">共 ${count} 张</span>
          <span class="badge ${SRC[post.source]?.cls || ''}">${SRC[post.source]?.label || post.source}</span>
          ${ratingTag(post.rating)}
          ${cAnim ? '<span class="anim-tag">动图</span>' : ''}
          <span class="ph">◻</span>
          ${cover ? `<img loading="lazy" decoding="async" data-cover-key="${esc(cKey)}" src="${imgUrl(cover, post.source)}"${coverHd ? ` data-hd="${esc(coverHd)}"` : ''} alt="" />` : ''}
        </div>
        <div class="card-body">
          ${titleText ? `<div class="card-title" title="${esc(titleText)}">${esc(titleText)}</div>` : ''}
          ${clsText ? `<div class="card-cls" title="${esc(clsText)}">${esc(clsText)}</div>` : ''}
          ${cHitChips ? `<div class="card-tags hit">${cHitChips}</div>` : ''}
          <div class="card-meta"><span>合集 ${count} 张</span>${author ? `<span class="dot"></span><span>${esc(author)}</span>` : ''}</div>
        </div>
      </article>`;
  }

  // 等视口附近还没加载完的缩略图落定（最多 timeout），避免重建网格时把它们打断
  function waitVisibleCoversReady(timeout = 1200) {
    const imgs = $$('#grid .card-img img').filter((img) => {
      if (img.complete) return false;
      const r = img.getBoundingClientRect();
      return r.top < innerHeight + 100 && r.bottom > -100;
    });
    if (!imgs.length) return Promise.resolve();
    return new Promise((resolve) => {
      let left = imgs.length;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const one = () => {
        left -= 1;
        if (left <= 0) finish();
      };
      imgs.forEach((img) => {
        img.addEventListener('load', one, { once: true });
        img.addEventListener('error', one, { once: true });
      });
      setTimeout(finish, timeout);
    });
  }

  async function ensureSeriesInfo() {
    const want = state.posts.filter((p) => p.source === 'pixiv' && !state.seriesTried.has(p.id)).map((p) => p.id);
    if (!want.length) return;
    want.forEach((id) => state.seriesTried.add(id));
    let changed = false;
    for (let i = 0; i < want.length; i += 30) {
      const chunk = want.slice(i, i + 30);
      try {
        const data = await api('/api/series?ids=' + chunk.join(','));
        for (const [id, info] of Object.entries(data.items || {})) {
          state.series[id] = info;
          changed = true;
        }
      } catch {
        break;
      }
    }
    if (changed && state.view === 'search') {
      await waitVisibleCoversReady(1200);
      renderCards($('#grid'), state.posts);
    }
  }

  function openCollection(seriesId) {
    const members = state.posts.filter((p) => p.source === 'pixiv' && state.series[p.id]?.seriesId === seriesId);
    if (!members.length) return;
    members.sort((a, b) => (state.series[a.id]?.order ?? 1e9) - (state.series[b.id]?.order ?? 1e9));
    const info = state.series[members[0].id] || {};
    const total = info.total ?? members.length;
    openDetail(members[0].source, members[0].id, {
      list: members,
      startIdx: 0,
      collection: {
        title: info.title || '合集',
        sub: `共 ${total} 张 · ${info.author || ''} · 本页已加载 ${members.length} 张`,
        link: info.url || '',
        linkText: '打开系列页',
      },
    });
  }

  function openPosts(key) {
    const members = state.postGroups?.get(key) || [];
    if (!members.length) return;
    const first = members[0];
    const title =
      first.title || (first.tags || []).slice(0, 2).map((t) => t.cn || t.name).join(' · ') || `合集 ${members.length} 张`;
    openDetail(first.source, first.id, {
      list: members,
      startIdx: 0,
      collection: {
        title,
        sub: `共 ${members.length} 张 · ${first.artist?.name || ''}`,
        link: key || '',
        linkText: '打开原始页',
      },
    });
  }

  async function openPages(uid) {
    const p = state.posts.find((x) => x.uid === uid);
    if (!p) return;
    $('#colTitle').textContent = p.title || `#${p.id}`;
    $('#colSub').textContent = `共 ${p.extra?.pageCount || 1} 张 · ${p.artist?.name || ''}`;
    const link = $('#colLink');
    link.href = p.pageUrl || '#';
    link.textContent = '打开作品页';
    link.style.display = '';
    $('#colGrid').innerHTML = '<div class="loading-line"><span class="spinner"></span>正在取这一组的全部图片…</div>';
    $('#colMask').hidden = false;
    try {
      const d = await api(`/api/detail?source=${encodeURIComponent(p.source)}&id=${encodeURIComponent(p.id)}`);
      const pages = (d.post.pages?.length ? d.post.pages : [d.post.preview || d.post.full]).filter(Boolean);
      $('#colSub').textContent = `共 ${pages.length} 张 · ${p.artist?.name || ''}`;
      $('#colGrid').innerHTML = pages
        .map(
          (u, i) => `<div class="col-item" data-i="${i}">
            <span class="order">${i + 1}</span>
            <img src="${imgUrl(u, p.source)}" loading="lazy" alt="" />
          </div>`
        )
        .join('');
      $$('#colGrid .col-item').forEach((el, idx) =>
        el.addEventListener('click', () => {
          $('#colMask').hidden = true;
          // 点第几张就从第几张开始，翻页箭头继续在整组里走
          openDetail(p.source, p.id, { startPage: idx });
        })
      );
    } catch (err) {
      $('#colGrid').innerHTML = `<p class="side-empty">加载失败：${esc(err.message)}</p>`;
    }
  }

  /** 判断一张图是不是 AI 作品：P站看官方标记，G/D 站看标签 */
  function isAiPost(p) {
    if (!p) return false;
    if (p.ai || p.extra?.isAI || p.extra?.ai) return true;
    return (p.tags || []).some((t) => /^(ai|ai[-_ ]?(generated|assisted|art|illustration)|generated[-_ ]?by[-_ ]?ai|生成ai|aiイラスト)$/i.test(String(t.name || t.en || '')));
  }
  /** 三联开关：hide=不显示 AI / all=默认 / only=只看 AI */
  function aiPass(p) {
    if (state.aiFilter === 'only') return isAiPost(p);
    if (state.aiFilter === 'hide') return !isAiPost(p);
    return true;
  }

  /** 开了 AI 过滤但当前卡片不够 100 张：自动往后翻页补，直到够数或翻到底 */
  async function fillAi(min = 100) {
    if (state.aiFilter === 'all') return;
    let guard = 0;
    while (guard < 10 && state.hasMore && !state.loading) {
      if (state.posts.filter(aiPass).length >= min) break;
      guard += 1;
      const nextPage = state.page + 1;
      let data;
      try {
        data = await api('/api/search?' + searchParams(nextPage), {
          retries: 1,
          signal: AbortSignal.timeout(120000),
        });
      } catch {
        break;
      }
      const seen = new Set(state.posts.map((p) => p.uid));
      const fresh = (data.posts || []).filter((p) => !seen.has(p.uid));
      state.page = nextPage;
      state.hasMore = Boolean(data.hasMore);
      if (fresh.length) {
        state.posts = sortPostsAll(state.posts.concat(fresh));
        renderCards($('#grid'), state.posts);
        $('#loadMoreBtn').hidden = !state.hasMore;
        updateGridEnd();
      }
        if (!data.hasMore) break;
    }
    // 一张都没匹配上：在空状态区说清楚（不用 AI 提示去顶状态栏）
    if (state.posts.filter(aiPass).length === 0 && !state.hasMore) {
      const em = $('#empty');
      if (em) {
        em.hidden = false;
        em.innerHTML =
          state.aiFilter === 'only'
            ? '<b>当前条件下没有 AI 作品</b><span>换个关键词 / 标签，或点「默认」看全部作品</span>'
            : '<b>当前条件下没有可显示的作品</b><span>作品全被判成 AI 了，点「默认」或「只看 AI」看看</span>';
      }
    }
  }

  /** 按当前排序排整份列表：最新看发布时间，最热/历史点赞量按服务端排好的顺序保留 */
  function cmpPosts(a, b) {
    // 最热 / 历史点赞量：顺序由服务端按各站自己的算法排好（P站收藏、G站 score、D站 score），前端不再重排
    if (state.sort === 'popular' || state.sort === 'likes') return 0;
    // 最新：先按「第几页」从上到下，页内严格按发布时间倒序。
    // 这样新加载的一页一定出现在下面（不会把已经看过的内容顶下去），页内三站自然交错。
    const pa = a._pg || 1;
    const pb = b._pg || 1;
    if (pa !== pb) return pa - pb;
    return tsOf(b) - tsOf(a);
  }
  function tsOf(p) {
    if (typeof p.ts === 'number') return p.ts;
    const t = Date.parse(p.createdAt || '');
    return Number.isFinite(t) ? t : 0;
  }
  function sortPostsAll(posts) {
    return posts.slice().sort(cmpPosts);
  }

  function renderCards(container, posts, opts = {}) {
    // 关掉的站一律不显示（不管数据从缓存还是合并里来）
    if (posts && posts.length) posts = posts.filter((x) => !x || state.sources.has(x.source));
    posts = (posts || []).filter(aiPass);
    const group = opts.group !== false;
    const entries = group ? groupEntries(posts) : posts.map((post) => ({ kind: 'post', post }));
    // 重绘前记住已经加载好的封面，系列信息回来重建网格时不要把封面清空重载
    const prevLoaded = new Map();
    $$('img[data-cover-key]', container).forEach((img) => {
      if (img.classList.contains('loaded') && img.naturalWidth) prevLoaded.set(img.dataset.coverKey, img.src);
    });
    container.innerHTML = entries
      .map((e) => (e.kind === 'post' ? cardHTML(e.post) : collectionCardHTML(e)))
      .join('');
    $$('img', container).forEach((img, i) => {
      // 首屏缩略图优先拿，别等后面的图
      if (i < 8 && 'fetchPriority' in img) img.fetchPriority = 'high';
      if (img.dataset.coverKey && prevLoaded.has(img.dataset.coverKey)) {
        const saved = prevLoaded.get(img.dataset.coverKey);
        if (saved) {
          img.src = saved;
          if (/[?&]max=/.test(saved)) delete img.dataset.hd;
        }
      }
      const done = () => {
        img.classList.add('loaded');
        const ph = img.parentElement.querySelector('.ph');
        if (ph) ph.remove();
      };
      if (img.complete && img.naturalWidth) done();
      else img.addEventListener('load', done);
      img.addEventListener('error', () => {
        const box = img.parentElement;
        img.remove();
        const ph = box?.querySelector('.ph');
        if (ph) {
          const fb = box.dataset.fb || 'D站图片';
          ph.outerHTML = `<div class="ph-text"><b>${esc(fb)}</b><span>CF 拦截 · 点开原站</span></div>`;
        }
      });
    });
    setupHdCovers(container);
  }

  // 封面分两阶段：先让本页缩略图全部加载完，再启动高清队列（靠近视口才拉高清）
  const hdQueue = [];
  let hdActive = 0;
  const HD_CONCURRENCY = 3; // 高清图最多同时拉 3 张，避免把搜索请求/缩略图挤慢
  function pumpHdQueue() {
    while (hdActive < HD_CONCURRENCY && hdQueue.length) {
      const img = hdQueue.shift();
      if (!img || !img.isConnected || img.dataset.hdStarted || !img.dataset.hd) continue;
      img.dataset.hdStarted = '1';
      hdActive += 1;
      const pre = new Image();
      pre.decoding = 'async';
      if ('fetchPriority' in pre) pre.fetchPriority = 'low';
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        hdActive = Math.max(0, hdActive - 1);
        pumpHdQueue();
      };
      pre.onload = async () => {
        if (img.isConnected && !img.dataset.failed) {
          // 源站给的高清图和缩略图一样大或更小时不替换
          const sameOrSmaller = pre.naturalWidth && img.naturalWidth && pre.naturalWidth <= img.naturalWidth && pre.naturalHeight <= img.naturalHeight;
          if (!sameOrSmaller) {
            try {
              if (pre.decode) await pre.decode();
            } catch {
              /* 解码失败也用已下载好的图，总比空白强 */
            }
            if (img.isConnected && !img.dataset.failed) {
              // 高清图已加载并解码完成，直接替换低清封面（不叠第二层）
              img.src = pre.src;
              img.classList.add('loaded');
            }
          }
        }
        finish();
      };
      pre.onerror = finish; // 太大被服务端拒绝 / 源图失效：保留缩略图
      pre.src = img.dataset.hd;
    }
  }
  function upgradeCoverToHd(img) {
    if (!img || img.dataset.hdStarted || img.dataset.hdQueued || !img.dataset.hd) return;
    const conn = navigator.connection;
    if (conn && (conn.saveData || /^(slow-2g|2g)$/.test(conn.effectiveType || ''))) return;
    img.dataset.hdQueued = '1';
    hdQueue.push(img);
    pumpHdQueue();
  }
  function whenBaseLoaded(img, cb) {
    if (!img) return;
    if (img.complete) return cb();
    let fired = false;
    const go = () => {
      if (fired) return;
      fired = true;
      cb();
    };
    img.addEventListener('load', go, { once: true });
    img.addEventListener('error', go, { once: true });
  }
  function setupHdCovers(container) {
    const imgs = $$('img[data-hd]', container);
    if (!imgs.length) return;
    if (!('IntersectionObserver' in window)) {
      imgs.forEach((img) => whenBaseLoaded(img, () => upgradeCoverToHd(img)));
      return;
    }
    const batch = { ready: false, released: false, pending: new Set(), waiting: [], timer: null };
    const release = () => {
      if (batch.released) return;
      batch.released = true;
      batch.ready = true;
      clearTimeout(batch.timer);
      for (const img of batch.waiting) whenBaseLoaded(img, () => upgradeCoverToHd(img));
      batch.waiting = [];
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const img = en.target;
          io.unobserve(img);
          if (batch.ready) {
            whenBaseLoaded(img, () => upgradeCoverToHd(img));
            continue;
          }
          batch.waiting.push(img);
          batch.pending.add(img);
          whenBaseLoaded(img, () => {
            batch.pending.delete(img);
            if (!batch.pending.size) release();
          });
        }
      },
      { rootMargin: '220px 0px' }
    );
    // 某张缩略图太慢也不无限等：2.5 秒后放行，但每张仍要等自己的缩略图完成才换高清
    batch.timer = setTimeout(release, 2500);
    imgs.forEach((img) => io.observe(img));
  }

  function pushRecent(q) {
    const t = q.trim();
    if (!t) return;
    state.recent = [t, ...state.recent.filter((x) => x !== t)].slice(0, 12);
    localStorage.setItem('bh_recent', JSON.stringify(state.recent));
    renderRecent();
  }

  function removeRecent(tag) {
    state.recent = state.recent.filter((x) => x !== tag);
    localStorage.setItem('bh_recent', JSON.stringify(state.recent));
    renderRecent();
  }

  function renderRecent() {
    const box = $('#recentTags');
    if (!state.recent.length) {
      box.innerHTML = '<span class="side-empty">搜索过的标签会出现在这里</span>';
      return;
    }
    box.innerHTML = state.recent
      .map(
        (t) => `<span class="recent-item"><button class="recent-tag" data-tag="${esc(t)}">${esc(t)}</button><button class="recent-del" data-del="${esc(t)}" title="从最近标签移除">🗑</button></span>`
      )
      .join('');
    $$('.recent-tag', box).forEach((b) =>
      b.addEventListener('click', () => {
        searchTag(b.dataset.tag);
      })
    );
    $$('.recent-del', box).forEach((b) =>
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        removeRecent(b.dataset.del);
      })
    );
  }

  function searchTag(tag) {
    state.q = tag;
    state.author = null;
    $('#searchInput').value = tag;
    $('#clearBtn').hidden = false;
    switchView('search');
    doSearch();
  }

  /**
   * 作者模式：点卡片上的作者名，或搜索框里输入 @名字
   * name = 作者名；id = 源站作者 ID（P站 用 userId 最准）
   */
  function openAuthor(name, id) {
    const n = String(name || '').trim();
    if (!n) return;
    state.authorPrevQ = state.q || '';
    state.author = { name: n, id: String(id || '') };
    state.q = '';
    state.page = 0;
    state.relaxAny = false;
    $('#searchInput').value = '@' + n;
    $('#clearBtn').hidden = false;
    switchView('search');
    renderFilterBar();
    toast(`只看作者：${n}`, 2500);
    doSearch();
  }

  /* ------------------------------------------------------------ 图片详情 */

  function groupTags(tags) {
    const groups = new Map();
    for (const t of tags || []) {
      const cat = CAT[t.cat] ? t.cat : 0;
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(t);
    }
    return groups;
  }

  function detailMetaHTML(p) {
    const chips = [];
    chips.push(`<span class="meta-chip">${esc(SRC[p.source]?.label || p.source)}</span>`);
    if (authorNameOf(p)) {
      const name = authorNameOf(p);
      chips.push(
        `<button type="button" class="meta-chip meta-author" data-author="${esc(name)}" data-author-id="${esc(authorIdOf(p))}" title="点一下只看这个作者的作品">${esc(name)}</button>`
      );
    }
    if (p.createdAt) chips.push(`<span class="meta-chip">${esc(fmtDate(p.createdAt))}</span>`);
    if (p.width && p.height) chips.push(`<span class="meta-chip">${p.width}×${p.height}</span>`);
    if (p.pageCount || p.extra?.pageCount) chips.push(`<span class="meta-chip">${p.extra?.pageCount || p.pageCount} 页</span>`);
    if (p.favorites != null) chips.push(`<span class="meta-chip">♥ ${Number(p.favorites).toLocaleString()}</span>`);
    if (p.score != null) chips.push(`<span class="meta-chip">分数 ${p.score}</span>`);
    const r = ratingLevel(p.rating);
    chips.push(`<span class="meta-chip ${r === 'e' ? 'warn' : ''}">${esc(RATING_TEXT[r] || r)}</span>`);
    if (isAnimatedPost(p)) chips.push('<span class="meta-chip">动图</span>');
    if (p.extra?.isAI || p.extra?.ai) chips.push(`<span class="meta-chip warn">AI 生成</span>`);
    return chips.join('');
  }

  function pageThumbUrl(u) {
    try {
      const url = new URL(u, location.origin);
      if (/(^|\.)pximg\.net$/i.test(url.hostname)) {
        if (url.pathname.includes('/img-master/')) return `${url.origin}/c/360x360_70${url.pathname}`;
        if (url.pathname.includes('/img-original/')) {
          const master = url.pathname.replace('/img-original/', '/img-master/').replace(/\.(png|jpe?g|webp|gif|avif)$/i, '_master1200.jpg');
          return `${url.origin}/c/360x360_70${master}`;
        }
      }
    } catch {
      /* ignore */
    }
    return u;
  }

  // 统一设置详情大图：加载完成前用遮罩盖住旧图，避免切换到未加载完的合集图时还显示上一张
  function setViewerImage(src) {
    const img = $('#viewerImg');
    const overlay = $('#viewerLoading');
    if (!img) return;
    if (!src) {
      img.removeAttribute('src');
      img.style.visibility = 'hidden';
      if (overlay) overlay.hidden = false;
      return;
    }
    if (img.getAttribute('src') === src) {
      if (img.complete && img.naturalWidth) {
        img.style.visibility = '';
        if (overlay) overlay.hidden = true;
      } else if (overlay) {
        overlay.hidden = false;
      }
      return;
    }
    if (overlay) overlay.hidden = false;
    img.onload = () => {
      img.style.visibility = '';
      if (overlay) overlay.hidden = true;
    };
    img.onerror = () => {
      if (overlay) overlay.hidden = true;
      img.style.visibility = 'hidden';
      toast('这张图被 Cloudflare 拦截，可点「打开原站」查看');
    };
    img.src = src;
  }

  // 合集详情：先让当前图出来，再在后台低优先级预加载同组其他图，切换时直接命中缓存
  const VIEWER_PRELOAD_CONCURRENCY = 2;
  const viewerPreloadSeen = new Set();
  const viewerPreloadQueue = [];
  let viewerPreloadActive = 0;
  let viewerPreloadSeq = 0;
  function pumpViewerPreload() {
    while (viewerPreloadActive < VIEWER_PRELOAD_CONCURRENCY && viewerPreloadQueue.length) {
      const url = viewerPreloadQueue.shift();
      viewerPreloadActive += 1;
      const pre = new Image();
      pre.decoding = 'async';
      if ('fetchPriority' in pre) pre.fetchPriority = 'low';
      const finish = () => {
        viewerPreloadActive = Math.max(0, viewerPreloadActive - 1);
        pumpViewerPreload();
      };
      pre.onload = finish;
      pre.onerror = finish;
      pre.src = url;
    }
  }
  function enqueueViewerPreload(u, src) {
    const url = imgUrl(u, src);
    if (!url || viewerPreloadSeen.has(url)) return;
    viewerPreloadSeen.add(url);
    viewerPreloadQueue.push(url);
    pumpViewerPreload();
  }
  function preloadViewerNeighbors(p) {
    const seq = ++viewerPreloadSeq;
    const list = state.viewerList || [];
    const pages = (state.pages || []).filter(Boolean);
    const targets = [];
    if (list.length > 1) {
      for (const item of list) {
        const u = item.full || item.preview || item.thumb;
        if (u) targets.push([u, item.source]);
      }
    } else if (pages.length > 1) {
      for (const u of pages) if (u) targets.push([u, p.source]);
    }
    if (!targets.length) return;
    const viewer = $('#viewerImg');
    const absUrl = (u) => {
      try {
        return new URL(u, location.origin).href;
      } catch {
        return String(u || '');
      }
    };
    const currentUrl = viewer?.src ? absUrl(viewer.src) : '';
    const start = () => {
      if (seq !== viewerPreloadSeq) return;
      for (const [u, src] of targets) {
        const url = imgUrl(u, src);
        if (!url || absUrl(url) === currentUrl || viewerPreloadSeen.has(url)) continue;
        enqueueViewerPreload(u, src);
      }
    };
    if (viewer && !viewer.complete) {
      let fired = false;
      const go = () => {
        if (fired) return;
        fired = true;
        start();
      };
      viewer.addEventListener('load', go, { once: true });
      viewer.addEventListener('error', go, { once: true });
      setTimeout(go, 2000);
    } else {
      setTimeout(start, 80);
    }
  }

  function renderDetailCollection(p) {
    const box = $('#detailCollection');
    if (!box) return;
    const body = box.parentElement;
    const modal = box.closest('.modal');
    const setVisible = (v) => {
      box.hidden = !v;
      body?.classList.toggle('with-collection', v);
      modal?.classList.toggle('with-collection', v);
    };
    const list = state.viewerList || [];
    const pages = (state.pages || []).filter(Boolean);
    if (list.length < 2 && pages.length < 2) {
      setVisible(false);
      return;
    }
    if (list.length < 2) {
      // 单作品多页（共 N 张）：也把每一页列在右侧，点击直接切页
      $('#dcTitle').textContent = p.title || `#${p.id}`;
      $('#dcSub').textContent = `共 ${pages.length} 张 · 点击切换`;
      const link = $('#dcLink');
      if (p.pageUrl) {
        link.href = p.pageUrl;
        link.textContent = '打开作品页';
        link.hidden = false;
      } else {
        link.hidden = true;
      }
      $('#dcList').innerHTML = pages
        .map(
          (u, i) => `<button type="button" class="dc-item${i === state.pageIdx ? ' current' : ''}" data-page="${i}" title="第 ${i + 1} 张">
            <span class="dc-num">${i + 1}</span>
            <img src="${imgUrl(pageThumbUrl(u), p.source)}" alt="" loading="lazy" decoding="async" />
            <span class="dc-title">第 ${i + 1} 张</span>
          </button>`
        )
        .join('');
      $$('#dcList .dc-item').forEach((el) =>
        el.addEventListener('click', () => {
          const idx = Number(el.dataset.page);
          if (!Number.isFinite(idx) || idx < 0 || idx >= pages.length) return;
          state.pageIdx = idx;
          setViewerImage(imgUrl(pages[idx], p.source));
          setViewerCount();
          renderDetailCollection(state.current);
        })
      );
      setVisible(true);
      const cur = $('#dcList .dc-item.current');
      if (cur) cur.scrollIntoView({ block: 'nearest' });
      return;
    }
    const info = state.collectionInfo || {};
    $('#dcTitle').textContent = info.title || '合集';
    $('#dcSub').textContent = info.sub || `共 ${list.length} 张`;
    const link = $('#dcLink');
    if (info.link) {
      link.href = info.link;
      link.textContent = info.linkText || '打开原始页';
      link.hidden = false;
    } else {
      link.hidden = true;
    }
    $('#dcList').innerHTML = list
      .map((p, i) => {
        const thumb = p.thumb || p.preview || p.full || '';
        return `<button type="button" class="dc-item${i === state.viewerIdx ? ' current' : ''}" data-idx="${i}" title="${esc(p.title || '#' + p.id)}">
          <span class="dc-num">${i + 1}</span>
          ${thumb ? `<img src="${imgUrl(thumb, p.source)}" alt="" loading="lazy" decoding="async" />` : '<span class="dc-thumb-ph"></span>'}
          <span class="dc-title">${esc(p.title || '#' + p.id)}</span>
        </button>`;
      })
      .join('');
    $$('#dcList .dc-item').forEach((el) =>
      el.addEventListener('click', () => {
        const idx = Number(el.dataset.idx);
        const item = state.viewerList[idx];
        if (!item) return;
        openDetail(item.source, item.id, { list: state.viewerList, startIdx: idx, collection: state.collectionInfo });
      })
    );
    setVisible(true);
    const cur = $('#dcList .dc-item.current');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  }

  function renderDetail(p) {
    state.current = p;
    $('#detailTitle').textContent = p.title || `#${p.id}`;
    const sub = [SRC[p.source]?.label || p.source];
    if (p.artist?.name) sub.push(p.artist.name);
    $('#detailSub').textContent = sub.join(' · ');

    const fallbackImg = (state.viewerList || []).length > 1 ? p.full || p.preview || p.thumb : p.preview || p.full || p.thumb;
    const pages = (p.pages && p.pages.length ? p.pages : [fallbackImg]).filter(Boolean);
    state.pages = pages;
    const titlePill = $('#detailColPill');
    if (titlePill) titlePill.hidden = !((state.viewerList || []).length > 1 || pages.length > 1);
    state.pageIdx = Math.min(state.pageIdx, pages.length - 1);
    if (state.pageIdx < 0) state.pageIdx = 0;
    setViewerImage(imgUrl(pages[state.pageIdx], p.source));
    setViewerCount();
    const canNavigate = pages.length > 1 || (state.viewerList || []).length > 1;
    $('#prevImg').style.visibility = canNavigate ? 'visible' : 'hidden';
    $('#nextImg').style.visibility = canNavigate ? 'visible' : 'hidden';
    document.body.classList.toggle('can-step', canNavigate);

    const aiPost = postIsAI(p);
    const spellBtn = $('#spellBtn');
    if (spellBtn) {
      spellBtn.hidden = !aiPost;
      spellBtn.dataset.uid = p.uid || '';
    }
    $('#origLink').href = p.pageUrl || '#';
    $('#openSource').href = p.pageUrl || '#';
    // 作者主页按钮（放在「打开原站」和「法术解析」之间）
    const authorHomeEl = $('#authorHome');
    if (authorHomeEl) {
      const home = authorHomeOf(p);
      authorHomeEl.hidden = !home;
      authorHomeEl.href = home || '#';
      authorHomeEl.title = home ? `作者主页：${authorNameOf(p)}` : '';
    }
    $('#detailMeta').innerHTML = detailMetaHTML(p);

    const groups = groupTags(p.tags);
    const order = CAT_ORDER.filter((c) => groups.has(c));
    $('#tagGroups').innerHTML = order
      .map((cat) => {
        const list = groups.get(cat);
        return `<div class="tag-group">
          <h4>${tagLabel(cat)} · ${list.length}</h4>
          <div class="list">${list.map((t) => tagChip(t)).join('')}</div>
        </div>`;
      })
      .join('') || '<p class="side-empty">没有标签</p>';

    const fav = state.favorites.some((f) => f.uid === `${p.source}:${p.id}`);
    $('#favBtn').classList.toggle('on', fav);
    $('#favBtn').textContent = fav ? '★' : '☆';

    renderDetailCollection(p);
    preloadViewerNeighbors(p);

    $$('#tagGroups .tag').forEach((el) =>
      el.addEventListener('click', () => {
        closeModal();
        searchTag(el.dataset.tag);
      })
    );
  }

  async function openDetail(source, id, opts = {}) {
    const cached = state.posts.find((p) => p.source === source && p.id === String(id));
    // 从「合辑 / 同组」列表点进来时，把整组带进查看器，左右箭头可以在组内切换
    if (opts.list && opts.list.length) {
      state.viewerList = opts.list;
      state.viewerIdx = Math.max(
        0,
        typeof opts.startIdx === 'number'
          ? opts.startIdx
          : opts.list.findIndex((x) => x.source === source && String(x.id) === String(id))
      );
      if (opts.collection) state.collectionInfo = opts.collection;
    } else {
      state.viewerList = [];
      state.viewerIdx = 0;
      state.collectionInfo = null;
    }
    state.pageIdx = typeof opts.startPage === 'number' ? opts.startPage : 0;
    $('#modalMask').hidden = false;
    if (cached) renderDetail(cached);
    else {
      $('#detailTitle').textContent = '加载中…';
      $('#detailSub').textContent = '';
      $('#detailMeta').innerHTML = '';
      $('#tagGroups').innerHTML = '';
      setViewerImage('');
    }
    try {
      const data = await api(`/api/detail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`);
      const merged = { ...(cached || {}), ...data.post, tags: data.post.tags?.length ? data.post.tags : cached?.tags || [] };
      renderDetail(merged);
    } catch (err) {
      toast('详情加载失败：' + err.message + (err.hint ? '（' + err.hint + '）' : ''));
    }
  }

  function closeModal() {
    $('#modalMask').hidden = true;
  }

  /** 查看器页码：多页时顺带提示可以按方向键翻 */
  /* ---------------------------------------------------- 自定常用标签：词库选择器 */

  let pickTimer = 0;
  let pickTab = 'index'; // index = 标签词库 / pixiv = P站词库

  function openTagPicker(tab = 'index') {
    const mask = $('#tagPickMask');
    const input = $('#tagPickInput');
    if (!mask || !input) return;
    mask.hidden = false;
    input.value = '';
    input.focus();
    pickTab = tab === 'pixiv' ? 'pixiv' : 'index';
    const title = $('#pkTitle');
    if (title) title.textContent = pickTab === 'pixiv' ? 'P站词库（只搜 P站 标签）' : '标签词库（只搜 G/D 站标签）';
    input.placeholder =
      pickTab === 'pixiv' ? '搜 P站 标签，例如：初音ミク / 女の子' : '搜中文或英文名，例如：猫耳 / cat_ears';
    if (pickTab === 'pixiv') pickSearchPixiv('');
    else pickSearch('');
  }

  /** P站词库：关键词 → P站相关标签；没关键词 → 日榜热门标签 */
  async function pickSearchPixiv(q) {
    const list = $('#tagPickList');
    if (!list) return;
    list.innerHTML = '<div class="loading-line"><span class="spinner"></span>正在查 P站标签…</div>';
    try {
      const d = await api('/api/pixiv-tags' + (q ? '?q=' + encodeURIComponent(q) : ''));
      const saved = new Set((d.saved || []).map((x) => x.tag || x));
      const items = d.items || [];
      if (d.error) {
        list.innerHTML = `<p class="side-empty">P站标签暂时取不到：${esc(d.error.slice(0, 60))}</p>`;
        return;
      }
      if (!items.length) {
        list.innerHTML = '<p class="side-empty">没有匹配的 P站标签</p>';
        return;
      }
      list.innerHTML = items
        .map(
          (t) => `<button class="tp-item${saved.has(t.tag) ? ' owned' : ''}" data-ptag="${esc(t.tag)}" data-pcn="${esc(t.cn || '')}" ${saved.has(t.tag) ? 'disabled' : ''}>
            <b>${esc(t.tag)}</b>
            ${t.cn ? `<code>${esc(t.cn)}</code>` : ''}
            <i>${t.count ? t.count + ' 次' : ''}</i>
            ${saved.has(t.tag) ? '<em>已添加</em>' : '<em class="plus">＋</em>'}
          </button>`
        )
        .join('');
      list.querySelectorAll('.tp-item:not(.owned)').forEach((btn) =>
        btn.addEventListener('click', () => addPixivTag(btn.dataset.ptag, btn.dataset.pcn))
      );
    } catch (err) {
      list.innerHTML = `<p class="side-empty">查询失败：${esc(err.message)}</p>`;
    }
  }

  async function addPixivTag(tag, cn) {
    try {
      const d = await api('/api/pixiv-tags', {
        method: 'POST',
        body: JSON.stringify({ action: 'add', tag, cn }),
      });
      state.pixivTags = d.saved || [];
    } catch (err) {
      toast(err.message || '收藏失败');
      return;
    }
    const hint = $('#tagPickHint');
    if (hint) hint.textContent = `已添加 P站标签 ${tag}，可以继续挑`;
    renderHomeCats(true);
    pickSearchPixiv($('#tagPickInput')?.value.trim() || '');
  }

  async function removePixivTag(tag) {
    try {
      const d = await api('/api/pixiv-tags', {
        method: 'POST',
        body: JSON.stringify({ action: 'remove', tag }),
      });
      state.pixivTags = d.saved || [];
    } catch (err) {
      toast(err.message || '移除失败');
      return;
    }
    state.tagSel.pixiv = (state.tagSel.pixiv || []).filter((x) => x !== tag);
    if (!state.tagSel.pixiv.length) delete state.tagSel.pixiv;
    renderHomeCats(true);
    renderFilterBar();
    queueSearch();
  }

  function pickSearch(q) {
    const list = $('#tagPickList');
    if (!list) return;
    list.innerHTML = '<div class="loading-line"><span class="spinner"></span>正在查词库…</div>';
    const run = async () => {
      try {
        const d = await api('/api/tags/search?q=' + encodeURIComponent(q) + '&limit=40');
        const owned = new Set((state.customTags || []).map((t) => t.en).filter(Boolean));
        const items = d.items || [];
        if (!items.length) {
          list.innerHTML = '<p class="side-empty">没有匹配的标签</p>';
          return;
        }
        list.innerHTML = items
          .map((t) => {
            const has = owned.has(t.name);
            return `<button class="tp-item${has ? ' owned' : ''}" data-name="${esc(t.name)}" data-cn="${esc(t.cn || '')}" ${has ? 'disabled' : ''}>
              <b>${esc(t.cn || t.name)}</b>
              <code>${esc(t.name)}</code>
              <i>${fmtCount(t.count)}</i>
              ${has ? '<em>已添加</em>' : '<em class="plus">＋</em>'}
            </button>`;
          })
          .join('');
        list.querySelectorAll('.tp-item:not(.owned)').forEach((btn) =>
          btn.addEventListener('click', () => addFromPicker(btn.dataset.name))
        );
      } catch (err) {
        list.innerHTML = `<p class="side-empty">查询失败：${esc(err.message)}</p>`;
      }
    };
    clearTimeout(pickTimer);
    pickTimer = setTimeout(run, q ? 180 : 0);
  }

  async function addFromPicker(name) {
    await changeCustomTag(name, 'add');
    const hint = $('#tagPickHint');
    if (hint) hint.textContent = `已添加 ${name}，可以继续挑`;
    pickSearch($('#tagPickInput')?.value.trim() || '');
  }

  function setViewerCount() {
    const el = $('#viewerCount');
    if (!el) return;
    const listLen = (state.viewerList || []).length;
    const pageLen = state.pages.length;
    if (listLen > 1) {
      el.textContent = `${state.viewerIdx + 1} / ${listLen}${pageLen > 1 ? ' · 第 ' + (state.pageIdx + 1) + '/' + pageLen + ' 页' : ''} · ← → 切换`;
      el.title = '左边点箭头或按 ← → 换这一组里的图';
      return;
    }
    el.textContent = pageLen > 1 ? `${state.pageIdx + 1} / ${pageLen} · ← → 翻页` : `${state.pageIdx + 1} / ${pageLen}`;
    el.title = pageLen > 1 ? '点箭头，或按键盘 ← → 翻这一组的图' : '';
  }

  function stepPage(delta) {
    const list = state.viewerList || [];
    // 当前这张本身就是多页 → 先翻它的页
    if (state.pages.length > 1) {
      const next = state.pageIdx + delta;
      if (next >= 0 && next < state.pages.length) {
        state.pageIdx = next;
        setViewerImage(imgUrl(state.pages[state.pageIdx], state.current?.source));
        setViewerCount();
        return;
      }
    }
    // 否则在「这一组」里前后切换
    if (list.length > 1) {
      state.viewerIdx = (state.viewerIdx + delta + list.length) % list.length;
      const item = list[state.viewerIdx];
      openDetail(item.source, item.id, { list, keepList: true });
      return;
    }
    if (!state.pages.length) return;
    state.pageIdx = (state.pageIdx + delta + state.pages.length) % state.pages.length;
      setViewerImage(imgUrl(state.pages[state.pageIdx], state.current?.source));
    setViewerCount();
  }

  /* ------------------------------------------------------------ 提示词工作台 */

  function wbOpen() {
    $('#workbench').hidden = false;
    wbRender();
  }
  function wbRender() {
    const wb = state.wb;
    const list = wb.tab === 'positive' ? wb.pos : wb.neg;
    $('#wbText').value = wb.nai ? list.join(', ') : list.join(', ').replace(/_/g, ' ');
    $('#wbChips').innerHTML = list.map((t) => `<span class="tag general" data-wbtag="${esc(t)}"><b>${esc(t)}</b></span>`).join('');
    $('#wbFoot').textContent = `${list.length} 个标签 · ${$('#wbText').value.length} 字符`;
    $$('.wb-chips .tag').forEach((el) =>
      el.addEventListener('click', () => {
        const t = el.dataset.wbtag;
        if (wb.tab === 'positive') wb.pos = wb.pos.filter((x) => x !== t);
        else wb.neg = wb.neg.filter((x) => x !== t);
        wbRender();
      })
    );
  }
  function wbAdd(tags) {
    for (const t of tags) {
      if (!t) continue;
      if (state.wb.tab === 'positive' ) {
        if (!state.wb.pos.includes(t)) state.wb.pos.push(t);
      } else if (!state.wb.neg.includes(t)) state.wb.neg.push(t);
    }
    wbRender();
  }

  /* ------------------------------------------------------------ 标签词库 */

  const lib = { group: 'all', cat: 'all', q: '', sort: 'count', page: 1, total: 0, groups: null, seq: 0 };

  async function loadTagView() {
    if (!lib.groups) {
      try {
        lib.groups = await api('/api/tags/groups');
      } catch (err) {
        lib.groups = { total: 0, groups: [], cats: [] };
        $('#libChips').innerHTML = `<p class="side-empty">词库加载失败：${esc(err.message)}</p>`;
        return;
      }
      renderLibSide();
    }
    fetchLib(true);
  }

  function renderLibSide() {
    const gs = lib.groups.groups || [];
    // 「标签类型」模块已移除，分类只按目录（group）筛选
    const total = (lib.groups.total || 0).toLocaleString();
    $('#libGroups').innerHTML =
      `<button class="lib-nav ${lib.group === 'all' ? 'on' : ''}" data-group="all">▦ 全部标签 <em>${total}</em></button>` +
      gs
        .map(
          (g) =>
            `<button class="lib-nav ${lib.group === g.id ? 'on' : ''}" data-group="${g.id}">${g.icon || ''} ${esc(g.label)} <em>${g.count.toLocaleString()}</em></button>`
        )
        .join('');
    $$('#libGroups .lib-nav').forEach((b) =>
      b.addEventListener('click', () => {
        lib.group = b.dataset.group;
        lib.page = 1;
        renderLibSide();
        fetchLib(true);
      })
    );
    const label = lib.group === 'all' ? '全部标签' : gs.find((g) => g.id === lib.group)?.label || '标签';
    $('#libTitle').textContent = label;
    $('#libFoot').textContent = `词库 ${total} 条 · 数据来自 AItag`;
  }

  async function fetchLib(reset) {
    const seq = ++lib.seq;
    const qs = new URLSearchParams({ group: lib.group, q: lib.q, sort: lib.sort, page: String(lib.page), limit: '140' });
    if (lib.cat !== 'all') qs.set('cat', String(lib.cat));
    try {
      const data = await api('/api/tags/browse?' + qs);
      if (seq !== lib.seq) return;
      lib.total = data.total || 0;
      $('#libCount').textContent = `${lib.total.toLocaleString()} 个标签`;
      const html = (data.items || [])
        .map(
          (t) =>
            `<button class="lib-chip" data-tag="${esc(t.name)}" title="${esc(t.name)}${t.cn ? ' · ' + esc(t.cn) : ''}"><b>${esc(t.name)}</b>${t.cn ? `<span>${esc(t.cn)}</span>` : ''}<i>${fmtCount(t.count)}</i></button>`
        )
        .join('');
      $('#libChips').innerHTML = reset ? html : $('#libChips').innerHTML + html;
      $('#libMore').hidden = !data.hasMore;
      if (!(data.items || []).length) $('#libChips').innerHTML = '<p class="side-empty">没有匹配的标签</p>';
    } catch (err) {
      $('#libChips').innerHTML = `<p class="side-empty">词库加载失败：${esc(err.message)}</p>`;
    }
  }

  /* ------------------------------------------------------------ 图片反推 */

  const INV_GROUP_LABEL = { 4: '角色', 3: '版权 / IP', 0: '通用', 5: '风格 / 元数据' };

  function invSetPreview(src) {
    const wrap = $('#invPreviewWrap');
    const img = $('#dzPreview');
    if (src) {
      img.src = src;
      if (wrap) wrap.hidden = false;
      img.hidden = false;
      $('#dzClear').hidden = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      if (wrap) wrap.hidden = true;
      $('#dzClear').hidden = true;
    }
  }

  function invLoading(on, text) {
    const box = $('#invertResult');
    if (on) {
      box.hidden = false;
      $('#invGroups').innerHTML = `<div class="loading-line"><span class="spinner"></span><span id="invStatus">${esc(text || '正在提交到反推空间…')}</span></div>`;
      $('.result-head').style.display = 'none';
    } else {
      $('.result-head').style.display = '';
    }
  }

  function renderInvertResult(data) {
    state.invert.result = data;
    $('#invertResult').hidden = false;
    $('.result-head').style.display = '';
    const secs = (data.elapsed / 1000).toFixed(1);
    $('#invertMeta').textContent = `${data.tags.length} 个标签 · ${secs}s${data.cached ? ' · 缓存' : ''} · ${data.model}`;

    const groups = new Map();
    for (const t of data.tags) {
      const cat = INV_GROUP_LABEL[t.cat] !== undefined ? t.cat : 0;
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(t);
    }
    const order = Object.keys(INV_GROUP_LABEL).map(Number).filter((c) => groups.has(c));
    $('#invGroups').innerHTML = order
      .map((cat) => {
        const list = groups.get(cat);
        return `<div class="tag-group">
          <h4>${INV_GROUP_LABEL[cat]} · ${list.length}</h4>
          <div class="list">${list
            .map(
              (t) => `<span class="tag ${tagClass(t.cat)}" data-tag="${esc(t.name)}" title="置信度 ${t.score != null ? t.score.toFixed(3) : '-'}">
                <b>${esc(t.name)}</b>${t.cn ? `<i>${esc(t.cn)}</i>` : ''}${t.score != null ? `<em class="score">${t.score.toFixed(2)}</em>` : ''}
              </span>`
            )
            .join('')}</div>
        </div>`;
      })
      .join('');
    $$('#invGroups .tag').forEach((el) =>
      el.addEventListener('click', () => {
        searchTag(el.dataset.tag);
      })
    );
  }

  async function runInvert() {
    if (state.invert.running) return;
    const file = state.invert.file;
    const url = $('#invertUrl').value.trim();
    if (!file && !url) return toast('先选择图片或填一个图片链接');

    state.invert.running = true;
    const btn = $('#invertBtn');
    btn.disabled = true;
    invLoading(true, '正在提交到反推空间…');
    const t0 = Date.now();
    state.invert.timer = setInterval(() => {
      const s = ((Date.now() - t0) / 1000).toFixed(0);
      const el = $('#invStatus');
      if (el) el.textContent = `推理中… 已等待 ${s}s（CPU 约 20~60 秒）`;
    }, 1000);

    try {
      let res;
      if (file) {
        const fd = new FormData();
        fd.append('image', file, file.name || 'upload.png');
        fd.append('gTh', $('#gTh').value);
        fd.append('cTh', $('#cTh').value);
        res = await fetch('/api/invert', { method: 'POST', body: fd });
      } else {
        res = await fetch('/api/invert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, gTh: Number($('#gTh').value), cTh: Number($('#cTh').value) }),
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      renderInvertResult(data);
      toast(`识别完成：${data.tags.length} 个标签`);
    } catch (err) {
      $('#invertResult').hidden = false;
      $('.result-head').style.display = '';
      $('#invGroups').innerHTML = `<p class="side-empty">反推失败：${esc(err.message)}</p>`;
      toast('反推失败：' + err.message, 4000);
    } finally {
      clearInterval(state.invert.timer);
      state.invert.running = false;
      btn.disabled = false;
    }
  }

  /**
   * 角色控制只认元数据里真正的多角色字段（NovelAI V4 的 char_captions），
   * 不再从提示词里猜「名字 (作品)」——那样会把 jian \(weapon\) 之类当成角色。
   */
  function spellCharacters(d) {
    const list = Array.isArray(d.characters) ? d.characters : [];
    return list
      .map((c, i) => ({
        no: i + 1,
        caption: String(c?.caption || '').trim(),
        negative: String(c?.negative || '').trim(),
        centers: (Array.isArray(c?.centers) ? c.centers : []).filter((p) => Number.isFinite(p?.x)),
      }))
      .filter((c) => c.caption || c.negative || c.centers.length);
  }

  /** 这张图在原站是否被标成 AI 生成 */
  function postIsAI(p) {
    if (!p) return false;
    if (p.extra?.isAI || p.extra?.ai || p.extra?.aiType) return true;
    const words = ['ai_generated', 'ai-generated', 'ai_assisted', 'ai_assisted_generated', 'novelai', 'stable_diffusion', 'sd_webui'];
    return (p.tags || []).some((t) => {
      const n = String(t.name || '').toLowerCase();
      if (words.includes(n)) return true;
      const cn = String(t.cn || '');
      return cn.includes('AI 生成') || cn.includes('AI生成');
    });
  }

  /** 解析失败时的说明：带上这张图里到底有什么块，并给出下一步 */
  function spellFailHTML(d) {
    const chunks = d.pngChunks ? d.pngChunks.join(' / ') : '';
    const onlyImage = d.pngChunks && d.pngChunks.every((c) => ['IHDR', 'IDAT', 'IEND', 'pHYs', 'iCCP', 'sRGB', 'gAMA', 'cHRM'].includes(c));
    const why = onlyImage
      ? '这个文件里只有图像数据（' + chunks + '），根本没有存生成参数。'
      : chunks
        ? '这个文件里的文本块是：' + chunks + '，没有可用的生成参数。'
        : '';
    const fp = d.sha256
      ? '文件指纹 ' + d.sha256.slice(0, 16) + '… · ' + Math.round((d.bytes || 0) / 1024) + ' KB'
      : '';
    return `
      <div class="spell-fail">
        <b>✗ ${esc(d.error || 'pnginfo 已损毁，无法解析')}</b>
        ${why ? `<p class="spell-why">${esc(why)}</p>` : ''}
        ${fp ? `<p class="spell-why">${esc(fp)}</p>` : ''}
        <p class="spell-why">
          P站 对未登录的图片请求会给一份洗过元数据的副本，所以从这边直接拉原图常常读不到。
          如果仍然读不到，把原图直接拖进「魔法解析」，效果一样（参数藏在像素里，不依赖 Cookie）。
        </p>
        <div class="spell-fail-actions">
          <button class="btn primary" id="spellGoUpload">去「魔法解析」上传这张图</button>
          <a class="spell-link" href="https://spell.novelai.dev/" target="_blank" rel="noreferrer">或在 spell.novelai.dev 手动解析</a>
        </div>
        <p class="spell-note">（下载的原图只在内存里读，不会留在硬盘上）</p>
      </div>`;
  }

  /** 把解析结果拼成 HTML（详情弹窗和「魔法解析」页共用同一套 UI） */
  function spellHTML(d) {
    const params = d.params || {};
    const strip = [
      ['步数', params.steps],
      ['引导比例 (CFG)', params['cfg scale'] ?? params.scale],
      ['种子 (Seed)', params.seed],
      ['采样器', params.sampler],
      ['噪声调度', params.scheduler],
      ['提示词引导重调', params.rescale],
      ['尺寸', params.size],
      ['模型', d.model],
    ].filter(([, v]) => v !== undefined && v !== '' && v !== null);

    const chars = spellCharacters(d);
    const tagStr = [d.prompt, d.negative].filter(Boolean).join('\nNegative prompt: ');

    const charHtml = chars.length
      ? `<div class="char-list">${chars
          .map((c) => {
            const pos = c.centers[0];
            return `<div class="char-card">
              <div class="char-head">
                <b>角色 ${c.no}</b>
                ${pos ? `<span class="char-pos">x: ${pos.x.toFixed(3)} · y: ${pos.y.toFixed(3)}</span>` : ''}
              </div>
              <div class="char-field">
                <i>角色描述</i>
                <pre>${esc(c.caption || '（无）')}</pre>
              </div>
              <div class="char-field">
                <i>角色避免内容</i>
                <pre class="neg">${esc(c.negative || '（无）')}</pre>
              </div>
            </div>`;
          })
          .join('')}</div>`
      : '<div class="spell-empty">（这份元数据里没有多角色信息）</div>';

    const html = `
      <div class="spell-head">
        <b>解析成功</b>
        <span class="spell-kind">${esc(d.kind || '')}${d.source ? ' · ' + esc(d.source) : ''}</span>
        <span class="spell-count">${chars.length ? '检测到 ' + chars.length + ' 个角色' : ''}</span>
        <button class="btn mini spell-copy" data-copy="pos">复制正面 tag</button>
        <button class="btn mini spell-copy" data-copy="neg">复制负面 tag</button>
        ${chars
          .map(
            (c) =>
              `<button class="btn mini spell-copy" data-copy="char" data-i="${c.no - 1}">${chars.length > 1 ? '复制角色 ' + c.no + ' 控制 tag' : '复制角色控制 tag'}</button>`
          )
          .join('')}
        <a class="spell-link" href="https://spell.novelai.dev/" target="_blank" rel="noreferrer">在 spell.novelai.dev 打开</a>
      </div>
      <div class="spell-cols">
        <div class="spell-col pos">
          <i>正面 tag</i>
          <pre>${esc(d.prompt || '（无）')}</pre>
        </div>
        <div class="spell-col mid">
          <i>角色控制${chars.length ? ' · ' + chars.length + ' 个' : ''}</i>
          ${charHtml}
        </div>
        <div class="spell-col neg">
          <i>负面 tag</i>
          <pre>${esc(d.negative || '（无）')}</pre>
        </div>
      </div>
      <div class="spell-strip">
        ${strip.map(([k, v]) => `<span class="spell-cell"><i>${esc(k)}</i><b>${esc(String(v))}</b></span>`).join('')}
      </div>`;

    const copies = {
      pos: d.prompt || '',
      neg: d.negative || '',
      chars: chars.map((c) => c.caption || ''),
    };
    return { html, tagStr, copies };

  }

  /** 渲染到指定容器，并绑好复制按钮 */
  function renderSpell(el, d) {
    if (!el) return;
    const { html, copies } = spellHTML(d);
    el.innerHTML = html;
    el.hidden = false;
    el.querySelectorAll('.spell-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        let text = '';
        let label = '';
        const kind = btn.dataset.copy;
        if (kind === 'pos') {
          text = copies.pos;
          label = '正面 tag';
        } else if (kind === 'neg') {
          text = copies.neg;
          label = '负面 tag';
        } else if (kind === 'char') {
          const i = Number(btn.dataset.i || 0);
          text = copies.chars[i] || '';
          label = copies.chars.length > 1 ? '角色 ' + (i + 1) + ' 控制 tag' : '角色控制 tag';
        }
        if (!text) return toast(label + ' 是空的');
        try {
          await navigator.clipboard.writeText(text);
          toast('已复制' + label);
        } catch {
          toast('复制失败，请手动选中');
        }
      });
    });
  }

  /** 详情页「法术解析」：按作品 id 找原图 */
  async function runSpell(p) {
    const panel = $('#spellPanel');
    const mask = $('#spellMask');
    const btn = $('#spellBtn');
    if (!panel || !mask) return;
    const target = p.full || p.preview || '';
    panel.innerHTML = '<div class="spell-line"><span class="spinner"></span>正在下载原图并读取 pnginfo…</div>';
    mask.hidden = false;
    if (btn) btn.disabled = true;
    try {
      const d = await api(
        '/api/pnginfo?url=' +
          encodeURIComponent(target) +
          '&source=' +
          encodeURIComponent(p.source || '') +
          '&id=' +
          encodeURIComponent(p.id || '') +
          '&date=' +
          encodeURIComponent(p.createdAt || '') +
          '&md5=' +
          encodeURIComponent(p.md5 || '')
      );
      if (!d.ok) {
        panel.innerHTML = spellFailHTML(d);
        const go = panel.querySelector('#spellGoUpload');
        if (go) {
          go.addEventListener('click', () => {
            $('#spellMask').hidden = true;
            switchView('spell');
          });
        }
        return;
      }
      renderSpell(panel, d);
    } catch (err) {
      panel.innerHTML = `<div class="spell-fail">✗ 解析失败：${esc(err.message)}</div>`;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /** 上传/链接解析时共用的图片预览：图片自己适配，不裁切 */
  function spellShowPreview(src) {
    const wrap = $('#spellPreviewWrap');
    const img = $('#spellPreview');
    if (!wrap || !img) return;
    img.src = src;
    wrap.hidden = false;
    img.onload = () => {
      // 太宽的图按容器宽缩放，太高的按高度上限缩放，其余按原始大小居中
      const maxW = wrap.clientWidth - 4;
      const maxH = Math.min(window.innerHeight * 0.58, 620);
      const r = Math.min(1, maxW / img.naturalWidth, maxH / img.naturalHeight);
      img.style.width = Math.round(img.naturalWidth * r) + 'px';
      img.style.height = 'auto';
    };
  }

  /** 「魔法解析」页：上传的图片直接 POST 到后端解析（只在内存里过一遍） */
  async function spellParseFile(file) {
    const out = $('#spellViewOut');
    if (!out || !file) return;
    out.hidden = false;
    out.innerHTML = '<div class="spell-line"><span class="spinner"></span>正在读取 pnginfo…</div>';
    spellShowPreview(URL.createObjectURL(file));
    try {
      const res = await fetch('/api/pnginfo', {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      const d = await res.json();
      if (!d.ok) {
        out.innerHTML = spellFailHTML(d);
        return;
      }
      renderSpell(out, d);
    } catch (err) {
      out.innerHTML = `<div class="spell-fail">✗ 解析失败：${esc(err.message)}</div>`;
    }
  }

  /** 「魔法解析」页：粘贴链接解析 */
  async function spellParseUrl(url) {
    const out = $('#spellViewOut');
    if (!out || !url) return;
    out.hidden = false;
    out.innerHTML = '<div class="spell-line"><span class="spinner"></span>正在下载图片并读取 pnginfo…</div>';
    spellShowPreview(url);
    try {
      const d = await api('/api/pnginfo?url=' + encodeURIComponent(url));
      if (!d.ok) {
        out.innerHTML = spellFailHTML(d);
        return;
      }
      renderSpell(out, d);
    } catch (err) {
      out.innerHTML = `<div class="spell-fail">✗ 解析失败：${esc(err.message)}</div>`;
    }
  }

  function spellClear() {
    const wrap = $('#spellPreviewWrap');
    const out = $('#spellViewOut');
    const input = $('#spellFile');
    if (input) input.value = '';
    if (wrap) wrap.hidden = true;
    $('#spellPreview')?.removeAttribute('src');
    const url = $('#spellUrl');
    if (url) url.value = '';
    if (out) {
      out.hidden = true;
      out.innerHTML = '';
    }
  }

  function bindSpellView() {
    const dz = $('#spellDrop');
    const input = $('#spellFile');
    if (!dz || !input) return;

    // 点拖放区选文件；拖入/粘贴直接替换旧图并解析
    dz.addEventListener('click', (e) => {
      if (e.target.closest('#spellDzClear')) return;
      input.click();
    });
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (f) spellParseFile(f);
    });
    ['dragenter', 'dragover'].forEach((ev) =>
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.add('drag');
      })
    );
    ['dragleave', 'drop'].forEach((ev) =>
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.remove('drag');
      })
    );
    dz.addEventListener('drop', (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (!f || !f.type.startsWith('image/')) return toast('请拖入图片文件');
      spellParseFile(f);
    });

    $('#spellDzClear')?.addEventListener('click', (e) => {
      e.stopPropagation();
      spellClear();
    });

    // 链接：回车或粘贴后自动解析，不用点按钮
    const url = $('#spellUrl');
    url?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const v = url.value.trim();
      if (v) spellParseUrl(v);
    });
    url?.addEventListener('paste', () => {
      setTimeout(() => {
        const v = url.value.trim();
        if (/^https?:\/\//i.test(v)) spellParseUrl(v);
      }, 60);
    });

    // 截图/复制的图片直接 Ctrl+V
    document.addEventListener('paste', (e) => {
      if ($('#view-spell').classList.contains('hidden')) return;
      const item = [...(e.clipboardData?.items || [])].find((x) => x.type.startsWith('image/'));
      if (!item) return;
      const f = item.getAsFile();
      if (f) spellParseFile(f);
    });
  }

  function invertFromPost(p) {
    state.invert.file = null;
    const src = p.preview || p.full || '';
    state.invert.url = src;
    $('#invertUrl').value = src;
    invSetPreview(imgUrl(p.preview || p.full, p.source));
    switchView('invert');
    // 不自动跑：把图填进去就行，反推由用户点「开始反推」触发
    toast('已填入这张图，点「开始反推」');
  }

  function bindInvert() {
    const dz = $('#dropzone');
    const input = $('#fileInput');
    dz.addEventListener('click', (e) => {
      if (e.target.id === 'dzClear') return;
      input.click();
    });
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (!f) return;
      state.invert.file = f;
      state.invert.url = '';
      $('#invertUrl').value = '';
      invSetPreview(URL.createObjectURL(f));
    });
    $('#dzClear').addEventListener('click', (e) => {
      e.stopPropagation();
      state.invert.file = null;
      input.value = '';
      invSetPreview(null);
    });
    ['dragenter', 'dragover'].forEach((ev) =>
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.add('drag');
      })
    );
    ['dragleave', 'drop'].forEach((ev) =>
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.remove('drag');
      })
    );
    dz.addEventListener('drop', (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (!f || !f.type.startsWith('image/')) return toast('请拖入图片文件');
      state.invert.file = f;
      state.invert.url = '';
      $('#invertUrl').value = '';
      invSetPreview(URL.createObjectURL(f));
    });
    document.addEventListener('paste', (e) => {
      if (state.view !== 'invert') return;
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (!item) return;
      const f = item.getAsFile();
      if (!f) return;
      state.invert.file = f;
      invSetPreview(URL.createObjectURL(f));
      toast('已粘贴图片');
    });
    $('#invertUrl').addEventListener('input', (e) => {
      state.invert.url = e.target.value.trim();
      if (state.invert.url) {
        state.invert.file = null;
        invSetPreview(e.target.value.trim());
      }
    });
    $('#gTh').addEventListener('input', (e) => ($('#gThVal').textContent = Number(e.target.value).toFixed(2)));
    $('#cTh').addEventListener('input', (e) => ($('#cThVal').textContent = Number(e.target.value).toFixed(2)));
    $('#invertBtn').addEventListener('click', runInvert);
    $('#invSearch').addEventListener('click', () => {
      const tags = (state.invert.result?.tags || []).filter((t) => t.cat === 0 && (t.score ?? 0) >= 0.5).slice(0, 4);
      if (!tags.length) return toast('没有可用的通用标签');
      searchTag(tags.map((t) => t.name).join(' '));
    });
    $('#invWorkbench').addEventListener('click', () => {
      const tags = (state.invert.result?.tags || []).map((t) => t.name);
      if (!tags.length) return toast('还没有识别结果');
      state.wb.tab = 'positive';
      $$('.wb-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.wb === 'positive'));
      wbAdd(tags);
      wbOpen();
      toast(`已发送 ${tags.length} 个标签到工作台`);
    });
    $('#invCopy').addEventListener('click', () => {
      const tags = (state.invert.result?.tags || []).map((t) => t.name);
      if (!tags.length) return toast('还没有识别结果');
      copy(tags.join(', '));
    });
    $('#spellClose').addEventListener('click', () => {
      $('#spellMask').hidden = true;
      $('#spellPanel').innerHTML = '';
    });
    $('#spellMask').addEventListener('click', (e) => {
      if (e.target.id !== 'spellMask') return;
      $('#spellMask').hidden = true;
      $('#spellPanel').innerHTML = '';
    });
    $('#spellBtn').addEventListener('click', () => {
      if (state.current) runSpell(state.current);
    });
    $('#invertFromPost').addEventListener('click', () => {
      const p = state.current;
      if (!p) return;
      closeModal();
      invertFromPost(p);
    });
  }

  /* ------------------------------------------------------------ 收藏 */

  async function loadFavorites() {
    try {
      const data = await api('/api/favorites');
      state.favorites = (data.items || []).filter((f) => !isVideoUrl(f.preview) && !isVideoUrl(f.thumb) && !isVideoUrl(f.full));
      $('#favCount').textContent = state.favorites.length;
    } catch {
      state.favorites = [];
    }
  }

  function renderFavorites() {
    const grid = $('#favGrid');
    const items = state.favorites.filter((f) => !isVideoUrl(f.preview) && !isVideoUrl(f.thumb) && !isVideoUrl(f.full));
    renderCards(grid, items, { group: false });
    $('#favEmpty').hidden = items.length > 0;
    $('#favTotal').textContent = `${items.length} 张`;
    $('#favCount').textContent = items.length;
  }

  async function toggleFavorite() {
    const p = state.current;
    if (!p) return;
    const body = {
      uid: `${p.source}:${p.id}`,
      source: p.source,
      id: p.id,
      title: p.title || '',
      thumb: p.thumb || p.preview || '',
      preview: p.preview || '',
      rating: p.rating || 'g',
      createdAt: p.createdAt || '',
      artist: p.artist || {},
      tags: (p.tags || []).slice(0, 8),
      pageUrl: p.pageUrl || '',
    };
    try {
      const data = await api('/api/favorites', { method: 'POST', body: JSON.stringify(body) });
      state.favorites = data.items;
      $('#favCount').textContent = state.favorites.length;
      const on = state.favorites.some((f) => f.uid === body.uid);
      $('#favBtn').classList.toggle('on', on);
      $('#favBtn').textContent = on ? '★' : '☆';
      toast(on ? '已加入收藏' : '已取消收藏');
      if (state.view === 'fav') renderFavorites();
    } catch (err) {
      toast('收藏失败：' + err.message);
    }
  }

  /* ------------------------------------------------------------ 设置 */

  function setKeyState(id, isSet) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('on', !!isSet);
    el.textContent = isSet ? '已保存' : '未设置';
    const btn = el.parentElement?.querySelector('.clear-key');
    if (btn) btn.hidden = !isSet;
  }

  async function showBuild() {
    try {
      const v = await api('/api/version');
      const el = $('#buildStamp');
      if (el) el.textContent = '构建 ' + v.build + ' · ' + (v.cwd || '');
    const tag = document.getElementById('buildTag');
    if (tag) tag.textContent = 'v' + v.build;
    } catch {
      /* 旧版服务没有这个接口 */
    }
  }

  async function loadSettings() {
    try {
      const { config } = await api('/api/settings');
      $('#cfgProxy').value = config.proxy || '';
      $('#cfgGelKey').value = '';
      $('#cfgGelKey').placeholder = config.gelbooru.keySet ? '已保存（留空不修改）' : 'gelbooru.com → API Access Credentials';
      $('#cfgGelUser').value = config.gelbooru.userId || '';
      $('#cfgGelHost').value = config.gelbooru.host || '';
      $('#cfgDanBase').value = config.danbooru.base || '';
      $('#cfgDanCookie').value = '';
      $('#cfgDanCookie').placeholder = config.danbooru.cookieSet
        ? '已保存 Cookie（留空不修改）'
        : '粘贴整段 Cookie；或 F12 右键请求 → Copy as cURL 后整段粘贴（会自动提取 cookie）';
      // G站 Cookie（可选）
      const gelCk = $('#cfgGelCookie');
      if (gelCk) {
        gelCk.value = '';
        gelCk.placeholder = config.gelbooru.cookieSet ? '已保存（留空不修改）' : '一般不用填：用 API Key 就够了';
      }
      setKeyState('cfgGelCookieState', config.gelbooru.cookieSet);
      // D站 API（登录名 + Key）
      const danLogin = $('#cfgDanLogin');
      if (danLogin) {
        danLogin.value = '';
        danLogin.placeholder = config.danbooru.login
          ? '已保存：' + config.danbooru.login + '（留空不修改）'
          : 'D站右上 My Account 里的用户名';
      }
      const danKey = $('#cfgDanKey');
      if (danKey) {
        danKey.value = '';
        danKey.placeholder = config.danbooru.apiKeySet
          ? '已保存（留空不修改）'
          : 'My Account → Profile → 最下面的 API Key（点 View 查看）';
      }
      setKeyState('cfgDanKeyState', config.danbooru.apiKeySet);
      // P站 Cookie（可选兜底）
      const pixCk = $('#cfgPixCookie');
    if ($('#cfgPixivMirror')) $('#cfgPixivMirror').checked = config.pixiv?.mirror === true;
      if (pixCk) {
        pixCk.value = '';
        pixCk.placeholder = config.pixiv.cookieSet
          ? '已保存（留空不修改）'
          : '一般不用填；只是 R18 图下载不稳时兜底。可直接粘 PHPSESSID=... 那一串';
      }
      setKeyState('cfgPixCookieState', config.pixiv.cookieSet);
      $('#cfgBlacklist').value = (config.blacklist || []).join(', ');
      $('#cfgHideBlocked').checked = config.filters?.hideBlocked !== false;
      $('#cfgCacheAutoClear').checked = config.cacheAutoClear === true;
      state.cacheAutoClear = config.cacheAutoClear === true;
      setKeyState('cfgGelKeyState', config.gelbooru.keySet);
      setKeyState('cfgDanCookieState', config.danbooru.cookieSet);
      refreshCacheInfo();
      loadProxyStatus();
    } catch (err) {
      toast('设置加载失败：' + err.message);
    }
  }

  /** 数据源「?」帮助：hover 显示，点击钉住，点任意处（含浮层本身）关闭 */
  function bindDsHelp() {
    const btn = document.getElementById('dsHelpBtn');
    const pop = document.getElementById('dsHelpPop');
    if (!btn || !pop) return;
    let pinned = false;

    // 浮层挂到 body 上，避免被侧栏的层叠上下文压住（卡片会盖过来）
    const ensurePortal = () => {
      if (pop.parentElement !== document.body) document.body.appendChild(pop);
    };
    const show = () => {
      ensurePortal();
      const r = btn.getBoundingClientRect();
      const w = 320;
      const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
      pop.style.left = left + 'px';
      pop.style.top = Math.min(r.bottom + 6, window.innerHeight - 120) + 'px';
      pop.hidden = false;
      btn.classList.add('active');
    };
    const hide = () => { pop.hidden = true; btn.classList.remove('active'); pinned = false; };

    btn.addEventListener('mouseenter', show);
    btn.addEventListener('mouseleave', () => { if (!pinned) hide(); });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (pinned) { hide(); return; }
      pinned = true;
      show();
    });
    // 点浮层本身 = 关闭（用户明确要求：包括提示本身的占地）
    pop.addEventListener('click', (e) => { e.stopPropagation(); hide(); });
    // 点其它任何地方 = 关闭
    document.addEventListener('click', (e) => {
      if (!pinned) return;
      if (e.target.closest('#dsHelpPop') || e.target.closest('#dsHelpBtn')) return;
      hide();
    });
  }

  async function loadProxyStatus(force = false) {
    const text = document.getElementById('proxyText');
    if (!text) return null;
    try {
      const st = await api('/api/proxy/status' + (force ? '?force=1' : ''));
      const dot = document.getElementById('proxyDot');
      const hint = document.getElementById('proxyHint');
      const mode = st.mode || 'auto';
      $$('input[name="proxyMode"]').forEach((r) => (r.checked = r.value === mode));
      document.getElementById('proxyManualWrap').hidden = mode !== 'manual';
      if (mode === 'manual') document.getElementById('cfgProxy').value = st.configured || '';

      if (st.effective) {
        dot.className = 'proxy-dot ok';
        text.textContent = `走代理：${st.effective}（${st.source}）`;
        hint.textContent = st.system.enabled
          ? '检测到系统代理，已在用。'
          : '没开系统代理，但检测到本机代理端口，已在用。';
      } else if (mode === 'direct') {
        dot.className = 'proxy-dot';
        text.textContent = '直连（不走代理）';
        hint.textContent = '当前是直连模式，访问境外站点可能很慢。';
      } else {
        dot.className = 'proxy-dot';
        text.textContent = '没检测到代理，直连';
        hint.textContent = '没有代理就按直连抓图，和以前一样。';
      }
      return st;
    } catch (err) {
      text.textContent = '代理检测失败：' + err.message;
      return null;
    }
  }

  /** 启动时检查一次：想走代理但没有 → 提示用户开代理 */
  async function bootProxyCheck() {
    try {
      const st = await api('/api/proxy/status');
      if (st.needProxy) {
        toast('没检测到代理，境外站点可能很慢；请在设置里启动代理后点「重新检测」', 6000);
      }
    } catch {
      /* ignore */
    }
  }

  async function refreshCacheInfo() {
    const el = document.getElementById('cacheInfo');
    if (!el) return;
    try {
      const s = await api('/api/cache/stats');
      el.textContent = `${(s.files || 0).toLocaleString()} 个文件 · ${fmtBytes(s.bytes || 0)}`;
    } catch {
      el.textContent = '缓存信息不可用';
    }
  }

  const fmtBytes = (n) => {
    if (n > 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n > 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  };

  async function saveSettings() {
    try {
      const patch = {
        proxy: $('#cfgProxy').value.trim(),
        proxyMode: (document.querySelector('input[name="proxyMode"]:checked') || {}).value || 'auto',
        gelbooru: {
          host: $('#cfgGelHost').value.trim(),
          userId: $('#cfgGelUser').value.trim(),
        },
        danbooru: { base: $('#cfgDanBase').value.trim() || 'https://danbooru.donmai.us' },
        pixiv: {},
        blacklist: $('#cfgBlacklist')
          .value.split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        filters: { hideBlocked: $('#cfgHideBlocked').checked },
        cacheAutoClear: $('#cfgCacheAutoClear').checked,
      };
      const gelKey = $('#cfgGelKey').value.trim();
      if (gelKey) patch.gelbooru.apiKey = gelKey;
      const danCookie = $('#cfgDanCookie').value.trim();
      if (danCookie) patch.danbooru.cookie = danCookie;
      const danLoginVal = $('#cfgDanLogin')?.value.trim();
      if (danLoginVal) patch.danbooru.login = danLoginVal;
      const danKeyVal = $('#cfgDanKey')?.value.trim();
      if (danKeyVal) patch.danbooru.apiKey = danKeyVal;
      const gelCkVal = $('#cfgGelCookie')?.value.trim();
      if (gelCkVal) patch.gelbooru.cookie = gelCkVal;
      const pixCkVal = $('#cfgPixCookie')?.value.trim();
      patch.pixiv = patch.pixiv || {};
      patch.pixiv.mirror = document.querySelector('#cfgPixivMirror')?.checked === true;
      if (pixCkVal) patch.pixiv.cookie = /^PHPSESSID=/.test(pixCkVal) ? pixCkVal : 'PHPSESSID=' + pixCkVal;

      const data = await api('/api/settings', { method: 'POST', body: JSON.stringify(patch) });
      state.cacheAutoClear = patch.cacheAutoClear;
      toast(
        patch.cacheAutoClear
          ? data.restartRequired
            ? '已保存（关闭网页时会清图片缓存），代理变更需重启服务'
            : '已保存，关闭网页时会清图片缓存'
          : data.restartRequired
            ? '已保存，代理变更需重启服务'
            : '设置已保存'
      );
      await loadSettings(); // 刷新占位符，让“已保存”状态立即可见
      refreshStatus();
    } catch (err) {
      toast('保存失败：' + err.message);
    }
  }

  async function probe() {
    const el = $('#probeResult');
    el.className = 'probe-result';
    el.textContent = '测试中…';
    try {
      const data = await api('/api/status');
      const d = data.sources.danbooru;
      el.className = 'probe-result ' + (d.ok ? 'ok' : 'bad');
      el.textContent = (d.ok ? '✓ 可用' : '✗ ' + d.note) + (d.note && d.ok ? '（' + d.note + '）' : '');
      applyStatus(data);
    } catch (err) {
      el.className = 'probe-result bad';
      el.textContent = '✗ ' + err.message;
    }
  }


  /* ------------------------------------------------------------ 数据源面板 */

  async function loadSources() {
    try {
      const data = await api('/api/datasources');
      state.dsList = data.items || [];
    } catch {
      return;
    }
    renderSources();
  }

  const SEARCH_SOURCES = ['pixiv', 'gelbooru', 'danbooru'];

  function renderSources() {
    const list = state.dsList || [];
    const rows = list
      .map((d) => {
        const toggleable = SEARCH_SOURCES.includes(d.id);
        const on = toggleable ? state.sources.has(d.id) : true;
        const tip = toggleable
          ? (on ? '已开启，参与搜索' : '已关闭，不参与搜索') + ' · 点开关切换，点名称在你的浏览器里打开网站'
          : '点击打开 ' + d.url;
        const sw = toggleable
          ? `<span class="source-switch ${on ? 'on' : ''}" data-src="${esc(d.id)}" role="switch" aria-checked="${on}" title="${on ? '关闭' : '开启'}"><i></i></span>`
          : '';
        const tone = d.tone || (d.ok ? 'ok' : 'bad');
        const stateTxt = toggleable && !on ? '已停用' : d.status;
        const dotTip = `${d.name} · ${stateTxt}`;
        const titleAttr = state.sideCollapsed ? '' : ` title="${esc(tip)}"`;
        return `<div class="source-row ${on ? '' : 'off'}" data-id="${esc(d.id)}" data-tip="${esc(dotTip)}"${titleAttr}>
          <span class="source-dot ${tone}"></span>
          <span class="source-name">${esc(d.name)}</span>
          <span class="source-note">${esc(stateTxt)}</span>
          ${sw}
        </div>`;
      })
      .join('');
    $('#sourceList').innerHTML =
      rows +
      `<div class="source-row add" id="addSourceRow" data-tip="添加数据源"${state.sideCollapsed ? '' : ' title="添加自定义数据源"'}><span class="source-plus">＋</span><span class="source-name">添加数据源</span></div>`;

    $$('#sourceList .source-switch').forEach((sw) =>
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = sw.dataset.src;
        if (state.sources.has(id)) state.sources.delete(id);
        else state.sources.add(id);
        if (!state.sources.size) {
          state.sources.add(id);
          toast('至少要留一个搜索源');
          return;
        }
        // 关掉某个源：先把已加载的该站卡片从界面移除，再重新搜
        const keep = state.sources;
        state.posts = state.posts.filter((p) => keep.has(p.source));
        renderCards($('#grid'), state.posts);
        $('#empty').hidden = state.posts.length > 0;
        renderSources();
        doSearch();
      })
    );
    $$('#sourceList .source-row[data-id]').forEach((r) =>
      r.addEventListener('click', () => openSourceDialog(r.dataset.id))
    );
    $('#addSourceRow').addEventListener('click', () => openSourceDialog('new'));
  }

  function openSourceDialog(id) {
    state.srcId = id;
    const isNew = id === 'new';
    const d = isNew ? null : (state.dsList || []).find((x) => x.id === id);
    const isPixiv = d?.id === 'pixiv';
    $('#srcAddFields').hidden = !isNew;
    $('#srcCookieWrap').hidden = isNew;
    $('#srcRemove').hidden = !d?.canRemove;
    $('#srcCancel').hidden = !isNew;
    // 词库不用抓；其它都允许自动抓取

    $('#srcCheck').hidden = isNew;
    $('#srcSave').textContent = isNew ? '创建' : '保存';
    $('#srcTitle').textContent = isNew ? '添加数据源' : d?.name || '数据源';
    const pixTip = $('#srcPixivTip');
    if (pixTip) pixTip.hidden = !(d && d.id === 'pixiv');
    const pixTokenWrap = $('#srcPixTokenWrap');
    if (pixTokenWrap) {
      pixTokenWrap.hidden = !(d && d.id === 'pixiv');
      const inp = $('#srcPixToken');
      if (inp) {
        inp.value = '';
        inp.placeholder = d && d.appLoggedIn
          ? '已登录：' + (d.appUser || '') + '（留空表示不修改）'
          : '粘贴手机 Pixez 导出的 refresh_token';
      }
    }
    const apiTip = $('#srcGelApiTip');
    if (apiTip) apiTip.hidden = !(d && d.id === 'gelbooru');
    const gelCookieTip = $('#srcGelCookieTip');
    if (gelCookieTip) gelCookieTip.hidden = !(d && d.id === 'gelbooru');
    const danTip = $('#srcDanApiTip');
    if (danTip) danTip.hidden = !(d && d.id === 'danbooru');
    const danCookieTip = $('#srcDanCookieTip');
    if (danCookieTip) danCookieTip.hidden = !(d && d.id === 'danbooru');
    // G站：单独的 API Key + User ID
    const gelFields = $('#srcGelFields');
    if (gelFields) gelFields.hidden = !(d && d.id === 'gelbooru');
    if (d && d.id === 'gelbooru') {
      $('#srcGelKey').value = '';
      $('#srcGelKey').placeholder = d.apiKeySet
        ? '已保存（留空表示不修改）'
        : '可整段粘贴 &api_key=xxx&user_id=123，会自动拆开';
      $('#srcGelUser').value = d.userId || '';
    }
    // D站 与自定数据源都支持「登录名 + API Key」
    const apiFields = $('#srcApiFields');
    const wantApi = isNew || (d && d.id === 'danbooru') || (d && d.kind !== 'builtin');
    if (apiFields) apiFields.hidden = !wantApi;
    if (wantApi) {
      const cfg = state.settingsCache || {};
      $('#srcLogin').value = (d && d.login) || '';
      $('#srcApiKey').value = '';
      $('#srcApiKey').placeholder = d && d.apiKeySet
        ? '已保存（留空表示不修改）'
        : '粘贴 API Key（留空表示不用 Key，改走 Cookie）';
      $('#srcLogin').placeholder = d && d.id === 'danbooru' ? 'D站用户名（My Account 里的名字）' : '登录名（如果需要）';
      void cfg;
    }
    $('#srcSub').textContent = isNew
      ? '填好名称和网址，创建后再去网站上登录并抓 Cookie'
      : isPixiv
        ? 'P站 搜索走 App API（设置里填 refresh_token）；这里的 Cookie 只用于下载原图的兜底'
        : '点击标签打开网站，登录后把 Cookie 或 API 凭证填进来保存';
    const link = $('#srcUrl');
    if (isNew) {
      link.textContent = '—';
      link.removeAttribute('href');
      $('#srcNameInput').value = '';
      $('#srcUrlInput').value = '';
      $('#srcStatus').textContent = '未创建';
      $('#srcStatus').className = 'src-status';
      $('#srcHint').textContent = '创建后会在默认浏览器里打开这个网站，登录后把 Cookie 或 API Key 填进来保存。';
    } else {
      link.textContent = d.url;
      link.href = d.url;
      $('#srcCookie').value = '';
      $('#srcCookie').placeholder = d.cookieSet
        ? '已保存（留空表示不修改）'
        : d.id === 'pixiv'
          ? '手动粘贴 PHPSESSID 那一串 Value'
          : '手动粘贴 Cookie';
      $('#srcStatus').textContent = d.status;
      $('#srcStatus').className = 'src-status ' + (d.tone || (d.ok ? 'ok' : 'bad'));
      // Cookie 栏位下面统一显示「直连」状态
      const directEl = $('#srcDirect');
      const directTxt = $('#srcDirectText');
      if (directEl && directTxt) {
        const ok = d.direct === true;
        directEl.className = 'src-direct ' + (ok ? 'ok' : 'bad');
        directTxt.textContent = ok ? '直连：可用' : '直连：不可用（走代理或补 Cookie）';
      }
      const note = String(d.note || '').trim();
      const hintEl = $('#srcHint');
      // 备注只放额外信息；「直连可用」这类已经由上面状态行表达
      hintEl.textContent = /直连/.test(note) ? '' : note;
      hintEl.hidden = !hintEl.textContent;
    }
    $('#srcMask').hidden = false;
  }

  async function srcBusy(btn, label, fn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    try {
      await fn();
    } catch (err) {
      toast(err.message, 4000);
      $('#srcHint').textContent = err.hint || err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  // 「打开 API 页面 / 打开 My Account」现在是真正的 <a target="_blank">，不再需要 JS 绑定：
  // 有些浏览器（QQ 浏览器等）会把 window.open 当弹窗拦掉，点了像没反应。

  async function srcCheck() {
    await srcBusy($('#srcCheck'), '测试中…', async () => {
      const r = await api('/api/datasources/check', { method: 'POST', body: JSON.stringify({ id: state.srcId }) });
      state.dsList = r.list?.items || state.dsList;
      renderSources();
      openSourceDialog(state.srcId);
      $('#srcHint').textContent = `测试结果：${r.check.ok ? '可用' : '不可用'}（${r.check.note}）`;
    });
  }

  async function srcSave() {
    await srcBusy($('#srcSave'), '保存中…', async () => {
      if (state.srcId === 'new') {
        const name = $('#srcNameInput').value.trim();
        const url = $('#srcUrlInput').value.trim();
        const r = await api('/api/datasources', { method: 'POST', body: JSON.stringify({ name, url }) });
        state.dsList = r.list?.items || state.dsList;
        renderSources();
        $('#srcMask').hidden = true;
        window.open(r.item.url, '_blank', 'noopener');
        toast('已创建，去网站登录后再抓 Cookie');
        return;
      }
      const cookie = $('#srcCookie').value.trim();
      const login = $('#srcLogin')?.value.trim() || '';
      const apiKey = $('#srcApiKey')?.value.trim() || '';
      const apiShown = !$('#srcApiFields')?.hidden;

      // P站 refresh_token（弹窗里直接保存）
      const pixTokenInput = $('#srcPixToken');
      const pixTokenVal = pixTokenInput && !$('#srcPixTokenWrap')?.hidden ? pixTokenInput.value.trim() : '';
      if (pixTokenVal) {
        const r = await api('/api/pixiv-app/token', {
          method: 'POST',
          body: JSON.stringify({ refreshToken: pixTokenVal }),
        }).catch((e) => ({ ok: false, error: e.message }));
        if (r?.ok === false) {
          toast('refresh_token 无效：' + (r.error || ''), 6000);
        } else {
          toast('已保存 App API 凭据' + (r?.name ? '：' + r.name : ''), 5000);
        }
      }

      // G站 的 API Key / User ID
      const gelKeyInput = $('#srcGelKey');
      const gelKeyVal = gelKeyInput && !$('#srcGelFields')?.hidden ? gelKeyInput.value.trim() : '';
      const gelUserVal = gelKeyInput && !$('#srcGelFields')?.hidden ? ($('#srcGelUser')?.value.trim() || '') : '';
      if (gelKeyVal || gelUserVal) {
        await api('/api/datasources/api', {
          method: 'POST',
          body: JSON.stringify({ id: state.srcId, apiKey: gelKeyVal, userId: gelUserVal }),
        }).catch(() => {});
      }

      // 先存 API 凭证（有填才存），再存 Cookie；两者都可以只填一个
      if (apiShown && (login || apiKey)) {
        const saved = await api('/api/datasources/api', {
          method: 'POST',
          body: JSON.stringify({ id: state.srcId, login, apiKey }),
        }).catch(() => null);
        if (saved?.hint) toast(saved.hint, 6000);
        else if (saved?.loginResolved) toast('已用 API Key 自动识别登录名：' + saved.login, 5000);
      }

      if (!cookie) {
        if ((apiShown && (login || apiKey)) || gelKeyVal || gelUserVal || pixTokenVal) {
          const list = await api('/api/datasources');
          state.dsList = list.items || state.dsList;
          renderSources();
          toast('已保存 API 凭证');
          $('#srcMask').hidden = true;
          return;
        }
        // 留空 = 不改动已保存的 Cookie（避免误清）
        toast('Cookie 未修改');
        $('#srcMask').hidden = true;
        return;
      }
      const r = await api('/api/datasources/cookie', {
        method: 'POST',
        body: JSON.stringify({ id: state.srcId, cookie }),
      });
      state.dsList = r.list?.items || state.dsList;
      renderSources();
      openSourceDialog(state.srcId);
      $('#srcHint').textContent = r.check ? `已保存并测试：${r.check.ok ? '可用' : '不可用'}` : '已保存';
      toast('已保存');
    });
  }

  async function srcRemove() {
    await srcBusy($('#srcRemove'), '删除中…', async () => {
      const r = await api('/api/datasources?id=' + encodeURIComponent(state.srcId), { method: 'DELETE' });
      state.dsList = r.list?.items || state.dsList;
      renderSources();
      $('#srcMask').hidden = true;
      toast('已删除');
    });
  }

  /* ------------------------------------------------------------ 新作品自动刷新 */

    // 自动刷新间隔：默认 60 秒，可在齿轮里改（60/120/300/600）
  const AUTO_REFRESH_OPTIONS = [60000, 120000, 300000, 600000];
  function refreshMs() {
    const v = Number(localStorage.getItem('wx_refresh_ms') || 60000);
    return AUTO_REFRESH_OPTIONS.includes(v) ? v : 60000;
  }
  function fmtMs(ms) {
    return ms >= 60000 ? Math.round(ms / 1000) + ' 秒' : Math.round(ms / 1000) + ' 秒';
  }

  function syncAutoRefreshUI() {
    const btn = $('#autoRefreshBtn');
    if (!btn) return;
    btn.classList.toggle('on', Boolean(state.autoRefresh));
    btn.title = state.autoRefresh
      ? `每 ${fmtMs(refreshMs())} 自动检查有没有新作品，点一下关掉`
      : `自动刷新已关闭，点一下开启（每 ${fmtMs(refreshMs())}）`;
  }

  // 从别的标签页切回来时，分类区如果空了就补渲染一次
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    const box = $('#homeTagCats');
    if (!box || box.hidden || !box.querySelector('.cat-row')) renderHomeCats(true);
  });

  function startAutoRefresh() {
    clearInterval(state.refreshTimer);
    syncAutoRefreshUI();
    if (!state.autoRefresh) return;
    state.refreshTimer = setInterval(checkNewPosts, refreshMs());
  }

  function setAutoRefresh(on, quiet = false) {
    state.autoRefresh = Boolean(on);
    localStorage.setItem('wx_autorefresh', state.autoRefresh ? '1' : '0');
    startAutoRefresh();
    if (!quiet) toast(state.autoRefresh ? `自动刷新已开启：每 ${fmtMs(refreshMs())} 检查一次` : '自动刷新已关闭');
  }

  function showNewPill(count) {
    const pill = $('#newPill');
    $('#newPillCount').textContent = String(count);
    pill.hidden = false;
  }

  async function manualRefresh() {
    const btn = $('#refreshBtn');
    if (!btn || btn.classList.contains('busy')) return;
    btn.classList.add('busy');
    btn.disabled = true;
    try {
      cacheClear(); // 手动刷新不吃任何缓存
      state.forceFresh = true;
      if (state.loading) {
        // 正在跑的那轮先掐掉，改成刷新
        try { state.searchAbort?.abort(); } catch { /* 忽略 */ }
        state.pendingSearch = true;
        toast('正在刷新…');
        return;
      }
      await doSearch();
      if (state.aiFilter !== 'all') await fillAi();
      toast('已刷新');
    } catch (err) {
      toast('刷新失败：' + err.message);
    } finally {
      btn.classList.remove('busy');
      btn.disabled = false;
    }
  }

  async function checkNewPosts() {
    if (!state.autoRefresh) return;
    if (state.view !== 'search') return;
    if (state.refreshing) return;
    if (document.visibilityState !== 'visible') return;
    if (!state.posts.length) return; // 还没搜过就等用户先搜
    const atTop = window.scrollY < 240;
    state.refreshing = true;
    try {
      const data = await api('/api/search?' + searchParams(1) + '&nocache=1');
      state.lastRefresh = { at: Date.now(), fetched: (data.posts||[]).length, atTop };
      const existing = new Set(state.posts.map((p) => p.uid));
      const fresh = (data.posts || []).filter((p) => !existing.has(p.uid));
      state.lastRefresh.fresh = fresh.length;
      if (!fresh.length) {
        $('#newPill').hidden = true;
        return;
      }
      // 新作品挤到最前面
      state.posts = fresh.concat(state.posts);
      if (state.sort !== 'popular' && state.sort !== 'likes') {
        // 最新排序：新图直接塞到卡片区最前面，不用等用户点
        const keep = window.scrollY;
        renderCards($('#grid'), state.posts);
        if (!atTop) window.scrollTo({ top: keep, behavior: 'instant' });
        $('#newPill').hidden = true;
        toast(`新增 ${fresh.length} 张新作品`);
      } else if (atTop) {
        renderCards($('#grid'), state.posts);
        $('#newPill').hidden = true;
        toast(`新增 ${fresh.length} 张新作品`);
      } else {
        state.pendingNew = fresh;
        showNewPill(fresh.length);
      }
    } catch {
      /* 网络抖动就跳过这一轮 */
    } finally {
      state.refreshing = false;
    }
  }

  function flushNewPosts() {
    if (!state.pendingNew.length) return;
    state.pendingNew = [];
    $('#newPill').hidden = true;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    renderCards($('#grid'), state.posts);
  }

  /* ------------------------------------------------------------ 状态 */

  function applyStatus(data) {
    state.status = data;
    loadSources();
    const t = data.tags || {};
    $('#tagIndexInfo').textContent = t.loaded ? `AItag 词库 ${Number(t.count).toLocaleString()} 条` : t.error ? '词库加载失败' : '词库加载中…';
    syncSourceSeg();
  }

  function syncSourceSeg() {
    // 顶栏分段已移除；源开关在左侧数据源面板，状态点由 renderSources() 维护
  }

  async function refreshStatus() {
    try {
      applyStatus(await api('/api/status'));
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ 联想 */

  let suggestItems = [];
  let suggestIdx = -1;
  const doSuggest = debounce(async () => {
    const q = $('#searchInput').value.trim();
    const box = $('#suggest');
    if (!q) {
      box.hidden = true;
      return;
    }
    try {
      const data = await api(`/api/tags/search?q=${encodeURIComponent(q)}&limit=10`);
      suggestItems = data.items || [];
      if (!suggestItems.length) {
        box.hidden = true;
        return;
      }
      suggestIdx = -1;
      box.innerHTML = suggestItems
        .map(
          (t, i) => `<div class="suggest-item" data-i="${i}">
            <span class="tag ${tagClass(t.cat)}"><b>${esc(t.name)}</b></span>
            <span>${esc(t.cn || '')}</span>
            <em>${Number(t.count || 0).toLocaleString()}</em>
          </div>`
        )
        .join('');
      box.hidden = false;
      $$('.suggest-item', box).forEach((el) =>
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          pickSuggest(Number(el.dataset.i));
        })
      );
    } catch {
      box.hidden = true;
    }
  }, 180);

  function pickSuggest(i) {
    const t = suggestItems[i];
    if (!t) return;
    $('#suggest').hidden = true;
    searchTag(t.name);
  }

  /* ------------------------------------------------------------ 事件绑定 */

  function bind() {
    $$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));

    const sideToggle = $('#sideToggle');
    if (sideToggle) sideToggle.addEventListener('click', toggleSidebar);

    $$('#cfgUiFont button').forEach((b) =>
      b.addEventListener('click', () => setUiScale(Number(b.dataset.scale) || 1))
    );

    $('#searchInput').addEventListener('input', () => {
      const v = $('#searchInput').value;
      $('#clearBtn').hidden = !v;
      doSuggest();
      // 作者模式：把 @作者名 删空（或改成别的关键词）就退出，回到原标题/分区
      if (state.author && !v.trim()) {
        const back = state.authorPrevQ;
        state.author = null;
        state.authorPrevQ = '';
        state.q = '';
        renderFilterBar();
        if (back) {
          state.q = back;
          $('#searchInput').value = back;
          doSearch();
        } else if (filterTags().length) queueSearch();
        else backToHome();
        return;
      }
      // 清空搜索栏：没有其他筛选条件就退回首页默认流
      if (!v.trim() && state.q && !filterTags().length) {
        state.q = '';
        backToHome();
      }
    });
    $('#searchInput').addEventListener('keydown', (e) => {
      const box = $('#suggest');
      if (!box.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const n = suggestItems.length;
        suggestIdx = (suggestIdx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        $$('.suggest-item', box).forEach((el, i) => el.classList.toggle('on', i === suggestIdx));
        return;
      }
      if (e.key === 'Enter') {
        box.hidden = true;
        if (suggestIdx >= 0 && suggestItems[suggestIdx]) return pickSuggest(suggestIdx);
        const typed = $('#searchInput').value.trim();
        // 「@作者名」= 只看这个作者的作品
        if (typed.startsWith('@')) { openAuthor(typed.slice(1)); return; }
        state.author = null;
        state.q = typed;
        renderFilterBar();
        switchView('search');
        doSearch();
      }
      if (e.key === 'Escape') box.hidden = true;
    });
    $('#clearBtn').addEventListener('click', () => {
      const hadFilters = filterTags().length > 0;
      const hadAuthor = Boolean(state.author);
      $('#searchInput').value = '';
      state.q = '';
      state.author = null;
      $('#clearBtn').hidden = true;
      $('#suggest').hidden = true;
      $('#searchInput').focus();
      renderFilterBar();
      // 刚才是作者模式：清空就退回默认流（有标签筛选则按标签重搜）
      if (hadAuthor) {
        const back = state.authorPrevQ;
        state.authorPrevQ = '';
        if (back) {
          state.q = back;
          $('#searchInput').value = back;
          doSearch();
        } else if (hadFilters) queueSearch();
        else backToHome();
        return;
      }
      if (!hadFilters) backToHome();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-wrap')) $('#suggest').hidden = true;
    });

    $('#ratingSel').addEventListener('change', (e) => {
      state.rating = e.target.value;
      doSearch();
    });
    $('#sortSel').addEventListener('change', (e) => {
      state.sort = e.target.value;
      doSearch();
    });
    $('#loadMoreBtn').addEventListener('click', () => doSearch({ append: true }));
    $('#densityBtn').addEventListener('click', () => {
      state.density = state.density === 'dense' ? 'comfort' : 'dense';
      applyDensity();
      ensureRows(5);
    });

    $('#grid').addEventListener('click', (e) => {
      // 作者名是 <a target=_blank>：让浏览器自己开主页，别顺手打开详情
      if (e.target.closest('.author-link')) return;
      // 卡片上的「同作者」小按钮 → 只看这个作者的作品
      const sameBtn = e.target.closest('.card-author-btn');
      if (sameBtn) {
        e.preventDefault();
        e.stopPropagation();
        openAuthor(sameBtn.dataset.author, sameBtn.dataset.authorId);
        return;
      }
      const card = e.target.closest('.card');
      if (!card) return;
      if (card.dataset.series) return openCollection(card.dataset.series);
      // 多页作品直接进大图查看器，在里面用左右箭头/方向键翻这一组的图
      if (card.dataset.pages) {
        const p = state.posts.find((x) => x.uid === card.dataset.pages);
        return openDetail(p?.source, p?.id);
      }
      if (card.dataset.posts) return openPosts(card.dataset.posts);
      openDetail(card.dataset.source, card.dataset.id);
    });
    $('#favGrid').addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (!card) return;
      openDetail(card.dataset.source, card.dataset.id);
    });

    $('#modalClose').addEventListener('click', closeModal);
    // 更新提示：点绿色胶囊弹覆盖更新说明；设置里也能手动查
    $('#repoUpdateBadge')?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openUpdateDialog(); });
    $('#updateClose')?.addEventListener('click', () => ($('#updateMask').hidden = true));
    $('#updateMask')?.addEventListener('click', (e) => { if (e.target.id === 'updateMask') $('#updateMask').hidden = true; });
    $('#checkUpdateBtn')?.addEventListener('click', () => checkRepoUpdate({ manual: true }));
  $('#updateApply')?.addEventListener('click', () => runOneClickUpdate());
    // 自动刷新开关 / 手动刷新 / 「有新作品」胶囊：之前漏了绑定，点了没反应
    $('#autoRefreshBtn')?.addEventListener('click', () => setAutoRefresh(!state.autoRefresh));

  // 齿轮：选择自动刷新间隔（60/120/300/600 秒）
  const gearBtn = $('#refreshGearBtn');
  const gearMenu = $('#refreshMenu');
  const syncGear = () => {
    if (!gearMenu) return;
    const cur = refreshMs();
    $$('.rm-item', gearMenu).forEach((b) => b.classList.toggle('on', Number(b.dataset.ms) === cur));
    if (gearBtn) {
      gearBtn.title = `设置自动刷新间隔（当前 ${fmtMs(cur)}）`;
      gearBtn.setAttribute('aria-expanded', String(!gearMenu.hidden));
    }
  };
  gearBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!gearMenu) return;
    gearMenu.hidden = !gearMenu.hidden;
    syncGear();
  });
  gearMenu?.addEventListener('click', (e) => {
    const item = e.target.closest('.rm-item');
    if (!item) return;
    e.stopPropagation();
    localStorage.setItem('wx_refresh_ms', item.dataset.ms);
    gearMenu.hidden = true;
    startAutoRefresh();
    syncGear();
    toast(`自动刷新间隔已设为 ${fmtMs(Number(item.dataset.ms))}`);
  });
  document.addEventListener('click', (e) => {
    if (!gearMenu || gearMenu.hidden) return;
    if (gearMenu.contains(e.target) || e.target.closest('#refreshGearBtn')) return;
    gearMenu.hidden = true;
    syncGear();
  });
  syncGear();
    $('#refreshBtn')?.addEventListener('click', () => manualRefresh());
    $('#newPill')?.addEventListener('click', () => {
      if (!state.pendingNew?.length) return;
      state.posts = state.pendingNew.concat(state.posts);
      state.pendingNew = [];
      renderCards($('#grid'), state.posts);
      $('#newPill').hidden = true;
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    // AI 作品三联开关（不显示 AI / 默认 / 只看 AI）：本地即时过滤，不重新拉图
    $('#aiSwitch')?.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-ai]');
      if (!b) return;
      const next = b.dataset.ai;
      if (next === state.aiFilter) return;
      state.aiFilter = next;
      $$('#aiSwitch button').forEach((x) => x.classList.toggle('on', x === b));
      // 先把现有卡片按新条件物理删一遍（state 和 DOM 都删），再让服务端按「最新/热门」重新搜一轮
      if (next !== 'all') state.posts = state.posts.filter(aiPass);
      renderCards($('#grid'), state.posts);
      $('#empty').hidden = state.posts.length > 0;
      $('#loadMoreBtn').hidden = !state.hasMore;
      updateGridEnd();
      queueSearch();
    });
    // 侧栏「更新说明」：点一下常驻，点小窗口外面（或按 Esc）才关
    const clBox = $('#changelog');
    const clPop = $('#changelogPop');
    const clBtn = $('#changelogBtn');
    if (clBox && clPop && clBtn) {
      // 侧栏有 zoom，弹层挂到 body 上再用 position:fixed 定位，避免被卡片区盖住
      document.body.appendChild(clPop);
      const place = () => {
        const r = clBtn.getBoundingClientRect();
        const w = clPop.offsetWidth || 300;
        const h = clPop.offsetHeight || 280;
        let left = r.right + 10;
        if (left + w > window.innerWidth - 8) left = Math.max(8, r.left - w - 10);
        let top = r.top - 8;
        if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
        clPop.style.left = left + 'px';
        clPop.style.top = top + 'px';
      };
      const openCl = () => {
        clPop.hidden = false;
        clBtn.setAttribute('aria-expanded', 'true');
        place();
      };
      const closeCl = () => {
        clPop.hidden = true;
        clBtn.setAttribute('aria-expanded', 'false');
      };
      clBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (clPop.hidden) openCl();
        else closeCl();
      });
      // 点小窗口内部不关，点外面才关
      clPop.addEventListener('click', (e) => e.stopPropagation());
      document.addEventListener('click', (e) => {
        if (clPop.hidden) return;
        if (clBox.contains(e.target) || clPop.contains(e.target)) return;
        closeCl();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !clPop.hidden) closeCl();
      });
      window.addEventListener('resize', () => {
        if (!clPop.hidden) place();
      });
    }
    // 详情里点作者名 → 关掉详情，进「同作者」结果（作者主页走独立的「作者主页」按钮）
    $('#detailMeta').addEventListener('click', (e) => {
      const b = e.target.closest('.meta-author');
      if (!b) return;
      e.preventDefault();
      closeModal();
      openAuthor(b.dataset.author, b.dataset.authorId);
    });
    $('#tagPickClose')?.addEventListener('click', () => ($('#tagPickMask').hidden = true));
    $('#tagPickMask')?.addEventListener('click', (e) => {
      if (e.target.id === 'tagPickMask') $('#tagPickMask').hidden = true;
    });
    $('#tagPickInput')?.addEventListener('input', (e) => {
      const v = e.target.value.trim();
      if (pickTab === 'pixiv') pickSearchPixiv(v);
      else pickSearch(v);
    });
    $$('.pk-tab').forEach((b) =>
      b.addEventListener('click', () => {
        pickTab = b.dataset.tab;
        $$('.pk-tab').forEach((x) => x.classList.toggle('on', x === b));
        const input = $('#tagPickInput');
        if (input) {
          input.placeholder =
            pickTab === 'pixiv'
              ? '搜 P站标签，中文日文都行，例如：初音ミク / 女の子'
              : '搜中文或英文名，例如：猫耳 / cat_ears';
        }
        const v = input?.value.trim() || '';
        if (pickTab === 'pixiv') pickSearchPixiv(v);
        else pickSearch(v);
      })
    );
    $('#modalMask').addEventListener('click', (e) => {
      if (e.target.id === 'modalMask') closeModal();
    });
    $('#prevImg').addEventListener('click', () => stepPage(-1));
    $('#nextImg').addEventListener('click', () => stepPage(1));
    $('#favBtn').addEventListener('click', toggleFavorite);

    $('#sendToWorkbench').addEventListener('click', () => {
      const p = state.current;
      if (!p) return;
      state.wb.tab = 'positive';
      $$('.wb-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.wb === 'positive'));
      wbAdd((p.tags || []).map((t) => t.en || t.name));
      wbOpen();
      toast(`已发送 ${p.tags?.length || 0} 个标签到工作台`);
    });
    $('#copyTags').addEventListener('click', () => {
      const p = state.current;
      if (!p) return;
      copy((p.tags || []).map((t) => t.name).join(', '));
    });
    $('#copyPrompt').addEventListener('click', () => {
      const p = state.current;
      if (!p) return;
      const groups = groupTags(p.tags);
      const order = [4, 3, 0, 1, 5];
      const list = order.flatMap((c) => (groups.get(c) || []).map((t) => t.en || t.name));
      copy(list.join(', '));
    });

    $('#workbenchBtn').addEventListener('click', () => {
      if ($('#workbench').hidden) wbOpen();
      else $('#workbench').hidden = true;
    });
    $('#wbClose').addEventListener('click', () => ($('#workbench').hidden = true));
    $$('.wb-tabs button').forEach((b) =>
      b.addEventListener('click', () => {
        state.wb.tab = b.dataset.wb;
        $$('.wb-tabs button').forEach((x) => x.classList.toggle('on', x === b));
        wbRender();
      })
    );
    $('#wbText').addEventListener('input', () => {
      const parts = $('#wbText')
        .value.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (state.wb.tab === 'positive') state.wb.pos = parts;
      else state.wb.neg = parts;
      $('#wbFoot').textContent = `${parts.length} 个标签 · ${$('#wbText').value.length} 字符`;
    });
    $('#wbNai').addEventListener('change', (e) => {
      state.wb.nai = e.target.checked;
      wbRender();
    });
    $('#wbCopy').addEventListener('click', () => copy($('#wbText').value));
    $('#wbClear').addEventListener('click', () => {
      if (state.wb.tab === 'positive') state.wb.pos = [];
      else state.wb.neg = [];
      wbRender();
    });

    $('#libSearch').addEventListener(
      'input',
      debounce(() => {
        lib.q = $('#libSearch').value.trim();
        lib.page = 1;
        fetchLib(true);
      }, 220)
    );
    $('#libSort').addEventListener('change', () => {
      lib.sort = $('#libSort').value;
      lib.page = 1;
      fetchLib(true);
    });
    $('#libMore').addEventListener('click', () => {
      lib.page += 1;
      fetchLib(false);
    });
    $('#libChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.lib-chip');
      if (chip) searchTag(chip.dataset.tag);
    });

    $('#srcSave').addEventListener('click', srcSave);
    $('#srcCheck').addEventListener('click', srcCheck);
    $('#srcRemove').addEventListener('click', srcRemove);
    $('#srcCancel').addEventListener('click', () => ($('#srcMask').hidden = true));
    $('#srcClose').addEventListener('click', () => ($('#srcMask').hidden = true));
    $('#srcMask').addEventListener('click', (e) => {
      if (e.target.id === 'srcMask') $('#srcMask').hidden = true;
    });
    $('#srcOpen').addEventListener('click', async () => {
      const d = (state.dsList || []).find((x) => x.id === state.srcId);
      const url = d?.url || $('#srcUrl').href;
      if (!url) return;
      const btn = $('#srcOpen');
      btn.disabled = true;
      try {
        await api('/api/datasources/open', { method: 'POST', body: JSON.stringify({ id: state.srcId }) });
        $('#srcHint').textContent = '已在你的浏览器里打开：登录后把 Cookie 或 API 凭证填进来保存。';
      } catch (err) {
        // 起不来就退回普通浏览器
        window.open(url, '_blank', 'noopener');
        $('#srcHint').textContent = '已用默认浏览器打开；登录后把 Cookie 或 API 凭证填进来保存。';
      } finally {
        btn.disabled = false;
      }
    });
    $('#saveSettings')?.addEventListener('click', () => { saveSettings(); });

  $('#clearCacheBtn').addEventListener('click', async () => {
      const btn = $('#clearCacheBtn');
      btn.disabled = true;
      try {
        const r = await api('/api/cache/clear', { method: 'POST', body: JSON.stringify({}) });
        toast(`已清空 ${r.removed} 个缓存文件，释放 ${fmtBytes(r.freedBytes || 0)}`);
        refreshCacheInfo();
      } catch (err) {
        toast('清空失败：' + err.message);
      } finally {
        btn.disabled = false;
      }
    });
    $$('.clear-key').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const [group, field] = btn.dataset.clear.split('.');
        btn.disabled = true;
        try {
          await api('/api/settings', { method: 'POST', body: JSON.stringify({ [group]: { [field]: '' } }) });
          toast('已清除');
          await loadSettings();
          refreshStatus();
        } catch (err) {
          toast('清除失败：' + err.message);
        } finally {
          btn.disabled = false;
        }
      })
    );
    /* P站 App API 登录（免 Cloudflare） */
    const refreshAppState = async () => {
      const st = await api('/api/pixiv-app/status').catch(() => ({ loggedIn: false }));
      const el = $('#pixivAppState');
      if (el) {
        el.textContent = st.loggedIn ? '已登录' + (st.user ? '：' + st.user : '') : '未登录';
        el.className = 'key-state' + (st.loggedIn ? ' ok' : '');
      }
      const info = $('#pixivDictInfo');
      if (info) info.textContent = '本地词典已收录 ' + (st.dictSize || 0) + ' 条 P站 标签';
    };
    $('#pixivAppTokenSave')?.addEventListener('click', async () => {
      const token = $('#pixivAppToken')?.value.trim();
      if (!token) return toast('先粘贴 refresh_token');
      try {
        const d = await api('/api/pixiv-app/refresh-token', { method: 'POST', body: JSON.stringify({ token }) });
        if (!d.ok) throw new Error(d.error || '保存失败');
        $('#pixivAppToken').value = '';
        toast('已保存' + (d.user ? '，账号：' + d.user : ''));
        refreshAppState();
        loadSettings();
      } catch (err) {
        toast('保存失败：' + err.message);
      }
    });

    refreshAppState();

    $('#probeBtn').addEventListener('click', probe);
    $('#syncTags').addEventListener('click', async () => {
      toast('正在重新同步词库，约需 10~30 秒…', 4000);
      try {
        const data = await api('/api/tags/sync', { method: 'POST' });
        toast(`词库已更新：${data.tags.count.toLocaleString()} 条`);
        refreshStatus();
      } catch (err) {
        toast('同步失败：' + err.message);
      }
    });

    $('#colClose').addEventListener('click', () => ($('#colMask').hidden = true));
    $('#colMask').addEventListener('click', (e) => {
      if (e.target.id === 'colMask') $('#colMask').hidden = true;
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('#colMask').hidden) return ($('#colMask').hidden = true);
        if (!$('#modalMask').hidden) return closeModal();
        if (!$('#workbench').hidden) return ($('#workbench').hidden = true);
      }
      if (e.key === '/' && !/input|textarea/i.test(document.activeElement.tagName)) {
        e.preventDefault();
        $('#searchInput').focus();
      }
      if (!$('#modalMask').hidden && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        stepPage(e.key === 'ArrowRight' ? 1 : -1);
      }
    });

    let ticking = false;
    window.addEventListener('scroll', () => {
      if (ticking || state.view !== 'search') return;
      ticking = true;
      requestAnimationFrame(() => {
        const nearBottom = window.innerHeight + window.scrollY > document.documentElement.scrollHeight - 600;
        if (state.holdAppendUntil && Date.now() < state.holdAppendUntil) return;
    if (nearBottom && state.hasMore && !state.loading) doSearch({ append: true });
        ticking = false;
      });
    });
  }

  function copy(text) {
    if (!text) return toast('没有可复制的内容');
    navigator.clipboard
      .writeText(text)
      .then(() => toast(`已复制 ${text.length} 个字符`))
      .catch(() => toast('复制失败，请手动选择'));
  }

  /* ------------------------------------------------------------ 启动 */

  /** 版本号比较：1.0.10 > 1.0.9 */
  function cmpVer(a, b) {
    const pa = String(a || '').split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '').split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  /** 项目库有新版本时，在侧栏「项目库」右边亮一个绿色小提示，点开是覆盖更新说明 */
  function openUpdateDialog() {
    const info = state.updateInfo;
    if (!info) return;
    const verEl = $('#updateVer');
    if (verEl) verEl.textContent = info.latest;
    const curEl = $('#updateCur');
    if (curEl) curEl.textContent = `当前 ${info.local} → 最新 ${info.latest}`;
    const dl = $('#updateDownload');
    if (dl) dl.href = info.download || info.url || 'https://github.com/big-fat-fish-agent/wanxiang-juhe/releases';
    const rp = $('#updateRepo');
    if (rp) rp.href = info.url || 'https://github.com/big-fat-fish-agent/wanxiang-juhe';
    const mask = $('#updateMask');
    if (mask) mask.hidden = false;
  }

  /** 一键更新：调服务端跑 update.ps1，页面轮询到新版本后自动刷新 */
  async function runOneClickUpdate() {
    const btn = $('#updateApply');
    const st = $('#updateStatus');
    const setSt = (t, bad) => {
      if (!st) return;
      st.hidden = false;
      st.textContent = t;
      st.style.color = bad ? '#e5484d' : '';
    };
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在更新…';
    }
    setSt('正在让服务端下载最新包并覆盖，约 10–30 秒，别关页面…');
    const before = (await api('/api/version').catch(() => ({}))).build || '';
    try {
      const r = await api('/api/update-apply', { method: 'POST', timeout: 60000 });
      if (!r?.ok) throw new Error(r?.error || '服务端拒绝了更新请求');
    } catch (err) {
      setSt('更新启动失败：' + err.message, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '一键更新（自动下载并重启）';
      }
      return;
    }
    let tries = 0;
    let sawDown = false;
    const timer = setInterval(async () => {
      tries += 1;
      try {
        const v = await api('/api/version', { timeout: 6000 });
        if (!v?.build) throw new Error('空响应');
        if (!sawDown && v.build && v.build === before && tries < 4) {
          setSt('服务正在重启…');
          return;
        }
        const html = await fetch('/', { cache: 'no-store' }).then((x) => x.text());
        const ver = (html.match(/app\.js\?v=([0-9a-zA-Z]+)/) || [])[1] || '';
        setSt('更新完成（' + (ver || v.build) + '），正在刷新页面…');
        clearInterval(timer);
        setTimeout(() => location.replace('/?t=' + Date.now()), 800);
      } catch {
        sawDown = true;
        setSt('服务正在重启…');
      }
      if (tries > 60) {
        clearInterval(timer);
        setSt('等太久了：可能没装上，请手动双击「一键更新.bat」', true);
        if (btn) {
          btn.disabled = false;
          btn.textContent = '一键更新（自动下载并重启）';
        }
      }
    }, 2000);
  }

  async function checkRepoUpdate({ manual = false } = {}) {
    const badge = $('#repoUpdateBadge');
    try {
      const [ver, up] = await Promise.all([api('/api/version'), api('/api/update-check')]);
      if (!up || !up.ok || !up.latest) {
        if (manual) toast('检查更新失败：' + (up?.error || '网络或代理不通'));
        return;
      }
      const local = String(ver?.build || '');
    const tagEl = document.getElementById('buildTag');
    if (tagEl) {
      const src = document.querySelector('script[src*="app.js"]')?.src || '';
      const asset = (src.match(/[?&]v=([^&]+)/) || [])[1] || '';
      tagEl.textContent = 'v' + local + (asset ? ' · ' + asset : '');
      tagEl.title = '服务端构建 ' + local + ' · 前端资源 ' + (asset || '未带版本');
    }
      state.updateInfo = {
        latest: up.latest,
        local,
        download: up.download || '',
        url: up.url || 'https://github.com/big-fat-fish-agent/wanxiang-juhe',
      };
      if (!local || cmpVer(up.latest, local) <= 0) {
        if (badge) badge.hidden = true;
        if (manual) toast('已是最新版 ' + (local || up.latest));
        return;
      }
      if (badge) {
        badge.hidden = false;
        badge.textContent = '有更新 ' + up.latest;
        const link = badge.closest('.nav-item');
        if (link) {
          link.title = `项目库有新版本 ${up.latest}（当前 ${local}）：点开看覆盖更新步骤`;
          link.dataset.tip = link.title;
        }
      }
      if (manual) openUpdateDialog();
    } catch (err) {
      /* 没网 / 代理不通就算了，不打扰用户 */
      if (manual) toast('检查更新失败：' + err.message);
    }
  }

  async function boot() {
    applySidebar();
    applyUiScale();
    bind();
    bindSpellView();
    bindInvert();
    applyDensity();
    setupInfiniteScroll();
    startAutoRefresh();
    renderRecent();
    await loadFavorites();
    refreshStatus();
    // 标签分类常驻：不等搜索结果，开页就先渲染出来
    renderHomeCats(true);
    const params = new URLSearchParams(location.search);
    if (params.get('q')) {
      state.q = params.get('q');
      $('#searchInput').value = state.q;
      $('#clearBtn').hidden = false;
    }
    doSearch();
    // 开机后查一次有没有新版本，之后每 6 小时再查；失败了不吵人
    checkRepoUpdate();
    setInterval(checkRepoUpdate, 6 * 3600 * 1000);
  }

  window.__wx = { state, checkNewPosts, flushNewPosts, renderCards, openDetail, stepPage, runSpell };

  boot();
})();
