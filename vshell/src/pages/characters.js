/* ============================================================
 * characters — 角色列表独立页（v0.6.147 用户需求：角色浮窗 → 独立页面）
 *
 * 入口：左栏「角色」/ 手机悬浮胶囊「角色」/「我的」页「角色列表」行。
 * 内容与浮窗**共用** V.charPicker.fillList（已关注置顶 + 关注按钮 +
 * 点击长条进角色主页）；「角色管理」（新建/编辑/删除/头像）仍是浮窗
 * V.charPanel.open()，关闭后回到本页刷新。
 * 空态：还没有角色时给引导文案。
 * 路由 '#/characters'（router.js case / app.js PAGE_NAMES / build.py JS_FILES）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  function mount(outlet) {
    var page = V.utils.el('div', { className: 'vshell-page vshell-page-characters' });
    var countEl = V.utils.el('span', { className: 'vshell-page-sub' }, '');

    var manageBtn = V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary vshell-char-manage',
      type: 'button',
      title: '打开角色管理',
      'aria-label': '打开角色管理',
      onclick: function () {
        if (V.charPanel && V.charPanel.open) V.charPanel.open();
      },
    }, [
      V.utils.el('span', { className: 'codicon codicon-gear' }),
      V.utils.el('span', {}, '角色管理'),
    ]);

    page.appendChild(V.utils.el('div', { className: 'vshell-page-head' }, [
      V.utils.el('h1', { className: 'vshell-page-title' }, '角色'),
      countEl,
      V.utils.el('div', { className: 'vshell-chars-controls' }, [manageBtn]),
    ]));

    var listEl = V.utils.el('div', {
      className: 'vshell-tag-list vshell-char-list vshell-char-list2',
    });
    page.appendChild(V.utils.el('div', { className: 'vshell-chars-body' }, [listEl]));

    /** 渲染/刷新列表与计数（关注变化、从角色管理返回时调用） */
    function render() {
      var n = 0;
      try {
        n = (V.charPicker && V.charPicker.fillList)
          ? V.charPicker.fillList(listEl, {})
          : 0;
      } catch (e) {
        n = 0;
      }
      countEl.textContent = n ? (n + ' 个角色') : '还没有角色';
      return n;
    }
    render();

    outlet.appendChild(page);
    return {
      render: render,
      destroy: function () {
        if (page.parentNode) page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.characters = { mount: mount };
})();
