/* ============================================================
 * feedview — 抖音刷独立页（v0.6.162 用户需求；v0.6.187 相关视频链）
 *
 * 背景：用户拍板「视频列表只显示为视频墙」。抖音刷不再是列表的一种视图，
 * 而是从**视频详情页**进入的独立页面（详情页 → 顶栏切换键/操作行 →
 * #/feed/<源>:<视频 id>），刷里的「详情」动作再回到详情页 → 两页互切。
 *
 * 列表来源（三档，按优先级）：
 *   ① 来源墙（v0.6.179）：角色页等墙点卡进详情再切刷 → 用**那份墙列表**
 *      （core/wallctx.js 登记，锚点必然在里面）
 *   ② 主页视频流（默认）：V.multisource.homeSources() + cacheKey 'wall.home'
 *      （与主页视频墙同一份分片）；锚点在流里 → 用这份列表
 *   ③ 相关视频链（v0.6.187 用户需求）：锚点**不在**主页流里（典型场景：用户是在
 *      详情页点「相关视频推荐」进来的）→ 列表 = [当前视频] + 它的相关视频 +
 *      「列表最后一个视频」的相关视频 …如此往复。用户原话：
 *      「我希望如果是相关视频推荐里的视频进入抖音刷，那视频来源就是当前视频的
 *       抖音刷列表，然后列表视频不够时，就选列表最后一个视频的相关视频，以此
 *       往复，注意要提前加载」。
 *      「提前加载」= 队列低于 CHAIN_LOW_WATER 就先拉下一条相关列表（不阻塞当前屏）。
 *      主页流模式也接同一条链：主页流拉完就顺着最后一个视频的相关继续刷下去。
 *
 * 交错规则 = 与 core/multiwall.js 相同的「上一个源之后轮到下一个源」轮转
 * （该规则另有几份重复实现——已知 P2 债务，本次不重构）。
 *
 * 与 multiwall 的区别：multiwall 只渲染视频墙，不能喂 feed；这里自己按源 id
 * 取卡（顺带给条目补 sourceId——feed 的取播放源与详情跳转都依赖它）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /** 主页流里找锚点：最多再补拉几轮（每轮一批） */
  var FOCUS_EXTRA_ROUNDS = 2;
  /** 相关链：队列低于这个数就提前拉下一条相关列表（用户要求「注意要提前加载」） */
  var CHAIN_LOW_WATER = 6;
  /** 连续 N 次相关列表没带来新条目 → 认为链到头（也是防环刹车） */
  var CHAIN_MAX_MISS = 2;
  /** 锚点条目不在 V.detailItem 里时，现取一次详情的超时（毫秒） */
  var ANCHOR_DETAIL_TIMEOUT = 2500;

  function mount(outlet, params) {
    var key = (params && params.key) ? String(params.key) : '';
    var wantSrc = null, wantId = null;
    var ci = key.indexOf(':');
    if (ci > 0) { wantSrc = key.slice(0, ci); wantId = key.slice(ci + 1); }
    else if (key) { wantId = key; }

    var page = V.utils.el('div', { className: 'vshell-page vshell-page-feedview' });
    var host = V.utils.el('div', { className: 'vshell-wall-host' });
    page.appendChild(host);
    outlet.appendChild(page);

    /* ★ v0.6.179 用户需求：抖音刷继承「来源墙」——在角色页视频墙点一张卡进详情、
       再切「抖音刷」时，刷里应该是**那张角色墙的列表**，且一进去就停在切换前那条。 */
    var originHit = (wantId && V.wallCtx && V.wallCtx.find) ? V.wallCtx.find(wantSrc, wantId) : null;
    var origin = originHit ? originHit.ctx : null;

    var ids = origin ? [] : ((V.multisource && V.multisource.homeSources)
      ? V.multisource.homeSources() : V.multisource.activeSources());
    var feeds = {};
    var rotate = 0;
    var allEmpty = false;
    var destroyed = false;
    var feedInst = null;
    var items = [];

    function batchSize() {
      var n = (V.multisource && V.multisource.windowSize) ? V.multisource.windowSize() : 8;
      return Math.max(4, n);
    }

    function fetchFor(srcId) {
      return function (pn) {
        var a = V.siteAdapters.adapterFor(srcId);
        if (!a || typeof a.getHomeFeed !== 'function') return Promise.resolve(null);
        return Promise.resolve()
          .then(function () { return a.getHomeFeed(pn); })
          .catch(function () { return null; });
      };
    }

    ids.forEach(function (id) {
      feeds[id] = V.sourceFeed.create({
        srcId: id,
        cacheKey: 'wall.home',           // ★ 与主页视频墙同一份分片
        fetchFn: fetchFor(id),
        filter: function (arr) { return V.blacklist ? V.blacklist.filter(arr) : arr; },
      });
    });

    /* ---------------- 相关视频链（v0.6.187） ---------------- */
    var chainQueue = [];      // 待发条目
    var chainSeen = {};       // id 去重（含已发出的）
    var chainLastId = null;   // 下一条要取「谁的」相关（= 列表最后一个视频）
    var chainSrc = null;      // 相关列表走哪个源的适配器
    var chainBusy = null;     // 进行中的请求（避免重复拉）
    var chainMiss = 0;        // 连续没带来新条目的次数

    function markSeen(it) { if (it && it.id != null) chainSeen[String(it.id)] = 1; }

    /** 拉「chainLastId 的相关视频」进队列。force=false 时仅在低于水位才拉（提前加载） */
    function chainFill(force) {
      if (destroyed) return Promise.resolve(false);
      if (chainBusy) return chainBusy;
      if (!chainLastId || chainMiss >= CHAIN_MAX_MISS) return Promise.resolve(false);
      if (!force && chainQueue.length >= CHAIN_LOW_WATER) return Promise.resolve(false);
      var a = chainSrc && V.siteAdapters.adapterFor(chainSrc);
      if (!a || typeof a.getRelated !== 'function') return Promise.resolve(false);
      chainBusy = Promise.resolve()
        .then(function () { return a.getRelated(chainLastId); })
        .then(function (rel) {
          chainBusy = null;
          if (destroyed) return false;
          var list = (V.blacklist && V.blacklist.filter) ? V.blacklist.filter(rel || []) : (rel || []);
          var added = 0, last = null;
          list.forEach(function (it) {
            if (!it || it.id == null) return;
            if (chainSeen[String(it.id)]) return;      // 去重（含主页流已发过的）
            chainSeen[String(it.id)] = 1;
            if (!it.sourceId) it.sourceId = chainSrc;
            chainQueue.push(it);
            added++; last = it;
          });
          if (last) chainLastId = String(last.id);     // 以「列表最后一个视频」继续往外链
          chainMiss = added ? 0 : chainMiss + 1;
          return added > 0;
        })
        .catch(function () { chainBusy = null; chainMiss += 1; return false; });
      return chainBusy;
    }

    /** 用户要求「提前加载」：队列不足水位 → 后台先拉下一条相关列表 */
    function chainKick() {
      if (chainQueue.length < CHAIN_LOW_WATER) chainFill(false);
    }

    function chainTake(n) {
      var out = [];
      while (n-- > 0 && chainQueue.length) {
        var it = chainQueue.shift();
        if (it && it.id != null) chainSeen[String(it.id)] = 1;
        out.push(it);
      }
      return out;
    }

    /** 相关链供卡：队列空 → 现拉一条（拉不到就是真到头） */
    function chainMore() {
      if (destroyed) return Promise.resolve(null);
      var q = chainTake(batchSize());
      if (q.length) { chainKick(); return Promise.resolve({ items: q }); }
      return chainFill(true).then(function () {
        if (destroyed) return null;
        var q2 = chainTake(batchSize());
        if (q2.length) { chainKick(); return { items: q2 }; }
        return null;
      });
    }

    /* ---------------- 主页流 ---------------- */

    /** 轮转取 n 个（顺带补 sourceId 戳） */
    function takeBatch(n) {
      var out = [];
      var m = ids.length;
      if (!m) return out;
      for (var k = 0; k < n; k++) {
        var got = null, pick = -1;
        for (var i = 0; i < m; i++) {
          pick = (rotate + i) % m;
          var it = feeds[ids[pick]].take();
          if (it) { got = it; break; }
        }
        if (!got) break;
        rotate = (pick + 1) % m;
        if (!got.sourceId) got.sourceId = ids[pick];
        out.push(got);
      }
      if (out.length) {
        markSeen(out[out.length - 1]);
        // 主页流也接同一条相关链：拉到最后一个视频时，从它的相关继续往外链
        chainLastId = String(out[out.length - 1].id);
        if (!chainSrc) chainSrc = out[out.length - 1].sourceId || null;
      }
      return out;
    }

    /** 所有源都拉完且队列空 → 主页流真没有更多了 */
    function drained() {
      return ids.length > 0 && ids.every(function (id) {
        return feeds[id].isDone() && feeds[id].size() === 0;
      });
    }

    function more() {
      if (destroyed) return Promise.resolve(null);
      var b = takeBatch(batchSize());
      if (b.length) { chainKick(); return Promise.resolve({ items: b }); }
      if (allEmpty || drained()) {
        allEmpty = true;
        return chainMore();          // ★ 主页流到头 → 顺着相关链继续刷
      }
      return Promise.all(ids.map(function (id) { return feeds[id].ready(); }))
        .then(function () {
          if (destroyed) return null;
          var b2 = takeBatch(batchSize());
          if (b2.length) { chainKick(); return { items: b2 }; }
          if (drained()) { allEmpty = true; return chainMore(); }
          return null;
        })
        .catch(function () { return null; });
    }

    /* ---------------- 定位与挂载 ---------------- */

    /** 目标视频在给定列表里的序号（有源前缀时按源匹配） */
    function indexInList(list, vid, sid) {
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || String(it.id) !== String(vid)) continue;
        if (sid && it.sourceId && it.sourceId !== sid) continue;
        return i;
      }
      return -1;
    }

    function focusItem(vid, sid) {
      var el = host.querySelector('.vshell-feed');
      if (!el || !el.clientHeight) return false;      // 布局未就绪 → 交给 focusLoop 重试
      var idx = indexInList(items, vid, sid);
      if (idx < 0) return false;
      var prev = el.style.scrollBehavior;
      el.style.scrollBehavior = 'auto';               // 直接定位，不要平滑滚动
      el.scrollTop = idx * el.clientHeight;
      el.style.scrollBehavior = prev || '';
      return true;
    }

    function focusLoop(tries) {
      if (destroyed || !wantId) return;
      if (focusItem(wantId, wantSrc)) return;
      if (tries > 0) requestAnimationFrame(function () { focusLoop(tries - 1); });
    }

    /** 挂载刷：initItems = 首屏条目，moreFn = 后续加载 */
    function mountFeed(initItems, moreFn) {
      items = initItems;
      feedInst = V.feed.mount(host, { items: items, getMore: moreFn, onSlide: publishCurrent });
      if (wantId) focusLoop(3);
    }

    /** v0.6.182：边滑边把当前屏写回 URL（切换键/分享/刷新都靠它）——
     *  用 history.replaceState，**不触发 hashchange** → 不会重挂本页。 */
    function publishCurrent(item) {
      if (!item || item.id == null) return;
      var sid = item.sourceId || null;
      V.feedCurrent = { src: sid, id: String(item.id), ts: Date.now() };
      var pre = (sid && sid !== 'local' && sid !== 'grp') ? sid + ':' : '';
      var h = '#/feed/' + encodeURIComponent(pre + item.id);
      try { if (location.hash !== h) history.replaceState(null, '', h); } catch (e) { /* noop */ }
    }

    /** 来源墙列表自己没有翻页加载器时，就是一份**有限的**列表（刷到底即止） */
    function originMore() {
      if (!origin || !origin.more) return Promise.resolve(null);
      return Promise.resolve()
        .then(function () { return origin.more(); })
        .catch(function () { return null; });
    }

    /* ---------------- 相关链模式的锚点条目 ---------------- */

    /** 取当前视频的卡片条目：详情页登记的 V.detailItem 优先，否则现取一次详情
     *  （超时/失败就用最小条目——feed 只需要 id + 归属源就能取播放源） */
    function anchorItemFor(cb) {
      var want = String(wantId);
      if (V.detailItem && String(V.detailItem.id) === want) { cb(V.detailItem); return; }
      var a = wantSrc && V.siteAdapters.adapterFor(wantSrc);
      var done = false;
      function finish(it) { if (!done) { done = true; cb(it); } }
      var minimal = { id: wantId, sourceId: wantSrc, title: '', pic: '', duration: 0 };
      if (!a || typeof a.getVideoDetail !== 'function') { finish(minimal); return; }
      setTimeout(function () { finish(minimal); }, ANCHOR_DETAIL_TIMEOUT);
      Promise.resolve()
        .then(function () { return a.getVideoDetail(wantId); })
        .then(function (d) {
          if (!d) { finish(minimal); return; }
          finish({
            id: wantId, sourceId: wantSrc || d.sourceId || null,
            title: d.title || '', pic: d.pic || '', duration: d.duration || 0,
          });
        })
        .catch(function () { finish(minimal); });
    }

    /** ★ v0.6.187：锚点不在主页流里（从「相关视频推荐」进来的就是这样）→
     *  列表 = [当前视频] + 它的相关视频 + 最后一个视频的相关视频…（提前加载见 chainKick） */
    function startChain() {
      anchorItemFor(function (it) {
        if (destroyed) return;
        chainSrc = it.sourceId || wantSrc || (V.multisource ? V.multisource.primary() : null);
        chainLastId = String(it.id);
        markSeen(it);
        mountFeed([it], chainMore);
        /* v0.6.188：**只挂一屏时用户没得滑**（「滑到最后一屏」无从触发 getMore）→
           第一屏渲染后立刻把锚点的相关列表并进去（用户要求「注意要提前加载」） */
        chainFill(true).then(function () {
          if (destroyed) return;
          var extra = chainTake(batchSize());
          if (!extra.length) return;
          items = items.concat(extra);
          if (feedInst && feedInst.updateItems) feedInst.updateItems(extra);
        });
      });
    }

    /* ---------------- 启动 ---------------- */

    if (origin) {
      // 来源墙（角色页等）：内容就是这份列表，锚点必然在里面
      mountFeed(origin.items.slice(), originMore);
    } else {
      Promise.all(ids.map(function (id) { return feeds[id].init(); })).then(function () {
        if (destroyed) return;
        // 先在主页流里找锚点（先看已到货的，最多再补拉 FOCUS_EXTRA_ROUNDS 轮）
        var acc = takeBatch(batchSize());
        var rounds = FOCUS_EXTRA_ROUNDS;
        function search() {
          if (destroyed) return;
          if (indexInList(acc, wantId, wantSrc) >= 0 || !wantId) { finishHome(); return; }
          if (rounds-- <= 0) { startChain(); return; }        // ★ 流里没有 → 相关视频链
          var b = takeBatch(batchSize());
          if (b.length) { acc = acc.concat(b); search(); return; }
          if (drained()) { startChain(); return; }
          Promise.all(ids.map(function (id) { return feeds[id].ready(); }))
            .then(function () {
              if (destroyed) return;
              var b2 = takeBatch(batchSize());
              if (b2.length) acc = acc.concat(b2);
              search();
            })
            .catch(function () { if (!destroyed) search(); });
        }
        function finishHome() {
          if (destroyed) return;
          if (!acc.length) { host.appendChild(V.wall.empty('主页视频墙还没有内容', 'codicon-inbox')); return; }
          mountFeed(acc, more);
        }
        search();
      }).catch(function (e) {
        if (!destroyed) console.warn('[vshell] 抖音刷页初始化失败', e);
      });
    }

    return {
      destroy: function () {
        destroyed = true;
        V.feedCurrent = null;      // v0.6.182：离开刷页即失效，避免切换键拿到过期当前屏
        if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
        ids.forEach(function (id) {
          if (feeds[id]) { try { feeds[id].destroy(); } catch (e) { /* noop */ } }
        });
        if (page.parentNode) page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  /* 路由名 = 'feed'（core/router.js 的 case 'feed'），故页面对象挂 V.pages.feed */
  V.pages.feed = { mount: mount };
})();
