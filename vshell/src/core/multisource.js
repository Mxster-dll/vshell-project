/* ============================================================
 * multisource — 多数据源核心（v0.5.7 用户需求：多数据源同时激活）
 *
 * 语义（用户拍板）：
 *   1. 设置面板多选勾选启用源（store 'enabledSources' 数组）；启动挂载 =
 *      勾选 ∩ 非隐私；隐私源永不挂载；全部隐私/无 → 第一个非隐私源
 *      （data-source.firstNonPrivate；v0.5.10 独立化：注册表空/全隐私
 *      → 空集，不兜底内置）
 *   2. 主源 = 激活源第一个（单源时代兼容：URL 旧格式/默认回退）
 *   3. 多源墙预取倍率 k（store 'prefetchK'，默认 2.0，设置面板可调）：
 *      渲染窗口 = a*k（a = 当前视口一页可显示视频数）——只渲染窗口内
 *      的视频，余下存源队列；滚动补卡时源队列空 → 请求该源下一页。
 *   4. onChange：激活集/隐私/k 变化通知（页面重挂）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var ENABLED_KEY = 'enabledSources';
  var K_KEY = 'prefetchK';
  var DEF_K = 2.0;
  var listeners = [];

  /** v0.6.132 内置数据源（无插件文件、**不进 dataSources 注册表**）：
   *  本地视频升格为一等源——参与候选/启用/激活集，能与其他源一起混流到
   *  多源墙。**排在注册表项之后**：primary() = 激活集第一个，用户原有主源
   *  不受影响（否则主页刷会突然变成只有本地视频）。
   *  v0.6.158：名字改成「未分组」——它是本地视频里**没归入任何文件夹**的那部分
   *  （用户澄清：本地按虚拟文件夹聚合，每个文件夹也是一个独立源）。 */
  var BUILTIN_SOURCES = [{ id: 'local', name: '未分组', builtin: true }];

  /** 内置源清单（设置页渲染内置行用）。
   *  v0.6.156：动态化——`local`（散装/下载的本地视频）**加上每个文件夹源**
   *  （用户需求：本地按文件夹管理，每个文件夹独立启用/停用、可标隐私）。
   *  文件夹元数据在 localStorage（同步可读）→ 候选集立刻可见。 */
  function builtinSources() {
    var out = BUILTIN_SOURCES.slice();
    try {
      if (V.localVideos && V.localVideos.folderSources) {
        V.localVideos.folderSources().forEach(function (f) {
          out.push({ id: f.id, name: f.name, builtin: true, folder: true });
        });
      }
    } catch (e) { /* noop */ }
    return out;
  }

  /** 是否内置源 id（内置源不需要 ensureLoaded——适配器由 app.js/localvideos 注册） */
  function isBuiltin(id) {
    return builtinSources().some(function (s) { return s.id === id; });
  }

  /** v0.6.134 主页数据源（用户需求「本地视频不入主页」）：激活源 − 内置源。
   *  本地视频有独立页面（#/local），并且仍参与搜索、角色页/标签页聚合；但它
   *  **不混进主页内容流**（主页 = 网站数据的展示面）。分类墙/标签墙/角色墙
   *  仍按 activeSources()，不受此过滤影响。 */
  function homeSources() {
    return activeSources().filter(function (id) { return !isBuiltin(id); });
  }

  /** 全部候选源（v0.5.10 独立化：**无内置源**——只读注册表 dataSources；
   *  acfun/bilibili 也须由用户手动添加文件后出现。
   *  v0.6.132：尾部追加内置源（local），去重。
   *  v0.6.156：改调 **builtinSources()**（动态）——否则文件夹源永远不会
   *  进入候选集，启用/停用/隐私全都不成立（实测踩到）。 */
  function allCandidates() {
    var all = [];
    try {
      var reg = V.store.get('dataSources');
      if (Array.isArray(reg)) {
        reg.forEach(function (r) { if (r && r.id) all.push(r.id); });
      }
    } catch (e) { /* noop */ }
    builtinSources().forEach(function (s) { if (all.indexOf(s.id) < 0) all.push(s.id); });
    return all;
  }

  /** 勾选启用集：null = 未配置（默认全部）；[] = 显式全取消（**真无数据源**，
   *  v0.5.7 用户反馈：取消所有数据源后不应再有卡片）；['a',...] = 显式列表 */
  function enabled() {
    try {
      var v = V.store.get(ENABLED_KEY);
      if (v === undefined || v === null) return null;
      return Array.isArray(v) ? v : null;
    } catch (e) { return null; }
  }
  function setEnabled(list) {
    var en = Array.isArray(list) ? list.filter(function (x) { return typeof x === 'string' && x; }) : [];
    try { V.store.set(ENABLED_KEY, en); } catch (e) { /* noop */ }
    notify();
    return en;
  }
  function isEnabled(id) {
    var en = enabled();
    return en ? en.indexOf(id) >= 0 : true;
  }

  /** 激活源集合：未配置 → 全部候选；显式全取消 → []（真无数据源，不再兜底）；
   *  勾选列表 → 候选 ∩ 勾选。
   *  隐私源（v0.5.7 用户澄清）：**仅冷启动排除**（sessionStorage 无
   *  skipPrivCheck 标记 = 进程冷启动）——启动不自动挂载隐私源；本会话用户
   *  手动勾选过隐私源（写标记）→ 不再排除（允许手动加载）。 */
  function activeSources() {
    var ds = V.dataSource;
    var isPriv = ds && typeof ds.isPrivate === 'function'
      ? function (id) { try { return ds.isPrivate(id); } catch (e) { return false; } } : function () { return false; };
    var skipPriv = false;
    try { skipPriv = sessionStorage.getItem('vshell.skipPrivCheck') === '1'; } catch (e) { /* noop */ }
    var en = enabled();
    var list;
    if (en === null) {
      list = allCandidates();
    } else if (!en.length) {
      return [];   // v0.5.7：用户显式取消全部勾选 → 真无数据源
    } else {
      list = allCandidates().filter(function (id) { return en.indexOf(id) >= 0; });
    }
    if (!skipPriv) {
      list = list.filter(function (id) { return !isPriv(id); });
      if (!list.length) {
        var fb = (ds && typeof ds.firstNonPrivate === 'function')
          ? ds.firstNonPrivate() : null;
        if (fb) list = [fb];
        // v0.5.10：注册表空/全隐私 → 保持空（真无数据源，不兜底内置）
      }
    }
    return list;
  }

  /** 主源（激活源第一个；旧链接/无源上下文回退。
   *  v0.5.10 独立化：无内置默认——空集/注册表空 → null） */
  function primary() {
    var a = activeSources();
    return a && a.length ? a[0] : null;
  }

  /** 预取倍率 k（默认 2.0） */
  function k() {
    var v = V.store.get(K_KEY);
    return (typeof v === 'number' && v > 0 && isFinite(v)) ? v : DEF_K;
  }
  function setK(v) {
    var n = (typeof v === 'number' && v > 0 && isFinite(v)) ? v : DEF_K;
    try { V.store.set(K_KEY, n); } catch (e) { /* noop */ }
    notify();
    return n;
  }

  /** 页容量 a 估算：视口高 ÷ 卡片行高 × 每行卡数（至少 4）。
   *  卡片高约 宽×9/16 + 60 标题区（v0.6.69 起随卡片大小设置联动）；
   *  宽 <768 单列，<1440 双列，否则 3 列。 */
  function pageCapacity() {
    var vw = window.innerWidth || 1440;
    var vh = window.innerHeight || 900;
    var cardMin = (V.cardSize && typeof V.cardSize.get === 'function')
      ? V.cardSize.get() : 400;
    var rowH = Math.round(cardMin * 9 / 16 + 60);
    var cols = vw < 768 ? 1 : (vw < 1440 ? 2 : 3);
    var rows = Math.max(1, Math.ceil(vh / rowH));
    return Math.max(4, rows * cols);
  }

  /** 渲染窗口预算 = a*k（浮点参与计算，向上取整） */
  function windowSize() {
    return Math.max(4, Math.round(pageCapacity() * k()));
  }

  /** 复合键：源id:视频id（跨源同 id 是不同实体） */
  function key(srcId, id) {
    return String(srcId) + ':' + String(id);
  }

  /** 并集读取（v0.5.7 用户需求：待看/收藏/黑名单等按源分别保存、
   *  显示时一起显示）：遍历所有激活源的作用域键（base.<源>），合并
   *  去重（复合键），并给每个 item 标注 sourceId（归属源）。
   *  单源时行为与原 scopedKey 读取一致。 */
  function unionGet(base) {
    var out = [];
    var seen2 = {};
    var ids = activeSources();
    ids.forEach(function (id) {
      try {
        var v = V.store.get(V.store.scopedKey(base, id));
        if (Array.isArray(v)) {
          v.forEach(function (it) {
            if (!it) return;
            if (!it.sourceId) it.sourceId = id;   // 标注归属（旧数据按键名归属）
            var k2 = key(id, it.id);
            if (seen2[k2]) return;
            seen2[k2] = true;
            out.push(it);
          });
        }
      } catch (e) { /* noop */ }
    });
    return out;
  }

  /** 按归属源写入/删除（v0.5.7）：item 有 sourceId → 写该源作用域键；
   *  缺省 → 主源（兼容旧调用）。返回写入后的数组。 */
  function unionSet(base, items) {
    var bySrc = {};
    var ids = activeSources();
    ids.forEach(function (id) { bySrc[id] = []; });
    var first = ids.length ? ids[0] : null;
    (items || []).forEach(function (it) {
      var sid = (it && it.sourceId && bySrc[it.sourceId]) ? it.sourceId : first;
      if (!sid) return;   // 无激活源 → 无处可写（v0.5.10 无内置源空态）
      bySrc[sid].push(it);
    });
    ids.forEach(function (id) {
      try { V.store.set(V.store.scopedKey(base, id), bySrc[id]); } catch (e) { /* noop */ }
    });
    return items || [];
  }

  function notify() {
    // v0.5.8 用户反馈「点击数据源按钮后，设置浮窗会闪动，底下的页面也会闪动」：
    // 设置面板操作期间（勾选/删源/改 k 只改状态，退出时整页 reload 生效）
    // **不广播 onChange**——否则 app.js/home.js/searchtags.js 的数据模块
    // 重载 → characters notify → 页面重渲染闪动。一处集中抑制，全调用方生效。
    if (window.__VS_SETTINGS_OPEN__) return;
    listeners.forEach(function (f) { try { f(); } catch (e) { /* noop */ } });
  }
  function onChange(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  /** 注册表同步（v0.5.7）：web localStorage dataSources 是权威（activeSources
   *  用），但插件添加走 VsStore 桥（sourceAdd/sourceList）——两侧会分叉
   *  （补缺式 syncFromSync 不覆盖已有键）。启动时从桥拉 VsStore 注册表，
   *  并集合并回 web 侧（保留 web 独有项如旧测试插件），有新增 → notify。
   *  v0.5.7 修复：**web 独有项写穿回 VsStore**（__VS_STORE_BRIDGE__.push）——
   *  否则 Dart 侧 sourceList（设置面板缺行）/sourceLoad（ensureLoaded 读不到
   *  path）与 web 注册表分叉，插件源在 UI 上无法取消/重载。 */
  function refreshRegistry() {
    var p = window.__VS_PLATFORM__;
    if (!p || !p.sourceList) return Promise.resolve(false);
    return p.sourceList().then(function (list) {
      list = Array.isArray(list) ? list : [];
      var cur = [];
      try {
        var v = V.store.get('dataSources');
        if (Array.isArray(v)) cur = v;
      } catch (e) { /* noop */ }
      var byId = {};
      cur.forEach(function (s) { if (s && s.id) byId[s.id] = s; });
      var changed = false;
      list.forEach(function (s) {
        if (s && s.id && !byId[s.id]) { byId[s.id] = s; changed = true; }
      });
      var hasWebExtra = cur.some(function (s) {
        return s && s.id && !list.some(function (x) { return x && x.id === s.id; });
      });
      if (changed || hasWebExtra) {
        var merged = Object.keys(byId).map(function (id) { return byId[id]; });
        try {
          V.store.set('dataSources', merged);
          var b = window.__VS_STORE_BRIDGE__;
          if (b && b.push) b.push('dataSources', JSON.stringify(merged));
        } catch (e) { /* noop */ }
        notify();
      }
      return changed || hasWebExtra;
    }).catch(function () { return false; });
  }

  /** 激活源集合串（排序 join）——缓存键维度（v0.5.9 用户需求：搜索缓存
   *  跟着数据源走；激活集变化 → 键变化 → 旧交错缓存不命中，重新 abc 混插） */
  function activeKey() {
    try { return activeSources().slice().sort().join(','); }
    catch (e) { return ''; }
  }

  /** v0.6.24 清除**单个数据源**的全部缓存（用户需求：每个数据源一个清理
   *  缓存按钮）：
   *   - 墙缓存分片：vshell.wall.*.<srcId>（home/category/role/st 各墙）
   *   - 搜索缓存：vshell.searchCache.<srcId> + 无前缀遗留 searchCache.<srcId>
   *   - 每源 id 表 vshell.videos.<srcId>（v0.6.116：旧注释「grilling 拍板 id
   *     表永不清理」已被用户新规则覆盖——缓存不跨进程，派生数据清后懒重建）
   *   - **不动用户数据键**（saved/watched/blacklist/characters/aggregations）
   *   localStorage + VsStore 桥双删（v0.6.116：桥删除必须传**裸键**，
   *   见 V.store.bridgeDel）；返回 {count, bytes} */
  function clearSourceCache(srcId) {
    if (!srcId) return { count: 0, bytes: 0 };
    var n = 0, bytes = 0;
    var suffix = '.' + srcId;
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (!k) continue;
        var hit = false;
        if (k.indexOf('vshell.wall.') === 0 && k.length > suffix.length
          && k.indexOf(suffix) === k.length - suffix.length) {
          hit = true;
        } else if (k === 'vshell.searchCache.' + srcId || k === 'searchCache.' + srcId) {
          hit = true;
        } else if (k === 'vshell.videos.' + srcId) {
          hit = true;   // v0.6.116：每源 id 表（派生缓存）
        }
        if (!hit) continue;
        var raw = localStorage.getItem(k) || '';
        bytes += raw.length * 2;
        localStorage.removeItem(k);
        if (V.store && V.store.bridgeDel) V.store.bridgeDel(k);
        n++;
      }
    } catch (e) { /* noop */ }
    return { count: n, bytes: bytes };
  }

  /* ---------- v0.6.155 数据源组合（用户需求：一键选取需要的一组数据源） ----------
   * 组合 = 一份「启用集快照」：`{ id, name, sources:[源 id…], savedAt }`
   * 存 **settings 类**键 `sourceCombos`（不匹配会话缓存前缀 → 跨进程保留）。
   * 「应用」= 把启用集**整体替换**为组合内的源：
   *   - 组合里已不在候选集（源被删/插件文件没了）的 id 自动过滤；
   *   - 组合里没有的源会被**停用**——这正是「一键选取」的语义；
   *   - 启用集顺序沿用组合内顺序（primary() = 第一个 → 可决定主页主源）。 */
  var COMBOS_KEY = 'sourceCombos';

  function combos() {
    var raw = null;
    try { raw = V.store.get(COMBOS_KEY); } catch (e) { raw = null; }
    if (!Array.isArray(raw)) return [];
    return raw.filter(function (c) { return c && c.id && Array.isArray(c.sources); });
  }
  function setCombos(list) {
    var out = (list || []).filter(function (c) { return c && c.id; });
    try { V.store.set(COMBOS_KEY, out); } catch (e) { /* noop */ }
    return out;
  }
  /** 保存当前启用集为组合；同名组合就地覆盖（用户直觉：再存一次=更新） */
  function saveCombo(name, sources) {
    var nm = String(name == null ? '' : name).trim() || '未命名组合';
    var src = (sources || []).filter(Boolean);
    var list = combos();
    var hit = null;
    for (var i = 0; i < list.length; i++) { if (list[i].name === nm) { hit = list[i]; break; } }
    if (hit) { hit.sources = src.slice(); hit.savedAt = Date.now(); }
    else {
      hit = { id: 'c' + Date.now().toString(36), name: nm, sources: src.slice(), savedAt: Date.now() };
      list.push(hit);
    }
    setCombos(list);
    return hit;
  }
  function removeCombo(id) {
    return setCombos(combos().filter(function (c) { return c.id !== id; }));
  }
  /** 组合内**当前仍存在**的源（按候选集过滤 + 去重，保持组合内顺序） */
  function comboResolved(combo) {
    if (!combo || !Array.isArray(combo.sources)) return [];
    var cand = allCandidates();
    var out = [];
    combo.sources.forEach(function (id) {
      if (cand.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
    });
    return out;
  }
  /** 应用组合 → 返回实际启用集（调用方负责 ensureLoaded / dirty） */
  function applyCombo(combo) {
    var list = comboResolved(combo);
    setEnabled(list);
    return list;
  }

  V.multisource = {
    activeSources: activeSources,
    activeKey: activeKey,             // v0.5.9：激活源集合串（缓存键维度）
    allCandidates: allCandidates,   // v0.5.7 角色页修复：全部候选源（含隐私，本地数据全量可见）
    builtinSources: builtinSources, // v0.6.132：内置源清单（local）
    isBuiltin: isBuiltin,           // v0.6.132：内置源判定（免 ensureLoaded）
    homeSources: homeSources,       // v0.6.134：主页源（激活源 − 内置源，本地视频不入主页）
    primary: primary,
    enabled: enabled,
    setEnabled: setEnabled,
    isEnabled: isEnabled,
    combos: combos,                 // v0.6.155：数据源组合（一键选取）
    saveCombo: saveCombo,
    removeCombo: removeCombo,
    comboResolved: comboResolved,
    applyCombo: applyCombo,
    k: k,
    setK: setK,
    pageCapacity: pageCapacity,
    windowSize: windowSize,
    key: key,
    unionGet: unionGet,
    unionSet: unionSet,
    refreshRegistry: refreshRegistry,
    onChange: onChange,
    clearSourceCache: clearSourceCache,   // v0.6.24：清单个源全部缓存
  };
})();
