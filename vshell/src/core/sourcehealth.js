/* ============================================================
 * sourcehealth — 数据源健康状况（v0.6.227 用户需求：
 *   「我希望有一个地方可以指示各数据源状况，而且，如果挂了，主页对应的
 *     分类卡片就应该显示卡片挂了」）
 *
 * 三路采集（互不依赖，任一有信号即可判定；README/AGENTS 有契约说明）：
 *   1) 适配器自报持久键：`<id>.cool`={until,fails}（入口池熔断中）、
 *      `<id>.okAt`（最近成功 epoch ms）、`<id>.dead`={base:at}（死入口）。
 *      91n/17c 适配器已写这三键（跨重启保留）——本模块**只读不改**。
 *   2) 适配器 diag 约定：`window.__VS_<ID大写>_DIAG__` 或 `adapter.diag`
 *      （calls/ok/retries/cooling/cooldownMs/flaky/lastError）——仅作细节展示。
 *   3) 应用侧包装：instrument(adapter) 包住网络方法（getHomeFeed 等）——
 *      resolve → 成功、reject → 失败，覆盖 acfun/bilibili/kkav 等无自报的源。
 *      ★适配器契约是「失败降级空值」，故**空结果不算失败**；调用方若确知
 *      「本该有内容却是空的」，显式调 `empty(srcId)` 记一次软失败
 *      （主页取数 / 分类列表两处已接）。
 *
 * 判定 state(srcId) → { status, label, reason, ... }：
 *   down      入口池熔断中 ／ 最后一次观测是失败 ／ 连续 ≥2 次空结果
 *   degraded  抖动（近窗内既有成功又有失败，或过渡态）
 *   ok        最近 RECENT_OK_MS 内成功且无更新的失败
 *   unknown   从未观测到任何调用（没启用/没用过）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var K = 'srcHealth';            // V.store 持久键：{srcId:{lastOkAt,lastErrAt,fails,oks,empties,lastError,errTimes:[]}}
  var RECENT_OK_MS = 10 * 60 * 1000;   // 有成功且在 10 分钟内 → 健康
  var WIN_MS = 5 * 60 * 1000;          // 「近期」窗口（抖动判定）
  var STALE_MS = 10 * 60 * 1000;       // 最后一次是失败且在此窗口内 → down
  var EMPTY_DOWN = 2;                  // 连续空结果 ≥2 → down
  var SAVE_GAP = 1500;                 // 落盘节流
  var NOTIFY_GAP = 400;                // 订阅通知节流

  var rec = null;                 // 内存记录表（比 store 新）
  var subs = [];
  var notifyTimer = null, saveTimer = null;
  var pendingNotify = false;

  function hydrate() {
    if (rec) return;
    rec = {};
    try {
      var d = V.store && V.store.get(K);
      if (d && typeof d === 'object') rec = d;
    } catch (e) { rec = {}; }
  }

  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      try { if (V.store) V.store.set(K, rec); } catch (e) { /* noop */ }
    }, SAVE_GAP);
  }

  function slot(id) {
    hydrate();
    id = String(id == null ? '' : id);
    var r = rec[id];
    if (!r) {
      r = rec[id] = { lastOkAt: 0, lastErrAt: 0, fails: 0, oks: 0, empties: 0, lastError: '', errTimes: [] };
    }
    if (!r.errTimes) r.errTimes = [];
    return r;
  }

  function notify() {
    if (pendingNotify) return;
    pendingNotify = true;
    if (notifyTimer) return;
    notifyTimer = setTimeout(function () {
      notifyTimer = null;
      pendingNotify = false;
      var list = subs.slice();
      for (var i = 0; i < list.length; i++) {
        try { list[i](); } catch (e) { /* 订阅者异常不影响他人 */ }
      }
    }, NOTIFY_GAP);
  }

  function shortErr(err) {
    var s = '';
    if (!err) return s;
    if (typeof err === 'string') s = err;
    else s = err.message || err.name || String(err);
    s = String(s).replace(/\s+/g, ' ').trim();
    return s.length > 80 ? s.slice(0, 80) + '…' : s;
  }

  /** 记一次成功（适配器方法 resolve / 适配器自报 okAt 变化时由 state() 采到） */
  function ok(srcId) {
    var r = slot(srcId);
    r.lastOkAt = Date.now();
    r.oks = (r.oks || 0) + 1;
    r.empties = 0;
    save();
    notify();
    return r;
  }

  /** 记一次失败（适配器方法 reject；同步抛也要记） */
  function fail(srcId, err) {
    var r = slot(srcId);
    var now = Date.now();
    r.lastErrAt = now;
    r.fails = (r.fails || 0) + 1;
    r.lastError = shortErr(err);
    r.errTimes.push(now);
    if (r.errTimes.length > 24) r.errTimes = r.errTimes.slice(-24);
    save();
    notify();
    return r;
  }

  /** 软失败：本该有内容却拿到空（主页取数 0 条 / 分类列表 0 项） */
  function empty(srcId) {
    var r = slot(srcId);
    r.empties = (r.empties || 0) + 1;
    r.lastEmptyAt = Date.now();
    save();
    notify();
    return r;
  }

  /** 通用上报入口：report(srcId, {ok:true}) / report(srcId, {err:e}) */
  function report(srcId, o) {
    o = o || {};
    if (o.ok) return ok(srcId);
    if (o.err) return fail(srcId, o.err);
    if (o.empty) return empty(srcId);
    return slot(srcId);
  }

  /* ---------------- 适配器侧信号（只读） ---------------- */
  /** 适配器写在 V.store 的自报状态：<id>.cool / <id>.okAt / <id>.dead */
  function selfState(id) {
    var out = { cooling: false, cooldownMs: 0, fails: 0, okAt: 0, dead: 0 };
    if (!V.store) return out;
    try {
      var cool = V.store.get(id + '.cool');
      if (cool && typeof cool === 'object') {
        if (cool.until > Date.now()) {
          out.cooling = true;
          out.cooldownMs = cool.until - Date.now();
        }
        out.fails = cool.fails || 0;
      }
    } catch (e) { /* noop */ }
    try {
      var okAt = V.store.get(id + '.okAt');
      if (typeof okAt === 'number' && okAt > 0) out.okAt = okAt;
    } catch (e) { /* noop */ }
    try {
      var dead = V.store.get(id + '.dead');
      if (dead && typeof dead === 'object') {
        var n = 0;
        for (var k in dead) { if (Object.prototype.hasOwnProperty.call(dead, k)) n++; }
        out.dead = n;
      }
    } catch (e) { /* noop */ }
    return out;
  }

  /** 适配器诊断对象：window.__VS_<ID大写>_DIAG__ → adapter.diag */
  function diagOf(id) {
    var gname = '__VS_' + String(id).toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_DIAG__';
    var d = null;
    try { if (window[gname] && typeof window[gname] === 'object') d = window[gname]; } catch (e) { /* noop */ }
    if (!d) {
      try {
        var a = V.siteAdapters && V.siteAdapters.adapterFor ? V.siteAdapters.adapterFor(id) : null;
        if (a && a.diag && typeof a.diag === 'object') d = a.diag;
      } catch (e) { /* noop */ }
    }
    if (!d) return null;
    return {
      calls: d.calls || 0,
      ok: d.ok || 0,
      retries: d.retries || 0,
      cooling: !!d.cooling,
      cooldownMs: d.cooldownMs || 0,
      flaky: !!d.flaky,
      dead: d.dead || 0,
      budget: d.budget || 0,
      base: d.base || '',
      lastError: shortErr(d.lastError),
    };
  }

  function srcName(srcId) {
    try {
      if (V.videoCard && typeof V.videoCard.sourceLabel === 'function') {
        var n = V.videoCard.sourceLabel(srcId);
        if (n) return n;
      }
    } catch (e) { /* noop */ }
    try {
      var a = V.siteAdapters && V.siteAdapters.adapterFor ? V.siteAdapters.adapterFor(srcId) : null;
      if (a && a.meta && a.meta.name) return a.meta.name;
    } catch (e) { /* noop */ }
    return String(srcId == null ? '' : srcId);
  }

  var LABEL = { ok: '正常', degraded: '不稳定', down: '不可用', unknown: '未使用' };

  // 适配器的熔断是**内部计时器**（到点自愈），不经过本模块上报 → 为让订阅者
  // （主页状态条）在冷却结束时立刻更新，检测到 cooling 时按冷却时长排一次通知。
  var coolTimers = {};
  function scheduleCoolTick(id, ms) {
    if (coolTimers[id]) return;
    coolTimers[id] = setTimeout(function () {
      delete coolTimers[id];
      notify();
    }, Math.max(200, ms + 300));
  }

  /** 单源状态（纯读，不写库；适配器自报的 okAt 会被采纳为最近成功） */
  function state(srcId) {
    hydrate();
    var id = String(srcId == null ? '' : srcId);
    var r = rec[id] || null;
    var self = selfState(id);
    if (self.cooling) scheduleCoolTick(id, self.cooldownMs);
    var diag = diagOf(id);
    var now = Date.now();
    var lastOkAt = Math.max((r && r.lastOkAt) || 0, self.okAt || 0);
    var lastErrAt = (r && r.lastErrAt) || 0;
    var errsWin = 0;
    if (r && r.errTimes) {
      for (var i = 0; i < r.errTimes.length; i++) {
        if (now - r.errTimes[i] <= WIN_MS) errsWin++;
      }
    }
    var empties = (r && r.empties) || 0;
    var status = 'unknown';
    var reason = '尚未请求过';

    if (self.cooling) {
      status = 'down';
      reason = '入口临时熔断（约 ' + Math.max(1, Math.round(self.cooldownMs / 1000)) + ' 秒后自动重试）';
    } else if (!lastOkAt && !lastErrAt && !empties) {
      status = 'unknown';
      reason = '尚未请求过';
    } else if (lastOkAt && now - lastOkAt <= WIN_MS && errsWin > 0) {
      status = 'degraded';
      reason = '抖动：近 5 分钟 ' + errsWin + ' 次失败，最近一次成功 '
        + Math.max(0, Math.round((now - lastOkAt) / 1000)) + ' 秒前';
    } else if (lastErrAt && lastErrAt > lastOkAt && now - lastErrAt <= STALE_MS) {
      status = 'down';
      reason = '请求失败：' + ((r && r.lastError) || '未知错误');
    } else if (lastOkAt && now - lastOkAt <= RECENT_OK_MS) {
      status = 'ok';
      reason = '最近一次请求成功（' + Math.max(0, Math.round((now - lastOkAt) / 1000)) + ' 秒前）';
    } else if (empties >= EMPTY_DOWN && (!lastOkAt || lastOkAt < (r && r.lastEmptyAt) || 0)) {
      status = 'down';
      reason = '连续 ' + empties + ' 次没有返回内容';
    } else if (lastOkAt) {
      status = 'ok';
      reason = '最近一次请求成功（' + Math.round((now - lastOkAt) / 60000) + ' 分钟前）';
    } else if (empties) {
      status = 'degraded';
      reason = '返回内容为空（' + empties + ' 次）';
    } else {
      status = 'down';
      reason = '请求失败：' + ((r && r.lastError) || '未知错误');
    }
    if (self.dead && status !== 'down') {
      reason += '；已标记 ' + self.dead + ' 个失效入口';
    }
    return {
      srcId: id,
      name: srcName(id),
      status: status,
      label: LABEL[status] || status,
      reason: reason,
      lastOkAt: lastOkAt,
      lastErrAt: lastErrAt,
      fails: (r && r.fails) || 0,
      oks: (r && r.oks) || 0,
      empties: empties,
      cooldownMs: self.cooldownMs,
      cooling: self.cooling,
      dead: self.dead,
      lastError: (r && r.lastError) || '',
      diag: diag,
    };
  }

  function all(ids) {
    var list = ids && ids.length ? ids : defaultIds();
    var out = [];
    for (var i = 0; i < list.length; i++) out.push(state(list[i]));
    return out;
  }

  function summary(ids) {
    var rows = all(ids);
    var s = { total: rows.length, ok: 0, degraded: 0, down: 0, unknown: 0, rows: rows };
    for (var i = 0; i < rows.length; i++) s[rows[i].status] = (s[rows[i].status] || 0) + 1;
    return s;
  }

  function defaultIds() {
    try {
      if (V.multisource && V.multisource.homeSources) return V.multisource.homeSources();
    } catch (e) { /* noop */ }
    return [];
  }

  /** 一行摘要文案（给 toast/页面头用） */
  function text(ids) {
    var s = summary(ids);
    var parts = [];
    if (s.ok) parts.push(s.ok + ' 正常');
    if (s.degraded) parts.push(s.degraded + ' 不稳定');
    if (s.down) parts.push(s.down + ' 不可用');
    if (s.unknown) parts.push(s.unknown + ' 未使用');
    return parts.join(' · ') || '暂无数据源';
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    subs.push(fn);
    return function () {
      var i = subs.indexOf(fn);
      if (i >= 0) subs.splice(i, 1);
    };
  }

  /* ---------------- 适配器方法包装（覆盖无自报的源） ---------------- */
  var METHODS = [
    'getHomeFeed', 'getHomeSections', 'getCategoryVideos',
    'getVideoDetail', 'getPlayInfo', 'getRelated', 'search',
  ];

  /** 原位包装适配器的网络方法：resolve → ok、reject → fail。
   *  契约：失败降级空值 → 空结果不记失败（调用方显式 empty() 才算）。
   *  幂等：重复 instrument 直接返回原对象。 */
  /** v0.6.228：适配器的「失败降级」契约是**返回空 items 而不是 reject**（见
   *  适配器契约），旧实现对任何非 null 结果都记 ok ⇒ 站点不可达时「空搜索/空 feed」
   *  把刚上报的失败覆盖成成功，状态条又显示「正常」（用户报「数据源提示好的时候」
   *  就是这个假象）。现在按方法判「有没有真内容」：空内容既不算成功也不算失败，
   *  健康与否交给适配器自报（reportOk/reportFail）与调用方显式 empty()。
   *  注意 getPlayInfo 的结果对象没有 id/title（`{type,url,duration,cid}`），
   *  不能按详情那套判空，否则播放成功也拿不到 ok 信号。 */
  var LIST_METHODS = {
    getHomeFeed: 1, getCategoryVideos: 1, getRelated: 1, search: 1, getHomeSections: 1,
  };
  function isEmptyFor(m, res) {
    if (res === null || res === undefined) return true;
    if (m === 'getPlayInfo') return !(res && (res.url || res.durl || res.dash));
    if (m === 'getVideoDetail') return !(res && (res.id || res.title));
    if (LIST_METHODS[m]) {
      if (Array.isArray(res)) return res.length === 0;
      if (Array.isArray(res.items)) return res.items.length === 0;
    }
    return false;
  }

  function instrument(ad) {
    if (!ad || !ad.meta || !ad.meta.id) return ad;
    if (ad.__vsHealthWrapped) return ad;
    var id = String(ad.meta.id);
    METHODS.forEach(function (m) {
      var fn = ad[m];
      if (typeof fn !== 'function') return;
      ad[m] = function () {
        var args = arguments, self = this;
        var p;
        try {
          p = fn.apply(self, args);
        } catch (e) {
          fail(id, e);       // 同步抛：适配器内部对象未就绪
          throw e;
        }
        if (!p || typeof p.then !== 'function') return p;
        return p.then(function (res) {
          // 空内容 = 适配器「本次没拿到」（未就绪/失败降级）→ 不记成功也不算失败
          if (!isEmptyFor(m, res)) ok(id);
          return res;
        }, function (e) {
          fail(id, e);
          throw e;
        });
      };
    });
    try { ad.__vsHealthWrapped = true; } catch (e) { /* noop */ }
    return ad;
  }

  /** 清空（诊断/测试用） */
  function reset() {
    hydrate();
    rec = {};
    try { if (V.store) V.store.set(K, rec); } catch (e) { /* noop */ }
    notify();
  }

  /** 该源当前是否判定为不可用（含适配器熔断期） */
  function isDown(srcId) {
    var st = null;
    try { st = state(srcId); } catch (e) { return false; }
    return !!(st && st.status === 'down');
  }

  /** 不可用原因（一行，裁掉 DioException 之类的长串）；st 非 down 时返回 fallback */
  function downText(srcId, fallback) {
    var st = null;
    try { st = state(srcId); } catch (e) { st = null; }
    if (!st || st.status !== 'down') {
      return fallback || ((st ? srcName(srcId) : String(srcId || '数据源')) + ' 暂时无法返回内容');
    }
    var why = st.lastError ? String(st.lastError).split('\n')[0].replace(/\s+/g, ' ').trim() : '';
    if (why.length > 96) why = why.slice(0, 96) + '…';
    return srcName(srcId) + ' 数据源当前不可达' + (why ? '：' + why : '');
  }

  /** v0.6.228：源不可达/请求超时的统一空态（说明原因 + 可选「重试」按钮）。
   *  抽在核心层是因为 详情页 / 搜索页 / 聚合搜索页 三处要用同一套文案与外观；
   *  调用发生于运行时（V.wall / V.utils 必已就绪），故此处直接取用。 */
  function emptyState(srcId, fallback, onRetry) {
    var msg = downText(srcId, fallback);
    var node = (V.wall && V.wall.empty)
      ? V.wall.empty(msg, 'codicon-error')
      : V.utils.el('div', { className: 'vshell-empty' }, msg);
    if (typeof onRetry === 'function' && V.utils && V.utils.el) {
      node.appendChild(V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary vshell-src-retry',
        type: 'button',
        onclick: onRetry,
      }, '重试'));
    }
    return node;
  }

  V.sourceHealth = {
    state: state,
    all: all,
    summary: summary,
    text: text,
    isDown: isDown,
    downText: downText,
    emptyState: emptyState,
    subscribe: subscribe,
    instrument: instrument,
    report: report,
    ok: ok,
    fail: fail,
    empty: empty,
    selfState: selfState,
    diagOf: diagOf,
    srcName: srcName,
    reset: reset,
    RECENT_OK_MS: RECENT_OK_MS,
    WIN_MS: WIN_MS,
    STALE_MS: STALE_MS,
  };
})();
