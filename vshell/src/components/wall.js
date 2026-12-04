/* ============================================================
 * wall — 视频墙共享件：网格容器 + 无限滚动哨兵 + 空状态 + 卡片布局
 * 布局（v0.3.36）：'standard' 标准（封面 + 底部文字区）| 'cover' 封面
 *   （图片占满卡片、标题浮封面顶部、日期在时长左侧、无 UP）
 *   用户可自由切换，持久化 store 键 'wallLayout'（默认 standard）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var LAYOUT_KEY = 'wallLayout';
  var LAYOUTS = { standard: 1, cover: 1 };
  var layoutListeners = [];

  /** 当前卡片布局（持久化；未知值回退 standard） */
  function layout() {
    var l = V.store.get(LAYOUT_KEY);
    return LAYOUTS[l] ? l : 'standard';
  }
  function setLayout(l) {
    if (!LAYOUTS[l] || l === layout()) return;
    V.store.set(LAYOUT_KEY, l);
    // 调试钩子：布局监听器数量（页面重渲染订阅）
    window.__VS_LAYOUT_LISTENERS__ = layoutListeners.length;
    layoutListeners.forEach(function (f) {
      try { f(l); } catch (e) { /* noop */ }
    });
  }
  function toggleLayout() {
    setLayout(layout() === 'standard' ? 'cover' : 'standard');
  }
  /** 订阅布局变更（页面重渲染用）；返回注销函数 */
  function onLayoutChange(fn) {
    layoutListeners.push(fn);
    return function () {
      var i = layoutListeners.indexOf(fn);
      if (i >= 0) layoutListeners.splice(i, 1);
    };
  }

  /** 网格容器（已含卡片）；items 为空 → 空状态（opts.empty === false 时不渲染
   *  空态——聚合墙用骨架墙 + 增量追加，空态文案会一直顶在最上面（用户反馈）） */
  /* v0.6.72 / v0.6.235 用户需求：**任何视频墙**都不能同时显示同一聚合组里的两张卡
   *  （同组只显示第一张＝组卡，后加入的卡被去重）。
   *  seen 按**墙宿主**存放（WeakMap：墙元素 → {gid:true}）。旧实现是一个模块级
   *  全局对象、只在 grid() 里重置——同页多个墙会互相污染：A 墙建好后 B 墙
   *  grid() 重置，A 墙随后的 appendCards 就会把已显示的组再放一遍（历史页按天
   *  分组的多个 .vshell-wall、以及自建墙的页面都中招）。
   *  `claimGroup(host, item)` 供自建墙的页面（历史/角色）复用同一套判定。 */
  var hostSeen = (typeof WeakMap === 'function') ? new WeakMap() : null;
  var fallbackSeen = {};
  function seenFor(host) {
    if (!host || !hostSeen) return fallbackSeen;
    var s = hostSeen.get(host);
    if (!s) { s = {}; hostSeen.set(host, s); }
    return s;
  }
  function dedupItems(items, host) {
    if (V.aggregations && V.aggregations.dedupWallItems) {
      return V.aggregations.dedupWallItems(items, seenFor(host));
    }
    return items;
  }
  /** 单条判定：item 所属组在这个墙上是否还没被占用（true = 可以显示这张卡） */
  function claimGroup(host, item) {
    if (!item) return false;
    return dedupItems([item], host).length > 0;
  }
  function grid(items, opts) {
    opts = opts || {};
    var wrap = V.utils.el('div', { className: 'vshell-wall' + (layout() === 'cover' ? ' is-cover' : '') });
    items = dedupItems(items, wrap);   // v0.6.235：宿主＝这个新墙元素（seen 全新）
    // v0.6.187 用户需求：墙一出现就让顶栏的「卡片布局」按钮出现
    //（没有墙的页面——详情/抖音刷/我的/设置——隐藏它）
    // ★v0.6.203：grid() 返回的是**游离**节点（调用方才 append 进页面）→ 这里同步调用
    // 时 document 里还查不到墙，按钮要等 400ms 兜底自检才出现（实测「详情→主页」时
    // 右钮已收起、左钮 267ms 后才开始出现）。补一帧后的复查：调用方已挂好 → 按钮与墙
    // **同帧**出现，和「离开墙页时立刻收起」对称（用户要求「同时的动画」）。
    if (V.navbar && V.navbar.syncLayoutBtn) {
      try { V.navbar.syncLayoutBtn(); } catch (e) { /* noop */ }
      try {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(V.navbar.syncLayoutBtn);
      } catch (e) { /* noop */ }
    }

    if (items && items.length) {
      items.forEach(function (it, i) {
        var card = V.videoCard.create(it, { layout: layout(), blacklistMode: !!opts.blacklistMode });
        card.style.setProperty('--i', String(i % 12));
        wrap.appendChild(card);
        // v0.6.2 聚合二期：多选激活时新卡注册选中模式
        if (V.aggUi && V.aggUi.isMultiActive()) V.aggUi.registerCard(card);
      });
    } else if (opts.empty !== false) {
      wrap.appendChild(empty(opts.emptyText || '这里还没有内容', opts.emptyIcon || 'codicon-inbox'));
    }
    return wrap;
  }

  /** 增量追加卡片（无限滚动）：只创建并插入新卡片，旧卡片不重插
   *  → 入场动画只在新卡片上触发（全量重建会让整墙卡片重放动画）；
   *  --i 沿用全量 grid 的阶梯序号，stagger 动画连续 */
  function appendCards(wall, items, startIndex, opts) {
    if (!wall || !items || !items.length) return;
    opts = opts || {};
    startIndex = startIndex || 0;
    items = dedupItems(items, wall);   // v0.6.235：增量追加沿用**这个墙**的 seen
    if (!items.length) return;
    items.forEach(function (it, j) {
      var card = V.videoCard.create(it, { layout: layout(), blacklistMode: !!opts.blacklistMode });
      card.style.setProperty('--i', String((startIndex + j) % 12));
      wall.appendChild(card);
      // v0.6.2 聚合二期：多选激活时新卡注册选中模式
      if (V.aggUi && V.aggUi.isMultiActive()) V.aggUi.registerCard(card);
    });
  }

  /** 无限滚动哨兵：进入视口触发 onHit；返回 {el, retrigger}
   *  retrigger()：disconnect 后重新 observe——强制产生一次新回调，
   *  增量追加后调用可补页（增量模式哨兵不重建，仅靠进出视口触发；
   *  全量重建模式每次新哨兵天然有初始回调，无需 retrigger） */
  function sentinel(onHit) {
    var el = V.utils.el('div', { className: 'vshell-wall-sentinel' });
    var io = null;
    function observe() {
      io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) {
            // 调试钩子：headless 下诊断 IO 触发次数（无副作用）
            if (window.__VS_IO_HITS__ === undefined) window.__VS_IO_HITS__ = 0;
            window.__VS_IO_HITS__++;
            if (onHit) onHit();
          }
        });
      }, { rootMargin: '600px 0px' });
      io.observe(el);
    }
    observe();
    return {
      el: el,
      retrigger: function () {
        if (io) { io.disconnect(); io = null; }
        observe();
      },
    };
  }

  /** 空状态 */
  function empty(text, iconClass, actionEl) {
    var box = V.utils.el('div', { className: 'vshell-empty' }, [
      V.utils.el('span', { className: 'codicon ' + (iconClass || 'codicon-inbox') + ' vshell-empty-icon' }),
      V.utils.el('div', { className: 'vshell-empty-text' }, text),
    ]);
    if (actionEl) box.appendChild(actionEl);
    return box;
  }

  /** v0.5.6 OOM 修复：差量更新墙内全部卡片的角色 DOM（characters.onChange
   *  → 各页面调此函数替代全量 render()）。返回更新的卡片数——
   * 调用方用 0 判定"墙未建 → 兜底全量重建"。 */
  function updateChars(host) {
    if (!host) return 0;
    var updated = 0;
    var cards = host.querySelectorAll('.vsc-video-card');
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c && c.__updateChar) {
        try { c.__updateChar(); updated++; } catch (e) { /* 单卡失败不阻塞 */ }
      }
    }
    return updated;
  }

  /* ============================================================
   * v0.6.239 卡片增删的顺位动画（FLIP）
   * 用户需求：
   *   ① 角色页点「排除」后，其余视频要**顺位移动**且带动画；
   *   ② 拖 A 卡合并到 B 卡后，A 卡消失、**B 卡相对位置不变**，也要有动画。
   * 做法（标准 FLIP）：
   *   measureCards(host) 量 First → 改结构（增/删/换）→ playShift() 量 Last，
   *   给位移过的卡先写反向 translate（transition:none）→ 下一帧清空 → 滑动归位。
   * 被删的卡用**幽灵克隆**淡出：原节点立即摘除（于是其余卡同帧开始顺位滑动），
   * 克隆体 fixed 在原位置缩退淡出（不占布局、不吃事件），窗口关闭后自动移除。
   * 全部尊重 prefers-reduced-motion（reduce 时直接改结构、不播动画）。
   * ============================================================ */
  var SHIFT_MS = 280;   // 顺位滑动时长（与导航栏 220-260ms 同档，略长因位移更大）
  var LEAVE_MS = 200;   // 幽灵淡出时长（与滑动并行，故更短）
  function reduceMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) { return false; }
  }
  /** host 内全部卡片（按文档序） */
  function cardsIn(host) {
    var out = [];
    if (!host || !host.querySelectorAll) return out;
    var n = host.querySelectorAll('.vsc-video-card');
    for (var i = 0; i < n.length; i++) out.push(n[i]);
    return out;
  }
  /** First：记录每张卡当前位置（相对视口；跨滚动容器同口径） */
  function measureCards(host) {
    return cardsIn(host).map(function (el) {
      var r = el.getBoundingClientRect();
      return { el: el, x: r.left, y: r.top };
    });
  }
  /** 把即将被删的卡克隆到 body 上淡出（原节点已摘除，故不占布局） */
  function ghostOut(card, rect) {
    if (!card || !rect || !document.body) return;
    var g;
    try { g = card.cloneNode(true); } catch (e) { return; }
    g.classList.add('vsc-card-ghost');
    g.classList.add('no-anim');
    var st = g.style;
    st.position = 'fixed';
    st.left = rect.left + 'px';
    st.top = rect.top + 'px';
    st.width = rect.width + 'px';
    st.height = rect.height + 'px';
    st.margin = '0';
    st.zIndex = '4';
    st.pointerEvents = 'none';
    document.body.appendChild(g);
    requestAnimationFrame(function () {
      st.transition = 'opacity ' + LEAVE_MS + 'ms ease, transform ' + LEAVE_MS + 'ms cubic-bezier(.4,0,.2,1)';
      st.opacity = '0';
      st.transform = 'scale(.94)';
    });
    setTimeout(function () { if (g.parentNode) g.parentNode.removeChild(g); }, LEAVE_MS + 80);
  }
  /** Last → Play：位移过的卡反向 translate 再动画归零；返回动起来的卡数 */
  function playShift(first) {
    if (!first || !first.length || reduceMotion()) return 0;
    var moved = [];
    first.forEach(function (f) {
      var el = f.el;
      if (!el || !el.isConnected) return;
      var r = el.getBoundingClientRect();
      var dx = f.x - r.left;
      var dy = f.y - r.top;
      if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) return;
      // 入场动画（vshell-rise）会覆盖 inline transform → 位移期间禁用它。
      // 这些卡早已入场，永久 no-anim 与 app.js/home.js 的既有做法一致。
      el.classList.add('no-anim');
      el.style.transition = 'none';
      el.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
      moved.push(el);
    });
    if (!moved.length) return 0;
    void moved[0].offsetWidth;   // 强制回流：让起始位移先落地，否则同帧被吃掉
    requestAnimationFrame(function () {
      moved.forEach(function (el) {
        el.style.transition = 'transform ' + SHIFT_MS + 'ms cubic-bezier(.4,0,.2,1)';
        el.style.transform = '';
      });
      setTimeout(function () {
        moved.forEach(function (el) {
          el.style.transition = '';
          el.style.transform = '';
        });
      }, SHIFT_MS + 60);
    });
    return moved.length;
  }
  /** 删除一张卡：幽灵淡出 + 其余卡顺位滑动。
   *  opts.shift === false 用于**批量删除**（位移由调用方在全部删除后统一 playShift，
   *  否则每次删除各算一次位移会互相打架）。返回是否播了动画。 */
  function removeAnimated(card, opts) {
    if (!card || !card.parentNode) return false;
    opts = opts || {};
    var host = card.parentNode;
    var first = opts.first || null;
    if (reduceMotion()) {
      card.remove();
      if (opts.shift !== false && first) playShift(first);
      return false;
    }
    if (!first) first = opts.shift === false ? null : measureCards(host);
    ghostOut(card, card.getBoundingClientRect());
    card.remove();
    if (opts.shift !== false && first) playShift(first);
    return true;
  }
  /** 结构变化包一层 FLIP（mutate 内增删卡；要淡出的卡请用 removeAnimated） */
  function reflow(host, mutate) {
    if (typeof mutate !== 'function') return;
    if (!host || reduceMotion()) { mutate(); return; }
    var first = measureCards(host);
    mutate();
    playShift(first);
  }

  V.wall = {
    grid: grid, appendCards: appendCards, sentinel: sentinel, empty: empty,
    layout: layout, setLayout: setLayout, toggleLayout: toggleLayout,
    onLayoutChange: onLayoutChange, updateChars: updateChars,
    // v0.6.235：自建墙的页面（历史/角色）复用的组去重判定
    dedupItems: dedupItems, claimGroup: claimGroup, seenFor: seenFor,
    // v0.6.239：卡片增删的顺位动画（角色页排除 / 拖拽合并 / 聚合折叠共用）
    measureCards: measureCards, playShift: playShift,
    removeAnimated: removeAnimated, reflow: reflow,
  };
})();
