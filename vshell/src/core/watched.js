/* ============================================================
 * watched — 观看历史（用户需求 v0.2.0）
 *
 * 判定规则（用户拍板）：正式播放「连续满 5 秒」算看过——
 *   - 连续：play 开始累计，pause / seek（快进翻走）即中断归零
 *   - 悬停预览（preview.js）不走 player 组件，天然不误记
 *   - 判定状态机 machine(id) 独立可测（onTick 由调用方喂增量毫秒，
 *     harness 可注入模拟时间验证 5s 阈值）
 *
 * 存储：store 键 'watched' = { id: timestamp }（看过时间，毫秒）
 * 用途：视频墙卡片背景区分（看过 #181818 / 未看过 #1f1f1f）
 * v0.6.193：存储**按数据源分片**（scopedKey → vshell.watched.<源>，v0.5.6 起
 *   即如此），读侧新增聚合视图 entries()/bySource()/clearAll() → pages/history.js
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var KEY = 'watched';
  var THRESHOLD = 5000;             // 连续播放 5 秒（用户拍板）
  var data = {};                    // { id: ts }
  var listeners = [];

  /** 数据源作用域键：v0.5.6 用户需求——观看历史按数据源隔离 */
  function sk() { return V.store.scopedKey(KEY); }

  /** v0.6.117 修复 B4：指定源的键（不传 = 当前源，保持旧语义） */
  function skFor(srcId) {
    return srcId ? V.store.scopedKey(KEY, srcId) : sk();
  }

  /** v0.6.117 修复 B4：按指定源取桶。旧实现全程只用「当前源」（dataSource.get()）
   *  → 多源下播放 kkav 的视频会把记录写进 watched.acfun，而 isWatched 也查错桶
   *  （卡片背景/观看状态跨源张冠李戴）。当前源仍复用内存 data（同一引用）。 */
  function bucket(srcId) {
    var k = skFor(srcId);
    if (k === sk()) return data;
    var d = null;
    try { d = V.store.get(k); } catch (e) { d = null; }
    return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
  }

  function load() {
    V.store.migrateScoped(KEY, sk());   // 旧无后缀键 → 当前源键（一次性）
    var d = {};
    try {
      var saved = V.store.get(sk());
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) d = saved;
    } catch (e) { /* noop */ }
    return d;
  }

  data = load();

  /** 重新加载当前数据源数据（数据源切换后由 app.js 统一调用） */
  function reload() {
    data = load();
    listeners.forEach(function (fn) { try { fn(); } catch (e) { /* noop */ } });
    return data;
  }

  function persist() {
    try { V.store.set(sk(), data); } catch (e) { /* noop */ }
    listeners.forEach(function (fn) { try { fn(); } catch (e) { /* noop */ } });
  }

  /** 是否看过（srcId 缺省 = 当前源） */
  function isWatched(id, srcId) {
    return !!id && Object.prototype.hasOwnProperty.call(bucket(srcId), id);
  }

  /** 记录看过（幂等）；v0.5.6 第五轮：正式播放满 5s → 自然角色自动转手动
   *  （用户需求：悬停倍速播放不算——preview 不走 watched 路径天然豁免） */
  function mark(id, srcId) {
    if (!id) return;
    var k = skFor(srcId);
    if (k === sk()) {
      data[id] = Date.now();
      persist();
    } else {
      // v0.6.117：写非当前源的桶（读-改-写；该桶不在内存 data 里）
      var d = bucket(srcId);
      d[id] = Date.now();
      try { V.store.set(k, d); } catch (e) { /* noop */ }
      listeners.forEach(function (fn) { try { fn(); } catch (e) { /* noop */ } });
    }
    if (V.characters && V.characters.autoToManual) {
      try { V.characters.autoToManual(id); } catch (e) { /* noop */ }
    }
  }

  /** 全部看过 id（按时间升序） */
  function list() {
    return Object.keys(data).sort(function (a, b) { return data[a] - data[b]; });
  }

  /** 清空全部（下载管理页清除按钮） */
  function clear() {
    var n = Object.keys(data).length;
    if (n) { data = {}; persist(); }
    return n;
  }

  /* ============================================================
   * v0.6.193 观看历史**读侧聚合**（用户需求：「注意视频从哪个数据源来，
   * 其历史就存在对应数据源中，显示时聚合」）
   *
   * 写侧早已分源（mark(id, srcId) → vshell.watched.<src>，v0.5.6 起）；
   * 这里补的是读侧并集视图——口径与 core/saved.js 的 unionData() 一致
   * （显示时合并、按源标注、复合键去重），差别只有两点：
   *   ① ★候选源取 multisource.allCandidates()（含**隐私源/未启用源**）——
   *      kkav/17c 是隐私源，冷启动会被清洗出启用集；若按 activeSources()
   *      取，它们的历史会在每次冷启动后凭空消失（与「聚合展示」相悖）；
   *      另补 localStorage 兜底扫描：源被删掉/id 改掉后其历史键仍在
   *      （'watched.' 不在 store.js 的会话缓存白名单里，不受启动清空影响）。
   *   ② 时间倒序（最近看的在前）——历史页的主排序，list() 仍是升序旧语义。
   * ============================================================ */
  /** 历史候选源：注册表全部候选 + 激活源 + 当前源 + 存储兜底扫描 */
  function histSources() {
    var out = [];
    function push(id) {
      if (id && typeof id === 'string' && out.indexOf(id) < 0) out.push(id);
    }
    try {
      var ms = V.multisource;
      if (ms && ms.allCandidates) ms.allCandidates().forEach(push);
      if (ms && ms.activeSources) ms.activeSources().forEach(push);
    } catch (e) { /* noop */ }
    try { if (V.dataSource && V.dataSource.get) push(V.dataSource.get()); } catch (e) { /* noop */ }
    try {
      var pre = 'vshell.' + KEY + '.';
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.indexOf(pre) === 0) push(lk.slice(pre.length));
      }
    } catch (e) { /* noop */ }
    return out;
  }

  /** 纯读某源时间表（不碰内存 data，逐个源独立） */
  function tableOf(srcId) {
    try {
      var d = V.store.get(skFor(srcId));
      return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
    } catch (e) { return {}; }
  }

  /** 写回某源时间表（当前源同步内存 data 引用，其余源只落盘） */
  function writeTable(srcId, d) {
    var k = skFor(srcId);
    if (k === sk()) data = d;
    try { V.store.set(k, d); } catch (e) { return false; }
    listeners.forEach(function (fn) { try { fn(); } catch (e) { /* noop */ } });
    return true;
  }

  /** 聚合视图（**时间倒序**）：[{ srcId, id, ts }]
   *  opt.srcId 只看该源；缺省 = 全部候选源并集 */
  function entries(opt) {
    opt = opt || {};
    var srcs = opt.srcId ? [opt.srcId] : histSources();
    var seen = {};
    var out = [];
    for (var i = 0; i < srcs.length; i++) {
      var sid = srcs[i];
      var d = tableOf(sid);
      var ids = Object.keys(d);
      for (var j = 0; j < ids.length; j++) {
        var id = ids[j];
        var ts = +d[id];
        if (!id || !isFinite(ts) || ts <= 0) continue;
        var k = sid + ':' + id;
        if (seen[k]) continue;
        seen[k] = true;
        out.push({ srcId: sid, id: id, ts: ts });
      }
    }
    out.sort(function (a, b) { return b.ts - a.ts; });
    return out;
  }

  /** 有历史的源概览：[{ srcId, count, last }]（按最近观看倒序）——历史页 chips 用 */
  function bySource() {
    var map = {};
    var order = [];
    entries().forEach(function (e) {
      if (!map[e.srcId]) {
        map[e.srcId] = { srcId: e.srcId, count: 0, last: 0 };
        order.push(e.srcId);
      }
      map[e.srcId].count++;
      if (e.ts > map[e.srcId].last) map[e.srcId].last = e.ts;
    });
    return order.map(function (s) { return map[s]; })
      .sort(function (a, b) { return b.last - a.last; });
  }

  /** 全部源合计条数 */
  function countAll() { return entries().length; }

  /** 删单条（幂等）；返回是否删掉 */
  function remove(id, srcId) {
    if (!id) return false;
    var d = tableOf(srcId);
    var key = String(id);
    if (!Object.prototype.hasOwnProperty.call(d, key)) return false;
    delete d[key];
    return writeTable(srcId, d);
  }

  /* v0.6.193 ★撤销槽：清除历史是不可逆操作（而历史是纯用户数据），清除前先
   * 把被清掉的表快照到内存，供「撤销清除」一次性恢复。只在内存里——它的
   * 语义就是「刚才那一下点错了，撤回来」，重启后不再有意义。 */
  var lastClear = null;   // { srcId: { id: ts } }

  /** 规范化源 id（缺省 → 当前源，与 skFor/sk 口径一致） */
  function resolveId(srcId) {
    if (srcId) return String(srcId);
    try {
      if (V.dataSource && V.dataSource.get) return String(V.dataSource.get());
    } catch (e) { /* noop */ }
    return sk().slice(KEY.length + 1);
  }

  /** 多源快照（只收非空的） */
  function snapshot(srcIds) {
    var snap = {};
    srcIds.forEach(function (sid) {
      var d = tableOf(sid);
      if (Object.keys(d).length) snap[sid] = d;
    });
    return snap;
  }

  /** 单源清空（不碰撤销槽，供 clearAll 复用） */
  function clearSourceRaw(srcId) {
    var d = tableOf(srcId);
    var n = Object.keys(d).length;
    if (n) writeTable(srcId, {});
    return n;
  }

  /** 清某源全部（缺省 = 当前源）；返回清除条数（可 undoClear 撤销） */
  function clearSource(srcId) {
    var d = tableOf(srcId);
    var n = Object.keys(d).length;
    if (!n) return 0;
    lastClear = {};
    lastClear[resolveId(srcId)] = d;
    writeTable(srcId, {});
    return n;
  }

  /** 清**全部数据源**的观看历史（历史页「清除历史」）；返回清除条数 */
  function clearAll() {
    var srcs = histSources();
    var snap = snapshot(srcs);
    var n = 0;
    srcs.forEach(function (sid) { n += clearSourceRaw(sid); });
    lastClear = n ? snap : null;
    return n;
  }

  /** 撤销上一次清除（一次性槽）；返回恢复条数 */
  function undoClear() {
    if (!lastClear) return 0;
    var snap = lastClear;
    lastClear = null;
    var n = 0;
    Object.keys(snap).forEach(function (sid) {
      var d = snap[sid] || {};
      var c = Object.keys(d).length;
      if (c) { writeTable(sid, d); n += c; }
    });
    return n;
  }

  /** 撤销槽里还有多少条（0 = 无可撤销） */
  function undoCount() {
    if (!lastClear) return 0;
    return Object.keys(lastClear).reduce(function (a, sid) {
      return a + Object.keys(lastClear[sid] || {}).length;
    }, 0);
  }

  /** 变更监听：onChange(fn) → 注销函数 */
  function onChange(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  /**
   * 判定状态机（连续播放满 5s → mark）：
   * machine(id) → { onPlay(), onTick(dtMs), onPause(), onSeek(), done }
   *  - onPlay：开始/恢复播放 → 归零重计（连续语义：暂停即断）
   *  - onTick(dtMs)：播放增量喂入，累计 ≥5000ms 即 mark（只一次）
   *  - onPause / onSeek：中断归零（快进翻走不算）
   */
  function machine(id, srcId) {
    var acc = 0;
    var marked = false;
    return {
      onPlay: function () { if (!marked) acc = 0; },
      onTick: function (dt) {
        if (marked || !(dt > 0)) return;
        acc += dt;
        if (acc >= THRESHOLD) { marked = true; mark(id, srcId); }
      },
      onPause: function () { if (!marked) acc = 0; },
      onSeek: function () { if (!marked) acc = 0; },
      done: function () { return marked; },
    };
  }

  V.watched = {
    THRESHOLD: THRESHOLD,
    reload: reload,
    isWatched: isWatched,
    mark: mark,
    list: list,
    clear: clear,
    onChange: onChange,
    machine: machine,
    // v0.6.193 聚合读侧（历史页）
    entries: entries,
    bySource: bySource,
    countAll: countAll,
    sources: histSources,
    remove: remove,
    clearSource: clearSource,
    clearAll: clearAll,
    undoClear: undoClear,
    undoCount: undoCount,
  };
})();
