/* ============================================================
 * history — 观看历史（v0.6.193 用户需求）
 *
 * 用户原话：「我们希望添加一个观看历史的功能，注意视频从哪个数据源来，
 *   其历史就存在对应数据源中，显示时聚合」。
 *
 * 存：**写侧早已分源**——core/watched.js 的 mark(id, srcId) 把「正式播放
 *   满 5 秒」的记录写进 vshell.watched.<源> = { id: 观看时间 }（v0.5.6 起
 *   即按数据源隔离，v0.6.117 修过「写错桶」的 B4 缺陷）。本页不改写侧。
 * 读：V.watched.entries()/bySource()/clearSource()/clearAll() —— 聚合全部
 *   数据源（**含隐私源**：kkav/17c 冷启动会被清洗出启用集，若按启用集取
 *   它们的历史会凭空消失），时间倒序；chips 可按源筛选（#/history?src=）。
 *
 * 元数据（标题/封面/时长/UP）取自 V.videoTable（每源一份，feed 预览时
 *   upsert、详情加载时全量覆盖写，永不清理）；表里还没有的条目按需调
 *   adapterFor(源).getVideoDetail(id) 回填并 touchDetail 落表——回填完成后
 *   **只替换那一张卡**（不整页重渲染，避免整墙重播入场动画）。
 *
 * 卡片日期槽显示**观看时间**（历史页语义，不是发布时间）；底部左侧的
 *   数据源标签由 video-card 按 item.sourceId 自己渲染（v0.6.189）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var PAGE_SIZE = 60;    // 首屏最多建卡数（历史可能上千条，墙卡是全 DOM 实体）
  var MORE_STEP = 60;    // 「显示更多」每次追加
  var BF_MAX = 36;       // 进页瞬间的元数据回填补拉上限（不轰炸站点）
  var BF_GAP = 240;      // 每条错开毫秒（并发被拉开）
  var CONFIRM_MS = 4000; // 「再次点击确认清除」窗口

  /** 源显示名：与卡片左下角标签共用一套解析（video-card.sourceLabel） */
  function srcName(srcId) {
    try {
      if (V.videoCard && V.videoCard.sourceLabel) return String(V.videoCard.sourceLabel(srcId));
    } catch (e) { /* noop */ }
    return String(srcId || '');
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** 分组标题：今天 / 昨天 / 星期X / M月D日 / YYYY-MM-DD */
  function groupTitle(ts) {
    var d = new Date(ts);
    var now = new Date();
    var day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var days = Math.round((day0 - day) / 86400000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 7) return '星期' + '日一二三四五六'.charAt(d.getDay());
    if (d.getFullYear() === now.getFullYear()) {
      return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
    }
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  /** 历史条目的封面 URL（videoTable 里的 cover 有两种坑）：
   *  ① 无解密器源（kkav/local/acfun…）：video-card 把 pic **直接用**当 poster，
   *     而表里的 kkav 封面是**根相对路径**（墙分片持久化时被 source-feed 的
   *     toRelative 剥掉了主机）→ 打到 https://app.local/... = 404 → 卡片永远
   *     空 poster（实测历史页 28 张 kkav 全如此）。这里用墙分片的 baseUrl
   *     补主机（V.aggregations.wallBaseUrl，与 _grp 组卡同一口径）。
   *  ② 加密源（91n/17c）：**保留原始 URL（含相对路径）**——它们的解密器
   *     自己会补封面主机（decryptPic 的 toPicUrl），提前拼反而会打断自愈。 */
  function picOf(srcId, cover) {
    var p = String(cover || '');
    if (!p) return '';
    if (p.charAt(0) !== '/' && p.indexOf('//') !== 0) return p;
    try { if (V.siteAdapters.picDecryptorFor(srcId)) return p; } catch (e) { /* noop */ }
    var base = '';
    try { base = String(V.aggregations.wallBaseUrl(srcId) || ''); } catch (e) { base = ''; }
    return base ? (base.replace(/\/+$/, '') + p) : p;
  }

  /** 建卡（两处共用：首屏/追加 与 回填后原地替换）——保持 --i 阶梯与多选注册 */
  function makeCard(item, staggerIdx) {
    var card = V.videoCard.create(item, { layout: V.wall.layout() });
    card.style.setProperty('--i', String((staggerIdx || 0) % 12));
    if (V.aggUi && V.aggUi.isMultiActive) {
      try { if (V.aggUi.isMultiActive()) V.aggUi.registerCard(card); } catch (e) { /* noop */ }
    }
    return card;
  }

  function mount(outlet, params, query) {
    var done = false;
    var page = V.utils.el('div', { className: 'vshell-page vshell-page-history' });
    outlet.appendChild(page);

    var filter = (query && query.src) || '';   // '' = 全部数据源
    var shown = PAGE_SIZE;
    var failed = {};      // 'src:id' → true（回填失败：标题退化为「视频 <id>」）
    var tried = {};       // 'src:id' → true（本页会话内只回填一次）
    // 'src:id' → 本次会话回填拿到的封面（适配器 getVideoDetail 返回的是**已解密
    // 的 blob: URL**——不能落表（videoTable 拒收 blob），但当前页面用得了。
    // 跨 re-render 保留，避免每次重渲染又退回占位图）
    var picNow = {};
    var cardBy = {};      // 'src:id' → 卡片元素（回填后就地替换）
    var groups = [];      // [{ key, wall, titleEl, count }]
    var confirming = false;
    var confirmTimer = null;
    var renderTimer = null;
    var backfillTimer = null;
    var lastSelfRender = 0;

    var countEl = V.utils.el('span', { className: 'vshell-page-sub' });
    var clearBtn = V.utils.el('button', {
      className: 'vshell-btn vshell-hist-clear', type: 'button',
    }, '清除历史');
    var chipsHost = V.utils.el('div', { className: 'vshell-hist-chips' });
    var body = V.utils.el('div', { className: 'vshell-hist-body' });
    var moreHost = V.utils.el('div', { className: 'vshell-hist-more' });

    page.appendChild(V.utils.el('div', { className: 'vshell-page-head' }, [
      V.utils.el('h1', { className: 'vshell-page-title' }, '观看历史'),
      countEl,
      clearBtn,
    ]));
    page.appendChild(chipsHost);
    page.appendChild(body);
    page.appendChild(moreHost);

    /** 一条历史 → 卡片 item（pubdate 用观看时间：历史页的日期槽语义） */
    function itemOf(e) {
      var key = e.srcId + ':' + e.id;
      var m = null;
      try { m = V.videoTable.get(e.srcId, e.id); } catch (err) { m = null; }
      var title = (m && m.title) || (failed[key] ? ('视频 ' + e.id) : '加载中…');
      return {
        id: e.id,
        sourceId: e.srcId,
        title: title,
        pic: (m && m.cover) || '',
        duration: (m && m.duration) || 0,
        // pubdate 的单位是**秒**（适配器 toSeconds 口径、卡片 fmtDate 也按秒解）
        // —— 直接塞毫秒会渲染成 58707 年
        pubdate: Math.floor(e.ts / 1000),
        pic: picNow[key] || picOf(e.srcId, (m && m.cover) || ''),
        owner: (m && m.owner) || null,
        stat: { danmaku: (m && m.danmaku) || 0 },
      };
    }

    function chip(srcId, label, count) {
      var el = V.utils.el('button', {
        className: 'vshell-hist-chip' + (filter === srcId ? ' is-active' : ''),
        type: 'button',
        title: label + ' · ' + count + ' 条',
      }, [
        V.utils.el('span', { className: 'vshell-hist-chip-name' }, label),
        V.utils.el('span', { className: 'vshell-hist-chip-num' }, String(count)),
      ]);
      el.addEventListener('click', function () {
        if (done || filter === srcId) return;
        filter = srcId;
        shown = PAGE_SIZE;
        resetConfirm();
        render();
      });
      return el;
    }

    function renderChips(stats) {
      chipsHost.innerHTML = '';
      var total = stats.reduce(function (n, s) { return n + s.count; }, 0);
      if (!total) { chipsHost.style.display = 'none'; return; }
      chipsHost.style.display = '';
      chipsHost.appendChild(chip('', '全部', total));
      stats.forEach(function (s) { chipsHost.appendChild(chip(s.srcId, srcName(s.srcId), s.count)); });
    }

    /** 追加一批条目（按天分组；已存在的组续在同一条墙里）
     *  v0.6.235 用户需求：同一聚合组只显示一张卡（**后加入的卡去重**）——
     *  历史里「同一视频在多个源都看过」是最常见的来源。seen 挂在页面 `body`
     *  上，跨「按天分组」的多个墙容器**共享一份**（不是每墙一份）。 */
    function appendEntries(list) {
      list.forEach(function (e) {
        var item = itemOf(e);
        // 组去重判定与 V.wall.grid / appendCards 同一套（claimGroup 记账）
        if (V.wall && V.wall.claimGroup && !V.wall.claimGroup(body, item)) return;
        var gk = groupTitle(e.ts);
        var g = null;
        for (var i = 0; i < groups.length; i++) {
          if (groups[i].key === gk) { g = groups[i]; break; }
        }
        if (!g) {
          // 自建墙容器（不用 V.wall.grid）：历史页按天分组、一天一条墙，且每条
          // 要各自计数（V.wall.grid 是「一条墙 + 一个空态」的整块模型）。组去重
          // 已由上面的 claimGroup(body, …) 统一处理，与 V.wall.grid 口径一致。 
          var wall = V.utils.el('div', {
            className: 'vshell-wall' + (V.wall.layout() === 'cover' ? ' is-cover' : ''),
          });
          var titleEl = V.utils.el('div', { className: 'vshell-hist-group-title' }, gk);
          var sec = V.utils.el('div', { className: 'vshell-hist-group' }, [titleEl]);
          sec.appendChild(wall);
          body.appendChild(sec);
          g = { key: gk, wall: wall, titleEl: titleEl, count: 0 };
          groups.push(g);
        }
        var card = makeCard(item, g.count);
        g.wall.appendChild(card);
        g.count++;
        g.titleEl.textContent = gk + ' · ' + g.count + ' 条';
        cardBy[e.srcId + ':' + e.id] = card;
      });
    }

    function renderMore(total) {
      moreHost.innerHTML = '';
      if (total <= shown) return;
      var btn = V.utils.el('button', {
        className: 'vshell-btn vshell-hist-more-btn', type: 'button',
      }, '显示更多（还有 ' + (total - shown) + ' 条）');
      btn.addEventListener('click', function () {
        if (done) return;
        var prev = shown;
        shown += MORE_STEP;
        var all = currentEntries();
        appendEntries(all.slice(prev, shown));
        renderMore(all.length);
        scheduleBackfill();
      });
      moreHost.appendChild(btn);
    }

    function currentEntries() {
      return V.watched.entries(filter ? { srcId: filter } : null);
    }

    function render() {
      if (done) return;
      lastSelfRender = Date.now();
      var stats = V.watched.bySource();
      // 筛选源已被清空 → 回到「全部」（否则页面永远空态且看不到任何入口）
      if (filter && !stats.some(function (s) { return s.srcId === filter; })) filter = '';
      renderChips(stats);
      var all = currentEntries();
      countEl.textContent = all.length
        ? ('共 ' + all.length + ' 条 · ' + stats.length + ' 个数据源')
        : '';
      clearBtn.style.display = (all.length
        || (V.watched.undoCount && V.watched.undoCount())) ? '' : 'none';
      syncClearBtn();
      body.innerHTML = '';
      moreHost.innerHTML = '';
      groups = [];
      cardBy = {};
      if (!all.length) {
        body.appendChild(V.wall.empty('还没有观看历史', 'codicon-history',
          V.utils.el('a', { className: 'vshell-btn vshell-btn-primary', href: '#/' }, '去逛逛')));
        return;
      }
      appendEntries(all.slice(0, shown));
      renderMore(all.length);
      // 自建墙容器（不经过 V.wall.grid）→ 顶栏「卡片布局」按钮的显隐要自己同步
      // （wall.js 是在 grid/appendCards 里回调 syncLayoutBtn 的）
      try { if (V.navbar && V.navbar.syncLayoutBtn) V.navbar.syncLayoutBtn(); } catch (e) { /* noop */ }
      scheduleBackfill();
    }

    /* ---------------- 元数据回填（表里没有标题的条目） ---------------- */
    function patchCard(e) {
      var key = e.srcId + ':' + e.id;
      var old = cardBy[key];
      if (!old || !old.parentNode) return;
      var fresh = makeCard(itemOf(e), 0);
      var iv = old.style.getPropertyValue('--i');
      if (iv) fresh.style.setProperty('--i', iv);
      old.parentNode.replaceChild(fresh, old);
      cardBy[key] = fresh;
    }

    function fetchDetail(e) {
      var key = e.srcId + ':' + e.id;
      function use(ad) {
        if (done) return;
        if (!ad || !ad.getVideoDetail) { failed[key] = true; patchCard(e); return; }
        ad.getVideoDetail(e.id).then(function (d) {
          if (done) return;
          if (d && (d.title || (d.pic && d.pic.length))) {
            // 适配器详情里的 pic 是**已解密 blob**（91n/17c 走 withPics）——
            // 落表会被 videoTable 的 isValidPic 拒收（blob 不可持久化），
            // 但当前页面直接用来显示是正确且必须的（否则这些卡片永远是占位图）
            if (d.pic) picNow[key] = d.pic;
            try { V.videoTable.touchDetail(e.srcId, e.id, d); } catch (err) { /* noop */ }
          } else {
            failed[key] = true;
          }
          patchCard(e);
        }, function () {
          if (done) return;
          failed[key] = true;
          patchCard(e);
        });
      }
      var ad = null;
      try { ad = V.siteAdapters.adapterFor(e.srcId); } catch (err) { ad = null; }
      if (ad) { use(ad); return; }
      // 源未注入（隐私源冷启动被清洗 / 未启用）→ 显式加载一次再回填
      try {
        if (V.dataSource && V.dataSource.ensureLoaded) {
          V.dataSource.ensureLoaded(e.srcId).then(function () {
            if (done) return;
            var ad2 = null;
            try { ad2 = V.siteAdapters.adapterFor(e.srcId); } catch (err2) { ad2 = null; }
            use(ad2);
          }, function () { if (!done) { failed[key] = true; patchCard(e); } });
          return;
        }
      } catch (err3) { /* noop */ }
      failed[key] = true;
      patchCard(e);
    }

    function scheduleBackfill() {
      if (done) return;
      var all = currentEntries().slice(0, shown);
      var pending = [];
      for (var i = 0; i < all.length && pending.length < BF_MAX; i++) {
        var e = all[i];
        var key = e.srcId + ':' + e.id;
        if (tried[key]) continue;
        var m = null;
        try { m = V.videoTable.get(e.srcId, e.id); } catch (err) { m = null; }
        // 表里有**标题但没有封面**的条目也要拉（实测：抖音刷看过的条目只有
        // 标题——预览 upsert 那次没带 pic，卡片在历史页就是无封面占位）；
        // touchDetail 会全量覆盖写回封面，历史页因此自愈。
        if (m && m.title && m.cover) { tried[key] = true; continue; }
        tried[key] = true;   // 只标记**本批真正发起**的：超预算的留到下一批
        pending.push(e);
      }
      if (!pending.length) return;
      pending.forEach(function (e, i) {
        setTimeout(function () { if (!done) fetchDetail(e); }, BF_GAP * (i + 1));
      });
      // 分波推进：一批（BF_MAX 条）发完后接着扫下一批——超过预算的条目不会被
      // 永久跳过（tried 只标记已发起的，故递归必然收敛）。60 张卡两波≈15s。
      backfillTimer = setTimeout(function () {
        backfillTimer = null;
        scheduleBackfill();
      }, BF_GAP * pending.length + 900);
    }

    /* ---------------- 清除（两击确认 + 一次性撤销） ---------------- */
    function clearLabel() {
      var n = V.watched.undoCount ? V.watched.undoCount() : 0;
      if (n) return '撤销清除（' + n + ' 条）';
      return filter ? ('清除「' + srcName(filter) + '」的历史') : '清除历史';
    }
    function syncClearBtn() {
      var n = V.watched.undoCount ? V.watched.undoCount() : 0;
      clearBtn.textContent = confirming ? '再次点击确认清除' : clearLabel();
      clearBtn.classList.toggle('is-undo', !confirming && n > 0);
      clearBtn.classList.toggle('is-confirm', confirming);
    }
    function resetConfirm() {
      confirming = false;
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      syncClearBtn();
    }
    clearBtn.addEventListener('click', function () {
      if (done) return;
      // 撤销态：这一击是「恢复刚才清掉的记录」（★清除历史是不可逆操作，
      // 撤销槽是给「点错」兜底的——实测一次误触就够清空全部用户历史）
      if (!confirming && V.watched.undoCount && V.watched.undoCount() > 0) {
        var n = V.watched.undoClear();
        resetConfirm();
        V.toast.ok(n ? ('已恢复 ' + n + ' 条观看记录') : '没有可恢复的记录');
        render();
        return;
      }
      if (!confirming) {
        confirming = true;
        clearBtn.textContent = '再次点击确认清除';
        clearBtn.classList.add('is-confirm');
        confirmTimer = setTimeout(resetConfirm, CONFIRM_MS);
        return;
      }
      var cnt = filter ? V.watched.clearSource(filter) : V.watched.clearAll();
      confirming = false;
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      V.toast.ok(cnt
        ? ('已清除 ' + cnt + ' 条观看记录' + (filter ? '（' + srcName(filter) + '）' : '（全部数据源）') + '——点按钮可撤销')
        : '没有观看记录');
      render();
    });

    /* ---------------- 订阅 ---------------- */
    var offWatch = V.watched.onChange(function () {
      if (done) return;
      // 本页自己的清除已同步重渲染过 → 跳过紧随其后的去抖重渲染（否则整墙重建）
      if (Date.now() - lastSelfRender < 400) return;
      if (renderTimer) return;
      renderTimer = setTimeout(function () {
        renderTimer = null;
        if (!done) render();
      }, 300);
    });
    var offLayout = V.wall.onLayoutChange(function () { if (!done) render(); });

    render();

    return {
      destroy: function () {
        done = true;
        resetConfirm();
        if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
        if (backfillTimer) { clearTimeout(backfillTimer); backfillTimer = null; }
        if (offWatch) { try { offWatch(); } catch (e) { /* noop */ } }
        if (offLayout) { try { offLayout(); } catch (e) { /* noop */ } }
        if (page.parentNode) page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.history = { mount: mount };
})();
