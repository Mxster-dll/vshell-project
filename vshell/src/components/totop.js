/* ============================================================
 * totop — 快速回到顶部按钮（v0.6.251，用户需求）
 *
 * 「我希望增加一个快速回到顶部按钮，同时加在角色页、主页等有视频墙的页」
 *
 * 出现条件：**当前页面有视频墙**（.vshell-wall）且已向下滚动超过阈值。
 *  → 墙通常在数据到货后才建（角色页/主页），所以每次滚动都重算一次条件，
 *    不做「到页就判定」的一次性开关。
 *  → 没有墙的页面（设置/详情/我的/抖音刷…）永远不出现；有墙但没滚动也不出现。
 *
 * 滚动宿主：页面根节点 .vshell-page（app.js 的滚动恢复逻辑用的也是它）。
 * 页面切换后宿主元素会换 → 用**捕获阶段**的 document 级 scroll 监听统一接住
 * （scroll 事件不冒泡但捕获可捕获），不做逐页绑定/解绑。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var SHOW_AT = 400;        // 滚动超过 400px 才出现
  var btn = null, visible = false, raf = 0;

  function reduceMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }
  function pageHost() { return document.querySelector('.vshell-page'); }
  function hasWall() { return !!document.querySelector('.vshell-wall'); }

  function apply(show) {
    if (!btn || show === visible) return;
    visible = show;
    btn.classList.toggle('is-shown', show);
    btn.setAttribute('aria-hidden', show ? 'false' : 'true');
    try { btn.tabIndex = show ? 0 : -1; } catch (e) { /* noop */ }
  }

  function update() {
    raf = 0;
    if (!btn) return;
    var sc = pageHost();
    var top = sc ? sc.scrollTop : (window.pageYOffset || document.documentElement.scrollTop || 0);
    apply(top > SHOW_AT && hasWall());
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(update); }

  function toTop() {
    var sc = pageHost();
    var behavior = reduceMotion() ? 'auto' : 'smooth';
    try {
      if (sc && typeof sc.scrollTo === 'function') sc.scrollTo({ top: 0, behavior: behavior });
      else window.scrollTo({ top: 0, behavior: behavior });
    } catch (e) {
      try { if (sc) sc.scrollTop = 0; else window.scrollTo(0, 0); } catch (e2) { /* noop */ }
    }
    // 平滑滚动是异步的：期间持续重算可见性（滚到顶后按钮自己收起来）
    var n = 0;
    var tick = function () { update(); if (++n < 14) setTimeout(tick, 80); };
    setTimeout(tick, 90);
    schedule();
  }

  function mount(container) {
    if (btn) return btn;
    btn = V.utils.el('button', {
      className: 'vshell-totop',
      type: 'button',
      title: '回到顶部',
      'aria-label': '回到顶部',
      'aria-hidden': 'true',
      onclick: function (e) {
        e.preventDefault();
        e.stopPropagation();
        toTop();
      },
    }, [V.utils.el('span', { className: 'codicon codicon-arrow-up' })]);
    try { btn.tabIndex = -1; } catch (e) { /* noop */ }
    (container || document.body).appendChild(btn);

    document.addEventListener('scroll', schedule, true);   // 捕获阶段：任何滚动容器
    window.addEventListener('resize', schedule);
    window.addEventListener('hashchange', function () {
      schedule();
      setTimeout(schedule, 300);   // 墙建好后再算一次
    });
    if (V.router && V.router.onHistory) {
      try { V.router.onHistory(schedule); } catch (e) { /* noop */ }
    }
    schedule();
    return btn;
  }

  V.totop = {
    mount: mount,
    update: update,
    toTop: toTop,
    visible: function () { return visible; },
    showAt: SHOW_AT,
  };
})();
