/* ============================================================
 * mine — 「我的」页（v0.6.139 用户需求：移动端把待看/收藏/本地/设置
 *   等功能聚合到「我的」，桌面端从左侧导航栏进入同一页）
 * 形态：概览卡（待看/收藏/本地 计数 + 版本）+ 分组行列表
 *   分组：内容（待看/收藏/黑名单）、媒体（本地视频/下载管理）、
 *         角色（角色列表 → 复用 V.charPicker.list() 浮窗）、应用（设置）
 * 约定：V.pages.<name> = { mount(outlet) → { destroy } }（同其他页）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /** 安全取长度：模块/方法缺失或抛错都当 0（页面不因单个模块异常白屏） */
  function countOf(fn) {
    try {
      var v = fn();
      return Array.isArray(v) ? v.length : 0;
    } catch (e) { return 0; }
  }

  function statEl(num, label) {
    return V.utils.el('div', { className: 'vshell-mine-stat' }, [
      V.utils.el('div', { className: 'vshell-mine-stat-num' }, String(num)),
      V.utils.el('div', { className: 'vshell-mine-stat-label' }, label),
    ]);
  }

  /** 一行为 <a href="#/...">（路由跳转）或 <button>（动作，如开角色浮窗） */
  function rowEl(opt) {
    var children = [
      V.utils.el('span', { className: 'codicon ' + opt.icon }),
      V.utils.el('span', { className: 'vshell-mine-row-label' }, opt.label),
    ];
    if (typeof opt.count === 'number') {
      children.push(V.utils.el('span', { className: 'vshell-mine-row-count' }, String(opt.count)));
    }
    children.push(V.utils.el('span', { className: 'codicon codicon-chevron-right vshell-mine-row-arrow' }));
    var attrs = { className: 'vshell-mine-row' };
    if (opt.href) attrs.href = opt.href;
    else { attrs.type = 'button'; attrs.onclick = opt.onClick; }
    return V.utils.el(opt.href ? 'a' : 'button', attrs, children);
  }

  function mount(outlet) {
    var page = V.utils.el('div', { className: 'vshell-page vshell-page-mine' });
    outlet.appendChild(page);

    var nWatch = countOf(function () { return V.saved && V.saved.listWatch(); });
    var nFav = countOf(function () { return V.saved && V.saved.listFav(); });
    // v0.6.193：观看历史条数 = **全部数据源**合计（V.watched.countAll 返回数字，
    // 不能用 countOf——那个按数组长度取值）
    var nHist = 0;
    try { nHist = (V.watched && V.watched.countAll) ? (V.watched.countAll() || 0) : 0; }
    catch (e) { nHist = 0; }
    var nLocal = countOf(function () { return V.localVideos && V.localVideos.list(); });
    var nBlack = countOf(function () { return V.blacklist && V.blacklist.list(); });
    var nDl = countOf(function () { return V.downloader && V.downloader.list(); });
    var nChar = countOf(function () { return V.characters && V.characters.list(); });

    page.appendChild(V.utils.el('div', { className: 'vshell-page-head' }, [
      V.utils.el('h1', { className: 'vshell-page-title' }, '我的'),
    ]));

    page.appendChild(V.utils.el('div', { className: 'vshell-mine-hero' }, [
      V.utils.el('div', { className: 'vshell-mine-hero-stats' }, [
        statEl(nWatch, '待看'),
        statEl(nFav, '收藏'),
        statEl(nLocal, '本地'),
      ]),
      V.utils.el('div', { className: 'vshell-mine-hero-ver' }, 'VShell ' + (V.version || '')),
    ]));

    var groups = [
      { title: '内容', rows: [
        { icon: 'codicon-history', label: '观看历史', href: '#/history', count: nHist },
        { icon: 'codicon-bookmark', label: '待看', href: '#/watchlist', count: nWatch },
        { icon: 'codicon-heart', label: '收藏', href: '#/fav', count: nFav },
        { icon: 'codicon-circle-slash', label: '黑名单', href: '#/blacklist', count: nBlack },
      ] },
      { title: '媒体', rows: [
        { icon: 'codicon-file-media', label: '本地视频', href: '#/local', count: nLocal },
        { icon: 'codicon-cloud-download', label: '下载管理', href: '#/downloads', count: nDl },
      ] },
      { title: '角色', rows: [
        // v0.6.147：角色列表已是独立页 #/characters（原浮窗）
        { icon: 'codicon-account', label: '角色列表', href: '#/characters', count: nChar },
      ] },
      { title: '应用', rows: [
        { icon: 'codicon-gear', label: '设置', href: '#/settings' },
      ] },
    ];
    groups.forEach(function (g) {
      page.appendChild(V.utils.el('div', { className: 'vshell-mine-group' }, [
        V.utils.el('div', { className: 'vshell-mine-group-title' }, g.title),
        V.utils.el('div', { className: 'vshell-mine-list' }, g.rows.map(rowEl)),
      ]));
    });

    return {
      destroy: function () {
        if (page.parentNode) page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.mine = { mount: mount };
})();
