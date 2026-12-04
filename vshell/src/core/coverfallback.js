/* ============================================================
 * coverfallback — 封面兜底：视频首帧（v0.6.216 · 用户裁定）
 *
 * 背景：有些封面**在站点/CDN 侧就取不到**（2026-09-28 实测 91n/17c：用 API 现拉的
 *   最新签名直连 CDN 仍 `ECONNRESET` 6/6，而同批另一条 200 6/6；备用图
 *   `pre_enc_img` 同样不可得）→ 这类卡永远等不到 CDN 封面，只剩「从视频流抓一帧」。
 *
 * 用户裁定：**只对可见的失败卡**做、**每页限量**、**结果缓存**。
 *   抓帧：detached <video>（★本环境**挂到 DOM 的 video 拿不到资源选择** —— 见
 *     v0.6.194 教训：networkState/readyState 恒 0，detached 立刻 loadeddata）
 *     → m3u8 走 hls.js（分片 AES-128 由 hls.js 自行取 key）
 *     → seek 到 10%（或 ≤5s）→ canvas 16:9 居中裁切（不拉伸）
 *     → JPEG dataURL（可持久化；72%→60% 质量压体积）
 *   缓存：V.store 'coverFallback' = { '<src>|<id>': {u, at} }，LRU 上限 MAX_STORE
 *   限量：每「页」(pageKey = location.hash) 最多 CAP 张；串行执行（不抢带宽/不抢解码）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var CAP = 12;          // 每页最多兜底张数（用户裁定「每页限量」）
  var MAX_STORE = 60;    // 持久缓存条数（320×180 JPEG q0.6 ≈ 8-20KB/条，LRU 淘汰）
  var GRAB_TIMEOUT = 15000;
  var THUMB_W = 320, THUMB_H = 180, THUMB_AR = THUMB_W / THUMB_H;
  var STORE_KEY = 'coverFallback';

  var cache = null;      // { key: {u, at} }
  var pageKey = '';
  var used = 0;          // 本页已抓张数
  var queue = [];
  var busy = false;
  var tried = {};        // 本会话试过的 key（失败不重试，防抖动循环）

  function load() {
    if (cache) return cache;
    cache = {};
    try {
      var raw = V.store && V.store.get ? V.store.get(STORE_KEY) : null;
      if (raw && typeof raw === 'object') cache = raw;
    } catch (e) { cache = {}; }
    return cache;
  }
  function save() {
    if (!V.store || !V.store.set) return;
    try {
      var keys = Object.keys(cache);
      if (keys.length > MAX_STORE) {
        keys.sort(function (a, b) { return (cache[a].at || 0) - (cache[b].at || 0); })
          .slice(0, keys.length - MAX_STORE).forEach(function (k) { delete cache[k]; });
      }
      V.store.set(STORE_KEY, cache);
    } catch (e) { /* noop */ }
  }
  function ck(item) { return String((item && item.sourceId) || '') + '|' + String((item && item.id) || ''); }
  function cached(item) {
    var e = load()[ck(item)];
    return e && e.u ? e.u : '';
  }
  function put(item, url) {
    load()[ck(item)] = { u: url, at: Date.now() };
    save();
  }

  /** 可见性：卡在视口内（含 1 屏余量）且已挂到文档 */
  function visible(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    var vh = window.innerHeight || 800, vw = window.innerWidth || 1200;
    return r.bottom > -vh * 0.5 && r.top < vh * 1.5 && r.right > 0 && r.left < vw;
  }

  /** 该条目的可抓流地址（blob 本地文件 / DASH 不做） */
  function playUrl(item) {
    var ad = null;
    try { ad = V.siteAdapters.adapterFor(item.sourceId); } catch (e) { ad = null; }
    if (!ad || typeof ad.getPlayInfo !== 'function') return Promise.resolve(null);
    return Promise.resolve(ad.getPlayInfo(item.id)).then(function (pi) {
      if (!pi) return null;
      var url = pi.url || (pi.durl && pi.durl[0] && pi.durl[0].url) || '';
      if (!url || /^blob:/i.test(url)) return null;
      if (/^data:/i.test(url)) return null;
      if (!pi.url && pi.video) return null;                 // DASH：代价太大，不做
      return { url: url, hls: pi.hls === true || pi.type === 'hls' };
    }).catch(function () { return null; });
  }

  /** detached <video> 取一帧 → JPEG dataURL */
  // v0.6.217：**黑帧判定**。片头常是黑场/淡入（91n/17c 尤甚），10% 位置抓到全黑
  // 就等于给用户一张黑封面（比占位层更糟：占位层至少有渐变+图标）。故抓到的帧
  // 先下采样判 luma 均值/标准差，疑似黑场就换位置（10%→35%→60%）再抓，全黑则
  // 返回 '' 保留占位。
  var SEEK_FRACS = [0.1, 0.35, 0.6];
  function lumaStats(cv) {
    try {
      var p = document.createElement('canvas');
      p.width = 32; p.height = 18;
      var px = p.getContext('2d');
      px.drawImage(cv, 0, 0, 32, 18);
      var d = px.getImageData(0, 0, 32, 18).data;
      var n = 0, s = 0, s2 = 0;
      for (var i = 0; i < d.length; i += 4) {
        var l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        s += l; s2 += l * l; n++;
      }
      var mean = s / n;
      return { mean: mean, sd: Math.sqrt(Math.max(0, s2 / n - mean * mean)) };
    } catch (e) { return null; }
  }
  function isBlackish(st) {
    if (!st) return false;               // 统计失败 → 不判黑（宁可给图也别空）
    return st.mean < 18 && st.sd < 8;    // 近黑且几乎无纹理
  }
  function frameOf(src, hlsHint) {
    return new Promise(function (resolve) {
      var v = document.createElement('video');   // ★必须 detached（见文件头注释）
      var hls = null, done = false, tm = 0, seekWatch = 0, seekIdx = 0;
      function clearSeekWatch() { if (seekWatch) { clearTimeout(seekWatch); seekWatch = 0; } }
      function finish(u) {
        if (done) return;
        done = true;
        clearSeekWatch();
        if (tm) clearTimeout(tm);
        try { if (hls) hls.destroy(); } catch (e) { /* noop */ }
        try { v.removeAttribute('src'); v.load(); } catch (e) { /* noop */ }
        resolve(u || '');
      }
      tm = setTimeout(function () { finish(''); }, GRAB_TIMEOUT);
      function capture() {
        clearSeekWatch();
        var w = 0, h = 0;
        try { w = v.videoWidth; h = v.videoHeight; } catch (e) { w = 0; }
        if (!w || !h) { finish(''); return; }
        var cv = null, u = '';
        try {
          var cw = w, ch = Math.round(w / THUMB_AR);       // 16:9 居中裁切（不拉伸）
          if (ch > h) { ch = h; cw = Math.round(h * THUMB_AR); }
          cv = document.createElement('canvas');
          cv.width = THUMB_W; cv.height = THUMB_H;
          cv.getContext('2d').drawImage(v, Math.round((w - cw) / 2), Math.round((h - ch) / 2),
            cw, ch, 0, 0, THUMB_W, THUMB_H);
          u = cv.toDataURL('image/jpeg', 0.6);
        } catch (e) { finish(''); return; }
        if (!u || u.length <= 256) { finish(''); return; }
        if (isBlackish(lumaStats(cv))) {
          while (++seekIdx < SEEK_FRACS.length) { if (seekTo(seekIdx)) return; }
          finish('');   // 各位置全黑 → 不给黑封面（卡片保留占位层）
          return;
        }
        finish(u);
      }
      function seekTo(i) {
        var t = 0;
        try { t = isFinite(v.duration) ? Math.min(5, v.duration * SEEK_FRACS[i]) : 0; } catch (e) { t = 0; }
        if (!(t > 0.3)) return false;
        try { v.currentTime = t; } catch (e) { return false; }
        clearSeekWatch();
        // seeked 不来也要推进（坏流/卡帧），5s 后按当前帧直接抓
        seekWatch = setTimeout(function () { seekWatch = 0; capture(); }, 5000);
        return true;
      }
      function seekThenShot() {
        seekIdx = 0;
        if (!seekTo(0)) capture();
      }
      v.addEventListener('loadeddata', function () { if (v.readyState >= 2) seekThenShot(); });
      v.addEventListener('seeked', capture);
      v.addEventListener('error', function () { finish(''); });
      var isHls = /\.m3u8(\?|#|$)/i.test(src) || hlsHint;
      if (isHls && typeof Hls !== 'undefined' && Hls.isSupported()) {
        try {
          hls = new Hls({ enableWorker: false, maxBufferLength: 10 });
          hls.on(Hls.Events.ERROR, function (e, data) { if (data && data.fatal) finish(''); });
          hls.loadSource(src);
          hls.attachMedia(v);
        } catch (e) { finish(''); return; }
      } else {
        v.src = src;
      }
      try { v.load(); } catch (e) { /* noop */ }
    });
  }

  function drain() {
    if (busy || !queue.length) return;
    var job = queue.shift();
    busy = true;
    // 出队时再验一次可见性（排队期间可能已滚走）——不可见就不抓，名额归还
    if (!visible(job.card)) {
      used = Math.max(0, used - 1);
      busy = false;
      drain();
      return;
    }
    playUrl(job.item).then(function (pi) {
      if (!pi) return '';
      return frameOf(pi.url, pi.hls);
    }).then(function (u) {
      busy = false;
      if (u) {
        put(job.item, u);
        try { job.onOk(u); } catch (e) { /* noop */ }
      }
      drain();
    }, function () { busy = false; drain(); });
  }

  /**
   * 请求一次首帧兜底。
   *  request(item, onOk, key, card)  onOk(dataURL) 由调用方回填 poster（撤占位）
   *  key 缺省 = location.hash（每页一份配额）；card 用于可见性判定
   */
  function request(item, onOk, key, card) {
    try {
      if (!item || item._grp || !item.sourceId || !item.id) return false;
      if (item.local || /^local:/.test(String(item.id))) return false;   // 本地卡有自己的截帧
      if (typeof onOk !== 'function') return false;
      var k = ck(item);
      var hit = cached(item);
      if (hit) { onOk(hit); return true; }        // 已有缓存：直接回填（不占配额）
      if (tried[k]) return false;
      var pk = key || location.hash || '#/';
      if (pk !== pageKey) { pageKey = pk; used = 0; }
      if (used >= CAP) return false;
      used++;
      tried[k] = 1;
      queue.push({ item: item, card: card || null, onOk: onOk });
      drain();
      return true;
    } catch (e) { return false; }
  }

  function stats() {
    return { cap: CAP, page: pageKey, used: used, queued: queue.length, busy: busy,
      cached: Object.keys(load()).length, tried: Object.keys(tried).length };
  }
  function clear() { cache = {}; save(); }

  V.coverFallback = { request: request, stats: stats, clear: clear, cached: cached };
})();
