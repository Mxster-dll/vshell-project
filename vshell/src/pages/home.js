/* ============================================================
 * home — 主页
 * 结构：分类卡片（多源并集 chips）→ 视频主体
 * 双视图（v0.3.85）：墙（视频卡片网格 + 无限滚动）/
 *   刷（共享 V.feed 抖音视图 + 滑到底无限加载）
 * 模式由全局 V.viewMode 控制；feed 模式下隐藏分类区（沉浸式）
 * v0.5.7 多源（用户需求）：
 *   - 分类区 = 所有激活源分类并集（chip 标注来源，点击进带源的
 *     /category/<源>/<key>）
 *   - 墙 = multiwall（激活源 >1 时：各源 getHomeFeed 轮转交替 + a*k
 *     预取窗口；单源时退化为原逻辑含 home 缓存）
 *   - feed（刷）模式保持主源单源（多源滑动流实现复杂，未纳入本轮）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /** v0.6.112：给单源列表条目补 sourceId —— feed 取播放源时按**归属源**解析
   *  （feed.js 的 adaptersForItem 优先读 item.sourceId）。已带 sourceId 的条目
   *  （待看/收藏的并集数据）不动；无 id 的条目跳过。 */
  function tagFeedSource(items, ad) {
    var sid = ad && ad.meta ? ad.meta.id : null;
    if (!sid || !items || !items.length) return items;
    items.forEach(function (it) { if (it && it.id && !it.sourceId) it.sourceId = sid; });
    return items;
  }

  /** v0.6.134：主页用的适配器 = 首个「主页源」（激活源 − 内置源）的适配器。
   *  siteAdapters.current() 可能是内置源（本地视频）——本地视频不入主页
   *  （用户需求），故不能直接用它；没有任何主页源时返回 null（走空态）。 */
  function homeAdapter() {
    var ids = (V.multisource && V.multisource.homeSources) ? V.multisource.homeSources() : [];
    for (var i = 0; i < ids.length; i++) {
      var a = V.siteAdapters.adapterFor(ids[i]);
      if (a && typeof a.getHomeFeed === 'function') return a;
    }
    return null;
  }

  function mount(outlet) {
    // v0.6.134：主页数据源 = 激活源 − 内置源（用户需求「本地视频不入主页」）
    var adapter = homeAdapter();
    var srcIds = V.multisource.homeSources();
    // v0.5.7 用户反馈：取消所有数据源 → 无激活源 → 内容区空态（框架保留）
    if (!srcIds.length) {
      var anyActive = V.multisource.activeSources();
      var emptyPage = V.utils.el('div', { className: 'vshell-page vshell-page-home' });
      emptyPage.appendChild(V.utils.el('div', { className: 'vshell-empty' }, [
        V.utils.el('div', { className: 'vshell-empty-icon codicon codicon-radio-tower' }),
        V.utils.el('div', { className: 'vshell-empty-text' },
          anyActive.length ? '主页只显示网站数据源的内容' : '没有可用的数据源'),
        V.utils.el('div', { className: 'vshell-empty-text' },
          anyActive.length ? '本地视频请到导航栏的「本地视频」页面查看'
            : '在设置中启用至少一个数据源后，这里会显示内容'),
      ]));
      outlet.appendChild(emptyPage);
      return;
    }
    var multi = srcIds.length > 1;
    var state = { feed: [], pn: 1, loading: false, hasMore: true, done: false };
    var sentinelEl = null;
    var feedInst = null;
    var mwInst = null;

    var page = V.utils.el('div', { className: 'vshell-page vshell-page-home' });

    // ---- 数据源状况条（v0.6.227 用户需求：「有一个地方可以指示各数据源状况」）----
    // 每个主页源一个小胶囊：状态点 + 源名 + 文字（正常/不稳定/不可用/未使用）；
    // 点击弹详情（原因 + 适配器诊断）。状态来自 V.sourceHealth（core/sourcehealth.js）。
    var statusBox = V.utils.el('div', { className: 'vshell-srcstatus', role: 'status' });
    page.appendChild(statusBox);

    // ---- 分类导航（v0.5.7 用户反馈：多源时**按数据源分多个独立分类卡片**——
    //      每个源一个卡片（组标题 = 源名，卡片几何在 .vshell-sections-group）；
    //      单源保持单卡片平铺；点击进 /category/<源>/<key>） ----
    var navBox = V.utils.el('div', {
      className: 'vshell-sections' + (multi ? ' is-multi' : ''),
    });
    var grid = V.utils.el('div', { className: 'vshell-sections-grid' });

    // 多源：按 srcIds 顺序预建分组容器（异步填充 chips，组序稳定）。
    // v0.6.227：组标题加状态点（源挂了时这里也显示），并保留引用以便就地在场更新；
    // 源集合变化（multisource.onChange）时整体重建（原实现只清 grid，组容器残留旧 chip）。
    var sectionGroups = {};   // srcId → chips 容器
    var groupRefs = {};       // srcId → {group, dot, state}
    var sectionsState = {};   // srcId → 'ok' | 'empty' | 'fail'（分类列表取数结果）

    function buildGroups() {
      navBox.innerHTML = '';
      sectionGroups = {};
      groupRefs = {};
      navBox.appendChild(grid);
      if (!multi) return;
      srcIds.forEach(function (id) {
        var a0 = V.siteAdapters.adapterFor(id);
        if (!a0 || typeof a0.getHomeSections !== 'function') return;
        var group = V.utils.el('div', { className: 'vshell-sections-group' });
        var dot = V.utils.el('span', { className: 'vshell-srcstatus-dot is-unknown' });
        var stText = V.utils.el('span', { className: 'vshell-sections-group-state' }, '');
        group.appendChild(V.utils.el('div', { className: 'vshell-sections-group-title' }, [
          V.utils.el('span', { className: 'codicon ' + ((a0.meta && a0.meta.icon) || 'codicon-database') }),
          V.utils.el('span', null, (a0.meta && a0.meta.name) || id),
          dot,
          stText,
        ]));
        var gInner = V.utils.el('div', { className: 'vshell-sections-grid' });
        group.appendChild(gInner);
        navBox.appendChild(group);
        sectionGroups[id] = gInner;
        groupRefs[id] = { group: group, dot: dot, state: stText };
      });
    }

    buildGroups();
    page.appendChild(navBox);

    /** 该源的 chips 容器（多源 = 自己的组；单源 = 平铺 grid） */
    function chipsHost(id) { return sectionGroups[id] || grid; }

    /** 「挂了」占位卡（v0.6.227 用户需求：「如果挂了，主页对应的分类卡片
     *  就应该显示卡片挂了」）：源不可用 / 分类列表取数失败时占位显示。 */
    function makeSectionsDownCard(id, why) {
      var st = healthOf(id);
      var card = V.utils.el('button', {
        className: 'vshell-section-chip is-down',
        type: 'button',
        disabled: 'disabled',
        'data-src': id,
        title: st.name + '：' + (why || '暂时不可用'),
      }, [
        V.utils.el('span', { className: 'codicon codicon-warning' }),
        V.utils.el('span', { className: 'vshell-section-chip-down-text' }, '暂时不可用'),
      ]);
      card.setAttribute('aria-disabled', 'true');
      return card;
    }

    function mountSections() {
      srcIds.forEach(function (id) {
        var a = V.siteAdapters.adapterFor(id);
        if (!a || typeof a.getHomeSections !== 'function') return;
        // 同步抛 → 异步 reject（与 fetchNext 同口径），避免整页崩
        Promise.resolve().then(function () {
          return a.getHomeSections();
        }).then(function (sections) {
          if (state.done) return;
          var target = chipsHost(id);
          if (!target) return;
          var list = (sections || []).filter(function (sec) { return sec && sec.key; });
          if (!list.length) {
            // 空列表 = 契约里的「失败降级空值」→ 记一次软失败（连续 ≥2 次 → 判定 down）
            if (V.sourceHealth) V.sourceHealth.empty(id);
            sectionsState[id] = 'empty';
            target.innerHTML = '';
            target.appendChild(makeSectionsDownCard(id, '没有取到分类列表'));
            refreshDownStates();
            return;
          }
          sectionsState[id] = 'ok';
          var stale = target.querySelector('.vshell-section-chip.is-down');
          if (stale) stale.remove();
          list.forEach(function (sec) {
            var chip = V.utils.el('button', {
              className: 'vshell-section-chip',
              type: 'button',
              title: sec.title,
              'aria-label': '进入分类 ' + sec.title,
              'data-src': id,   // v0.5.7 多源：分类归属源
              onclick: function () {
                V.router.nav('/category/' + id + '/' + encodeURIComponent(sec.key));
              },
            }, [
              // v0.6.148 用户需求：分类卡片里的按钮不再显示前置 icon
              // （原为 sec.icon || 'codicon-layers'；CSS 的
              //  .vshell-section-chip .codicon 规则保留但不再命中）
              V.utils.el('span', null, sec.title),
            ]);
            target.appendChild(chip);
          });
          refreshDownStates();
        }).catch(function (e) {
          if (state.done) return;
          if (V.sourceHealth) V.sourceHealth.fail(id, e);
          sectionsState[id] = 'fail';
          var target = chipsHost(id);
          if (target && !target.querySelector('.vshell-section-chip')) {
            target.appendChild(makeSectionsDownCard(id, '分类列表加载失败'));
          }
          refreshDownStates();
        });
      });
    }

    /* ---------------- 数据源状况（v0.6.227） ---------------- */
    var statusRefs = {};        // srcId → 状态胶囊元素
    var downNoticeEl = null;    // 全源挂掉且墙为空时的提示

    function healthOf(id) {
      try { if (V.sourceHealth) return V.sourceHealth.state(id); } catch (e) { /* noop */ }
      return { srcId: id, name: String(id), status: 'unknown', label: '未使用', reason: '', diag: null };
    }

    function buildStatus() {
      statusBox.innerHTML = '';
      statusRefs = {};
      if (!srcIds.length) return;
      statusBox.appendChild(V.utils.el('span', {
        className: 'codicon codicon-pulse vshell-srcstatus-lead',
      }));
      statusBox.appendChild(V.utils.el('span', { className: 'vshell-srcstatus-title' }, '数据源状况'));
      srcIds.forEach(function (id) {
        var row = V.utils.el('button', {
          className: 'vshell-srcstatus-item is-unknown',
          type: 'button',
          'data-src': id,
          onclick: function () { showStatusDetail(id); },
        }, [
          V.utils.el('span', { className: 'vshell-srcstatus-dot' }),
          V.utils.el('span', { className: 'vshell-srcstatus-name' },
            (V.sourceHealth && V.sourceHealth.srcName) ? V.sourceHealth.srcName(id) : String(id)),
          V.utils.el('span', { className: 'vshell-srcstatus-text' }, '未使用'),
        ]);
        statusBox.appendChild(row);
        statusRefs[id] = row;
      });
      refreshStatus();
    }

    /** 点击胶囊 → 详情（状态 + 原因 + 适配器诊断数字） */
    function showStatusDetail(id) {
      var st = healthOf(id);
      var lines = [st.name + '：' + st.label, st.reason];
      var d = st.diag;
      if (d) {
        lines.push('调用 ' + d.calls + ' · 成功 ' + d.ok + ' · 重试 ' + d.retries
          + (d.dead ? (' · 失效入口 ' + d.dead) : ''));
        if (d.base) lines.push('当前入口：' + d.base);
        if (d.lastError) lines.push('最近错误：' + d.lastError);
      }
      if (st.lastOkAt) {
        try { lines.push('最近成功：' + new Date(st.lastOkAt).toLocaleTimeString()); } catch (e) { /* noop */ }
      }
      V.toast.show(lines.join(' · '),
        st.status === 'down' ? 'error' : (st.status === 'degraded' ? 'info' : 'ok'));
    }

    /** 就地刷新状态条 + 各源分类卡片挂掉态 */
    function refreshStatus() {
      if (state.done) return;
      srcIds.forEach(function (id) {
        var st = healthOf(id);
        var row = statusRefs[id];
        if (!row) return;
        var cls = 'vshell-srcstatus-item is-' + st.status;
        if (row.className !== cls) row.className = cls;
        var t = row.querySelector('.vshell-srcstatus-text');
        if (t && t.textContent !== st.label) t.textContent = st.label;
        var tip = st.name + ' · ' + st.label + '\n' + st.reason;
        var d = st.diag;
        if (d) tip += '\n调用 ' + d.calls + ' · 成功 ' + d.ok + ' · 重试 ' + d.retries;
        tip += '\n点击查看详情';
        if (row.title !== tip) row.title = tip;
      });
      refreshDownStates();
    }

    /** 分类卡片挂掉态：源 down（或分类列表取数失败/空）→ 「暂时不可用」占位卡；
     *  已渲染的 chips 在源 down 时淡显并标注原因（仍可点，避免阻断已有缓存路径）。 */
    function refreshDownStates() {
      if (state.done) return;
      srcIds.forEach(function (id) {
        var st = healthOf(id);
        var host = chipsHost(id);
        var ref = groupRefs[id];
        var down = st.status === 'down';
        if (ref) {
          ref.dot.className = 'vshell-srcstatus-dot is-' + st.status;
          var txt = st.status === 'ok' ? '' : ('· ' + st.label);
          if (ref.state.textContent !== txt) ref.state.textContent = txt;
          if (ref.group.classList.contains('is-src-down') !== down) {
            ref.group.classList.toggle('is-src-down', down);
          }
        }
        if (!host) return;
        var chips = host.querySelectorAll('.vshell-section-chip:not(.is-down)');
        chips.forEach(function (c) {
          c.classList.toggle('is-src-down', down);
          // 源挂了 → 每个分类卡片前置红色警告图标（用户需求：卡片要显示「挂了」；
          // 仍可点击，避免阻断「缓存还能进」的路径，title 说明原因）
          var warn = c.querySelector('.vshell-section-chip-warn');
          if (down && !warn) {
            c.insertBefore(V.utils.el('span', {
              className: 'codicon codicon-warning vshell-section-chip-warn',
            }), c.firstChild);
          } else if (!down && warn) {
            warn.remove();
          }
          if (down) c.title = st.name + ' 当前不可用（' + st.reason + '），进入后可能没有内容';
          else if (c.getAttribute('title') && c.getAttribute('title').indexOf('当前不可用') >= 0) {
            c.title = c.textContent.trim();
          }
        });
        var failCard = host.querySelector('.vshell-section-chip.is-down');
        var need = (down || sectionsState[id] === 'fail'
          || (sectionsState[id] === 'empty' && st.status !== 'ok')) && !chips.length;
        if (need && !failCard) host.appendChild(makeSectionsDownCard(id, st.reason));
        else if (!need && failCard) failCard.remove();
      });
      refreshWallNotice();
    }

    /** 全部主页源都挂 + 墙里没有卡 → 给一条提示（有卡就不打扰） */
    function refreshWallNotice() {
      if (state.done) return;
      var rows = srcIds.map(healthOf);
      var allDown = rows.length > 0;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].status !== 'down') { allDown = false; break; }
      }
      var cards = wallHost.querySelectorAll('.vsc-video-card, .vshell-feed-slide');
      var need = allDown && !cards.length && !wallHost.querySelector('.vshell-empty');
      if (need) {
        if (!downNoticeEl) {
          downNoticeEl = V.wall.empty('数据源暂时不可用，正在自动重试…', 'codicon-warning');
          wallHost.appendChild(downNoticeEl);
        }
      } else if (downNoticeEl) {
        try { downNoticeEl.remove(); } catch (e) { /* noop */ }
        downNoticeEl = null;
      }
    }

    // ---- 视频主体 ----
    var wallHost = V.utils.el('div', { className: 'vshell-wall-host' });
    var loadingMore = V.utils.el('div', { className: 'vshell-wall-loading', hidden: '' }, [
      V.utils.el('span', { className: 'vshell-spinner' }),
      V.utils.el('span', { className: 'vshell-wall-loading-text' }, '加载中…'),
    ]);
    page.appendChild(wallHost);
    page.appendChild(loadingMore);
    outlet.appendChild(page);

    // ================= 视频墙（v0.6.0 单源/多源统一走 multiwall → source-feed）
    //      单源退化为顺序取；多源 abcabc 轮转混插。缓存分片 vshell.wall.home.<源>）
    function mountMultiWall() {
      mwInst = V.multiwall.create(wallHost, {
        cacheKey: 'wall.home',
        ids: srcIds,           // v0.6.134：主页源（已排除内置源/本地视频）
        fetch: function (srcId, pn) {
          var a = V.siteAdapters.adapterFor(srcId);
          if (!a || typeof a.getHomeFeed !== 'function') {
            // adapter 未就绪 → 返回 null（source-feed 视为「可重试失败」，不
            // 持久化 hasMore:false；否则被误判「源已耗尽」→ 主页永久空态）
            return Promise.resolve(null);
          }
          return a.getHomeFeed(pn).then(function (res) {
            // v0.6.227：适配器契约是「失败降级空值」→ 空结果记一次**软失败**
            // （连续 ≥2 次且期间无成功 → 源判定 down；任何成功即清零）
            if (V.sourceHealth && res && res.items && !res.items.length) {
              V.sourceHealth.empty(srcId);
            }
            return res || null;   // 失败也返回 null（可重试），不落坏缓存
          });
        },
        filter: function (items) {
          return V.blacklist ? V.blacklist.filter(items) : items;
        },
        doneCb: function () { loadingMore.hidden = true; refreshWallNotice(); },
      });
      return { destroy: function () { if (mwInst) { try { mwInst.destroy(); } catch (e) { /* noop */ } mwInst = null; } } };
    }

    // ================= 单源逻辑（原实现：缓存/刷新/feed） =================
    /** 拉下一页（墙 sentinel 与 feed 滑底共用）；返回 {items,start} | null */
    function fetchNext() {
      if (state.loading || !state.hasMore || state.done) return Promise.resolve(null);
      if (!adapter || typeof adapter.getHomeFeed !== 'function') return Promise.resolve(null);
      state.loading = true;
      loadingMore.hidden = false;
      // v0.5.7：插件 adapter 可能同步抛（内部对象未就绪）——Promise.resolve()
      // 包裹把同步抛变异步 reject，落到下方 .catch 呈现错误态而非整页崩溃
      return Promise.resolve().then(function () {
        return adapter.getHomeFeed(state.pn);
      }).then(function (res) {
        if (state.done) return null;
        var items = tagFeedSource(V.blacklist ? V.blacklist.filter(res.items) : res.items, adapter);
        var start = state.feed.length;
        var known = {};
        state.feed.forEach(function (it) { if (it && it.id) known[it.id] = true; });
        var fresh = items.filter(function (it) { return it && it.id && !known[it.id]; });
        state.feed = state.feed.concat(fresh);
        state.hasMore = res.hasMore;
        state.pn++;
        state.loading = false;
        loadingMore.hidden = true;
        if (V.searchCache) {
          if (state.pn === 2) V.searchCache.set('home', state.feed, 1, state.hasMore);
          else V.searchCache.append('home', fresh, state.pn - 1, state.hasMore);
        }
        return { items: fresh, start: start, hasMore: res.hasMore };
      }).catch(function (e) {
        if (state.done) return null;
        state.loading = false;
        loadingMore.hidden = true;
        if (!state.feed.length) {
          wallHost.innerHTML = '';
          wallHost.appendChild(V.wall.empty('加载失败：' + e.message, 'codicon-error'));
        }
        return null;
      });
    }

    /** 网络首页拉取 → 增量合并（缓存命中时由 mount 调用） */
    function refreshFromNet() {
      if (!adapter || typeof adapter.getHomeFeed !== 'function') return;
      var restoring = page.classList.contains('is-restoring')
        || (page.parentNode && page.parentNode.classList.contains('is-restoring'));
      // v0.5.7：同 fetchNext——同步抛变异步 reject，网络失败静默（缓存兜底）
      Promise.resolve().then(function () {
        return adapter.getHomeFeed(1);
      }).then(function (res) {
        if (state.done) return;
        var items = tagFeedSource(V.blacklist ? V.blacklist.filter(res.items) : res.items, adapter);
        var sc = document.querySelector('.vshell-page');
        var feedEl = sc && sc.querySelector('.vshell-feed');
        var scrollEl = feedEl || sc;
        var st = scrollEl ? scrollEl.scrollTop : 0;
        var merged = V.searchCache
          ? V.searchCache.refresh('home', items, res.hasMore)
          : items;
        var known = {};
        state.feed.forEach(function (it) { if (it && it.id) known[it.id] = true; });
        var fresh = merged.filter(function (it) { return it && it.id && !known[it.id]; });
        state.feed = merged;
        state.hasMore = res.hasMore;
        window.__VS_HOME_ST__ = st;
        if (V.viewMode.get() === 'feed' && feedInst && feedInst.updateItems) {
          feedInst.updateItems(fresh);
        } else {
          render();
          try {
            if (scrollEl && scrollEl.isConnected) scrollEl.scrollTop = st;
          } catch (e) { /* noop */ }
          window.__VS_HOME_AFTER__ = scrollEl ? scrollEl.scrollTop : -1;
          if (restoring) {
            try {
              page.querySelectorAll('.vsc-video-card').forEach(function (c) {
                c.classList.add('no-anim');
              });
            } catch (e) { /* noop */ }
          }
        }
      }).catch(function () { /* 网络失败静默（缓存兜底） */ });
    }

    // ---- 刷视图（单源；滑到底拉下一页追加 slide） ----
    function renderFeed() {
      wallHost.innerHTML = '';
      feedInst = V.feed.mount(wallHost, {
        items: state.feed,
        getMore: fetchNext,
      });
      // v0.6.121：空 feed 永远不会取数——feed 的 getMore 只在自身 scroll 时调用，
      // 而 0 屏时没有可滚动内容 → 事件永不触发。冷启动首拉失败/悬挂（或首拉尚未
      // 回来就被 onChange 重建）会让抖音刷永久空白（用户反馈「一启动抖音刷是空的」，
      // 实测空置数分钟后合成一次 scroll 才瞬间出 21 屏）。这里补一次主动首拉 +
      // 有界看门狗重试（首拉悬挂时 state.loading 会永久为 true，必须强制归零）。
      if (!state.feed.length) showFeedLoading();
      if (!state.feed.length && state.hasMore) {
        if (!state.loading) kickEmptyFeed();
        scheduleFeedKick();
      }
    }
    /** v0.6.125：空 feed 期间显示「正在加载…」（feed 底色纯黑，无提示像卡死） */
    var feedLoadingEl = null;
    function showFeedLoading() {
      if (feedLoadingEl && feedLoadingEl.isConnected) return;
      feedLoadingEl = V.utils.el('div', { className: 'vshell-feed-loading' }, [
        V.utils.el('span', { className: 'codicon codicon-loading' }),
        V.utils.el('span', {}, '正在加载…'),
      ]);
      wallHost.appendChild(feedLoadingEl);
    }
    function hideFeedLoading() {
      if (feedLoadingEl) { try { feedLoadingEl.remove(); } catch (e) {} feedLoadingEl = null; }
    }
    /** 空 feed 补拉：拿到数据后用增量接口回填（不重建、不丢滚动位置） */
    function kickEmptyFeed() {
      if (state.done || state.feed.length || !state.hasMore) return;
      state.loading = false;              // 上一次可能悬挂 → 强制解开（有界重试兜底）
      fetchNext().then(function (r) {
        if (state.done || !r || !r.items || !r.items.length) return;
        hideFeedLoading();
        var host = wallHost.querySelector('.vshell-feed');
        if (!host) return;                // 期间被错误态/重建替换掉了
        if (feedInst && feedInst.updateItems) feedInst.updateItems(r.items);
        else render();
      });
    }
    var feedKickTimer = null, feedKickTries = 0;
    var FEED_KICK_MAX = 3, FEED_KICK_MS = 8000;
    /** 看门狗：仍为空就每 8s 再补一次，最多 3 次 */
    function scheduleFeedKick() {
      if (state.done || state.feed.length || !state.hasMore) return;
      if (feedKickTries >= FEED_KICK_MAX) return;
      feedKickTries++;
      clearTimeout(feedKickTimer);
      feedKickTimer = setTimeout(function () {
        if (state.done || state.feed.length || !state.hasMore) return;
        kickEmptyFeed();
        scheduleFeedKick();
      }, FEED_KICK_MS);
    }

    function render() {
      if (state.done) return;
      hideFeedLoading();
      if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
      if (mwInst) { try { mwInst.destroy(); } catch (e) { /* noop */ } mwInst = null; }
      if (!srcIds.length) {
        // v0.6.134：动态停用所有网站源（只剩内置源）→ 不再回落到本地视频
        wallHost.innerHTML = '';
        wallHost.appendChild(V.wall.empty('主页只显示网站数据源的内容', 'codicon-radio-tower'));
        return;
      }
      if (V.viewMode.get() === 'feed') {
        // 刷模式：单源滑动流（feed 实例），保持原逻辑
        if (!adapter || typeof adapter.getHomeFeed !== 'function') {
          wallHost.innerHTML = '';
          wallHost.appendChild(V.wall.empty('数据源不可用', 'codicon-error'));
          return;
        }
        renderFeed();
      } else {
        mountMultiWall();   // v0.6.0：墙模式单源/多源统一走 source-feed
      }
    }

    // ---- 初始化 ----
    buildStatus();          // v0.6.227：数据源状况条（先渲染，分类/墙随后异步到达）
    mountSections();
    // v0.6.0：墙模式统一走 multiwall（source-feed 内部读缓存分片 + 增量拉取），
    // feed 模式（刷）保持单源原逻辑（searchCache 'home' + 网络刷新）。
    if (V.viewMode.get() === 'feed') {
      if (!adapter || typeof adapter.getHomeFeed !== 'function') {
        var na = V.utils.el('div', { className: 'vshell-empty' }, [
          V.utils.el('div', { className: 'vshell-empty-icon codicon codicon-error' }),
          V.utils.el('div', { className: 'vshell-empty-text' }, '数据源不可用'),
          V.utils.el('div', { className: 'vshell-empty-text' }, '在设置中重新加载该数据源，或启用其他数据源'),
        ]);
        wallHost.appendChild(na);
      } else {
        var cached = V.searchCache ? V.searchCache.get('home') : null;
        if (cached) {
          state.feed = cached.items.slice();
          state.pn = cached.pn;
          state.hasMore = cached.hasMore;
          render();
          refreshFromNet();
        } else {
          fetchNext().then(function (r) {
            if (state.done) return;
            render();
          });
        }
      }
    } else {
      render();
    }

    // 角色变更 → 差量刷新（multiwall 与单源墙同款）
    function refresh() {
      if (state.done) return;
      if (mwInst && mwInst.updateChars && mwInst.updateChars()) return;
      if (V.wall && V.wall.updateChars(wallHost)) return;
      if (sentinelEl) { try { sentinelEl.el.remove(); } catch (e) { /* noop */ } sentinelEl = null; }
      render();
    }
    var offTags = V.characters ? V.characters.onChange(function () {
      if (V.viewMode.get() === 'feed' && feedInst && feedInst.updateRole) {
        feedInst.updateRole();
        return;
      }
      refresh();
    }) : null;
    // v0.3.36：卡片布局切换 → **全量重建**（不能用 refresh——refresh 先走
    // mwInst.updateChars 差量分支，返回卡片数>0 即短路 return，布局永不重建
    // （v0.6.26 用户反馈「点击切换布局没反应」根因））
    var offLayout = V.wall ? V.wall.onLayoutChange(function () {
      if (state.done) return;
      render();
    }) : null;
    var offMode = V.viewMode ? V.viewMode.onChange(render) : null;
    // v0.6.227：健康状态变化 → 就地刷新状态条/分类挂掉态（不重建页面）
    var offHealth = (V.sourceHealth && V.sourceHealth.subscribe)
      ? V.sourceHealth.subscribe(function () { refreshStatus(); })
      : null;
    // 适配器的熔断/冷却到点是**内部计时**，不会主动通知 → 低频兜底刷新
    // （5s：只读几个 store 键 + 就地改几个 class/text，成本可忽略；
    //  冷却到点另有 sourcehealth 的精确排程通知）
    var statusTimer = setInterval(function () { refreshStatus(); }, 5000);
    // v0.5.7 多源：源集合/隐私/k 变化 → 重建
    var offMulti = V.multisource ? V.multisource.onChange(function () {
      if (state.done) return;
      // v0.6.121：adapter 是挂载时捕获的——源集合变化（启用/停用/主源切换/
      // 插件源异步加载完成）后会过期，必须重取，否则 feed 仍打旧源（甚至 null）
      adapter = homeAdapter();
      srcIds = V.multisource.homeSources();
      multi = srcIds.length > 1;
      // v0.6.227：状态条与分类分组都按新源集合重建（原实现只清 grid，
      // 多源组容器里会残留上一轮源的 chip）
      navBox.className = 'vshell-sections' + (multi ? ' is-multi' : '');
      buildStatus();
      buildGroups();
      mountSections();
      render();
    }) : null;

    return {
      destroy: function () {
        state.done = true;
        clearTimeout(feedKickTimer);
        clearInterval(statusTimer);
        hideFeedLoading();
        if (offTags) { try { offTags(); } catch (e) { /* noop */ } offTags = null; }
        if (offLayout) { try { offLayout(); } catch (e) { /* noop */ } offLayout = null; }
        if (offMode) { try { offMode(); } catch (e) { /* noop */ } offMode = null; }
        if (offHealth) { try { offHealth(); } catch (e) { /* noop */ } offHealth = null; }
        if (offMulti) { try { offMulti(); } catch (e) { /* noop */ } offMulti = null; }
        if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
        if (mwInst) { try { mwInst.destroy(); } catch (e) { /* noop */ } mwInst = null; }
        if (sentinelEl) sentinelEl.el.remove();
        page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.home = { mount: mount };
})();
