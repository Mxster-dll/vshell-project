/* ============================================================
 * source-feed — 数据源层独立预取队列（v0.6.0 用户需求：数据源隔离 +
 * 增量拉取 + 每源缓存分片）
 *
 * 用户拍板的「分级请求」双层结构的下层：**每个 feed = 一个拉取序列**
 * （一个 fetchFn + 一个缓存分片键）。主页 = 每源一个 feed（getHomeFeed）；
 * 聚合搜索 = 每（源,标签）一个 feed；角色聚合 = 每（源,关键词）一个 feed。
 *
 * 语义（用户拍板 2026-08 grilling）：
 *   - 增量拉取：每次从源**最新页（page 1）重拉**，过滤「已拿过 id」，
 *     只取净新增，凑满 batch 条净新增（默认 10）或 hasMore=false 才停。
 *     净新增按源返回顺序（页码顺序：最新在前）插入队列**头部**。
 *   - 预取阈值：队列剩余 < threshold（默认 10）→ 立刻请求补货；请求期间
 *     组合层来 take 就用已有队列顶出去。
 *   - 增量归并：新请求结果 fresh 与历史 history 按源返回顺序合并——
 *     交集项（cd）用新数据刷新字段、仅新增（ab）插最前、仅缓存（ef）不动。
 *   - 缓存分片：每源存**全部历史**（键 vshell.<cacheKey>.<srcId>），
 *     「已拿过 id」从 history 推导（不冗余单存 id 数组）。
 *   - 相对路径：源返回数据附带 baseUrl（当前域名）→ 持久化时把 pic/face
 *     相对化（去 baseUrl 前缀），加载时用 baseUrl 拼回；不提供 baseUrl 的
 *     源保持完整 URL 原样存储（向后兼容）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var DEF_THRESHOLD = 10;
  var DEF_BATCH = 10;
  var MAX_PULL_PAGES = 8;   // 单次预取最多拉页数（防死循环）
  // v0.6.229：缓存分片里的 hasMore:false 原先被当作**永久判决**（loadCache 直接
  // 采信 → init() 的 prefetch() 在 `if (done || !hasMore) return` 处短路）——
  // 站点故障期/异常响应写下的残片会让该 feed 再也拉不到新内容，只有「空缓存」
  // 才自愈。实测角色页「台北娜娜」：「娜娜」关键词的 17c 分片 24 条、91n 分片
  // **1 条**，线上实时搜索却仍有大量命中（17c 每页 9-16 条、91n 4 页共 32 条）
  // → 角色页几乎只剩 kkav（用户提问「为什么角色页只有 kkav 的视频」）。
  // 三重不信任：①条数不足一批（残片）②无 exhaustedAt 字段（旧版分片，一次性
  // 重验）③耗尽声明超过 TTL（源内容会变，判决不该永久有效）。
  var EXHAUST_TTL = 6 * 60 * 60 * 1000;   // 耗尽声明有效期 6 小时
  var EXHAUST_SMALL_TTL = 10 * 60 * 1000; // 残片（条数 < 一批）的耗尽声明只信 10 分钟
  var MIN_TRUST_ITEMS = 10;               // 少于一批的「已耗尽」视为残片

  /**
   * create(opts) → feed 实例
   *   opts.srcId    数据源 id（标注 sourceId + 缓存分片键尾）
   *   opts.cacheKey 缓存分片 base（如 'wall.home' → 键 vshell.wall.home.<srcId>）
   *   opts.fetchFn(page) → Promise<{items, hasMore, baseUrl?}> | null（失败）
   *   opts.filter(items) → items（黑名单过滤，可选）
   *   opts.threshold 预取阈值（默认 10）
   *   opts.batch    每次凑满净新增数（默认 10）
   *   opts.onDrain() 源耗尽（hasMore=false 且队列空）回调（可选）
   *
   * feed 接口：
   *   init()        → Promise（读缓存分片 + 后台增量拉取）
   *   take()        → item | null（取队头；自动触发预取）
   *   size()        → number（待供应队列剩余）
   *   hasMore()     → bool
   *   isDone()      → bool（hasMore=false 且 size=0）
   *   ready()       → Promise<bool>（队列非空或确定无更多则 resolve true/false；
   *                    否则触发/等待预取）
   *   refresh(opt)  → Promise<bool>（v0.6.229：解除「已耗尽」判决重拉；
   *                    {hard:true} 丢弃历史，等于清空该分片重拉）
   *   refilter()    → number（v0.6.231：用当前 filter 重滤已取到的条目，
   *                    返回剔除条数——词表/黑名单变更后立刻下架旧条目）
   *   destroy()
   */
  function create(opts) {
    opts = opts || {};
    var srcId = String(opts.srcId || 'acfun');
    var cacheKey = opts.cacheKey || 'wall';
    var threshold = (typeof opts.threshold === 'number' && opts.threshold > 0)
      ? opts.threshold : DEF_THRESHOLD;
    var batch = (typeof opts.batch === 'number' && opts.batch > 0)
      ? opts.batch : DEF_BATCH;

    var history = [];       // 源返回顺序（最新在前），全部已拿过；持久化 + seen
    var queue = [];         // 待供应（最新在前）；take 从这里 shift
    var seenMap = {};       // id → item（全部已拿过，去重用）
    var cursor = 1;         // 下次网络页码
    var hasMore = true;
    var exhaustedAt = 0;    // v0.6.229：判定「源已耗尽」的时刻（0 = 未耗尽/未声明）
    var loading = false;
    var done = false;       // hasMore=false 且 queue 空
    var destroyed = false;
    var baseUrl = '';       // 当前域名（相对路径拼接用；随网络请求更新）
    var inflight = null;    // 在途预取 Promise（防重入）

    function cacheKeyFull() {
      try { return V.store.scopedKey(cacheKey, srcId); }
      catch (e) { return cacheKey + '.' + srcId; }
    }

    /* ---------- 相对路径 ---------- */

    /** 从 items 里自动提取「当前域名」（scheme://host 或 //host）——
     *  数据源域名会变（CDN 轮换），但相对路径不变；每次网络返回的最新
     *  域名作为 baseUrl，供缓存相对化 + 渲染拼回。显式 res.baseUrl 优先。 */
    function extractBaseUrl(items) {
      for (var i = 0; i < (items || []).length; i++) {
        var pic = items[i] && items[i].pic;
        if (pic && typeof pic === 'string') {
          var m = pic.match(/^(https?:\/\/[^\/]+|\/\/[^\/]+)/);
          if (m) return m[1];
        }
      }
      return '';
    }

    /** 完整 URL → 相对路径（仅当 pic/face 以 baseUrl 开头）；无 baseUrl 原样 */
    function toRelative(item) {
      if (!baseUrl || !item) return item;
      var out = {};
      Object.keys(item).forEach(function (k) { out[k] = item[k]; });
      if (out.pic && out.pic.indexOf(baseUrl) === 0) {
        out.pic = out.pic.slice(baseUrl.length) || '/';
      }
      if (out.owner && out.owner.face && out.owner.face.indexOf(baseUrl) === 0) {
        out.owner = { name: out.owner.name, face: out.owner.face.slice(baseUrl.length) || '/' };
      }
      return out;
    }

    /** 相对路径 → 完整 URL（/ 开头拼 baseUrl）；其余原样 */
    function toAbsolute(item) {
      if (!baseUrl || !item) return item;
      if (item.pic && item.pic.charAt(0) === '/') item.pic = baseUrl + item.pic;
      if (item.owner && item.owner.face && item.owner.face.charAt(0) === '/') {
        item.owner.face = baseUrl + item.owner.face;
      }
      return item;
    }

    /* ---------- 缓存分片 ---------- */

    function loadCache() {
      var c = null;
      try {
        V.store.migrateScoped(cacheKey, cacheKeyFull());
        c = V.store.get(cacheKeyFull());
      } catch (e) { /* noop */ }
      if (c && typeof c === 'object') {
        if (typeof c.baseUrl === 'string' && c.baseUrl) baseUrl = c.baseUrl;
        var items = Array.isArray(c.items) ? c.items : [];
        // v0.5.10：缓存加载同样应用 opts.filter（黑名单/排除词）——缓存是
        // 历史拉取结果，可能早于黑名单/排除词变更；不过滤会让被剔除的视频
        // 从缓存复活。仅过滤内存 queue，history 保留（persist 不变，改回条件即可恢复）。
        if (opts.filter) items = opts.filter(items);
        // v0.6.0 自愈：旧版加密封面缓存（pic 为 blob: 会话级 URL，重启失效）
        // 是**毒缓存**——逐条清空 pic 后这些 item 仍在 seenMap（净新增=0），
        // 增量拉取永不刷新其 pic → 封面恒黑。发现任意 blob: pic 即整片作废，
        // 强制 prefetch 重建为可持久化原始 URL。
        var poisoned = items.some(function (it) {
          return it && typeof it.pic === 'string' && it.pic.indexOf('blob:') === 0;
        });
        if (poisoned) items = [];
        history = [];
        seenMap = {};
        items.forEach(function (it) {
          if (!it || !it.id) return;
          it.sourceId = it.sourceId || srcId;   // 归属源标注（旧数据按键名归属）
          toAbsolute(it);
          seenMap[String(it.id)] = it;
          history.push(it);
        });
        if (typeof c.hasMore === 'boolean') {
          hasMore = c.hasMore;
          exhaustedAt = Number(c.exhaustedAt) || 0;
          // v0.6.0 自愈：空 items + hasMore:false 是坏缓存——adapter 未就绪时
          // fetchFn 返回 {items:[],hasMore:false} 被误判为「源已耗尽」持久化，
          // 之后 prefetch() 因 hasMore=false 短路永不拉取 → 主页永久空态。
          // 空缓存不信任「已耗尽」，强制 hasMore=true 让 init 的 prefetch 重试。
          if (!history.length && !hasMore) hasMore = true;
          // v0.6.229：再加三重不信任 → 重新验证（解除后 init() 的 prefetch()
          // 会从 page 1 增量拉取补齐）：
          //   ①无 exhaustedAt（旧版分片，age=Infinity）②残片（条数 < 一批，
          //   只信 10 分钟）③耗尽声明超过 6 小时（源内容会变，判决不该永久）。
          var age = exhaustedAt ? (Date.now() - exhaustedAt) : Infinity;
          var ttl = history.length < MIN_TRUST_ITEMS ? EXHAUST_SMALL_TTL : EXHAUST_TTL;
          if (!hasMore && age > ttl) {
            hasMore = true;
            exhaustedAt = 0;
          }
        }
      }
      queue = history.slice();
      return history.length;
    }

    function persist() {
      try {
        var relItems = history.map(toRelative);
        V.store.set(cacheKeyFull(), {
          baseUrl: baseUrl,
          items: relItems,
          hasMore: hasMore,
          // v0.6.229：耗尽声明带时间戳 —— 无此字段（旧版分片）即视为待重验
          exhaustedAt: hasMore ? 0 : (exhaustedAt || Date.now()),
          savedAt: Date.now(),
        });
        // v0.6.23 每源视频 id 表：预览拉取到即写（stat 无条件更新、静态
        // 首次有效写）——详情页占位统一读这张表。
        if (V.videoTable && V.videoTable.upsertBatch) {
          V.videoTable.upsertBatch(srcId, relItems);
        }
      } catch (e) { /* quota */ }
    }

    /* ---------- 预取（增量拉取 + 归并） ---------- */

    /** 拉一页：返回是否拉到净新增；depth = 已拉页数（防死循环——源返回
     *  相同数据（分页失效）或内容恰好全 seen 时，净新增恒 0、hasMore 恒
     *  true → 无限拉页。超过 MAX_PULL_PAGES 页强制停止本轮预取）。
     *
     *  ★v0.6.229 修：原实现递归翻页时 `netNew/fresh` 是**本次调用的局部变量**，
     *  归并只在终止那一页发生 ⇒ 前面几页的条目全被丢掉（但 id 已写进 seenMap
     *  「已见过」，本轮及后续都当净新增=0 永不补回）。kkav 每页关键词命中 ≥10
     *  条（立即归并）所以缓存能长到 187 条；17c/91n 每页只命中 7-9 条 → 条目
     *  被丢光，只剩最后一页 —— 这就是「角色页只有 kkav 的视频」的真正原因。
     *  现在用 acc 跨页累积，整轮结束（凑满 batch / 源耗尽 / 页数上限）才归并一次。 */
    function pullOne(depth, acc) {
      depth = depth || 0;
      acc = acc || { netNew: [], fresh: [], freshSeen: {} };
      if (destroyed || done) return Promise.resolve(null);
      var fn = opts.fetchFn;
      if (typeof fn !== 'function') {
        hasMore = false;
        return Promise.resolve(null);
      }
      if (depth >= MAX_PULL_PAGES) {
        // 连续多页无净新增：保留 hasMore（下次滚动再试），强制停止
        if (depth > 0) mergeAndPersist(acc.netNew, acc.fresh);   // 无新增也持久化 hasMore 态
        return Promise.resolve(null);
      }
      return Promise.resolve().then(function () {
        return fn(cursor);
      }).then(function (res) {
        if (destroyed || done || !res) return null;
        if (typeof res.baseUrl === 'string' && res.baseUrl) baseUrl = res.baseUrl;
        var items = opts.filter ? opts.filter(res.items || []) : (res.items || []);
        if (!baseUrl) baseUrl = extractBaseUrl(items);   // 自动提取当前域名
        (items || []).forEach(function (it) {
          if (!it || !it.id) return;
          it.sourceId = it.sourceId || srcId;
          var k = String(it.id);
          var existed = !!seenMap[k];
          seenMap[k] = it;               // 交集 → 字段刷新（新数据覆盖旧字段）
          if (!existed) acc.netNew.push(it);   // 净新增（跨页累积）
          if (!acc.freshSeen[k]) { acc.freshSeen[k] = true; acc.fresh.push(it); }
        });
        cursor++;
        hasMore = !!res.hasMore;
        exhaustedAt = hasMore ? 0 : Date.now();   // v0.6.229：记录耗尽时刻
        if (acc.netNew.length >= batch || !hasMore) {
          return mergeAndPersist(acc.netNew, acc.fresh);
        }
        // 净新增不足 → 继续拉下一页（累积器带上，见函数头注释）
        return pullOne(depth + 1, acc);
      }).catch(function () {
        // 拉取失败：cursor 不递增，保留重试（下次 take/ready 再触发）。
        // 已拉到手的部分（acc）不能丢——归并后再返回（失败页不递增 cursor）。
        if (acc.netNew.length || acc.fresh.length) mergeAndPersist(acc.netNew, acc.fresh);
        return null;
      });
    }

    /** 归并 fresh 到 history（源返回顺序）；netNew 插 queue 头；持久化 */
    function mergeAndPersist(netNew, fresh) {
      // history = fresh（按源返回顺序）+ history 中不在 fresh 的（按原序）
      var freshIds = {};
      fresh.forEach(function (it) { freshIds[String(it.id)] = true; });
      var newHistory = fresh.slice();
      history.forEach(function (h) {
        if (!freshIds[String(h.id)]) newHistory.push(h);
      });
      history = newHistory;
      // queue = fresh 中「净新增 或 原 queue 待供应交集」（按 fresh 序）
      //        + 原 queue 中不在 fresh 的（更旧，保持原序）
      var netNewIds = {};
      netNew.forEach(function (it) { netNewIds[String(it.id)] = true; });
      var oldQueueIds = {};
      queue.forEach(function (it) { oldQueueIds[String(it.id)] = true; });
      var newQueue = [];
      fresh.forEach(function (it) {
        var k = String(it.id);
        if (netNewIds[k] || oldQueueIds[k]) newQueue.push(it);
      });
      queue.forEach(function (it) {
        if (!freshIds[String(it.id)]) newQueue.push(it);
      });
      queue = newQueue;
      persist();
      return netNew.length > 0;
    }

    /** 预取（防重入）：凑满 batch 条净新增；返回 Promise<bool>（是否有新增） */
    function prefetch() {
      if (destroyed) return Promise.resolve(false);
      if (done || !hasMore) return Promise.resolve(false);
      if (inflight) return inflight;
      loading = true;
      inflight = pullOne().then(function (got) {
        loading = false;
        inflight = null;
        updateDone();
        // v0.6.20：onData **每次预取完成都触发**（不只净新增）——纯交集刷新
        // 也更新了 history 里的 stat（播放/弹幕），已渲染卡片需要跟随热更新。
        try { if (opts.onData) opts.onData(); } catch (e) { /* noop */ }
        return !!got;
      }).catch(function () {
        loading = false;
        inflight = null;
        updateDone();
        return false;
      });
      return inflight;
    }

    function updateDone() {
      if (!hasMore && !queue.length && !loading) {
        if (!done) {
          done = true;
          try { if (opts.onDrain) opts.onDrain(); } catch (e) { /* noop */ }
        }
      }
    }

    /* ---------- 对外接口 ---------- */

    function take() {
      if (destroyed) return null;
      var it = queue.shift();
      // 队列降到阈值以下 → 立刻预取（用户：剩余 < threshold 就请求）
      if (it && queue.length < threshold && hasMore && !loading) {
        prefetch();
      }
      return it || null;
    }

    function size() { return queue.length; }

    function isDone() { return done; }

    /** 队列非空 → 立即 true；确定无更多 → false；否则触发/等待预取 */
    function ready() {
      if (destroyed) return Promise.resolve(false);
      if (queue.length) return Promise.resolve(true);
      if (done || !hasMore) return Promise.resolve(false);
      return prefetch().then(function (got) {
        return queue.length > 0;
      });
    }

    function init() {
      loadCache();
      // 冷启动：缓存立即可用；**总是**后台从最新页（cursor=1）增量拉取——
      // 捕捉源里新发布的、本地没有的视频（「下次访问新数据放前面」）。
      // 注意：不能按 queue.length < threshold 条件触发（缓存恰好 >= threshold
      // 时会跳过预取 → 既不拉新也不 persist → 分片丢失）。
      prefetch();
      return Promise.resolve(history.length);
    }

    /** 按当前 opts.filter 重新过滤**已取到**的条目（v0.6.231）：
     *  关键词/独立词排除/黑名单等规则变更后，history 与 queue 里的旧条目必须
     *  立刻下架——否则页面只是重渲染，仍会显示已被排除的视频（用户反馈
     *  「加了独立词排除，但包含该词的视频还在」）。返回被剔除的条数。 */
    function refilter() {
      var f = opts.filter;
      if (typeof f !== 'function') return 0;
      function pass(it) {
        try { var r = f([it]); return !!(r && r.length); } catch (e) { return true; }
      }
      var removed = 0;
      history = history.filter(function (it) {
        if (pass(it)) return true;
        delete seenMap[String(it.id)];   // 规则改回时还能重新取到
        removed++;
        return false;
      });
      queue = queue.filter(pass);
      if (removed) persist();
      return removed;
    }

    /** 主动重拉（v0.6.229，用户提问「角色页只有 kkav」后新增）：
     *  {hard:true} 连历史一起丢（等于清空该分片重拉），否则只解除「已耗尽」
     *  判决并从 page 1 增量拉取。返回 Promise<bool>（是否有净新增）。 */
    function refresh(opt) {
      if (destroyed) return Promise.resolve(false);
      opt = opt || {};
      if (opt.hard) {
        history = [];
        queue = [];
        seenMap = {};
        baseUrl = '';
      }
      cursor = 1;
      hasMore = true;
      done = false;
      exhaustedAt = 0;
      return prefetch();
    }

    function destroy() {
      destroyed = true;
      inflight = null;
    }

    return {
      init: init,
      take: take,
      size: size,
      hasMore: function () { return hasMore; },
      isDone: isDone,
      ready: ready,
      /** 最新合并结果快照（history，最新在前）——onData 热更新用 */
      items: function () { return history.slice(); },
      refresh: refresh,
      refilter: refilter,
      exhaustedAt: function () { return exhaustedAt; },
      destroy: destroy,
    };
  }

  V.sourceFeed = { create: create };
})();
