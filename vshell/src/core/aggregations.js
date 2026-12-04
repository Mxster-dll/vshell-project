/* ============================================================
 * aggregations — 视频聚合（组 = 同一内容的多个来源记录）
 *
 * v0.6.174 重构（用户：「视频合并为组的功能很混乱，你重构一下」）
 *
 * 旧实现（v0.6.3–v0.6.73，已废弃）为什么混乱：
 *   - 判定靠封面 16×16 灰度 phash + 汉明距离阈值（10→6 调过）+ 标题 token
 *     相关性 → 成人图同构构图（中央人物+标题条+相近色调）碰撞严重，
 *     实测把「娜娜写真」并进「棒棒糖/清纯大学生/群P」；
 *   - 「自动化只并不拆」→ 一次误并永久生效，成员从此在墙上消失；
 *   - 组 id = 成员列表的 md5 → 成员一变 id 就变，而收藏/待看/黑名单按组 id
 *     存 → 组一变用户数据就丢；
 *   - pending（每条视频的 phash 索引）越滚越大（localStorage 488KB）。
 *
 * 新实现 = **身份驱动**，判定唯一来源是 `core/contentid.js`（用户拍板规则：
 * 时长 / 标题哈希 / 封面哈希 三者中任二有效且相同 → 同一内容）：
 *   - 组 id = 'grp:' + cid —— cid 由内容决定，**成员增减 id 不变**；
 *   - 组是**派生**的：`groupOf()` 现算现给（按 cid 取别名集合），不做阈值
 *     匹配、没有 pending 索引、没有「只并不拆」；
 *   - 别名 < 2 条 → 不成组（单条内容永远就是一张普通卡）；
 *   - 用户可显式干预，写进覆写层，派生组会保留：
 *       map.splits['src:id'] = 1      拆开（这条不属于任何组）
 *       map.byAlias['src:id'] = gid   手动并入某组
 *       map.groups[gid]               手动组 / 标题封面覆写 / part 标记
 *   - 自动扫描只做一件事：把条目登记进身份索引（不再为聚合去拉封面算 phash）。
 *
 * 对外 API 与旧版保持一致（video-card / wall / detail / role / agg-ui / app
 * 都只调这些方法），只是引擎换成了身份层。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};
  var KEY = 'aggregations';
  var GID_PREFIX = 'grp:';
  var MANUAL_PREFIX = 'grp:m';
  var listeners = [];
  var map = null;               // 覆写/物化层（惰性加载）
  var cache = {};               // cid → { g, sig }（会话级派生缓存）
  var scanned = {};             // 'src:id' → 已登记身份（会话级去重）
  var scanQueue = [];
  var scanRunning = false;

  function isGroupId(id) {
    return typeof id === 'string' && id.indexOf(GID_PREFIX) === 0;
  }

  function load() {
    if (map) return map;
    map = V.store.get(KEY, {});
    if (!map.groups) map.groups = {};
    if (!map.splits) map.splits = {};      // 'src:id' → 1：用户拆开
    if (!map.byAlias) map.byAlias = {};    // 'src:id' → gid：手动并入
    delete map.pending;                    // v0.6.174：phash 待定索引已废弃
    /* v0.6.175：丢掉旧引擎（phash 自动组）的产物——它们带 repPhash 字段、
       不是 derived 也不是 manual 组。原生镜像会在删键后把旧值回灌（实测
       1439 组复活），所以每次加载都做一次清理，保证旧产物永远不参与渲染。
       注意保留旧版**手动组**（auto === false）。 */
    var dirty = false;
    Object.keys(map.groups).forEach(function (gid) {
      var g = map.groups[gid];
      var legacy = !g || (g.repPhash !== undefined && !g.derived && !g.manual)
        || (!g.derived && !g.manual && g.auto !== false);
      if (legacy && String(gid).indexOf(MANUAL_PREFIX) !== 0) { delete map.groups[gid]; dirty = true; }
    });
    if (dirty) persist();
    return map;
  }
  function persist() {
    V.store.set(KEY, map);
    try {
      if (window.__VS_STORE_BRIDGE__ && window.__VS_STORE_BRIDGE__.push) {
        window.__VS_STORE_BRIDGE__.push(KEY, JSON.stringify(map));
      }
    } catch (e) { /* noop */ }
  }
  /** 任何覆写层改动都要清派生缓存（缓存键是 cid 的别名集合，改 splits/byAlias
   *  不会改变别名集合 → 不清就会拿到旧组） */
  function invalidate() { cache = {}; }

  function reset() {
    map = { groups: {}, splits: {}, byAlias: {} };
    invalidate();
    scanned = {};
    scanQueue = [];
    scanRunning = false;
    /* ★ 必须写**显式的空表**，不能只删键：原生镜像（Dart shared_preferences）
       在页面重载后会把删掉的键用旧值灌回来——实测删键后 1439 个旧 phash 组
       复活；写空表则镜像也变成空表，重载后仍是 0。 */
    try { V.store.set(KEY, map); } catch (e) { /* noop */ }
    try {
      if (window.__VS_STORE_BRIDGE__ && window.__VS_STORE_BRIDGE__.push) {
        window.__VS_STORE_BRIDGE__.push(KEY, JSON.stringify(map));
      }
    } catch (e) { /* noop */ }
    notify();
  }

  function notify() {
    if (window.__VS_SETTINGS_OPEN__) return;
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](); } catch (e) { /* noop */ }
    }
  }
  function onChange(fn) { listeners.push(fn); }

  // ---------- 身份层桥接（判定全部交给 core/contentid.js）----------
  function splitKey(srcId, id) { return srcId + ':' + String(id); }
  function parseAlias(a) {
    var s = String(a), i = s.indexOf(':');
    return i < 0 ? null : { src: s.slice(0, i), id: s.slice(i + 1) };
  }
  function cidOf(srcId, id) {
    try {
      if (!V.contentId || !V.contentId.lookup) return null;
      var r = V.contentId.lookup(srcId, id);
      if (!r) return null;
      // ★ core/contentid.js 的 lookup() 返回 { cid, group }（不是裸 cid 字符串）：
      //   当字符串用会拼出 'grp:[object Object]'、aliasesOf 也查不到 → 组永远建不出来
      return (typeof r === 'string') ? r : (r.cid || null);
    } catch (e) { return null; }
  }
  function aliasesOfCid(cid) {
    try {
      return (V.contentId && V.contentId.aliasesOf) ? V.contentId.aliasesOf(cid) : [];
    } catch (e) { return []; }
  }

  /** 从墙缓存分片（vshell.wall.*.<srcId>）查条目元数据（派生组的展示用） */
  function itemFromCache(srcId, vid) {
    var empty = { title: '', pic: '', duration: 0, pubdate: '' };
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.indexOf('vshell.wall.') === 0
          && lk.indexOf('.' + srcId) === lk.length - srcId.length - 1) {
          try {
            var data = JSON.parse(localStorage.getItem(lk));
            if (data && data.items) {
              for (var j = 0; j < data.items.length; j++) {
                var it = data.items[j];
                if (it && String(it.id) === String(vid)) {
                  return {
                    title: it.title || '', pic: it.pic || it.cover || '',
                    duration: it.duration || 0, pubdate: it.pubdate || '',
                  };
                }
              }
            }
          } catch (e) { /* noop */ }
        }
      }
    } catch (e) { /* noop */ }
    return empty;
  }
  /** v0.6.2 从墙缓存分片查该源的 baseUrl（相对路径封面拼域名用） */
  function wallBaseUrl(srcId) {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.indexOf('vshell.wall.') === 0
          && lk.indexOf('.' + srcId) === lk.length - srcId.length - 1) {
          try {
            var data = JSON.parse(localStorage.getItem(lk));
            if (data && data.baseUrl) return data.baseUrl;
          } catch (e) { /* noop */ }
        }
      }
    } catch (e) { /* noop */ }
    return '';
  }
  /** 解析可绘制封面 URL：17c 加密图先解密（picDecryptor）；相对路径拼 baseUrl */
  function resolvePicUrl(srcId, item, baseUrl) {
    var pic = (item && (item.pic || item.cover)) || '';
    if (!pic) return Promise.resolve(null);
    try {
      if (V.siteAdapters && V.siteAdapters.picDecryptorFor) {
        var dec = V.siteAdapters.picDecryptorFor(srcId);
        if (dec) {
          return dec(pic).then(function (u) { return u || null; }).catch(function () { return null; });
        }
      }
    } catch (e) { /* noop */ }
    if (/^https?:\/\//.test(pic) || /^blob:/.test(pic) || /^data:/.test(pic)) return Promise.resolve(pic);
    if (baseUrl && /^\//.test(pic)) return Promise.resolve(baseUrl.replace(/\/+$/, '') + pic);
    return Promise.resolve(pic);
  }
  function picUrlOf(srcId, item) {
    return resolvePicUrl(srcId, item, wallBaseUrl(srcId));
  }

  // ---- 主成员质量（决策 5：番号>标题长>封面非占位>更新时间>源序）----
  var CODE_RE = /[A-Za-z]{2,6}\s*-?\s*\d{2,6}/;
  function qualityScore(meta) {
    var s = 0;
    var title = meta && meta.title ? String(meta.title) : '';
    if (CODE_RE.test(title)) s += 10000;
    s += Math.min(1000, title.length);
    if (meta && meta.pic) s += 500;
    if (meta && meta.pubdate) s += 100;
    return s;
  }
  function srcOrder(srcId) {
    try {
      var cand = V.multisource && V.multisource.allCandidates
        ? V.multisource.allCandidates() : [];
      var i = cand.indexOf(srcId);
      return i < 0 ? 999 : i;
    } catch (e) { return 999; }
  }
  function pickBest(members) {
    var best = members[0], bs = -1;
    members.forEach(function (m) {
      var sc = qualityScore(itemFromCache(m.src, m.id));
      if (sc > bs || (sc === bs && srcOrder(m.src) < srcOrder(best.src))) { bs = sc; best = m; }
    });
    return best;
  }

  // ---------- 派生组（cid → 组对象）----------
  function memberPart(gid, srcId, id) {
    var g = map.groups[gid];
    if (!g || !g.members) return 0;
    for (var i = 0; i < g.members.length; i++) {
      var m = g.members[i];
      if (m.src === srcId && String(m.id) === String(id)) return m.part || 0;
    }
    return 0;
  }
  /** cid → 组对象；别名不足两条（或全被拆开/并走）→ 返回 null 并清掉旧物化 */
  function buildDerived(cid) {
    var gid = GID_PREFIX + cid;
    var al = aliasesOfCid(cid).filter(function (a) {
      if (map.splits[a]) return false;              // 用户显式拆开
      var ov = map.byAlias[a];
      return !(ov && ov !== gid);                   // 已被手动并到别的组
    });
    // 手动并入本组的别名也算成员（addToGroup / mergeGroups 写的覆写）
    Object.keys(map.byAlias).forEach(function (a) {
      if (map.byAlias[a] === gid && al.indexOf(a) < 0) al.push(a);
    });
    if (al.length < 2) {
      var dead = map.groups[gid];
      if (dead && dead.derived) { delete map.groups[gid]; persist(); }
      return null;
    }
    var members = al.map(function (a) {
      var p = parseAlias(a) || { src: '', id: a };
      return { src: p.src, id: String(p.id), part: memberPart(gid, p.src, p.id) };
    });
    members.sort(function (x, y) {          // 稳定顺序，便于 sig 比较
      var kx = x.src + ':' + x.id, ky = y.src + ':' + y.id;
      return kx < ky ? -1 : (kx > ky ? 1 : 0);
    });
    var sig = members.map(function (m) { return m.src + ':' + m.id + ':' + m.part; }).join(',');
    var prev = map.groups[gid];
    if (prev && prev._sig === sig) return prev;      // 无变化 → 不写盘
    var meta = (V.contentId && V.contentId.group) ? (V.contentId.group(cid) || {}) : {};
    var g = prev || {};
    g.id = gid;
    g.cid = cid;
    g.derived = true;
    g.auto = true;
    g._sig = sig;
    g.members = members;
    if (!prev) {
      var best = pickBest(members);
      var info = itemFromCache(best.src, best.id);
      g.title = meta.title || info.title || String(best.id);
      g.cover = info.pic || '';
      g.coverSrc = best.src;
    } else if (!g.title) {
      g.title = meta.title || String(members[0].id);
    }
    g.updatedAt = Date.now();
    map.groups[gid] = g;
    persist();
    return g;
  }
  function groupForCid(cid) {
    var al = aliasesOfCid(cid).slice().sort();
    var sig = al.join(',');
    var c = cache[cid];
    if (c && c.sig === sig) return c.g;
    var g = buildDerived(cid);
    cache[cid] = { g: g, sig: sig };
    return g;
  }

  /** 这条视频属于哪个组（identity → 派生 / 覆写 → 手动组 / 否则 null） */
  function groupOf(srcId, id) {
    if (!srcId || id === undefined || id === null) return null;
    load();
    var k = splitKey(srcId, id);
    if (map.splits[k]) return null;                  // 用户显式拆开
    var ov = map.byAlias[k];
    if (ov) return map.groups[ov] || null;           // 手动并入
    var cid = cidOf(srcId, id);
    if (!cid) return null;
    return groupForCid(cid);
  }
  function getGroup(gid) { load(); return map.groups[gid] || null; }
  function getGroups() { load(); return map.groups; }

  /** v0.6.72 用户需求：组内任何视频都不能再独立显示，只能显示组——
   *  视频墙渲染前过滤：同组只保留第一张（组卡 id 或成员折叠得到的组 id），
   *  其余跳过。seen 由调用方管理生命周期：墙全量重建时传新对象，增量追加
   *  沿用同一对象（否则已显示的组卡会被再次折叠重复）。 */
  function dedupWallItems(items, seen) {
    if (!items || !items.length) return items;
    seen = seen || {};
    return items.filter(function (it) {
      if (!it) return false;
      var gid = null;
      if (it._grp) gid = it.id;                    // 已折叠的组卡（id=grp:xxx）
      else if (it.sourceId) {
        try {
          var gd = groupOf(it.sourceId, it.id);
          if (gd) gid = gd.id;
        } catch (e) { /* noop */ }
      }
      if (!gid) return true;
      if (seen[gid]) return false;
      seen[gid] = true;
      return true;
    });
  }

  // ---------- 手动操作（agg-ui / 详情页调用）----------
  function manualGidFor(ms) {
    var keys = ms.map(function (m) { return m.src + ':' + m.id; }).sort();
    var h = '';
    try { h = V.md5(keys.join(',')); } catch (e) { /* noop */ }
    return MANUAL_PREFIX + (h || String(Math.random()).slice(2)).slice(0, 10);
  }

  /** members=[{src,id,part?}]；opts={title,cover,coverSrc,id}
   *  同内容（cid 相同）→ 不必建手动组，直接派生 + 可选覆写标题/封面；
   *  跨内容合并 → 建手动组并把每条别名指向它。 */
  function createGroup(members, opts) {
    load();
    opts = opts || {};
    var seen = {}, ms = [];
    (members || []).forEach(function (m) {
      if (!m || !m.src || m.id === undefined || m.id === null) return;
      var k = m.src + ':' + String(m.id);
      if (seen[k]) return;
      seen[k] = 1;
      ms.push({ src: m.src, id: String(m.id), part: m.part || 0 });
    });
    if (!ms.length) return null;
    var cids = ms.map(function (m) { return cidOf(m.src, m.id); });
    var sameCid = cids[0] && cids.every(function (c) { return c && c === cids[0]; });
    if (sameCid) {
      var g0 = groupForCid(cids[0]);
      if (g0) {
        if (opts.title !== undefined || opts.cover !== undefined) {
          setTitleCover(g0.id, opts.title, opts.cover, opts.coverSrc);
        }
        return g0.id;
      }
    }
    var gid = opts.id || manualGidFor(ms);
    var best = pickBest(ms);
    var info = itemFromCache(best.src, best.id);
    map.groups[gid] = {
      id: gid, manual: true, auto: false,
      title: opts.title || info.title || String(best.id),
      cover: opts.cover || info.pic || '',
      coverSrc: opts.coverSrc || best.src,
      members: ms,
      updatedAt: Date.now(),
    };
    ms.forEach(function (m) {
      var k = m.src + ':' + m.id;
      delete map.splits[k];
      map.byAlias[k] = gid;
    });
    invalidate(); persist(); notify();
    return gid;
  }

  function addToGroup(gid, member) {
    load();
    var g = map.groups[gid];
    if (!g || !member || !member.src) return false;
    for (var i = 0; i < g.members.length; i++) {
      if (g.members[i].src === member.src && String(g.members[i].id) === String(member.id)) return false;
    }
    var k = member.src + ':' + String(member.id);
    g.members.push({ src: member.src, id: String(member.id), part: member.part || 0 });
    delete map.splits[k];
    map.byAlias[k] = gid;
    g.updatedAt = Date.now();   // 主成员不改（决策 5）
    invalidate(); persist(); notify();
    return true;
  }

  /** 从组里拿掉一条：派生组会记进 splits（否则下一次派生又把它算回来） */
  function removeMember(gid, srcId, id) {
    load();
    var g = map.groups[gid];
    if (!g) return false;
    var k = srcId + ':' + String(id);
    g.members = (g.members || []).filter(function (m) {
      return !(m.src === srcId && String(m.id) === String(id));
    });
    if (map.byAlias[k] === gid) delete map.byAlias[k];
    if (g.derived || g.cid) map.splits[k] = 1;
    g.updatedAt = Date.now();
    if (!g.members.length) delete map.groups[gid];
    invalidate(); persist(); notify();
    return true;
  }

  function mergeGroups(gidA, gidB, opts) {
    load();
    var a = map.groups[gidA], b = map.groups[gidB];
    if (!a || !b || gidA === gidB) return false;
    (b.members || []).forEach(function (m) {
      var dup = (a.members || []).some(function (x) {
        return x.src === m.src && String(x.id) === String(m.id);
      });
      if (!dup) a.members.push({ src: m.src, id: String(m.id), part: m.part || 0 });
    });
    (b.members || []).forEach(function (m) {
      var k = m.src + ':' + String(m.id);
      delete map.splits[k];
      map.byAlias[k] = gidA;              // B 的别名全部改指 A（含 B 的 cid 派生路径）
    });
    if (opts) {
      if (opts.title) a.title = opts.title;
      if (opts.cover) { a.cover = opts.cover; a.coverSrc = opts.coverSrc || a.coverSrc; }
    }
    a.updatedAt = Date.now();
    delete map.groups[gidB];
    invalidate(); persist(); notify();
    return true;
  }

  function setTitleCover(gid, title, cover, coverSrc) {
    load();
    var g = map.groups[gid];
    if (!g) return false;
    // v0.6.258：显式覆写要打标记——组卡默认显示**触发成员**的标题/封面（v0.6.58），
    // 只有打了 customTitle/customCover 才改用组自身的值（否则「设置」按钮等于没生效）
    if (title !== undefined) { g.title = title; g.customTitle = true; }
    if (cover !== undefined) { g.cover = cover; g.coverSrc = coverSrc || g.coverSrc; g.customCover = true; }
    g.updatedAt = Date.now();
    persist(); notify();
    return true;
  }

  /** v0.6.258：清掉显式覆写标记 → 组卡回到「显示触发成员」的默认行为（v0.6.58） */
  function clearTitleCover(gid) {
    load();
    var g = map.groups[gid];
    if (!g) return false;
    delete g.customTitle;
    delete g.customCover;
    g.updatedAt = Date.now();
    persist(); notify();
    return true;
  }

  function setPart(gid, srcId, id, part) {
    load();
    var g = map.groups[gid];
    if (!g) return false;
    for (var i = 0; i < g.members.length; i++) {
      var m = g.members[i];
      if (m.src === srcId && String(m.id) === String(id)) {
        m.part = part;
        g.updatedAt = Date.now();
        invalidate(); persist(); notify();
        return true;
      }
    }
    return false;
  }

  /** 取消这个组：成员全部标记「不合并」（派生组不会自己回来） */
  function removeGroup(gid) {
    load();
    var g = map.groups[gid];
    if (!g) return false;
    (g.members || []).forEach(function (m) {
      var k = m.src + ':' + String(m.id);
      if (map.byAlias[k] === gid) delete map.byAlias[k];
      map.splits[k] = 1;
    });
    delete map.groups[gid];
    invalidate(); persist(); notify();
    return true;
  }

  // ---- 播放排序（决策 6/7：完整版→默认→片段，内按时长，时长不可比→源序）----
  function orderMembers(gid) {
    var g = getGroup(gid);
    if (!g) return [];
    var list = g.members.slice();
    list.sort(function (a, b) {
      var pa = a.part === 1 ? 2 : (a.part === 2 ? 0 : 1);
      var pb = b.part === 1 ? 2 : (b.part === 2 ? 0 : 1);
      if (pa !== pb) return pb - pa;
      var da = a.duration || itemFromCache(a.src, a.id).duration || 0;
      var db = b.duration || itemFromCache(b.src, b.id).duration || 0;
      if (da && db && da !== db) return db - da;
      if (!!da !== !!db) return da ? -1 : 1;
      return srcOrder(a.src) - srcOrder(b.src);
    });
    return list;
  }

  // ---------- 自动登记（唯一副作用：写身份索引）----------
  /** 激活源集合（未激活源——含隐私源——数据不在视野内，禁止自动登记） */
  function activeSrcSet() {
    try {
      var a = V.multisource ? V.multisource.activeSources() : ['acfun'];
      var s = {};
      a.forEach(function (x) { s[x] = 1; });
      s['local'] = 1;
      return s;
    } catch (e) { return { acfun: 1, local: 1 }; }
  }
  function scheduleScan(item, baseUrl) {
    if (!item || !item.id || !item.sourceId || !V.contentId) return;
    if (!activeSrcSet()[item.sourceId]) return;
    var k = item.sourceId + ':' + item.id;
    if (scanned[k]) return;
    scanned[k] = 1;
    scanQueue.push({ item: item, srcId: item.sourceId, baseUrl: baseUrl });
    pumpScan();
  }
  function pumpScan() {
    if (scanRunning || !scanQueue.length) return;
    scanRunning = true;
    var job = scanQueue.shift();
    setTimeout(function () {
      doScan(job).then(
        function () { scanRunning = false; pumpScan(); },
        function () { scanRunning = false; pumpScan(); }
      );
    }, 200);   // 节流，避免首屏抢 CPU
  }
  /** 登记身份：解析封面 URL（★ 必须用解析后的地址，分片里存的是根相对路径，
   *  原始 pic 会让身份层 fetch 到 https://app.local/... 拿 404 → 封面信号永远缺），
   *  绑定完成后若该内容已有别的来源 → 让墙重建，组卡随之出现。 */
  function doScan(job) {
    var item = job.item, srcId = job.srcId;
    if (!srcId || !V.contentId) return Promise.resolve();
    var cid0 = cidOf(srcId, item.id);
    if (cid0 && aliasesOfCid(cid0).length > 1) return Promise.resolve();   // 已认识
    return resolvePicUrl(srcId, item, job.baseUrl).then(function (u) {
      var p = V.contentId.bindQuiet({
        id: item.id, title: item.title, duration: item.duration,
        pic: u || item.pic || item.cover,
      }, srcId);
      if (!p || !p.then) return null;
      return p.then(function () {
        var cid = cidOf(srcId, item.id);
        if (cid && aliasesOfCid(cid).length > 1) { invalidate(); notify(); }
      }).catch(function () { /* noop */ });
    });
  }

  /** 启动补扫历史缓存（vshell.wall.* 分片 items；只扫激活源） */
  function scanCache() {
    var active = activeSrcSet();
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.indexOf('vshell.wall.') === 0) {
          try {
            var data = JSON.parse(localStorage.getItem(lk));
            var base = data && data.baseUrl ? data.baseUrl : '';
            var srcId = lk.slice('vshell.wall.'.length);
            srcId = srcId.substring(srcId.lastIndexOf('.') + 1);
            if (!active[srcId]) continue;
            if (data && data.items && data.items.length) {
              data.items.forEach(function (it) {
                if (it && it.id) {
                  scheduleScan({ id: it.id, sourceId: srcId, title: it.title,
                    duration: it.duration, pic: it.pic || it.cover, pubdate: it.pubdate }, base);
                }
              });
            }
          } catch (e) { /* noop */ }
        }
      }
    } catch (e) { /* noop */ }
  }

  /** v0.6.52 用户拍板：保留数据、仅隐藏——冷启动隐私清洗不删任何组数据。
   *  签名保留（app.js 调用点不动），恒为 no-op。 */
  function cleanInactive() { return false; }

  V.aggregations = {
    isGroupId: isGroupId,
    groupOf: groupOf,
    dedupWallItems: dedupWallItems,
    getGroup: getGroup,
    getGroups: getGroups,
    createGroup: createGroup,
    addToGroup: addToGroup,
    removeMember: removeMember,
    mergeGroups: mergeGroups,
    setTitleCover: setTitleCover,
    clearTitleCover: clearTitleCover,
    setPart: setPart,
    removeGroup: removeGroup,
    reset: reset,
    orderMembers: orderMembers,
    scheduleScan: scheduleScan,
    scanCache: scanCache,
    cleanInactive: cleanInactive,
    resolvePicUrl: resolvePicUrl,
    picUrlOf: picUrlOf,
    wallBaseUrl: wallBaseUrl,
    onChange: onChange,
    notify: notify,
    count: function () { load(); return Object.keys(map.groups).length; },

    /** v0.6.4 手动合并后状态迁移：成员（及被合并组 extraGids）上的
     *  收藏/待看/黑名单/角色设置迁移到组（saved.grp/blacklist.grp/
     *  videoChars.grp）；角色多义 → charConflicts 正常冲突流程。
     *  仅手动合并路径（agg-ui）调用。 */
    migrateStates: function (gid, extraGids) {
      load();
      var g = map.groups[gid];
      if (!g) return;
      var members = g.members || [];
      if (V.saved && V.saved.absorbToGroup) {
        try { V.saved.absorbToGroup(gid, members, g, extraGids); } catch (e) { /* noop */ }
      }
      if (V.blacklist && V.blacklist.absorbToGroup) {
        try { V.blacklist.absorbToGroup(gid, members, g, extraGids); } catch (e) { /* noop */ }
      }
      if (V.characters && V.characters.absorbToGroup) {
        try { V.characters.absorbToGroup(gid, members, extraGids); } catch (e) { /* noop */ }
      }
    },
  };
})();
