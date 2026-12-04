/* ============================================================
 * role — 角色主页（v0.5.6，用户需求）
 *
 * 入口：抖音刷页 / 视频详情页点击**已有角色的头像** → #/role/<name>
 * 内容（v0.5.6 第四轮重设计，Fluent + VS Code Modern）：
 *  - 页面头行：返回按钮 + 标题「角色主页」（返回按钮不再叠 banner，
 *    用户需求 2a）
 *  - banner 头部：**可设置背景图**（characters.banner 字段，16:9 裁剪，
 *    用户需求 2b；无图 = 主题渐变）+ 64px 大头像 + 角色名 + 关键词
 *    chips + 统计（手动添加 N · 聚合搜索 M）
 *  - 代表作滚动排（characters.featured 字段，用户需求 2c；第七轮需求 4
 *    改一排循环平滑滚动的视频卡片）：手动添加列表里的卡片 hover 星标
 *    设为/取消代表作；设置后 banner 下方显示滚动排（videosOf 数据源，
 *    代表作卡带徽章 + 取消钮，360px 大卡无缝循环滚动）
 *  - **内容区不分 Tab**（用户需求 1）：手动添加视频（charVideos
 *    快照，置顶）+ 关键词聚合搜索结果（懒加载并行搜索，播放量降序）
 *    **合并一个网格**，按 id 去重；底部「加载更多」= 所有关键词翻
 *    下一页再聚一轮
 *
 * 设计语言：vshell Modern UI（VS Code tokens）+ Fluent 层次——
 *  banner 渐变用主题色、8px 圆角卡片。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /* v0.6.248：角色页顶部统计的「当前页面刷新入口」+ 聚合变更订阅（模块级只装一次）。
   * 用户报告「合并视频后角色页顶部的统计没有变」——合并/拆分走的是
   * V.aggregations 的组变更（createGroup/addToGroup/mergeGroups… 都会 notify），
   * 原先角色页只在**聚合拉取**时写一次统计文案，组变更后没人重算 → 数字停在原处。
   * onChange 不支持退订，所以订阅本身只注册一次，页面 destroy 时把入口置空。 */
  var statsRefresh = null;
  var aggStatsSubbed = false;
  function ensureAggStatsSub() {
    if (aggStatsSubbed || !V.aggregations || typeof V.aggregations.onChange !== 'function') return;
    aggStatsSubbed = true;
    V.aggregations.onChange(function () {
      if (!statsRefresh) return;
      try { statsRefresh(); } catch (e) { /* noop */ }
    });
  }

  /** v0.6.30 多源同名角色合并：角色页用**合并条目**（listAll = 激活源同名
   *  角色的 keywords/exclusions 并集——搜索时合并关键词和排除词；各源
   *  实际数据不修改，仅整合展示/匹配时合并）。listAll 找不到（角色在未
   *  激活源）→ 兜底 find（单源条目）。 */
  function mergedRole(name) {
    if (!name) return null;
    try {
      var all = V.characters ? V.characters.list() : [];
      for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].name === name) return all[i];
      }
    } catch (e) { /* noop */ }
    return V.characters && V.characters.find ? V.characters.find(name) : null;
  }

  /** v0.6.46：角色主页「编辑词汇」浮窗——关键词 / 独立词限制 / 全局排除词
   *  三区，样式与交互照搬角色管理页（char-panel renderDetail，v0.6.40-43
   *  全部经验）：
   *  · 显示用合并条目（list()——跨源同名并集），写入用首源原生条目
   *    （find()），删除走全源 API（removeKeyword/removeKeywordExclusion/
   *    removeGlobalExclusion——防「删词后重合并回末尾」）
   *  · 增删后局部重绘词区；浮窗自身订阅 characters.onChange 同步三区
   *    （角色页内容区 onChange 重建在 overlay 之下，互不影响）
   *  · kweOwner 归属关键词为浮窗会话级状态；模块级 wordsDlgClose 保证
   *    同时只有一个浮窗 */
  var wordsDlgClose = null;
  function openWordsDlg(roleName) {
    if (wordsDlgClose) { try { wordsDlgClose(); } catch (e) { /* noop */ } wordsDlgClose = null; }
    if (!V.characters || !V.utils) return null;
    var host = document.querySelector('.vshell-app') || document.body;

    var overlay = V.utils.el('div', {
      className: 'vshell-modal-backdrop vshell-picker-backdrop',
    });
    var box = V.utils.el('div', { className: 'vshell-modal vshell-role-words-box' });
    box.appendChild(V.utils.el('div', { className: 'vshell-modal-title' }, '编辑角色词汇'));
    box.appendChild(V.utils.el('div', { className: 'vshell-modal-sub' }, roleName));

    /* ---- 数据源：显示合并条目 / 写首源原生条目 ---- */
    function curMerged() {
      var all = V.characters.list();
      for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].name === roleName) return all[i];
      }
      return null;
    }
    function curNative() { return V.characters.find(roleName); }

    /* ===== 关键词区 ===== */
    var kwLine = null, kwInputEl = null;
    function renderKws() {
      if (!kwLine) return;
      kwLine.innerHTML = '';
      var cur = curMerged();
      ((cur && cur.keywords) || []).forEach(function (k) {
        kwLine.appendChild(V.utils.el('span', { className: 'vshell-char-kwchip', title: '关键词' }, [
          V.utils.el('span', { className: 'vshell-char-kwchip-name' }, k),
          V.utils.el('button', {
            className: 'vshell-st-chip-del',
            type: 'button',
            title: '删除关键词',
            'aria-label': '删除关键词 ' + k,
            onclick: function (e) { e.stopPropagation(); removeKw(k); },
          }, V.utils.el('span', { className: 'codicon codicon-close' })),
        ]));
      });
    }
    function removeKw(k) {
      try { V.characters.removeKeyword(roleName, k); } catch (e) { /* noop */ }
      renderKws();
    }
    function doAddKw() {
      var v = kwInputEl.value.trim();
      if (!v) return;
      var cur = curNative();
      var kws = ((cur && cur.keywords) || []).slice();
      if (kws.indexOf(v) < 0) kws.push(v);
      try { V.characters.setKeywords(roleName, kws); } catch (e) { /* noop */ }
      kwInputEl.value = '';
      renderKws();
    }
    var secKws = V.utils.el('div', { className: 'vshell-char-sec' }, [
      V.utils.el('div', { className: 'vshell-char-sec-title' }, '关键词'),
      (function () { kwLine = V.utils.el('div', { className: 'vshell-char-kwline' }); return kwLine; })(),
      (function () {
        var add = V.utils.el('div', { className: 'vshell-char-kwadd' });
        kwInputEl = V.utils.el('input', {
          className: 'vshell-tag-input', type: 'text', placeholder: '添加关键词…',
          'aria-label': '添加关键词',
          onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); doAddKw(); } },
        });
        add.appendChild(kwInputEl);
        add.appendChild(V.utils.el('button', {
          className: 'vshell-tag-add', type: 'button', title: '添加关键词', 'aria-label': '添加关键词',
          onclick: doAddKw,
        }, V.utils.el('span', { className: 'codicon codicon-add' })));
        return add;
      })(),
    ]);
    renderKws();

    /* ===== 独立词限制区 ===== */
    var kweLine = null, kweInputEl = null;
    var kweOwner = null;   // 归属关键词（浮窗会话级，打开即重置）
    var ownerBtn = null;   // 归属胶囊按钮（函数体级——pickOwner 选择后需刷新）
    function renderOwner() {
      if (!ownerBtn) return;
      ownerBtn.innerHTML = '';
      ownerBtn.appendChild(V.utils.el('span', { className: 'vshell-char-kwex-owner-name' },
        kweOwner || '选择关键词'));
      ownerBtn.classList.toggle('is-empty', !kweOwner);
    }
    function renderKwe() {
      if (!kweLine) return;
      kweLine.innerHTML = '';
      var map = {};   // word → [所属关键词...]
      var cur = curMerged();
      var kwe = (cur && cur.kwExclusions) || {};
      Object.keys(kwe).forEach(function (kw) {
        (kwe[kw] || []).forEach(function (w) {
          if (!map[w]) map[w] = [];
          if (map[w].indexOf(kw) < 0) map[w].push(kw);
        });
      });
      Object.keys(map).forEach(function (w) {
        // 高亮区间：所属关键词在限制词内的出现位置
        var hl = [];
        map[w].forEach(function (kw) {
          if (!kw) return;
          var p = 0;
          while (true) {
            var i = w.indexOf(kw, p);
            if (i < 0) break;
            hl.push([i, i + kw.length]);
            p = i + kw.length;
          }
        });
        hl.sort(function (a, b) { return a[0] - b[0]; });
        var merged = [];
        hl.forEach(function (h) {
          if (merged.length && h[0] <= merged[merged.length - 1][1]) {
            merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], h[1]);
          } else merged.push(h.slice());
        });
        var chip = V.utils.el('span', {
          className: 'vshell-char-kwchip vshell-char-kwex-chip',
          title: '独立词限制：' + map[w].join('、'),
        });
        var nameEl = V.utils.el('span', { className: 'vshell-char-kwchip-name' });
        var pos = 0;
        merged.forEach(function (h) {
          if (h[0] > pos) nameEl.appendChild(document.createTextNode(w.slice(pos, h[0])));
          nameEl.appendChild(V.utils.el('span', { className: 'vshell-char-kwex-hl' }, w.slice(h[0], h[1])));
          pos = h[1];
        });
        if (pos < w.length) nameEl.appendChild(document.createTextNode(w.slice(pos)));
        chip.appendChild(nameEl);
        chip.appendChild(V.utils.el('button', {
          className: 'vshell-st-chip-del',
          type: 'button',
          title: '删除独立词限制',
          'aria-label': '删除独立词限制 ' + w,
          onclick: function (e) { e.stopPropagation(); removeKwe(w, map[w]); },
        }, V.utils.el('span', { className: 'codicon codicon-close' })));
        kweLine.appendChild(chip);
      });
    }
    function removeKwe(w, kws) {
      kws.forEach(function (kw) {
        try { V.characters.removeKeywordExclusion(roleName, kw, w); } catch (e) { /* noop */ }
      });
      renderKwe();
    }
    function pickOwner() {
      var cur = curNative();
      var kws = ((cur && cur.keywords) || []).slice();
      if (!kws.length) { V.toast.info('请先在「关键词」区添加关键词'); return; }
      var o = V.utils.el('div', { className: 'vshell-modal-backdrop vshell-picker-backdrop' });
      var b = V.utils.el('div', { className: 'vshell-modal vshell-tag-modal vshell-char-kwex-pick' });
      var listEl = V.utils.el('div', { className: 'vshell-char-kwex-line' });
      kws.forEach(function (kw) {
        var chip = V.utils.el('span', { className: 'vshell-char-kwchip', title: '归属关键词：' + kw },
          V.utils.el('span', { className: 'vshell-char-kwchip-name' }, kw));
        chip.onclick = function () { kweOwner = kw; renderOwner(); close(); };
        listEl.appendChild(chip);
      });
      b.appendChild(listEl);
      function close() {
        if (o.parentNode) o.parentNode.removeChild(o);
        document.removeEventListener('keydown', esc);
      }
      function esc(e) { if (e.key === 'Escape') close(); }
      o.appendChild(b);
      o.addEventListener('mousedown', function (e) { if (e.target === o) close(); });
      document.addEventListener('keydown', esc);
      document.body.appendChild(o);
    }
    function doAddKwe() {
      var v = kweInputEl.value.trim();
      if (!v) return;
      if (!kweOwner) { V.toast.info('请先点击输入框左侧胶囊选择归属关键词'); return; }
      if (v.indexOf(kweOwner) < 0) {
        V.toast.error('独立限制词「' + v + '」未包含所选关键词「' + kweOwner + '」，已取消');
        return;
      }
      var cur = curNative();
      var kwe = (cur && cur.kwExclusions) || {};
      var list = (kwe[kweOwner] || []).slice();
      if (list.indexOf(v) < 0) list.push(v);
      try { V.characters.setKeywordExclusions(roleName, kweOwner, list); } catch (e) { /* noop */ }
      kweInputEl.value = '';
      renderKwe();
    }
    var secKwe = V.utils.el('div', { className: 'vshell-char-sec' }, [
      V.utils.el('div', { className: 'vshell-char-sec-title' }, '独立词限制'),
      (function () { kweLine = V.utils.el('div', { className: 'vshell-char-kwex-line' }); return kweLine; })(),
      (function () {
        var add = V.utils.el('div', { className: 'vshell-char-kwadd' });
        ownerBtn = V.utils.el('button', {
          type: 'button',
          className: 'vshell-char-kwex-owner is-empty',
          title: '选择归属关键词',
          'aria-label': '选择归属关键词',
          onclick: pickOwner,
        });
        renderOwner();
        add.appendChild(ownerBtn);
        kweInputEl = V.utils.el('input', {
          className: 'vshell-tag-input', type: 'text', placeholder: '添加独立词限制…',
          'aria-label': '添加独立词限制',
          onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); doAddKwe(); } },
        });
        add.appendChild(kweInputEl);
        add.appendChild(V.utils.el('button', {
          className: 'vshell-tag-add', type: 'button', title: '添加独立词限制', 'aria-label': '添加独立词限制',
          onclick: doAddKwe,
        }, V.utils.el('span', { className: 'codicon codicon-add' })));
        return add;
      })(),
    ]);
    renderKwe();

    /* ===== 全局排除词区 ===== */
    var exLine = null, exInputEl = null;
    function renderExcls() {
      if (!exLine) return;
      exLine.innerHTML = '';
      var cur = curMerged();
      ((cur && cur.globalExclusions) || []).forEach(function (x) {
        exLine.appendChild(V.utils.el('span', { className: 'vshell-char-kwchip', title: '全局排除词' }, [
          V.utils.el('span', { className: 'vshell-char-kwchip-name' }, x),
          V.utils.el('button', {
            className: 'vshell-st-chip-del',
            type: 'button',
            title: '删除全局排除词',
            'aria-label': '删除全局排除词 ' + x,
            onclick: function (e) { e.stopPropagation(); removeExcl(x); },
          }, V.utils.el('span', { className: 'codicon codicon-close' })),
        ]));
      });
    }
    function removeExcl(x) {
      try { V.characters.removeGlobalExclusion(roleName, x); } catch (e) { /* noop */ }
      renderExcls();
    }
    function doAddExcl() {
      var v = exInputEl.value.trim();
      if (!v) return;
      var cur = curNative();
      var excls = ((cur && cur.globalExclusions) || []).slice();
      if (excls.indexOf(v) < 0) excls.push(v);
      try { V.characters.setGlobalExclusions(roleName, excls); } catch (e) { /* noop */ }
      exInputEl.value = '';
      renderExcls();
    }
    var secExcls = V.utils.el('div', { className: 'vshell-char-sec' }, [
      V.utils.el('div', { className: 'vshell-char-sec-title' }, '全局排除词'),
      (function () { exLine = V.utils.el('div', { className: 'vshell-char-exline' }); return exLine; })(),
      (function () {
        var add = V.utils.el('div', { className: 'vshell-char-kwadd' });
        exInputEl = V.utils.el('input', {
          className: 'vshell-tag-input', type: 'text', placeholder: '添加全局排除词…',
          'aria-label': '添加全局排除词',
          onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); doAddExcl(); } },
        });
        add.appendChild(exInputEl);
        add.appendChild(V.utils.el('button', {
          className: 'vshell-tag-add', type: 'button', title: '添加全局排除词', 'aria-label': '添加全局排除词',
          onclick: doAddExcl,
        }, V.utils.el('span', { className: 'codicon codicon-add' })));
        return add;
      })(),
    ]);
    renderExcls();

    box.appendChild(secKws);
    box.appendChild(secKwe);
    box.appendChild(secExcls);
    box.appendChild(V.utils.el('button', {
      className: 'vshell-btn vshell-btn-primary',
      type: 'button',
      style: 'margin-left:auto;margin-top:20px',
      onclick: closeDlg,
    }, '完成'));
    overlay.appendChild(box);
    host.appendChild(overlay);

    /* ---- 关闭 + 外部 onChange 同步（词区局部重绘）---- */
    var off = null;
    function syncWords() { renderKws(); renderKwe(); renderExcls(); }
    function closeDlg() {
      if (off) { try { off(); } catch (e) { /* noop */ } off = null; }
      document.removeEventListener('keydown', esc);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (wordsDlgClose === closeDlg) wordsDlgClose = null;
    }
    function esc(e) { if (e.key === 'Escape') closeDlg(); }
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) closeDlg(); });
    document.addEventListener('keydown', esc);
    off = V.characters.onChange(syncWords);
    wordsDlgClose = closeDlg;
    return closeDlg;
  }

  function mount(outlet, params) {
    // v0.5.6 第十三轮需求 8：全屏（抖音刷）下点击进入角色主页 → 自动
    // 退出全屏（原生 fullscreen 走 top layer，角色页会被盖在全屏之下）
    try {
      if (document.fullscreenElement) document.exitFullscreen();
    } catch (e) { /* noop */ }
    // v0.5.6 第十三轮：router 已在 parse 层统一解码 segs，这里不再
    // 二次 decode（encodeURIComponent 过的 name 若含 % 会双解码崩溃）
    var name = params.name || '';
    // v0.6.30：合并条目（多源同名角色的关键词/排除词并集——仅匹配/搜索
    // 时合并，各源实际数据不修改）
    var role = V.characters && V.characters.find ? mergedRole(name) : null;
    var state = { done: false };
    // v0.6.252 ★关键（血泪）：角色页内搜索的状态**必须声明在 banner 构建之前**。
    // 原先声明写在 mount 末尾的搜索块里（`var searchEls = null;`），而 banner
    // 构建（约 697 行）先执行了 `searchEls = {input,count,clear,row}` —— 随后
    // mount 主体顺序执行到那行声明，**初始化器把 searchEls 又清回 null**。
    // 症状（实测）：过滤生效（searchQ 是同一个变量，mergedItems 读得到），但
    // updateSearchCount() 在 `if (!searchEls …) return` 早退 →「找到 N 个」永不
    // 显示、计数节点 0×0；清除按钮清得掉 searchQ 却清不掉输入框文字。
    var searchQ = '';        // 当前查询（trim + 小写 + stripInvis）
    var searchEls = null;    // {input, count, clear, row}
    var searchTimer = null;  // 输入防抖
    var page = V.utils.el('div', { className: 'vshell-page vshell-role-page' });
    outlet.appendChild(page);

    if (!role) {
      page.appendChild(V.wall.empty('角色「' + name + '」不存在或已被删除', 'codicon-account'));
      return { destroy: function () { state.done = true; page.remove(); } };
    }
    // v0.6.231：词表指纹基线（onChange 里比对，变更才重滤/重拉）
    try { roleFp = wordsFp(); } catch (e) { roleFp = ''; }

    /* ---- 返回按钮（v0.6.53：浮动定位挂 page——参考详情页放置方式，
     *  绝对定位在角色背景左侧，不影响背景卡片位置；标题「角色主页」已删） ---- */
    page.appendChild(V.utils.el('button', {
      className: 'vshell-icon-btn vshell-role-back',
      type: 'button',
      title: '返回',
      'aria-label': '返回',
      onclick: function () {
        // v0.5.6 第十轮需求 2：只有「返回按钮」返回才保留来源页位置
        window.__VS_KEEP_SCROLL__ = true;
        if (history.length > 1) history.back();
        else V.router.nav('/');
      },
    }, V.utils.el('span', { className: 'codicon codicon-arrow-left' })));

    /* ---- banner 头部（背景图可设，用户需求 2b；v0.5.6 第五轮：无自定义
     *  图时用手绘默认 SVG——每个角色都有背景图） ---- */
    /* ---- banner 头部（背景图可设，用户需求 2b；v0.5.6 第五轮：无自定义
     *  图时用手绘默认 SVG——每个角色都有背景图） ----
     *  v0.6.44：banner 右上角「修改背景图」按钮 + 名字右侧「重命名」按钮 +
     *  头像悬停「编辑头像」按钮——与角色管理页同款（共用 core/char-editor.js） */
    var bannerUrl = role.banner
      || (V.charBanners && V.charBanners.bannerFor(role.name));
    var banner = V.utils.el('div', { className: 'vshell-role-banner' });

    /** 应用（或清除）背景图；局部更新，不重建 banner（编辑保存后回调用）。
     *  v0.6.56：焦点最大矩形 + 视差水平余量——以用户选择的中心点（bannerFocus，
     *  缺省图片中心）为焦点，取与卡片同比例的最大内接矩形铺满卡片；水平方向
     *  额外保证至少 PARALLAX_MARGIN 余量供视差平移（图宽 ≥ 卡宽×(1+余量)）。 */
    var PARALLAX_MARGIN = 0.2;   // 视差水平余量 20%（原 115% auto 的 15% 不够用）
    function applyBanner(url) {
      bannerUrl = url || '';
      banner.classList.toggle('has-bg', !!bannerUrl);
      if (bannerUrl) {
        // 背景图 + 暗色渐变遮罩（保证头像/文字可读）
        banner.style.backgroundImage = 'linear-gradient(180deg, rgba(0,0,0,0.45), rgba(0,0,0,0.82)), url("'
          + bannerUrl + '")';
        banner.style.backgroundSize = 'cover';
        banner.style.backgroundPosition = 'center';
        // 焦点几何需要图片尺寸——图加载完成后精算。
        // v0.6.57：焦点**实时重读**（find 取最新数据）——pickBanner onSaved
        // 回调里 role 是 mount 快照（bannerFocus 为旧值），直接读快照会导致
        // 「刚设置的中心点不生效、看起来都一样」
        var focus = { cx: 0.5, cy: 0.5 };
        try {
          var liveFocus = V.characters.find(role.name);
          if (liveFocus && liveFocus.bannerFocus) focus = liveFocus.bannerFocus;
        } catch (e) { /* noop */ }
        var probe = new Image();
        probe.onload = function () {
          var W = banner.clientWidth, H = banner.clientHeight;
          if (!W || !H) return;
          var iw = probe.naturalWidth || 1, ih = probe.naturalHeight || 1;
          var ar = W / H;
          var fx = focus.cx * iw, fy = focus.cy * ih;
          // 焦点最大矩形（内接、与卡片同比例；任一边碰图边即停）
          var hw = Math.max(0.001, Math.min(fx, iw - fx, fy * ar, (ih - fy) * ar));
          var rectScale = W / (2 * hw);
          // 视差水平余量下限（图宽 ≥ 卡宽×(1+PARALLAX_MARGIN)）
          var minScale = (1 + PARALLAX_MARGIN) * W / iw;
          var scale = Math.max(rectScale, minScale);
          var bw = iw * scale, bh = ih * scale;
          var px = bw > W ? ((fx * scale - W / 2) / (bw - W)) * 100 : 50;
          var py = bh > H ? ((fy * scale - H / 2) / (bh - H)) * 100 : 50;
          banner.style.backgroundSize = bw + 'px ' + bh + 'px';
          banner.style.backgroundPosition = px + '% ' + py + '%';
          banner._bgPx = px; banner._bgPy = py;   // 视差基准（焦点居中位）
        };
        probe.src = bannerUrl;
        // v0.5.6 第十一轮（用户需求 2）：背景图随鼠标视差——放大留余量
        // （background-size 115%），mousemove 按指针相对位置平移背景，
        // mouseleave 复位到中心；has-bg 才有（渐变无图不视差）
        // v0.5.6 第十二轮（需求 6）：视差**仅水平**——竖直方向不动
        // v0.6.56：视差基准 = 焦点居中 position（px），偏移 ±7% 并夹取 [0,100]
        if (!banner._parallaxOff) {
          var parallax = function (e) {
            var rect = banner.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            var nx = (e.clientX - rect.left) / rect.width - 0.5;   // -0.5..0.5
            var basePx = (typeof banner._bgPx === 'number') ? banner._bgPx : 50;
            var basePy = (typeof banner._bgPy === 'number') ? banner._bgPy : 50;
            var v = Math.min(100, Math.max(0, basePx + nx * 14));
            banner.style.backgroundPosition = v + '% ' + basePy + '%';
          };
          var parallaxOff = function () {
            if (typeof banner._bgPx === 'number' && typeof banner._bgPy === 'number') {
              banner.style.backgroundPosition = banner._bgPx + '% ' + banner._bgPy + '%';
            } else {
              banner.style.backgroundPosition = 'center';
            }
          };
          banner.addEventListener('mousemove', parallax);
          banner.addEventListener('mouseleave', parallaxOff);
          banner._parallax = parallax;
          banner._parallaxOff = parallaxOff;
        }
      } else {
        // 渐变：选中蓝 → 编辑器背景（Fluent accent 层次，双主题自适应）
        banner.style.backgroundImage = '';
        banner.style.background = 'linear-gradient(135deg, var(--vscode-list-activeSelectionBackground), var(--vscode-editor-background) 70%)';
        if (banner._parallaxOff) {
          banner.removeEventListener('mousemove', banner._parallax);
          banner.removeEventListener('mouseleave', banner._parallaxOff);
          banner._parallax = null;
          banner._parallaxOff = null;
        }
      }
    }
    applyBanner(bannerUrl);

    // 头像（v0.6.44：外包按钮 wrap，悬停浮现编辑 icon，点击换头像）
    var avatarBox = null;
    function setAvatar(iconUrl) {
      if (!avatarBox) return;
      var im = avatarBox.querySelector('img');
      if (im) { im.src = iconUrl; }
      else {
        avatarBox.innerHTML = '';
        avatarBox.appendChild(V.utils.el('img', { src: iconUrl, alt: '' }));
      }
    }
    function updateAvatarLetter() {
      if (!avatarBox) return;
      var letter = avatarBox.querySelector('.vshell-role-avatar-letter');
      if (letter) letter.textContent = String(role.name).charAt(0) || '?';
    }
    var avatarSpan = V.utils.el('span', { className: 'vshell-role-avatar' }, (function () {
      avatarBox = V.utils.el('span', { className: 'vshell-role-avatar-box' });
      var fallback = function () {
        avatarBox.innerHTML = '';
        avatarBox.appendChild(V.utils.el('span', { className: 'vshell-role-avatar-letter' },
          String(role.name).charAt(0) || '?'));
      };
      if (role.icon) {
        avatarBox.appendChild(V.utils.el('img', { src: role.icon, alt: '', onerror: fallback }));
      } else {
        fallback();
      }
      return avatarBox;
    })());
    var avatarWrap = V.utils.el('button', {
      className: 'vshell-char-bigthumb-wrap vshell-role-avatar-wrap',
      type: 'button',
      title: '设置角色图片',
      'aria-label': '设置角色图片',
      onclick: function () {
        if (V.charEditor) V.charEditor.pickIcon(role, function (iconUrl) { if (iconUrl) setAvatar(iconUrl); });
      },
    }, [
      avatarSpan,
      V.utils.el('span', { className: 'vshell-char-bigthumb-hover' },
        V.utils.el('span', { className: 'codicon codicon-edit' })),
    ]);

    // 角色名（v0.6.44：右侧重命名按钮，与管理页同款交互：输入框+确认/取消）
    var nameRow = null;
    function renderName(nm) {
      if (!nameRow) return;
      nameRow.innerHTML = '';
      nameRow.appendChild(V.utils.el('div', { className: 'vshell-role-name' }, nm));
      nameRow.appendChild(V.utils.el('button', {
        className: 'vshell-icon-btn vshell-char-name-edit',
        type: 'button',
        title: '重命名角色',
        'aria-label': '重命名角色',
        onclick: startRename,
      }, V.utils.el('span', { className: 'codicon codicon-edit' })));
    }
    function startRename() {
      if (!nameRow) return;
      nameRow.innerHTML = '';
      var inp = V.utils.el('input', {
        className: 'vshell-char-name-input',
        type: 'text',
        value: role.name,
        'aria-label': '角色新名称',
        onkeydown: function (e) {
          if (e.key === 'Enter') { e.preventDefault(); doRename(inp); }
          else if (e.key === 'Escape') { cancelRename(); }
        },
      });
      nameRow.appendChild(inp);
      nameRow.appendChild(V.utils.el('button', {
        className: 'vshell-icon-btn vshell-char-name-confirm',
        type: 'button',
        title: '确认改名',
        'aria-label': '确认改名',
        onclick: function () { doRename(inp); },
      }, V.utils.el('span', { className: 'codicon codicon-check' })));
      nameRow.appendChild(V.utils.el('button', {
        className: 'vshell-icon-btn vshell-char-name-cancel',
        type: 'button',
        title: '取消',
        'aria-label': '取消',
        onclick: cancelRename,
      }, V.utils.el('span', { className: 'codicon codicon-close' })));
      try { inp.focus(); inp.select(); } catch (e) { /* noop */ }
    }
    function doRename(inp) {
      var nn = inp.value.trim();
      if (!nn || nn === role.name) { cancelRename(); return; }
      var oldN = role.name;
      if (!V.characters.rename(oldN, nn)) {
        if (V.toast) V.toast.error('改名失败：名称无效或已存在');
        return;
      }
      role.name = nn;
      if (V.toast) V.toast.ok('已重命名：' + oldN + ' → ' + nn);
      // URL 跟随新名（replaceState 不触发 hashchange → 页面保留、滚动不丢）
      try { history.replaceState(null, '', '#/role/' + encodeURIComponent(nn)); } catch (e) { /* noop */ }
      renderName(nn);
      updateAvatarLetter();
      if (statsEl) statsEl.textContent = '手动添加 ' + V.characters.videosOf(nn).length + ' · 聚合搜索计算中';
    }
    function cancelRename() {
      renderName(role.name);
    }
    nameRow = V.utils.el('div', { className: 'vshell-role-dname-row' });

    var statsEl = null;
    // v0.6.46：关键词行（chips + hover 编辑按钮）——characters.onChange 时局部刷新
    var chipsRowEl = null;
    var chipsEditBtn = null;
    function renderChips() {
      if (!chipsRowEl) return;
      chipsRowEl.innerHTML = '';
      var cur = mergedRole(role.name) || role;
      (cur.keywords || []).filter(Boolean).forEach(function (k) {
        chipsRowEl.appendChild(V.utils.el('span', { className: 'vshell-st-chip' },
          V.utils.el('span', { className: 'vshell-st-chip-label' }, k)));
      });
      if (chipsEditBtn) chipsRowEl.appendChild(chipsEditBtn);
    }
    var head = V.utils.el('div', { className: 'vshell-role-head' }, [
      avatarWrap,
      V.utils.el('div', { className: 'vshell-role-head-info' }, [
        nameRow,
        (function () {
          // v0.6.46：关键词行尾 hover 显示的「编辑词汇」按钮 → 词编辑浮窗
          chipsRowEl = V.utils.el('div', { className: 'vshell-role-chips' });
          chipsEditBtn = V.utils.el('button', {
            className: 'vshell-icon-btn vshell-role-chips-edit',
            type: 'button',
            title: '编辑关键词/排除词',
            'aria-label': '编辑关键词/排除词',
            onclick: function () { openWordsDlg(role.name); },
          }, V.utils.el('span', { className: 'codicon codicon-edit' }));
          renderChips();
          return chipsRowEl;
        })(),
        (function () {
          // v0.6.229：统计行右侧的「重新聚合」按钮（用户提问「为什么角色页只有
          // kkav 的视频」→ 根因是搜索缓存分片停在站点故障期的残片，核心层已加
          // 「耗尽过期」，这里给一个显式重拉入口：丢掉本角色所有（源×关键词）
          // 分片，从各数据源重新拉取一次）
          var row = V.utils.el('div', { className: 'vshell-role-stats-row' });
          statsEl = V.utils.el('div', { className: 'vshell-role-stats' }, '手动添加 '
            + V.characters.videosOf(role.name).length + ' · 聚合搜索计算中');
          row.appendChild(statsEl);
          row.appendChild(V.utils.el('button', {
            className: 'vshell-icon-btn vshell-role-reagg',
            type: 'button',
            title: '重新聚合（丢弃本角色的搜索缓存，从各数据源重新拉取）',
            'aria-label': '重新聚合',
            onclick: function () { reAggregate(); },
          }, V.utils.el('span', { className: 'codicon codicon-refresh' })));
          return row;
        })(),
        (function () {
          // v0.6.251 用户需求：「我希望增加一个角色页内搜索功能」——按标题过滤
          // 本页已取到的条目（本地/手动/聚合三段都过），结果太少时 applySearch
          // 会自动继续聚合补拉。归一化与 kwHit 一致（小写 + stripInvis）。
          var searchRow = V.utils.el('div', { className: 'vshell-role-search' });
          var input = V.utils.el('input', {
            className: 'vshell-role-search-input',
            type: 'search',
            placeholder: '在本角色内搜索…',
            'aria-label': '在本角色内搜索',
            oninput: function () {
              if (searchTimer) clearTimeout(searchTimer);
              searchTimer = setTimeout(function () {
                searchTimer = null;
                setQuery(input.value);
              }, 220);
            },
            onkeydown: function (e) {
              if (e.key === 'Escape') { e.preventDefault(); clearSearch(); return; }
              if (e.key === 'Enter') {
                e.preventDefault();
                if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
                setQuery(input.value);
              }
            },
          });
          var countEl = V.utils.el('span', { className: 'vshell-role-search-count' });
          var clearBtn = V.utils.el('button', {
            className: 'vshell-icon-btn vshell-role-search-clear',
            type: 'button', title: '清除搜索', 'aria-label': '清除搜索',
            onclick: function () {
              clearSearch();
              try { input.focus(); } catch (e) { /* noop */ }
            },
          }, V.utils.el('span', { className: 'codicon codicon-close' }));
          searchRow.appendChild(V.utils.el('span', { className: 'codicon codicon-search vshell-role-search-icon' }));
          searchRow.appendChild(input);
          searchRow.appendChild(countEl);
          searchRow.appendChild(clearBtn);
          searchEls = { input: input, count: countEl, clear: clearBtn, row: searchRow };
          return searchRow;
        })(),
      ]),
    ]);
    banner.appendChild(head);

    // v0.6.44：banner 右上角「修改背景图」按钮（与管理页 .vshell-char-banner-set 同款）
    banner.appendChild(V.utils.el('button', {
      className: 'vshell-icon-btn vshell-role-banner-edit',
      type: 'button',
      title: role.banner ? '更换主页背景图' : '设置主页背景图',
      'aria-label': '设置主页背景图',
      onclick: function () {
        if (V.charEditor) V.charEditor.pickBanner(role, function (url) { if (url) applyBanner(url); });
      },
    }, V.utils.el('span', { className: 'codicon codicon-file-media' })));

    page.appendChild(banner);
    renderName(role.name);

    /* ---- 代表作横卡（v0.5.6 第四轮，用户需求 2c） ---- */
    var featuredHost = V.utils.el('div', { className: 'vshell-role-featuredhost' });
    page.appendChild(featuredHost);

    /* ---- 内容区（不分 Tab：手动添加 + 聚合合并，用户需求 1） ---- */
    var body = V.utils.el('div', { className: 'vshell-role-body' });
    page.appendChild(body);

    // v0.6.0 数据源隔离重构：聚合搜索改走 source-feed（每（源,关键词）一个
    // feed，数据源返回顺序 + 插入序；放弃播放量降序——用户「任何视频墙都
    // 这样处理」）。feeds = { srcId: { kws: { kw: feed } } }；items = 已取到
    // 的聚合卡（按取卡顺序）；localItems = 本地视频命中关键词（置顶）。
    var agg = { feeds: {}, items: [], localItems: [], manualItems: [], hasMore: true,
      loading: false, failed: false, srcRotate: 0, firstRound: true, issued: {} };
    // v0.6.43：代表作排重建指纹——characters.onChange 无条件调 renderMarquee，
    // 删除关键词/排除词等**无关变更**也会整排重建（innerHTML='' + 重建 mq →
    // 滚动动画重置闪动）。指纹不变时跳过重建。
    var mqFpLast = '';
    // v0.6.72 / v0.6.235：同组只显示一张卡（成员不再独立显示）。
    // seen 不再自己维护——交给 V.wall.claimGroup/dedupItems 按**墙元素**记账
    // （见 components/wall.js 的 hostSeen），与主页/搜索/历史等所有墙同一口径。
    var manualCount = V.characters.videosOf(role.name).length;
    // v0.5.6 第五轮：聚合按角色的**所有关键词**搜索；关键词被删光时兜底角色名
    function aggKws() {
      return role.keywords && role.keywords.length ? role.keywords : [role.name];
    }

    // v0.6.221 用户需求：「手动添加 0 · 聚合搜索 182」这里还要显示**一共目前
    // 有多少卡片**。口径 = **当前真正渲染出来的卡片数**（墙模式数 `.vsc-video-card`；
    // 抖音刷模式数 `.vshell-feed-slide`），因此与「聚合搜索 N」会不同——后者是取到
    // 的聚合条数，经过组折叠（同组只留一张组卡）与去重后卡片更少。
    // ★ 统计范围只数 `body` 内的卡：代表作滚动排挂在 `featuredHost`（body 的兄弟
    // 节点，且 track 内 half 复制会让数量翻倍），不能计入。
    var statsReady = false;   // 首轮聚合结果到达前保留「聚合搜索计算中」文案
    var lastAggCount = 0;
    function shownCardCount() {
      try {
        if (V.viewMode && V.viewMode.get() === 'feed') {
          return body.querySelectorAll('.vshell-feed-slide').length;
        }
        return body.querySelectorAll('.vsc-video-card').length;
      } catch (e) { return 0; }
    }
    /** v0.6.248：统计行两个口径（用户需求）——
     *  · **总视频源数**：一个组按**组内视频数**计入（3 个成员的组 = 3）——"到底有多少个视频"
     *  · **总视频卡片数**：一个组只计 1 ——"墙上会看到几张卡"
     *  ★`agg.items` 在 drain 阶段就按**折叠键**去重（成员的键 = 组 id，即一个组只留一个
     *  条目），所以源数必须回到组本身去数（`getGroup(gid).members.length`），
     *  数 items 会把组算成 1、把源数据算少。 */
    function groupOfIt(it) {
      try {
        if (!it || !it.id) return null;
        if (V.aggregations.isGroupId(it.id)) return V.aggregations.getGroup(it.id);
        if (it.sourceId) return V.aggregations.groupOf(it.sourceId, it.id);
      } catch (e) { /* noop */ }
      return null;
    }
    /** 总视频源数：组内成员全算、组外条目算 1。
     *  ★同一组在 agg.items 里可能有多条（合并前它们是两张独立卡、合并后才指向同
     *  一个组）——必须**按组去重**，否则 2 条同组成员 × 2 个成员 = 4（实测会把数字
     *  算爆）。去重键与 foldedAggCount 同口径：组 → 组 id，其余 → 源:id。 */
    function sourceCount(items) {
      var seen = {}, n = 0;
      (items || []).forEach(function (it) {
        if (!it || !it.id) return;
        var g = groupOfIt(it);
        if (g && g.id) {
          if (seen['g:' + g.id]) return;
          seen['g:' + g.id] = 1;
          n += (g.members && g.members.length) ? g.members.length : 1;
          return;
        }
        var k = 'i:' + (it.sourceId || '') + ':' + it.id;
        if (seen[k]) return;
        seen[k] = 1;
        n += 1;
      });
      return n;
    }
    /** 总视频卡片数：组折叠为 1。
     *  ★自己实现（不用 foldedAggCount）：去重键必须与 sourceCount 用**同一个**
     *  `groupOfIt` 口径——foldedAggCount 对「组 id 条目」只按 (源,组id) 折叠，
     *  万一墙里同时出现组条目与它的成员条目就会算成 2 张卡（实测合成输入
     *  5 源 / 2 卡），与源数口径打架。 */
    function cardCount(items) {
      var seen = {}, n = 0;
      (items || []).forEach(function (it) {
        if (!it || !it.id) return;
        var g = groupOfIt(it);
        var k = (g && g.id) ? ('g:' + g.id) : ('i:' + (it.sourceId || '') + ':' + it.id);
        if (seen[k]) return;
        seen[k] = 1;
        n++;
      });
      return n;
    }
    function statsText() {
      return '手动添加 ' + manualCount
        + ' · 总视频源数 ' + sourceCount(agg.items)
        + ' · 总视频卡片数 ' + cardCount(agg.items);
    }
    function refreshStats() {
      if (state.done || !statsReady) return;
      var st = banner.querySelector('.vshell-role-stats');
      if (!st) return;
      st.textContent = statsText();
    }
    // v0.6.222 用户需求「每个组只计入一次」：**聚合条数**也要按组折叠——
    // 原先是 `agg.items.length`（同组的每个成员各计 1），与卡片数口径不一致
    // （实测 144 vs 153：27 张组卡背后有 33 个成员）。现在同组成员的条目只计 1，
    // 组外条目按（源,id）各计 1。
    function foldedAggCount(items) {
      var seen = {}, n = 0;
      (items || []).forEach(function (it) {
        if (!it) return;
        var g = null;
        try {
          g = (V.aggregations && V.aggregations.groupOf)
            ? V.aggregations.groupOf(it.sourceId, it.id) : null;
        } catch (e) { g = null; }
        var k = (g && g.id) ? ('g:' + g.id) : ('i:' + String(it.sourceId) + ':' + String(it.id));
        if (seen[k]) return;
        seen[k] = 1;
        n++;
      });
      return n;
    }
    // v0.6.222 诊断钩子（探针/排障用）：区分「原始聚合条数 / 按组折叠后条数 /
    // 实际卡片数」——三者口径不同，混在一起最容易看错（探针实测 144/144/153）。
    try {
      window.__VS_ROLE_STATS__ = {
        page: function () { return role.name; },
        raw: function () { return agg.items.length; },
        folded: function () { return foldedAggCount(agg.items); },
        sources: function () { return sourceCount(agg.items); },   // 总视频源数（组按成员数）
        cards: function () { return cardCount(agg.items); },       // 总视频卡片数（组算 1）
        sourcesOf: function (items) { return sourceCount(items); },  // 公式自测（任意条目列表）
        cardsOf: function (items) { return cardCount(items); },
        items: function () { return agg.items.slice(); },
        shown: shownCardCount,
        refresh: refreshStats,
        text: function () {
          var st = banner.querySelector('.vshell-role-stats');
          return st ? st.textContent : '';
        },
      };
    } catch (e) { /* noop */ }
    function updateStats(aggCount) {
      if (typeof aggCount === 'number') { lastAggCount = aggCount; statsReady = true; }
      var st = banner.querySelector('.vshell-role-stats');
      if (st && statsReady && !state.done) st.textContent = statsText();
    }
    // 组变更（拖拽合并/拆分/删除组）→ 立刻重算统计文案
    statsRefresh = function () { statsReady = true; refreshStats(); };
    ensureAggStatsSub();

    /** 单条是否仍符合**当前**词表/黑名单/管理表（与 feed 的 filter 同口径）——
     *  v0.6.231：词表编辑后要立刻把已取到的旧条目下架（用户反馈「加了独立词
     *  排除，但包含该词的视频还在」）。 */
    function passAgg(it) {
      if (!it || !it.id) return false;
      try {
        if (V.blacklist && V.blacklist.filter([it]).length === 0) return false;
        if (!kwHit(it.title, aggKws())) return false;
        if (exclHit(it.title, role.globalExclusions)) return false;
        if (V.characters && V.characters.isManaged && V.characters.isManaged(it.id, it.sourceId)) return false;
        if (V.characters && V.characters.isRoleExcluded
            && V.characters.isRoleExcluded(role.name, it.sourceId, it.id)) return false;
      } catch (e) { return true; }
      return true;
    }
    /** 词表指纹（关键词 + 各关键词独立词排除 + 全局排除词）——变更才触发重滤/重拉 */
    function wordsFp() {
      try {
        return JSON.stringify([aggKws(), role.kwExclusions || {}, role.globalExclusions || []]);
      } catch (e) { return ''; }
    }
    /** 立刻按新词表下架已取到的条目（feed 队列/历史 + 本页聚合列表） */
    function dropStaleAgg() {
      Object.keys(agg.feeds).forEach(function (id) {
        var s = agg.feeds[id];
        if (!s || !s.kws) return;
        Object.keys(s.kws).forEach(function (kw) {
          var f = s.kws[kw];
          if (f && typeof f.refilter === 'function') {
            try { f.refilter(); } catch (e) { /* noop */ }
          }
        });
      });
      var before = agg.items.length;
      agg.items = agg.items.filter(passAgg);
      agg.localItems = agg.localItems.filter(passAgg);
      if (agg.items.length !== before) {
        statsReady = true;
        lastAggCount = foldedAggCount(agg.items);
      }
      return before - agg.items.length;
    }
    /** 词表变更后的防抖**软刷新**（新规则下各源重新检索、增量补卡）——
     *  ★不能用 reAggregate 的硬刷新：它先清空 agg.items、等网络回来才重渲染，
     *  用户会看到旧卡滞留数秒（实测 +0.9s 仍留着已排除的卡）。软刷新保留已取到
     *  的卡（dropStaleAgg 已把不合规的下架）并让哨兵/fetchAgg 增量补新。 */
    var wordsTimer = null;
    function softRescan() {
      if (state.done) return Promise.resolve();
      var ps = [];
      Object.keys(agg.feeds).forEach(function (id) {
        var s = agg.feeds[id];
        if (!s || !s.kws) return;
        Object.keys(s.kws).forEach(function (kw) {
          var f = s.kws[kw];
          if (f && typeof f.refresh === 'function') {
            try { ps.push(f.refresh()); } catch (e) { /* noop */ }
          }
        });
      });
      agg.hasMore = true;
      agg.srcRotate = 0;
      agg.firstRound = true;
      agg.issued = {};
      return Promise.all(ps)
        .then(function () { return waitIdle(); })
        .then(function () { if (!state.done) return fetchAgg(); }, function () { /* noop */ });
    }
    function scheduleWordsRefresh() {
      if (wordsTimer) clearTimeout(wordsTimer);
      wordsTimer = setTimeout(function () {
        wordsTimer = null;
        if (state.done) return;
        try { softRescan(); } catch (e) { /* noop */ }
      }, 800);
    }

    // v0.6.231：页面侧词表指纹（挂载时初始化；characters.onChange 里比对）
    var roleFp = '';

    /** 重新聚合（v0.6.229）：把所有（源×关键词）feed 硬刷新（丢弃分片重拉）→
     *  清空聚合态 → 重新渲染 + 重新取卡。用于「缓存停在故障期残片」导致的
     *  内容长期不更新（用户提问「为什么角色页只有 kkav 的视频」）。 */
    function reAggregate(opt) {
      opt = opt || {};
      if (state.done) return;
      var ps = [];
      var n = 0;
      Object.keys(agg.feeds).forEach(function (id) {
        var ks = agg.feeds[id] && agg.feeds[id].kws;
        if (!ks) return;
        Object.keys(ks).forEach(function (kw) {
          var f = ks[kw];
          if (!f) return;
          n++;
          if (typeof f.refresh === 'function') { ps.push(f.refresh({ hard: true })); }
        });
      });
      if (!n) return;
      if (V.toast && !opt.silent) V.toast.ok('正在从 ' + n + ' 个搜索源重新聚合…');
      // 清聚合态（保留 feeds 实例——它们已带着新队列）
      agg.items = [];
      agg.hasMore = true;
      agg.srcRotate = 0;
      agg.firstRound = true;
      agg.issued = {};
      statsReady = false;
      lastAggCount = 0;
      collectManaged();
      collectLocal();
      // 等硬刷新落地（同时避开 agg.loading 在途窗口）再取卡
      return Promise.all(ps)
        .then(function () { return waitIdle(); })
        .then(function () {
          if (state.done) return;
          renderByMode();
          return fetchAgg();
        })
        .then(function () {
          if (!state.done && V.toast && !opt.silent) V.toast.ok('重新聚合完成');
        }, function () { /* noop */ });
    }
    /** 等到聚合取卡空闲（最多 3s）——refresh 期间可能有在途 fetchAgg */
    function waitIdle() {
      return new Promise(function (resolve) {
        var tries = 0;
        (function poll() {
          if (state.done || (!agg.loading && !agg.failed) || tries++ > 30) return resolve();
          setTimeout(poll, 100);
        })();
      });
    }

    /** 代表作滚动排（v0.5.6 第七轮需求 4：一排循环平滑滚动的视频卡片，
     *  卡片比普通网格卡大——360px 宽）。
     *  数据源 = 手动添加的全部视频（videosOf）；代表作卡 is-featured
     *  徽章 + hover 取消钮；track 内两个等宽 half 复制 → translateX(-50%)
     *  无缝循环（CSS vshell-marquee），hover 暂停，reduced-motion 停动画
     *  v0.5.6 第十轮需求 4/5（重写）：卡片**完全复用普通视频卡片的封面
     *  布局**（V.videoCard.create layout:'cover'），尺寸显著大于普通卡
     *  （480px，CSS .vshell-role-mcard2）；数据源 = featuredMeta 快照卡
     *  置顶 + videosOf 其余去重（聚合搜索设的代表作也能出现在滚动排） */
    function mcard(meta) {
      if (!meta || !meta.id) return null;
      var featured = isFeat(meta.id);
      // v0.5.6 第十二轮需求 8：代表作卡右上角**圆点**（savedMarks
      // is-featured-mark，opts.featured 驱动）；需求 13：**不显示**
      // 「★ 代表作」徽章与 x 取消控件（CSS 规则已删）
      // v0.5.6 第十四轮需求 3：滚动排卡要能看到收藏/待看/代表作按钮
      // （第十三轮 noActions 隐藏过头——黑名单/静音还在但 actions 没了）
      var card = V.videoCard.create(meta, {
        layout: 'cover', noRoleMeta: true, noTagIcon: true, featured: featured,
      });
      card.classList.add('vshell-role-mcard2');
      if (featured) card.classList.add('is-featured');
      // 代表作按钮（星标）与网格卡一致：挂 actions 内（收藏按钮右侧）
      var actionsEl = card.querySelector('.vsc-video-actions');
      if (actionsEl) actionsEl.appendChild(featureBtn(meta));
      return card;
    }
    function renderMarquee() {
      // v0.5.6 第十五轮需求 3：删除最后一个代表作时**先收起再清空**——
      // 若先 innerHTML='' 再移除 has-content，同一帧内行内容高度已归零，
      // grid-template-rows 1fr→0fr 的过渡没有可见高度差（内容瞬间消失，
      // 用户反馈：添加有动画、删除最后一个没有）。先移除 has-content
      // （1fr→0fr 过渡期间内容被 overflow:hidden 压缩 → 平滑收起），
      // 过渡结束后再清空内容。
      var videos = V.characters.videosOf(role.name);
      // v0.5.6 第十六轮需求 2：代表作排"不见了"根因——**判空在 fm 处理
      // 之前**：只有聚合卡设的代表作（没有手动添加视频）时 videosOf 为
      // 空 → 直接走收起分支，featuredMeta 快照根本没有机会展示。
      // fm 提前计算并合并进 videos，再判空。
      // v0.5.6 第二十轮需求 4：**多个代表作**——所有代表作快照（featuredMetas
      // 优先，缺失时从 videosOf 按 id 找）置顶，其余去重
      // v0.6.43：role 是 mount 快照——代表作数据实时重读（角色页内星标
      // 设/取消代表作后 notify→renderMarquee 需反映最新，快照读不到）
      var liveRole = mergedRole(role.name) || role;
      var fds = Array.isArray(liveRole.featured) ? liveRole.featured.slice()
        : (liveRole.featured ? [liveRole.featured] : []);
      var fms = (liveRole.featuredMetas && typeof liveRole.featuredMetas === 'object')
        ? liveRole.featuredMetas : {};
      var fmVideos = [];
      fds.forEach(function (fid) {
        if (!fid) return;
        var fv = (fms[fid] && fms[fid].id) ? fms[fid] : null;
        if (!fv) {
          for (var j = 0; j < videos.length; j++) {
            if (videos[j] && videos[j].id === fid) { fv = videos[j]; break; }
          }
        }
        // v0.6.240：快照残缺（老格式）/完全缺失（聚合页设的代表作）都要能出卡——
        // featResolve 同步补 源/标题/封面/时长 + 组信息，缺的排异步详情补全。
        var hm = featResolve(fid, fv);
        videos = videos.filter(function (v) { return !v || v.id !== fid; });
        fmVideos.push(hm);
        if (hm._needFeat) featQueue(hm);
        else if (!fv || !fv.sourceId || !fv.duration) featPersist(fid, hm);
      });
      // 代表作排只显示「设为代表作」的视频（fmVideos），不显示普通手动
      // 添加的视频——手动添加的视频只出现在下方内容区（mergedItems 的
      // manual 置顶段）。原代码 `fmVideos.concat(videos)` 把手动添加的
      // 全部视频也塞进代表作排，与「代表作」语义冲突。
      videos = fmVideos;
      // v0.6.252：角色页内搜索对**代表作排也生效**（用户搜索时整页只留匹配项，
      // 否则滚动排永远挂着几张不相关的卡；实测乱码查询下残留的 6 张卡 = 3 张
      // 代表作 × 两个 half）。无标题的快照保留——featResolve 还没补全元数据时
      // 不能凭标题判否，误吞代表作的代价更大。
      if (searchQ) {
        videos = videos.filter(function (v) { return !v || !v.title || searchHit(v); });
      }
      // v0.6.43：重建前指纹比对——输出只由 fds/fms/fmVideos 决定；删除
      // 关键词/排除词、手动列表变化等无关变更触发 onChange→renderMarquee
      // 时数据未变 → 跳过重建（防滚动动画重置闪动）
      var mqFp = (fds || []).join(',') + '|' + JSON.stringify(fms || {}) + '|'
        + (fmVideos || []).map(function (v) { return v && v.id; }).join(',')
        + '|q:' + searchQ;   // v0.6.252：查询变了也要重建（否则指纹相同会跳过）
      if (mqFp === mqFpLast) return;
      mqFpLast = mqFp;
      if (!videos.length) {
        // v0.5.6 第十七轮需求 2 根因（实测 mqRightAfter children=0）：
        // 取消代表作时 onclick 内 setFeatured → persist() → notify() →
        // offChars → renderMarquee（**此时 store 已改，role.featuredMeta
        // 已是 null**）→ 收起（remove has-content + 380ms 定时器）→ 返回
        // onclick 继续 → **第二次 renderMarquee**：has-content 已不在 →
        // 旧代码走 else 分支**立即 innerHTML=''** → 绕过 380ms 延迟 →
        // marquee"突然消失"、body 位置突变。修复：**has-content 不在时
        // 同样走延迟清空**（scheduleClean 防重入，多个收起调用共享一个
        // 定时器；定时器到点后若内容已重建（新 marquee）则不清）
        function scheduleClean() {
          if (featuredHost._clean) return;
          featuredHost._clean = true;
          setTimeout(function () {
            featuredHost._clean = false;
            // 到点时仅当仍未重新展示（has-content 不在）才清空——重建
            // 会重新 add has-content → 不清（新内容保留）；没重建 → 清掉
            // 已收起的旧内容。**不能加 !marquee 检查**：旧 marquee 在
            // DOM 时条件恒 false → 内容永远残留（实测 mqCardsAfter=1）
            if (!featuredHost.classList.contains('has-content')) {
              featuredHost.innerHTML = '';
              if (featuredHost._ro) { try { featuredHost._ro.disconnect(); } catch (e) { /* noop */ } featuredHost._ro = null; }
              if (featuredHost._fit) { try { window.removeEventListener('resize', featuredHost._fit); } catch (e) { /* noop */ } featuredHost._fit = null; }
            }
          }, 380);
        }
        featuredHost.classList.remove('has-content');
        if (!featuredHost.children.length) {
          // 首帧空态（从无内容）：无需过渡，直接清（幂等）
          featuredHost.innerHTML = '';
          if (featuredHost._ro) { try { featuredHost._ro.disconnect(); } catch (e) { /* noop */ } featuredHost._ro = null; }
          if (featuredHost._fit) { try { window.removeEventListener('resize', featuredHost._fit); } catch (e) { /* noop */ } featuredHost._fit = null; }
          return;
        }
        scheduleClean();
        return;
      }
      featuredHost.innerHTML = '';
      if (featuredHost._ro) { try { featuredHost._ro.disconnect(); } catch (e) { /* noop */ } featuredHost._ro = null; }
      if (featuredHost._fit) { try { window.removeEventListener('resize', featuredHost._fit); } catch (e) { /* noop */ } featuredHost._fit = null; }
      // v0.5.6 第十二轮需求 5：内容有无切换 → grid-rows 0fr/1fr 平滑过渡
      // （无代表作时收起，body 位置不再剧变）
      featuredHost.classList.add('has-content');
      var cards = videos.map(mcard).filter(Boolean);
      if (!cards.length) return;
      // v0.5.6 第十一轮（用户需求 6）：**不要重复显示**——一排放得下时只
      // 渲染一个 half（静态展示）；放不下才补第二个 half 无缝循环（两个
      // half 各自构建**独立的节点**——共享同一批 DOM 节点时第二个 half
      // 的 appendChild 会把节点从第一个 half 移动走（实测第一个 half
      // 变空；slice() 只拷贝引用，不拷贝节点））
      var half2 = null;
      var makeHalf = function () {
        return V.utils.el('div', { className: 'vshell-role-marquee-half' },
          videos.map(mcard).filter(Boolean));
      };
      var mq = V.utils.el('div', { className: 'vshell-role-marquee' },
        V.utils.el('div', { className: 'vshell-role-marquee-track' }, [makeHalf()]));
      featuredHost.appendChild(mq);
      // v0.5.6 第九轮：一排放得下 → 静态展示；放不下 → 才滚动
      // （is-scrolling 由 JS 按 track.scrollWidth > 容器宽 动态控制）
      var trackEl = mq.querySelector('.vshell-role-marquee-track');
      var fit = function () {
        var need = trackEl.scrollWidth > mq.clientWidth + 1;
        mq.classList.toggle('is-scrolling', need);
        // 需要滚动 → 追加第二个 half（宽度一致，translateX(-50%) 无缝）；
        // 放得下 → 移除第二个 half（只显示一份，用户需求 6）
        if (need && !half2) {
          half2 = makeHalf();
          trackEl.appendChild(half2);
        } else if (!need && half2) {
          half2.remove();
          half2 = null;
        }
      };
      fit();
      if (window.ResizeObserver) {
        var ro = new ResizeObserver(fit);
        ro.observe(mq);
        ro.observe(trackEl);
        featuredHost._ro = ro;   // 重建时 disconnect（挂 host，防泄漏）
      } else {
        featuredHost._fit = fit;
        window.addEventListener('resize', fit);
      }
    }

    /** 是否代表作（v0.5.6 第二十轮需求 4：多值数组判断；兼容旧单值）
     *  v0.6.243：**类型归一**——featured 里存的是字符串（setFeatured 写入），
     *  而卡片 item.id 可能是数字（源接口 JSON）→ 直接用 indexOf 会漏判，
     *  表现为「星标显示为未选中 / 点击变成重新添加」。 */
    function isFeat(id) {
      var f = role.featured;
      var s = (id == null) ? '' : String(id);
      if (Array.isArray(f)) {
        for (var i = 0; i < f.length; i++) { if (f[i] != null && String(f[i]) === s) return true; }
        return false;
      }
      return f != null && f !== '' && String(f) === s;
    }

    /** v0.6.243：本卡「可能被记为代表作」的全部 id 形态。
     *  背景（用户报「点击代表作卡片的代表作按钮无法取消代表作」）：聚合卡
     *  的 item.id 可能是组 id（grp:…），而代表作列表里存的可能是**成员 id**
     *  （点收藏那时的卡片形态），两者对不上时：
     *    ① 星标渲染成未选中（isFeat 漏判）→ 用户以为「不是代表作」；
     *    ② 点击走「添加」分支 → 又写进一个别名 → 组里同一视频出现两张
     *       代表作卡，取消一张另一张还在 ⇒ 用户看到「取消不掉」。
     *  故：判定与取消都按「本卡 id + 所属组 id + 组成员裸 id」整集处理。 */
    function featIdsOf(item) {
      var out = [];
      function push(x) {
        if (x == null || x === '') return;
        var s = String(x);
        if (out.indexOf(s) < 0) out.push(s);
      }
      if (!item) return out;
      push(item.id);
      push(String(item.id || '').replace(/^local:/, ''));
      var g = null;
      try {
        if (V.aggregations && V.aggregations.groupOf) g = V.aggregations.groupOf(item.sourceId, item.id);
      } catch (e) { g = null; }
      if (!g && /^grp:/.test(String(item.id || ''))) {
        try { if (V.aggregations && V.aggregations.getGroup) g = V.aggregations.getGroup(item.id); } catch (e) { g = null; }
      }
      if (g) {
        push(g.id);
        (g.members || []).forEach(function (m) { if (m) push(m.id); });
      }
      return out;
    }
    /** 本卡是否已是代表作（任一等价 id 命中即算） */
    function featOn(item) {
      var ids = featIdsOf(item);
      for (var i = 0; i < ids.length; i++) { if (isFeat(ids[i])) return true; }
      return false;
    }

    /* ============================================================
     * v0.6.240 代表作元数据自愈
     * 用户反馈「代表作卡片依旧各种问题：黑屏，右上角圆点显示不对，右下角
     * 时长不对」——根因是 v0.5.6 时代的快照只存 {id,title,cover,url,local}：
     *   ① 无 sourceId → video-card 的「有解密器的源才解密」分支进不去
     *      （17c/91n 的 enc_img 是 XOR 密文）→ poster 是密文 → 黑屏；
     *      同时 groupOf(sourceId,id) 无从调用 → 缺聚合组角标（墙上同视频
     *      是组卡、有品红圆点）→「右上角圆点显示不对」；
     *      收藏/待看是 saved.isFav(id, sourceId) 按（源,id）查 → 源缺失
     *      时查错键 → 圆点状态错；
     *   ② 无 duration → 右下角时长徽章恒 00:00（墙上同视频 1:11:06）。
     * 另：featured 里有 id 但没有快照（聚合页设的代表作）→ 整张卡不渲染。
     * 自愈三层：featResolve（同步：url 解析源 + videoTable 补 title/pic/
     * duration + 组对象兜底）→ 缺数据排入 featQueue（异步详情补全，成功后
     * 写回 featuredMetas 快照并持久化 → characters.onChange → 本函数重建）。
     * ============================================================ */
    var FEAT_WAVE = 4, FEAT_GAP = 400, FEAT_MAX = 40, FEAT_TIMEOUT = 9000, FEAT_RETRY = 2;
    var featPending = [], featTried = {}, featWrote = {}, featBusy = false, featCount = 0;

    /** 同步自愈：把「快照可能残缺」还原成一个可直接渲染的 card item */
    function featResolve(fid, raw) {
      var m = {
        id: fid,
        title: (raw && raw.title) || '',
        cover: (raw && (raw.cover || raw.pic)) || '',
        pic: (raw && (raw.pic || raw.cover)) || '',
        url: (raw && raw.url) || '',
        pubdate: (raw && raw.pubdate) || 0,
        duration: (raw && raw.duration) || 0,
        stat: (raw && raw.stat) || null,
        owner: (raw && raw.owner) || null,
        tname: (raw && raw.tname) || '',
        local: !!(raw && raw.local) || /^local:/.test(String(fid || '')),
        sourceId: (raw && raw.sourceId) || '',
      };
      var isGrp = false;
      try { isGrp = !!(V.aggregations && V.aggregations.isGroupId && V.aggregations.isGroupId(fid)); } catch (e) { isGrp = false; }
      // ① 源：快照字段 → 快照 url（'#/video/<源>:<id>'）
      if (!m.sourceId && m.url) {
        var mm = /#\/video\/([^:\/]+):/.exec(String(m.url));
        if (mm) { try { m.sourceId = decodeURIComponent(mm[1]); } catch (e) { m.sourceId = mm[1]; } }
      }
      // ② 组 id：元数据取组本身（封面/标题/归属源），时长取首个成员
      if (isGrp) {
        var go = null;
        try { go = V.aggregations.getGroup(fid); } catch (e) { go = null; }
        if (go) {
          if (!m.title) m.title = go.title || '';
          if (!m.pic) { m.pic = go.cover || ''; m.cover = m.pic; }
          if (!m.sourceId) m.sourceId = go.coverSrc || '';
          var mem = (go.members || [])[0];
          if (!m.duration && mem && mem.src && V.videoTable) {
            var mr = V.videoTable.get(mem.src, mem.id);
            if (mr && mr.duration) m.duration = mr.duration;
          }
        }
      }
      // ③ 本地条目：cover/duration 取本地库（video-card 也会补 cover，这里补时长）
      if (m.local && V.localVideos && V.localVideos.find) {
        var lv = null;
        try { lv = V.localVideos.find(fid); } catch (e) { lv = null; }
        if (lv) {
          if (!m.pic && lv.cover) { m.pic = lv.cover; m.cover = lv.cover; }
          if (!m.duration && lv.duration) m.duration = lv.duration;
          if (!m.sourceId) m.sourceId = lv.sourceId || 'local';
        }
      }
      // ④ videoTable 补全（本源优先，再扫激活源）
      if (!isGrp) {
        var cands = [];
        if (m.sourceId) cands.push(m.sourceId);
        try {
          (V.multisource.activeSources() || []).forEach(function (s) {
            if (cands.indexOf(s) < 0) cands.push(s);
          });
        } catch (e) { /* noop */ }
        for (var i = 0; i < cands.length; i++) {
          var sid = cands[i];
          if (!sid || sid === 'grp') continue;
          var r = null;
          try { r = V.videoTable.get(sid, fid); } catch (e) { r = null; }
          if (!r) continue;
          if (!m.title && r.title) m.title = r.title;
          if (!m.pic && (r.cover || r.pic)) { m.pic = r.cover || r.pic; m.cover = m.pic; }
          if (!m.duration && r.duration) m.duration = r.duration;
          if (!m.sourceId) m.sourceId = sid;
          if (m.title && m.pic && m.duration) break;
        }
      }
      // 还需要什么（缺源/标题/封面/时长）→ 交给异步详情补全
      m._needFeat = (!m.sourceId || !m.title || !m.pic || !m.duration);
      return m;
    }

    function withFeatTimeout(p, ms) {
      return new Promise(function (res) {
        var t = setTimeout(function () { res(null); }, ms);
        Promise.resolve(p).then(function (v) { clearTimeout(t); res(v); },
          function () { clearTimeout(t); res(null); });
      });
    }
    /** 异步补全成功 → 写回 featuredMetas 快照（持久化；onChange → renderMarquee 重建即自愈）
     *  ★必须用 updateFeaturedMeta（不动 featured 列表）——setFeatured 是 toggle，
     *  已在列表的 id 会被**移除**（等于删掉用户设的代表作）。 */
    function featApply(fid, srcId, d, base) {
      var live = mergedRole(role.name) || role;
      var old = (live.featuredMetas || {})[fid] || {};
      base = base || {};
      // ★详情响应常常**没有时长**（17c/91n 的 data.video 无 time 字段，时长只在列表项里）
      // → 合并时以 videoTable/快照的已知值为准，禁止用 0 覆盖（否则时长又变 00:00）。
      var pic = d.pic || base.pic || old.pic || old.cover || '';
      var snap = {
        id: fid, bvid: old.bvid || fid,
        title: d.title || base.title || old.title || '',
        cover: pic, pic: pic,
        sourceId: srcId || base.sourceId || old.sourceId || '',
        duration: d.duration || base.duration || old.duration || 0,
        stat: old.stat || null, owner: old.owner || null,
        tname: d.tname || base.tname || old.tname || '',
        pubdate: old.pubdate || d.pubdate || 0,
        local: !!old.local || /^local:/.test(String(fid || '')),
        url: (old.url && /#\/video\/[^:\/]+:/.test(String(old.url))) ? old.url
          : ('#/video/' + ((srcId || base.sourceId) && (srcId || base.sourceId) !== 'local'
            ? (srcId || base.sourceId) + ':' : '') + encodeURIComponent(fid)),
      };
      var up = V.characters.updateFeaturedMeta;
      if (typeof up === 'function') {
        try { up.call(V.characters, role.name, fid, snap); return; } catch (e) { /* noop */ }
      }
    }
    /** 标题同源判定（去空白/标点后前 12 字互含）——跨源 id 会撞号
     *  （kkav 51619 ≠ 91n 51619），已有标题时对不上就不采信该源的详情 */
    function featTitleMatch(a, b) {
      function norm(s) {
        return String(s || '').toLowerCase()
          .replace(/[\s,，。、·\-_\[\]【】()（）:：!！?？.|/\\'"]+/g, '');
      }
      var x = norm(a), y = norm(b);
      if (!x || !y) return true;                 // 无标题可比 → 不拦
      var n = Math.min(12, x.length, y.length);
      return x.slice(0, n) === y.slice(0, n)
        || x.indexOf(y.slice(0, n)) >= 0 || y.indexOf(x.slice(0, n)) >= 0;
    }
    function featFetch(job) {
      var cands = [];
      if (job.srcId) cands.push(job.srcId);
      try {
        (V.multisource.activeSources() || []).forEach(function (s) {
          if (cands.indexOf(s) < 0) cands.push(s);
        });
      } catch (e) { /* noop */ }
      cands = cands.filter(function (s) {
        return s && s !== 'grp' && s !== 'local' && s !== 'local-private' && !/^local:/.test(s);
      });
      var i = 0;
      function next() {
        if (i >= cands.length || !(V.siteAdapters && V.siteAdapters.adapterFor)) return Promise.resolve(false);
        var sid = cands[i++];
        var ad = null;
        try { ad = V.siteAdapters.adapterFor(sid); } catch (e) { ad = null; }
        if (!ad || typeof ad.getVideoDetail !== 'function') return next();
        return withFeatTimeout(ad.getVideoDetail(job.id), FEAT_TIMEOUT).then(function (d) {
          if (d && d.title) {
            if (job.title && !featTitleMatch(job.title, d.title)) return next();   // 撞号 → 换源
            featApply(job.id, sid, d, job.base);
            return true;
          }
          return next();
        }, function () { return next(); });
      }
      featTried[job.id] = (featTried[job.id] || 0) + 1;
      featCount++;
      return next();
    }
    function scheduleFeatHeal() {
      if (featBusy || !featPending.length || state.done) return;
      featBusy = true;
      setTimeout(function () {
        if (state.done || !featPending.length) { featBusy = false; return; }
        var wave = featPending.splice(0, FEAT_WAVE);
        Promise.all(wave.map(function (job) { return featFetch(job); })).then(function () {
          featBusy = false;
          if (featPending.length) scheduleFeatHeal();
        }, function () { featBusy = false; });
      }, FEAT_GAP);
    }
    /** 缺数据 → 排入异步补全（每 id 最多 FEAT_RETRY 次、每会话 FEAT_MAX 条） */
    function featQueue(m) {
      if (!m || !m.id) return;
      try { if (V.aggregations && V.aggregations.isGroupId && V.aggregations.isGroupId(m.id)) return; } catch (e) { /* noop */ }
      if ((featTried[m.id] || 0) >= FEAT_RETRY || featCount >= FEAT_MAX) return;
      for (var i = 0; i < featPending.length; i++) if (featPending[i].id === m.id) return;
      featPending.push({ id: m.id, srcId: m.sourceId || '', title: m.title || '', base: m });
      scheduleFeatHeal();
    }
    /** 同步已自愈、快照仍是旧形态 → 落盘一次（下次直接正确渲染，不再走自愈） */
    function featPersist(fid, m) {
      if (featWrote[fid]) return;
      featWrote[fid] = true;
      setTimeout(function () {
        if (state.done) return;
        try { featApply(fid, m.sourceId, { title: m.title, pic: m.pic, duration: m.duration, tname: m.tname }, m); }
        catch (e) { /* noop */ }
      }, 0);
    }

    /** 设为代表作按钮（v0.5.6 第十轮需求 3：风格与收藏/待看统一
     *  ——vsc-video-btn secondary，位置在收藏按钮旁边；
     *  需求 4：手动卡+聚合卡**所有**卡都挂） */
    function featureBtn(item) {
      var on = featOn(item);
      var btn = V.utils.el('button', {
        className: 'vsc-video-btn secondary vsc-video-btn-feature' + (on ? ' is-active' : ''),
        type: 'button',
        title: on ? '取消代表作' : '设为代表作',
        'aria-label': on ? '取消代表作' : '设为代表作',
        onclick: function (e) {
          e.preventDefault();
          e.stopPropagation();
          // v0.6.243：**点击时实时判定**（闭包里的 on 是建卡那一刻的旧值）——
          // 代表作在别处被取消/添加过、或卡片来自组 id 形态时，陈旧星标会走
          // 反分支：用户点「取消」却触发添加 ⇒ 表现成「取消不掉代表作」。
          var live = featOn(item);
          if (!live) {
            // 视频快照（聚合卡也有 pic 字段）：marquee 封面布局直接可用
            // v0.5.6 第十八轮需求 1：snap 必须带 local——本地视频设代表作
            // 后 fm 快照卡（marquee）没有 local 字段 → 缺本地圆点 → 与
            // 底部视频墙同一视频卡（有 .is-local 点）数量不一致
            // v0.6.240：**快照必须存全 card 需要的字段**——老快照只有
            // {id,title,cover,url,local}，于是滚动排卡：①无 sourceId → 卡片
            // 不解密封面（17c/91n 的 enc_img 密文当 poster → 黑屏）、也不会
            // 反查聚合组（缺左上/右上组角标）；②收藏/待看按 (源,id) 查，
            // 源缺失时查错键 → 圆点状态错；③无 duration → 右下角时长恒 00:00。
            var snap = {
              id: item.id, bvid: item.bvid || item.id,
              title: item.title || '', cover: item.cover || item.pic || '',
              pic: item.pic || item.cover || '',
              sourceId: item.sourceId || '',
              duration: item.duration || 0,
              stat: item.stat || null,
              owner: item.owner || null,
              tname: item.tname || '',
              url: '#/video/' + (item.sourceId && item.sourceId !== 'local'
                ? item.sourceId + ':' : '') + encodeURIComponent(item.id),
              pubdate: item.pubdate || 0,
              local: !!item.local || /^local:/.test(String(item.id || '')),
            };
            V.characters.setFeatured(role.name, item.id, snap);
          } else {
            // v0.5.6 第二十轮需求 4：多代表作——toggle 移除（不再清空全部）
            // v0.6.243：按**整集等价 id** 逐个摘除——代表作列表里可能记的是
            // 组 id 或另一个成员 id（聚合前/后点过星标），只摘 item.id 会
            // 留下别名条目 ⇒ 同一视频在滚动排里「取消一张还剩一张」。
            var liveRole = mergedRole(role.name) || role;
            var cur = Array.isArray(liveRole.featured) ? liveRole.featured
              : (liveRole.featured != null && liveRole.featured !== '' ? [liveRole.featured] : []);
            featIdsOf(item).forEach(function (fid) {
              for (var i = 0; i < cur.length; i++) {
                if (cur[i] != null && String(cur[i]) === String(fid)) {
                  V.characters.setFeatured(role.name, fid);
                  break;
                }
              }
            });
          }
          // role 是 chars 成员引用——featureds/featuredMetas 已被 setFeatured
          // 同步，无需手动赋值
          renderMarquee();
          renderMerged();
          // v0.6.243：就地刷新本按钮（页面重建被指纹守卫跳过时不留旧态）
          var now = featOn(item);
          try {
            btn.classList.toggle('is-active', now);
            btn.title = now ? '取消代表作' : '设为代表作';
            btn.setAttribute('aria-label', btn.title);
            var ic = btn.querySelector('.codicon');
            if (ic) {
              ic.classList.toggle('codicon-star-full', now);
              ic.classList.toggle('codicon-star-empty', !now);
            }
          } catch (e2) { /* noop */ }
          V.toast.ok(now ? '已设为代表作' : '已取消代表作');
        },
      }, V.utils.el('span', { className: 'codicon ' + (on ? 'codicon-star-full' : 'codicon-star-empty') }));
      return btn;
    }

    /** v0.6.65：角色页卡左下角「从角色排除」按钮（悬停显示，黑名单钮旁）：
     *  点击 → ①从视频角色列表剔除当前角色（videoChars/manuals/charVideos）
     *  ②写角色级排除表（该角色不再自动赋予此视频、段2 搜索剔除）
     *  ③卡片立即移除。**不算手动管理**（不进 manManaged 表）。 */
    function excludeBtn(it) {
      var b = V.utils.el('button', {
        className: 'vsc-video-blacklist vshell-role-exclude-btn',
        type: 'button',
        title: '从角色「' + role.name + '」排除该视频',
        'aria-label': '从角色「' + role.name + '」排除',
        onclick: function (e) {
          // 按钮嵌在 media <a href="#/video/..."> 内——stopPropagation 只停
          // 冒泡、不阻止 <a> 的**默认导航**（点击后会进详情页，用户实测）。
          // 必须 preventDefault（video-card 其他按钮同款）。
          if (e && e.preventDefault) e.preventDefault();
          if (e && e.stopPropagation) e.stopPropagation();
          var srcId = it && it.sourceId && it.sourceId !== 'local' ? it.sourceId : null;
          if (!srcId) {
            if (V.toast) V.toast.info('本地视频无法排除角色');
            return;
          }
          // 顺序关键：**先写排除表，再剔除角色**——removeRoleFromVideo 内部
          // notify → characters.onChange → 页面重建 → charForOn 自动赋予；
          // 若排除表尚未写入，charForOn 按标题命中会把该角色自动加回
          // （实测 chars 恢复）。排除表先行 → 重建时 charForOn 过滤掉该角色。
          try { V.characters.setRoleExcluded(role.name, srcId, it.id, true); } catch (err) { /* noop */ }
          try { V.characters.removeRoleFromVideo(it.id, srcId, role.name); } catch (err) { /* noop */ }
          if (V.toast) V.toast.ok('已从「' + role.name + '」排除该视频');
          var card = b.closest ? b.closest('.vsc-video-card') : null;
          // v0.6.239 用户需求：被排除的卡淡出、其余视频**顺位滑动**补位
          // （原实现 card.remove() 是瞬移，视觉上"跳"）。动画在墙宿主内做
          // FLIP，卡片按 data-id 就地搬移，不重建页面、不丢滚动位置。
          if (card) {
            if (V.wall && V.wall.removeAnimated) {
              try { V.wall.removeAnimated(card); } catch (err) { if (card.remove) card.remove(); }
            } else if (card.remove) {
              card.remove();
            }
          }
          requestAnimationFrame(refreshStats);   // v0.6.222：移除卡后同步卡片总数
        },
      }, V.utils.el('span', { className: 'codicon codicon-close' }));
      return b;
    }

    /** 自动无限加载哨兵（v0.5.6 第六轮，用户需求 3）：
     *  - hasMore：挂 IO 哨兵 → 进入视口触发 fetchAgg
     *  - 加载中：spinner 提示
     *  - 失败：可点击重试
     *  - 无更多：结束提示 */
    var sentinelIO = null;
    function setupSentinel() {
      if (sentinelIO) { sentinelIO.disconnect(); sentinelIO = null; }
      var old = body.querySelector('.vshell-role-sentinel, .vshell-role-end, .vshell-role-aggloading');
      if (old) old.remove();
      if (state.done) return;
      if (agg.loading) {
        body.appendChild(V.utils.el('div', { className: 'vshell-role-aggloading' }, [
          V.utils.el('span', { className: 'vshell-spinner' }),
          V.utils.el('span', { className: 'vshell-role-aggloading-text' }, '正在聚合搜索…'),
        ]));
        return;
      }
      if (agg.failed) {
        body.appendChild(V.utils.el('button', {
          className: 'vshell-btn vshell-btn-secondary vshell-role-more',
          type: 'button',
          onclick: function () { agg.failed = false; fetchAgg(); },
        }, '加载失败，点击重试'));
        return;
      }
      if (!agg.hasMore) {
        body.appendChild(V.utils.el('div', { className: 'vshell-role-end' }, '没有更多了'));
        return;
      }
      var sentinel = V.utils.el('div', { className: 'vshell-role-sentinel' });
      body.appendChild(sentinel);
      sentinelIO = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting && !agg.loading && !state.done) fetchAgg();
        });
      }, { rootMargin: '300px 0px' });
      sentinelIO.observe(sentinel);
    }

    /* ===== v0.6.251 用户需求：「我希望增加一个角色页内搜索功能」 =====
     * 语义：在**本角色页已有的条目**里按标题过滤（空格分词 = 全部命中 AND，
     * 大小写不敏感、剥不可见字符——与 kwHit 同一套归一化，复用 V.utils.stripInvis）。
     * ★这是**视图过滤**，绝不进 passAgg（passAgg 会把条目从 agg.items 里真删掉）。
     * 结果太少时自动继续聚合拉取（最多 SEARCH_PULL_MAX 轮），避免"只搜到已加载的部分"。
     * ★searchQ / searchEls / searchTimer 的**声明已上移到 mount 顶部**（v0.6.252：
     * 写在这里会被 var 初始化器清掉 banner 阶段赋的值，见顶部注释）。 */
    var SEARCH_PULL_MAX = 6;     // 自动补拉的轮数上限（每轮 = 一次 fetchAgg）
    var SEARCH_MIN = 20;         // 匹配数到达这个值就不再补拉
    function searchTerms() {
      if (!searchQ) return [];
      return searchQ.split(/\s+/).filter(Boolean);
    }
    function searchHit(it) {
      var ts = searchTerms();
      if (!ts.length) return true;
      var raw = (it && it.title) || '';
      var t = (V.utils && V.utils.stripInvis) ? V.utils.stripInvis(String(raw).toLowerCase()) : String(raw).toLowerCase();
      for (var i = 0; i < ts.length; i++) if (t.indexOf(ts[i]) < 0) return false;
      return true;
    }
    /** 当前 agg.items + 本地/手动段里命中查询的条数 */
    function searchHits() {
      var n = 0;
      (agg.items || []).forEach(function (it) { if (searchHit(it)) n++; });
      (agg.localItems || []).forEach(function (it) { if (searchHit(it)) n++; });
      (agg.manualItems || []).forEach(function (it) { if (searchHit(it)) n++; });
      return n;
    }
    function updateSearchCount(hits) {
      if (!searchEls || !searchEls.count) return;
      if (!searchQ) { searchEls.count.textContent = ''; searchEls.count.classList.remove('is-shown'); return; }
      var h = typeof hits === 'number' ? hits : searchHits();
      searchEls.count.textContent = h ? ('找到 ' + h + ' 个') : '没有匹配';
      searchEls.count.classList.add('is-shown');
    }
    /** 应用查询：重建墙 + 结果太少时自动补拉（有更多数据才会拉） */
    function applySearch() {
      if (state.done) return;
      renderedIds = {};
      renderByMode();
      renderMarquee();   // v0.6.252：代表作排同样按查询过滤（指纹含 searchQ）
      updateSearchCount();
      var rounds = 0;
      var step = function () {
        if (state.done || !searchQ) return;
        var hits = searchHits();
        if (hits >= SEARCH_MIN || !agg.hasMore || agg.loading || rounds >= SEARCH_PULL_MAX) {
          updateSearchCount(hits);
          return;
        }
        rounds++;
        Promise.resolve()
          .then(function () { return fetchAgg(); })
          .then(step, step);
      };
      step();
    }
    /** 查询写入（输入/回车/防抖都走这里）：归一化 = 去首尾空白 + 小写 + 剥不可见字符 */
    function setQuery(raw) {
      var v = String(raw == null ? '' : raw).trim().toLowerCase();
      if (V.utils && V.utils.stripInvis) v = V.utils.stripInvis(v);
      if (v === searchQ) return;
      searchQ = v;
      applySearch();
    }
    function clearSearch() {
      if (!searchQ && (!searchEls || !searchEls.input.value)) return;
      searchQ = '';
      if (searchEls) {
        searchEls.input.value = '';
        searchEls.count.textContent = '';
        searchEls.count.classList.remove('is-shown');
      }
      renderedIds = {};
      renderByMode();
      renderMarquee();   // v0.6.252：清空查询 → 代表作排恢复
    }

    /** 合并列表（v0.5.6 第十五轮需求 6：本地视频置顶 + 手动添加置顶 +
     *  聚合结果；按 id 去重）——wall/feed 两模式共用。
     *  顺序：本地（聚合里命中的）→ 手动添加 → 聚合网站结果
     *  v0.6.64 段1/段2：手动添加段 = collectManaged 收集的**手动管理表内**
     *  当前角色视频（段1）；聚合结果 = 搜索结果剔除表内视频后（段2）。
     *  去重键统一 dedupKeyOf（源:id 复合，防跨源同 id 误去重）。 */
    function mergedItems() {
      var manual = agg.manualItems || [];
      var seen = {};
      manual.forEach(function (m) {
        var k = dedupKeyOf(m);
        if (k) seen[k] = true;
      });
      // v0.6.0：本地视频已由 collectLocal 单独收集（命中关键词），置顶；
      // 聚合卡（agg.items）不再含 local 项（source-feed 只拉网络结果）
      var local = agg.localItems.filter(function (lv) {
        return lv && lv.id && !seen[dedupKeyOf(lv)];
      });
      local.forEach(function (lv) { seen[dedupKeyOf(lv)] = true; });
      var rest = [];
      agg.items.forEach(function (it) {
        var k = dedupKeyOf(it);
        if (!(it && it.id && seen[k])) {
          // v0.6.67：排除后重建——agg.items 里**已取出**的卡不再过 feed
          // filter（filter 只作用于 feed 拉取/缓存加载），排除过的视频
          // 会随 renderMerged 重建再次出现（card.remove 后又被加回）。
          // 渲染层兜底再筛一遍角色级排除表。
          if (V.characters && V.characters.isRoleExcluded && it.sourceId
              && it.sourceId !== 'local') {
            try {
              if (V.characters.isRoleExcluded(role.name, it.sourceId, it.id)) return;
            } catch (e) { /* noop */ }
          }
          rest.push(it);
        }
      });
      return searchQ ? local.concat(manual).concat(rest).filter(searchHit) : local.concat(manual).concat(rest);
    }

    /* ---- 视图模式（v0.5.6 第九轮，用户需求 2：角色页响应导航栏
     *  抖音刷/视频墙按钮）：feed = 纵向滑动流（V.feed 共享组件），
     *  wall = 合并网格（标准/封面布局随 V.wall.layout 切换） ---- */
    var feedInst = null;
    function renderFeed() {
      body.innerHTML = '';
      var items = mergedItems();
      if (!items.length && !agg.hasMore) {
        body.appendChild(V.wall.empty('没有找到与「' + role.name + '」相关的视频', 'codicon-search'));
        return;
      }
      feedInst = V.feed.mount(body, {
        items: items,
        getMore: fetchAgg,     // 滑到底 → 聚合翻页（fetchAgg 尾部增量 updateItems）
      });
      // v0.6.221：feed 的 slide 是异步挂载的 → 首帧 + 稍后再各刷一次卡片总数
      requestAnimationFrame(refreshStats);
      setTimeout(refreshStats, 600);
    }

    /** 增量追加聚合新卡（v0.5.6 第八轮需求 2：复用主页视频墙的平滑加载——
     *  不重建网格，只在 wall 尾部 append 新增 id 的卡（新卡带入场动画，
     *  旧卡 DOM 不动 → 滚动位置保持、页面不跳动）；
     *  v0.5.6 第九轮：feed 模式走 feedInst.updateItems（同样增量），
     *  尚未挂载（首帧空态）时先 renderFeed 重建 */
    function appendAggItems(items) {
      requestAnimationFrame(refreshStats);   // v0.6.221：增量追加后刷新卡片总数
      if (V.viewMode && V.viewMode.get() === 'feed') {
        if (!feedInst || !feedInst.updateItems) renderFeed();
        if (feedInst && feedInst.updateItems) feedInst.updateItems(items || []);
        publishWallCtx();
        return;
      }
      var host = body.querySelector('.vshell-role-gridhost');
      var wrap = host ? host.querySelector('.vshell-wall') : null;
      if (!wrap || !items || !items.length) {
        renderMerged();
        return;
      }
      // v0.6.0：聚合卡按 source-feed 取卡顺序（数据源返回顺序 + abcabc 轮转）
      // 追加，不再做播放量降序/本地置顶排序（本地视频已在 collectLocal 置顶）
      // v0.6.72 / v0.6.235：增量追加同样折叠组内成员——逐条走 claimGroup(wrap,…)，
      // 与全量 grid 共用「按墙元素记账」的去重状态（同组只显示第一张）
      var fresh = items.slice();
      var added = 0;
      fresh.forEach(function (it) {
        if (!it || !it.id || renderedIds[it.id]) return;
        if (!searchHit(it)) return;   // v0.6.251：搜索中的增量追加同样过查询
        if (V.wall && V.wall.claimGroup && !V.wall.claimGroup(wrap, it)) return;
        renderedIds[it.id] = true;
        // v0.5.6 第十二轮需求 8：代表作圆点
        // v0.6.32：增量追加卡同样排除当前角色头像
        var card = V.videoCard.create(it, {
          noRoleMeta: true, excludeRole: role.name, layout: V.wall.layout(),
          featured: featOn(it),
        });
        card.style.setProperty('--i', String(added % 12));
        // 第十轮需求 4：增量追加的聚合卡同样挂代表作按钮（actions 内）
        var actionsEl = card.querySelector('.vsc-video-actions');
        if (actionsEl) {
          actionsEl.appendChild(featureBtn(it));
          actionsEl.appendChild(excludeBtn(it));   // v0.6.65：从角色排除
        }
        wrap.appendChild(card);
        added++;
      });
      publishWallCtx();   // v0.6.179：聚合翻页增量追加后同步来源墙上下文
      setupSentinel();
    }

    /** 合并网格（手动添加置顶 + 聚合结果，去重）
     *  v0.5.6 第七轮需求 3：只新增卡片播放入场动画——renderedIds 记录
     *  已渲染 id，重建时旧卡加 .no-anim（animation:none），新卡保留
     *  vshell-rise；需求 5：角色主页卡片不显示角色名/icon（noRoleMeta）
     *  v0.5.6 第九轮：卡片布局随 V.wall.layout（标准/封面）切换 */
    /** v0.6.179 用户需求：把「当前角色视频墙的条目列表」登记给抖音刷页——
     *  从角色墙点卡进详情、再切抖音刷时，刷里应该是这张墙的内容、并停在原视频
     *  （见 core/wallctx.js 的说明）。list 省略时按当前数据重算（增量追加后用）。 */
    function publishWallCtx(list) {
      if (!V.wallCtx) return;
      var items = list || mergedItems();
      // v0.6.235：来源墙列表同样按组去重（与视频墙同一口径——否则从角色墙切到
      // 抖音刷时，同一组的两张卡会一起进刷）
      if (V.aggregations && V.aggregations.dedupWallItems) {
        items = V.aggregations.dedupWallItems(items.slice(), {});
      }
      V.wallCtx.set({ items: items, title: '角色：' + role.name, route: location.hash });
    }

    var renderedIds = {};
    function renderMerged() {
      body.innerHTML = '';
      requestAnimationFrame(refreshStats);   // v0.6.221：重建后刷新卡片总数（含各 return 分支）
      var merged = mergedItems();
      publishWallCtx(merged);   // v0.6.179：这份列表就是「来源墙」（抖音刷页回查用）
      var host = V.utils.el('div', { className: 'vshell-role-gridhost' });
      body.appendChild(host);
      if (!merged.length) {
        // 空态：加载中 spinner；无更多 = 空态文案；有更多 = 哨兵继续（无空态文案）
        if (agg.loading) {
          host.appendChild(V.utils.el('div', { className: 'vshell-role-aggloading' }, [
            V.utils.el('span', { className: 'vshell-spinner' }),
            V.utils.el('span', { className: 'vshell-role-aggloading-text' }, '正在聚合搜索…'),
          ]));
          return;
        }
        if (!agg.hasMore) {
          host.appendChild(V.wall.empty(searchQ
            ? ('没有找到包含「' + searchQ + '」的视频')
            : ('没有找到与「' + role.name + '」相关的视频'), 'codicon-search'));
          if (searchQ) updateSearchCount(0);
          return;
        }
        setupSentinel();
        return;
      }
      var l = V.wall.layout();
      var wrap = V.utils.el('div', { className: 'vshell-wall' + (l === 'cover' ? ' is-cover' : '') });
      // v0.6.235：宿主＝这条新墙元素 → 去重状态随墙重建；同组只显示第一张
      if (V.wall && V.wall.dedupItems) merged = V.wall.dedupItems(merged, wrap);
    // v0.6.187 用户需求：墙一出现就让顶栏的「卡片布局」按钮出现
    //（没有墙的页面——详情/抖音刷/我的/设置——隐藏它）
    if (V.navbar && V.navbar.syncLayoutBtn) { try { V.navbar.syncLayoutBtn(); } catch (e) { /* noop */ } }

      merged.forEach(function (it, i) {
        // v0.5.6 第十二轮需求 8：代表作卡右上角圆点（savedMarks is-featured-mark）
        // v0.6.32：视频墙左上角排除**当前角色**头像（多角色视频显示其他角色）
        var card = V.videoCard.create(it, {
          noRoleMeta: true, excludeRole: role.name, layout: l, featured: isFeat(it.id),
        });
        card.style.setProperty('--i', String(i % 12));
        if (renderedIds[it.id]) card.classList.add('no-anim');
        else renderedIds[it.id] = true;
        // v0.5.6 第十轮需求 4：**所有**卡（手动+聚合）都可设代表作——
        // 按钮挂悬停操作层 actions 内（收藏按钮旁边，需求 3）
        var actionsEl = card.querySelector('.vsc-video-actions');
        if (actionsEl) {
          actionsEl.appendChild(featureBtn(it));
          actionsEl.appendChild(excludeBtn(it));   // v0.6.65：从角色排除
        }
        wrap.appendChild(card);
      });
      host.appendChild(wrap);
      // v0.5.6 第六轮：自动无限加载（用户需求 3）——底部哨兵 IO 触发
      // fetchAgg；无更多/加载中/失败各显不同哨兵态
      setupSentinel();
    }
    function renderByMode() {
      if (state.done) return;
      if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
      if (V.viewMode && V.viewMode.get() === 'feed') renderFeed();
      else renderMerged();
    }

    /** 聚合搜索：所有关键词同页码并行 → 合并去重（id）→ 播放量降序
     *  返回 { items, hasMore }；单关键词失败忽略（不拖垮整体）
     *  v0.5.6 第五轮：结果再按关键词**精确过滤**（用户需求 3）——bilibili
     *  搜索是模糊匹配（标题/简介/标签），角色主页要求精确：标题必须包含
     *  角色的任一关键词，否则剔除（手动添加的视频不走聚合，不受影响） */
    /** 关键词命中（v0.6.31 独立词语义）：标题含关键词且**至少一次出现**
     *  不被该关键词的独立词排除覆盖；无独立词排除时退化为包含判断。 */
    function kwHit(title, kws) {
      if (!title) return false;
      var low = V.utils.stripInvis(String(title).toLowerCase());   // v0.6.233 剥不可见字符
      var kweMap = (role && role.kwExclusions) || {};
      return kws.some(function (k) {
        if (!k) return false;
        var lk = String(k).toLowerCase();
        var kwe = kweMap[k] || null;
        return V.characters && V.characters.kwHitTitle
          ? V.characters.kwHitTitle(low, lk, kwe)
          : low.indexOf(lk) >= 0;
      });
    }

    /** v0.6.31 全局排除词命中——标题含任一全局排除词 → true（聚合/本地都要剔除） */
    function exclHit(title, excls) {
      if (!title || !excls || !excls.length) return false;
      var low = V.utils.stripInvis(String(title).toLowerCase());   // v0.6.233
      return excls.some(function (x) {
        var w = V.utils.stripInvis(String(x || '').toLowerCase());
        return w && low.indexOf(w) >= 0;
      });
    }

    /* ---- v0.6.0 数据源层：每（源,关键词）一个 source-feed ---- */

    /** 初始化 feeds：激活源 × 角色关键词（源优先）。关键词被删光兜底角色名 */
    function initFeeds() {
      var kws = aggKws();
      var ids = [];
      try { ids = V.multisource.activeSources(); } catch (e) { /* noop */ }
      agg.feeds = {};
      ids.forEach(function (id) {
        var a = V.siteAdapters.adapterFor(id);
        if (!a || typeof a.search !== 'function') return;
        var s = { kws: {} };
        kws.forEach(function (kw) {
          s.kws[kw] = V.sourceFeed.create({
            srcId: id,
            cacheKey: 'wall.role.' + role.name + '.' + kw,   // 分片键含角色+关键词
            fetchFn: function (page) {
              // 精确过滤（需求 3）：bilibili 搜索是模糊匹配，角色主页要求标题
              // 必须含关键词。放进 fetchFn 后的 filter；source-feed 内部 filter
              // 只做黑名单，这里在结果层再精确过滤一次。
              return Promise.resolve().then(function () {
                return a.search(kw, page);
              }).then(function (res) {
                if (!res) return null;   // 失败/未就绪 → null（可重试），不落坏缓存
                var kwsNow = aggKws();
                // v0.5.9：全局排除词——标题含任一全局排除词的视频不进角色页
                res.items = (res.items || []).filter(function (it) {
                  return it && it.id && kwHit(it.title, kwsNow)
                    && !exclHit(it.title, role.globalExclusions);
                });
                return res;
              }).catch(function () { return null; });
            },
            filter: function (items) {
              var kwsNow = aggKws();
              var out = V.blacklist ? V.blacklist.filter(items) : items;
              // v0.6.58：缓存加载（loadCache）路径也做**关键词精确过滤**——
              // 原 fetchFn 只滤网络拉取，旧缓存里含无关标题的视频（历史
              // 版本未过滤/关键词变更前写入）会直接灌入显示（实测 kkav
              // 「杨幂/棒棒糖/清纯大学生」等不含关键词的卡）
              var excls = role.globalExclusions;
              out = (out || []).filter(function (it) {
                return it && it.id && kwHit(it.title, kwsNow)
                  && !(excls && excls.length && exclHit(it.title, excls));
              });
              // v0.6.64 段2：**剔除手动管理表内视频**（它们不再自动管理，
              // 已由段1 单独收集展示）——filter 在网络拉取与缓存加载两路
              // 都执行，保证搜索结果不重复出现已手动管理的视频
              if (out.length && V.characters && V.characters.isManaged) {
                out = out.filter(function (it) {
                  try { return !V.characters.isManaged(it.id, id); }
                  catch (e) { return true; }
                });
              }
              // v0.6.65：**剔除角色级排除的视频**（角色页悬停卡排除——
              // 不算手动管理，独立排除表；网络+缓存两路都执行）
              if (out.length && V.characters && V.characters.isRoleExcluded) {
                out = out.filter(function (it) {
                  try { return !V.characters.isRoleExcluded(role.name, id, it.id); }
                  catch (e) { return true; }
                });
              }
              // v0.6.30 用户拍板：「搜索完成并筛后，为每个列表中的视频添加
              // 当前的角色」——网络拉取与缓存加载两路都补赋（跨源：a 源
              // 视频 → a 源角色，目标源无同名先建副本复制头像/背景/关键词/
              // 排除词；只写 videoChars **不进** charVideos 手动段快照，
              // 角色页「手动添加」段只含手动赋予）。assignAuto 幂等。
              if (out.length && V.characters && V.characters.assignAuto) {
                out.forEach(function (it) {
                  try { V.characters.assignAuto(it, role.name); } catch (e) { /* noop */ }
                });
              }
              return out;
            },
            // v0.6.20 预取刷新后热更新已渲染卡片 stat
            onData: function () {
              if (V.videoCard && V.videoCard.hotUpdateStats && s.kws[kw]) {
                V.videoCard.hotUpdateStats(s.kws[kw].items());
              }
            },
          });
        });
        agg.feeds[id] = s;
      });
      agg.firstRound = true;
      agg.issued = {};
      agg.srcRotate = 0;
    }

    /** 源内取队首（关键词随机混流；跳过空 feed） */
    function takeFromSrc(s) {
      var kKeys = Object.keys(s.kws);
      if (!kKeys.length) return null;
      var start = Math.floor(Math.random() * kKeys.length);
      for (var i = 0; i < kKeys.length; i++) {
        var kw = kKeys[(start + i) % kKeys.length];
        var it = s.kws[kw].take();
        if (it) return it;   // source-feed 内部已标 sourceId
      }
      return null;
    }

    /** 全局源轮转取卡（abcabc 接续） */
    function takeOne() {
      var ids = Object.keys(agg.feeds);
      var n = ids.length;
      for (var i = 0; i < n; i++) {
        var id = ids[(agg.srcRotate + i) % n];
        var s = agg.feeds[id];
        if (s) {
          var item = takeFromSrc(s);
          if (item) {
            agg.srcRotate = (agg.srcRotate + i + 1) % n;
            return item;
          }
        }
      }
      return null;
    }

    /** 全部（源,关键词）耗尽 */
    function allExhausted() {
      var ids = Object.keys(agg.feeds);
      if (!ids.length) return true;
      return ids.every(function (id) {
        var ks = agg.feeds[id].kws;
        return Object.keys(ks).every(function (kw) { return ks[kw].isDone(); });
      });
    }

    /** 是否存在未耗尽 feed（用于决定是否继续预取） */
    function anyUndone() {
      var ids = Object.keys(agg.feeds);
      for (var i = 0; i < ids.length; i++) {
        var ks = agg.feeds[ids[i]].kws;
        for (var k in ks) {
          if (!ks[k].isDone() && ks[k].hasMore()) return true;
        }
      }
      return false;
    }

    /** 触发所有未耗尽 feed 预取 */
    function prefetchAll() {
      var pend = [];
      var ids = Object.keys(agg.feeds);
      ids.forEach(function (id) {
        var ks = agg.feeds[id].kws;
        Object.keys(ks).forEach(function (kw) { pend.push(ks[kw].ready()); });
      });
      return Promise.all(pend);
    }

    /** v0.6.64 段1：**手动管理过的视频**（manManaged 表）里搜当前角色
     *  （videoChars 含 role.name）——这些视频不再参与自动管理，因此聚合
     *  搜索结果（段2）要剔除表内视频，段1 单独收集展示。元数据优先取
     *  charVideos 快照（手动赋予时存的 title/pic），缺失回退 videotable。
     *  渲染位置：本地视频之后、聚合段2之前（mergedItems 拼接）。 */
    function collectManaged() {
      agg.manualItems = [];
      var ids = [];
      try { ids = V.multisource.activeSources(); } catch (e) { /* noop */ }
      var snapById = {};
      try {
        (V.characters.videosOf(role.name) || []).forEach(function (m) {
          if (m && m.id && !snapById[m.id]) snapById[m.id] = m;
        });
      } catch (e) { /* noop */ }
      ids.forEach(function (srcId) {
        var list = [];
        try { list = V.characters.listManaged(srcId) || []; } catch (e) { /* noop */ }
        list.forEach(function (vid) {
          var hasRole = false;
          try {
            var ch = V.characters.getChar(vid, srcId);
            if (Array.isArray(ch)) hasRole = ch.indexOf(role.name) >= 0;
          } catch (e) { /* noop */ }
          if (!hasRole) return;
          var meta = snapById[vid] || null;
          if (!meta) {
            try {
              var vt = V.store.get('videos.' + srcId) || {};
              if (vt[vid]) meta = vt[vid];
            } catch (e) { /* noop */ }
          }
          /* ★v0.6.212：元数据三级补全（用户报「角色主页里大量数字标题、无封面视频」）
             manManaged 只存裸 id（`{id:true}`），title/pic 全靠 charVideos 快照或旧
             `videos.<src>` 表——两者常年为空（实测台北娜娜段1：kkav 45 条里 1 条有
             元数据、17c 28 条 0 条），于是卡片落到 `title=String(vid)` + `pic=''`。
             更糟的是 video-card 对「pic 为空」的卡片走占位分支、**不会**触发
             refreshCover → 永远不会自愈（数字标题常驻）。这里先查本源 videoTable、
             再跨源查（id 会被记错源：如 51619 记在 kkav 名下、实际是 91n 的），
             都查不到就交给后台限速波次探测适配器（见 fetchMetaWaves）。 */
          var resolved = resolveMeta(srcId, vid);
          if (resolved) {
            meta = resolved.meta;
            if (resolved.src) srcId = resolved.src;
          }
          var title = (meta && (meta.title || meta.name)) || '';
          var pic = (meta && (meta.cover || meta.pic)) || '';
          var it = {
            id: vid,
            sourceId: srcId,
            title: title || String(vid),
            pic: pic,
            duration: (meta && meta.duration) || 0,
            _managed: true,
          };
          if (!title || !pic) it._needMeta = true;   // 交后台补全（拿到后就地改卡）
          agg.manualItems.push(it);
        });
      });
      scheduleMetaBackfill();
    }

    /* ---------------- v0.6.212 段1 元数据后台补全（限速波次） ----------------
     * 为什么需要：段1 的 id 只有裸 id，元数据要靠适配器详情接口取；一次并发几十
     * 个请求会把站点打爆（也会拖慢首屏）→ 每波 META_WAVE 条、间隔 META_GAP，
     * 会话内最多 META_MAX 条；失败过的 (源,id) 最多重试 META_RETRY 次。
     * 成功后就地改卡（标题/封面/时长/数据源标签/链接）——不重建卡片节点，
     * 避免整墙重排与入场动画重播。 */
    var META_MAX = 60, META_WAVE = 4, META_GAP = 400, META_TIMEOUT = 9000;
    /* ★v0.6.236 修 bug：原实现用 `metaTried` 在**扫描阶段**给全部待办打标、
     *  却只发起第一波 META_WAVE 条 ⇒ 第 5 条起永远拿不到元数据（实测手动表
     *  17c 28 条只有前 4 条被补全，其余停在「裸 id 标题 + 无封面」）。
     *  现在改为「发起即记账」的 `metaFail` 计数器，最多 META_RETRY 次机会，
     *  波次一直推进到无待办。 */
    var META_RETRY = 2;
    var metaFail = {};
    var metaBusy = false, metaCount = 0;

    /** 视频在某源的 videoTable 元数据（title+cover 都有才算命中） */
    function vtMeta(srcId, vid) {
      try {
        var m = V.videoTable && V.videoTable.get ? V.videoTable.get(srcId, vid) : null;
        return (m && m.title && (m.cover || m.pic)) ? m : null;
      } catch (e) { return null; }
    }
    /** 候选源（本源优先；只取激活源——它们的适配器已加载） */
    function metaCandidates(srcId) {
      var out = [];
      function push(s) { if (s && s !== 'local' && s !== 'grp' && out.indexOf(s) < 0) out.push(s); }
      push(srcId);
      try { (V.multisource.activeSources() || []).forEach(push); } catch (e) { /* noop */ }
      return out;
    }
    /** ①本源 videoTable ②跨源 videoTable（命中即认那个源） */
    function resolveMeta(srcId, vid) {
      var own = vtMeta(srcId, vid);
      var cands = metaCandidates(srcId);
      for (var i = 0; i < cands.length; i++) {
        var m = vtMeta(cands[i], vid);
        if (m) return { src: cands[i], meta: m };
      }
      return own ? { src: srcId, meta: own } : null;
    }
    function withTimeout(p, ms) {
      return Promise.race([p, new Promise(function (_, rej) {
        setTimeout(function () { rej(new Error('meta timeout')); }, ms);
      })]);
    }
    /** 单个条目：逐候选源问详情，取第一个有 title 的 */
    function fetchMeta(it) {
      var cands = metaCandidates(it.sourceId);
      var i = 0;
      function attempt() {
        if (i >= cands.length) return Promise.resolve(false);
        var sid = cands[i++];
        var ad = null;
        try { ad = V.siteAdapters.adapterFor(sid); } catch (e) { ad = null; }
        if (!ad || typeof ad.getVideoDetail !== 'function') return attempt();
        return withTimeout(Promise.resolve().then(function () {
          return ad.getVideoDetail(it.id);
        }), META_TIMEOUT).then(function (d) {
          if (d && d.title) { applyMeta(it, sid, d); return true; }
          return attempt();
        }, function () { return attempt(); });
      }
      return attempt();
    }
    function applyMeta(it, srcId, d) {
      it.sourceId = srcId;
      if (d.title) it.title = d.title;
      if (d.duration) it.duration = d.duration;
      if (d.pic) it.pic = d.pic;
      delete it._needMeta;
      try {
        // blob:（17c/91n 详情解密后）不可持久化 → 交给 videoTable 的校验自己拒绝
        if (V.videoTable && V.videoTable.touchDetail) V.videoTable.touchDetail(srcId, it.id, d);
      } catch (e) { /* noop */ }
      patchCard(it);
    }
    /** 就地改卡：标题 / 时长徽章 / 数据源标签 / 详情链接 / 封面 + 撤占位 */
    function patchCard(it) {
      if (!body || !it || !it.id) return;
      var src = it.sourceId || '';
      var href = '#/video/' + (src && src !== 'local' ? src + ':' : '') + encodeURIComponent(it.id);
      var cards = [];
      try { cards = body.querySelectorAll('.vsc-video-card'); } catch (e) { return; }
      Array.prototype.forEach.call(cards, function (card) {
        if (card.getAttribute('data-id') !== String(it.id)) return;
        card.setAttribute('data-src', src);
        var links = card.querySelectorAll('a');
        Array.prototype.forEach.call(links, function (a) {
          if (/^#\/video\//.test(a.getAttribute('href') || '')) a.setAttribute('href', href);
        });
        var tEl = card.querySelector('.vsc-video-title, .vsc-video-title-cover');
        if (tEl && it.title) { tEl.textContent = it.title; tEl.setAttribute('title', it.title); }
        var media = card.querySelector('a.vsc-video-media');
        if (media && it.title) media.setAttribute('aria-label', it.title);
        if (it.duration) {
          var b = card.querySelector('.vsc-video-badge-text');
          if (b && V.utils && V.utils.fmtTime) {
            b.textContent = V.utils.fmtTime(it.duration);
            b.setAttribute('data-duration', V.utils.fmtTime(it.duration));
          }
        }
        var sEl = card.querySelector('.vsc-video-src');
        if (sEl && V.videoCard && V.videoCard.sourceLabel) {
          sEl.textContent = V.videoCard.sourceLabel(src);
        }
        var v = card.querySelector('video.vsc-video');
        if (v && it.pic) {
          v.poster = it.pic;
          card.classList.remove('is-local-nocover');
          card.classList.add('has-cover');
          var ph = card.querySelector('.vsc-video-placeholder');
          if (ph && ph.parentNode) ph.parentNode.removeChild(ph);
        }
      });
    }
    function scheduleMetaBackfill() {
      if (metaBusy || state.done || metaCount >= META_MAX) return;
      var pend = [];
      (agg.manualItems || []).forEach(function (it) {
        if (!it || !it._needMeta || !it.id) return;
        var key = it.sourceId + '|' + it.id;
        if ((metaFail[key] || 0) >= META_RETRY) return;
        pend.push(it);   // ★v0.6.236：不在扫描阶段记账
      });
      if (!pend.length) return;
      var wave = pend.slice(0, META_WAVE);
      metaBusy = true;
      Promise.all(wave.map(function (it) {
        var key = it.sourceId + '|' + it.id;
        // ★v0.6.236 记账只在**真正发起**的这 N 条上（每次波次 ≤META_RETRY 次机会）
        metaFail[key] = (metaFail[key] || 0) + 1;
        return fetchMeta(it).then(function (ok) {
          if (ok) { metaCount++; delete metaFail[key]; }
          return ok;
        }, function () { return false; });
      })).then(function () {
        metaBusy = false;
        if (state.done || metaCount >= META_MAX) return;
        // 一直推进：还有待办（未解析且未超重试预算）就排下一波；全部落地时递归自然终止
        if (pend.length > wave.length || metaFailPending()) setTimeout(scheduleMetaBackfill, META_GAP);
      });
    }
    /** 是否还有「未解析但仍有重试机会」的条目（决定是否再排一波） */
    function metaFailPending() {
      return (agg.manualItems || []).some(function (it) {
        if (!it || !it._needMeta || !it.id) return false;
        return (metaFail[it.sourceId + '|' + it.id] || 0) < META_RETRY;
      });
    }

    /** 收集本地视频（标题命中任一关键词 → 置顶；不进 source-feed） */
    function collectLocal() {
      var kws = aggKws();
      agg.localItems = [];
      if (!V.localVideos) return;
      var list = V.localVideos.search ? V.localVideos.search('') : V.localVideos.list();
      (list || []).forEach(function (lv) {
        if (!lv || !lv.id) return;
        if (!kwHit(lv.title, kws)) return;
        if (exclHit(lv.title, role.globalExclusions)) return;   // v0.5.9 全局排除词
        if (!lv.sourceId) lv.sourceId = 'local';   // 归属标注（详情路由）
        // v0.6.238：角色级排除同样作用于**本地副本**——排除的是「这个视频」，
        // 按内容身份（cid）匹配，否则被排除的视频会以本地卡形态回到角色页
        if (V.characters && V.characters.isRoleExcluded) {
          try {
            if (V.characters.isRoleExcluded(role.name, lv.sourceId, lv.id)) return;
          } catch (e) { /* noop */ }
        }
        agg.localItems.push(lv);
      });
    }

    /** v0.6.0 聚合加载：source-feed 驱动（数据源返回顺序 + 插入序，放弃
     *  播放量降序）。首帧 initFeeds → 并行 init 各 feed → 取卡到窗口预算 →
     *  renderByMode；滚动补卡 → 取卡 + 预取 → appendAggItems 增量追加。
     *  返回 Promise（feed 模式 getMore 消费）：{ items, hasMore }，items 为
     *  本轮新增（feed 自己 append，墙模式 appendAggItems 兜底）。 */

    /** 从各源 feed 队列取卡到窗口预算（agg.items.length + windowSize），
     *  累积进 agg.items 并返回本轮净新增（fresh）。take 取空时返回 []——
     *  不触发预取（take 内 queue 空短路），需调用方 prefetchAll 补货。 */
    /** 折叠后去重键：组 → 组 id；普通成员 → 源:id 复合（防跨源同 id 误去重） */
    function dedupKeyOf(it) {
      if (!it || !it.id) return '';
      if (V.aggregations.isGroupId(it.id)) return it.id;
      if (it.sourceId) {
        // v0.6.224：不再排除 sourceId==='local'（未分组本地源）——否则同一视频
        // 的本地副本与在线成员拿到不同去重键 → 同墙两张卡
        //（配合 video-card 的组卡门槛解禁、contentid 的标题合并）
        try {
          var g0 = V.aggregations.groupOf(it.sourceId, it.id);
          if (g0) return g0.id;
        } catch (e) { /* noop */ }
      }
      return (it.sourceId || '') + ':' + it.id;
    }

    function drain() {
      var fresh = [];
      var seen = {};
      // v0.6.58：seen 初始化与检查**同规则**（折叠后组 id / 源:id 复合）——
      // 原初始化记成员裸 id、检查用组 id，首帧后同组成员再次放行 → 组卡重复
      agg.items.forEach(function (it) {
        var k = dedupKeyOf(it);
        if (k) seen[k] = true;
      });
      var target = agg.items.length + V.multisource.windowSize();
      var guard = 0;
      while (agg.items.length < target && guard < 512) {
        guard++;
        var it = takeOne();
        if (!it) break;
        var dedupId = dedupKeyOf(it);
        if (!dedupId || seen[dedupId]) continue;
        seen[dedupId] = true;
        agg.items.push(it);
        fresh.push(it);
      }
      return fresh;
    }

    function fetchAgg() {
      if (agg.loading || state.done) return Promise.resolve({ items: [], hasMore: false });
      agg.loading = true;
      agg.failed = false;

      // 首次：初始化 feeds + 本地视频收集 + 并行 init（读缓存 → 后台增量拉取）
      var firstTime = !Object.keys(agg.feeds).length;
      if (firstTime) {
        initFeeds();
        collectLocal();
        collectManaged();   // v0.6.64 段1：手动管理表内当前角色视频
      }
      if (!Object.keys(agg.feeds).length) {
        // 无可用源/无关键词：直接空态
        agg.loading = false;
        agg.hasMore = false;
        renderByMode();
        return Promise.resolve({ items: [], hasMore: false });
      }

      var pend = [];
      if (firstTime) {
        var ids0 = Object.keys(agg.feeds);
        ids0.forEach(function (id) {
          var ks = agg.feeds[id].kws;
          Object.keys(ks).forEach(function (kw) { pend.push(ks[kw].init()); });
        });
      }

      return Promise.all(pend).then(function () {
        if (state.done) return { items: [], hasMore: false };
        var fresh = drain();
        agg.loading = false;
        agg.hasMore = anyUndone();
        updateStats(foldedAggCount(agg.items));
        if (firstTime) {
          // 首帧：renderMerged 渲染 manual 卡 + 聚合空态/哨兵（本地→手动→聚合
          // 顺序正确）。只此一次全量重建，之后增量追加。
          renderByMode();
        } else if (fresh.length) {
          appendAggItems(fresh);
        }
        // v0.6.1 死循环修复（用户「底部卡片悬停两态闪动 + 点击失效」根因）：
        // 原代码 `if (firstTime || !fresh.length) renderByMode()` —— 当 feed
        // 队列空（take 取不到卡）但源 hasMore 仍 true 时，走 renderByMode →
        // renderMerged 全量重建（body.innerHTML=''）→ setupSentinel 重建哨兵 →
        // 新哨兵仍在视口内 → IntersectionObserver 立即再触发 fetchAgg → 又
        // fresh 空 → 又全量重建……无限循环（实测 8 秒重建 81 次）。hover 中的
        // 卡片 DOM 被反复销毁重建 → CSS :hover 状态来回抖动（标题/日期 ↔
        // 四角按钮两态闪动）+ 点击瞬间卡片被替换（点击失效）。
        // 修复：fresh 空时**绝不** renderByMode 全量重建；而是（若还有更多）
        // 主动 prefetchAll 补货，拿到数据后再 drain + 增量追加。真正耗尽
        // （hasMore=false）才 renderByMode 显示「没有更多」结束态。
        if (agg.hasMore && !allExhausted()) {
          prefetchAll().then(function () {
            if (state.done) return;
            var again = drain();
            agg.hasMore = anyUndone();
            updateStats(foldedAggCount(agg.items));
            if (again.length) {
              appendAggItems(again);
            } else if (!agg.hasMore) {
              // 预取后仍空且已确定无更多 → 显示结束态（唯一需要的重建）
              renderByMode();
            }
          });
        } else if (!agg.hasMore && !fresh.length) {
          renderByMode();   // 已耗尽：显示「没有更多」
        }
        // 返回 items 恒空（feed 模式 getMore 约定：增量由内部 appendAggItems
        // 完成——feed 自己 appendSlide 会与 updateItems 双重追加）
        return { items: [], hasMore: agg.hasMore };
      }).catch(function () {
        if (state.done) return { items: [], hasMore: false };
        agg.loading = false;
        agg.failed = true;
        renderByMode();
        return { items: [], hasMore: false };
      });
    }

    // 首帧：代表作滚动排 + 内容区（按当前视图模式）+ 聚合懒加载（合并显示）
    renderMarquee();
    renderByMode();
    fetchAgg();

    // v0.5.6 第九轮（用户需求 2）：响应导航栏 抖音刷/视频墙 切换与
    // 标准/封面布局切换（数据保留，只重渲染内容区；feed 模式无布局之分）
    var offMode = V.viewMode ? V.viewMode.onChange(renderByMode) : null;
    var offLayout = V.wall ? V.wall.onLayoutChange(renderByMode) : null;
    // 角色数据变化（手动列表增减/元数据刷新）→ 重建内容区
    var offChars = V.characters ? V.characters.onChange(function () {
      // v0.6.231：★词表（关键词/独立词排除/全局排除词）编辑后页面侧 `role`
      // 是**挂载时的快照**，不改就等于继续用旧规则（用户反馈「加了独立词排除，
      // 包含该词的视频还在」的第二层原因）。先刷新快照，再按新规则下架旧条目，
      // 最后防抖重拉一次。
      var fpBefore = roleFp;
      var fresh = mergedRole(name);
      if (fresh) role = fresh;
      var fpAfter = wordsFp();
      if (fpAfter !== fpBefore) {
        roleFp = fpAfter;
        try { dropStaleAgg(); } catch (e) { /* noop */ }
        scheduleWordsRefresh();
      }
      collectManaged();   // v0.6.64：手动管理表变化 → 段1 重新收集
      renderByMode();
      renderMarquee();
      renderChips();   // v0.6.46：词增删（词编辑浮窗）→ banner 关键词行同步
    }) : null;

    return {
      destroy: function () {
        state.done = true;
        statsRefresh = null;   // v0.6.248：本页不再接收聚合变更（订阅本身模块级只装一次）
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }   // v0.6.251
        if (wordsTimer) { clearTimeout(wordsTimer); wordsTimer = null; }
        if (offMode) { try { offMode(); } catch (e) { /* noop */ } offMode = null; }
        if (offLayout) { try { offLayout(); } catch (e) { /* noop */ } offLayout = null; }
        if (offChars) { try { offChars(); } catch (e) { /* noop */ } offChars = null; }
        if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
        if (sentinelIO) { sentinelIO.disconnect(); sentinelIO = null; }
        page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.role = { mount: mount };
})();
