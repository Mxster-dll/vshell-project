/* ============================================================
 * navbar — 顶部导航栏（全站共享）
 * 左：brand + 模式/布局 | 中：主页 icon + 搜索框 | 右：按钮组 + 设置
 * v0.5.6 用户需求：右侧按钮去中文只留图标（title/aria-label 承载语义）；
 *               新增设置按钮（最右端，打开设置面板浮窗）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var root = null;
  // v0.6.139：左栏 .vshell-sidebar 与移动端悬浮底栏 .vshell-nav-bottombar
  // （都挂 body 直系——navbar 的 backdrop-filter 会创建 containing block，
  //  fixed 后代会被钉在 navbar 内，这是旧底部工具条"不贴底"的根因）
  var sidebarEl = null;
  var bottombarEl = null;
  var pillInd = null;   // v0.6.204：底栏高亮滑动指示器（挂进当前高亮按钮内部）
  // v0.6.198：移动端底部「中心导航条 + 左右圆形按钮」的容器（同挂 body 直系）
  var dockEl = null;
  // v0.6.198：≤768px / >768px 之间的按钮搬家（render 里赋值，mount 里订阅断点）
  var applyDock = function () {};

  /** v0.6.201 用户需求「任何导航栏按钮出现/消失都要有动画」——
   *  统一走 .is-nav-hidden（width / margin / opacity / transform 过渡），
   *  不再用 display:none：后者不可动画，而且会把底栏布局瞬间撑开。
   *  桌面顶栏按钮与移动端底栏圆钮共用这一个类（过渡写在各自上下文里）。 */
  function setNavBtnShown(el, shown) {
    if (!el) return;
    el.classList.toggle('is-nav-hidden', !shown);
  }

  function render() {
    var nav = V.utils.el('nav', { className: 'vshell-navbar' });

    // v0.6.143 用户需求：顶栏不再显示主页按钮——桌面端入口在左侧导航栏
    // 的「主页」，移动端入口在悬浮胶囊的「主页」，顶栏重复一个已无必要。
    // （原 .vshell-nav-home 元素与其 CSS 已一并移除）

    // 中：品牌 + 分区（桌面）
    var brand = V.utils.el('span', { className: 'vshell-nav-brand' }, [
      V.utils.el('span', { className: 'vshell-nav-brand-dot' }),
      V.utils.el('span', { className: 'vshell-nav-brand-text' }, 'VShell'),
      // 版本号：构建版本（meta.js V.version=SemVer 0.6.x，与 app.html ?v=N 同步）
      V.utils.el('span', { className: 'vshell-nav-brand-ver' }, V.version ? ('v' + V.version) : ''),
    ]);

    // 右：搜索框 = 多输入框胶囊编辑器（v0.3.26 重构，用户需求）：
    //   布局 = [输入框][胶囊][输入框][胶囊]...[输入框]——两两胶囊之间一个输入框、
    //   首胶囊前一个、末胶囊后一个；除最后一个输入框自适应宽度外，其余输入框
    //   宽度 = 胶囊间距（窄插入点，输入时自动扩展）
    //   - Enter：所有输入框内容 → 各生成一个胶囊放到对应输入框前；
    //     Ctrl 按下时不触发搜索（可连续封装），否则封装后跳聚合墙
    //   - Ctrl+Enter：只把当前输入框内容封装为胶囊放到当前输入框前
    //   - 输入框内光标前为空按 Backspace → 删除前一个胶囊；光标后为空按
    //     Delete → 删除后一个胶囊；删除后前后输入框内容合并（直接拼接 + 空格）
    var editor = V.utils.el('div', { className: 'vshell-st-editor' });
    // 胶囊在编辑器中删除（Backspace/Delete 键）→ 数据同步移除（幂等）
    new MutationObserver(function () {
      refreshEmptyState();
      var ks = V.searchTags ? V.searchTags.list() : [];
      ks.forEach(function (kw) {
        var q = '.vshell-st-chip[data-kw="' + kw.replace(/"/g, '\\"') + '"]';
        if (!editor.querySelector(q)) {
          if (V.searchTags) V.searchTags.remove(kw);
        }
      });
    }).observe(editor, { childList: true, subtree: true });
    // 聚焦状态（focusin/focusout 冒泡）：is-focused 类驱动占位隐藏 + 面板展开
    editor.addEventListener('focusin', function () {
      editor.classList.add('is-focused');
      openTagPop();
    });
    editor.addEventListener('focusout', function () {
      editor.classList.remove('is-focused');
      setTimeout(function () {
        // v0.3.41 修复：点击浮层内元素（搜索按钮/清空按钮/空白/tag）会让
        // input 失焦 → focusout → 误关浮层（用户反馈：点击搜索框后浮窗消失）。
        // 守卫：焦点仍落在浮层内 → 不关闭（点击浮层外才会关）
        if (popover && popover.contains(document.activeElement)) return;
        closeTagPop();
      }, 120);
    });
    // 点击胶囊 → 焦点移到其后的输入框（光标末尾；其后可能是 6px 盒子 → 取盒内 input）；
    // v0.3.60 用户需求：点击未展开搜索框的其它区域（空白/padding/胶囊缝隙）→
    // 按点击位置（水平距离）决定焦点转移到哪个输入框
    editor.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var chip = t.closest('.vshell-st-chip');
      if (chip) {
        e.preventDefault();
        var after = chip.nextElementSibling;
        if (after && isInputLike(after)) {
          var target = inputOf(after);
          target.focus();
          target.setSelectionRange(target.value.length, target.value.length);
        }
        return;
      }
      if (isInputLike(t)) return;   // 直接点击输入框 → 浏览器默认聚焦
      var inputs = editor.querySelectorAll('.vshell-st-input');
      if (!inputs.length) return;
      var x = e.clientX;
      var best = null, bestD = Infinity;
      for (var i = 0; i < inputs.length; i++) {
        var r = inputs[i].getBoundingClientRect();
        var d = Math.abs((r.left + r.width / 2) - x);
        if (d < bestD) { bestD = d; best = inputs[i]; }
      }
      if (best) {
        best.focus();
        best.setSelectionRange(best.value.length, best.value.length);
      }
    });

    /** 文本真实渲染宽度（canvas measureText，v0.3.31）——旧估算（中文 13/
     *  ASCII 7）对宽字符（大写字母等）低估 → 内容比 input 宽被裁剪（用户反馈）；
     *  字体取首个输入框的 computed font（12px 继承体），缓存 ctx */
    function textW(s) {
      if (!textW.ctx) {
        textW.ctx = document.createElement('canvas').getContext('2d');
        var probe = document.querySelector('.vshell-st-input');
        textW.ctx.font = probe ? getComputedStyle(probe).font : '12px sans-serif';
      }
      return textW.ctx.measureText(s).width;
    }
    /** 是否为输入框或输入框盒子（编辑器子元素层级的"输入位"） */
    function isInputLike(el) {
      return !!el && (el.tagName === 'INPUT' || (el.classList && el.classList.contains('vshell-st-box')));
    }
    /** 从输入位（input 或盒子）取 input 元素 */
    function inputOf(el) {
      return el.tagName === 'INPUT' ? el : el.querySelector('input');
    }
    /** 输入位在编辑器层级上的自身（input 在盒子内 → 返回盒子；直接子元素 → 自身） */
    function meOf(inp) {
      return inp.parentNode === editor ? inp : inp.parentNode;
    }
    /** 创建输入框（v0.3.29：统一包盒子——左右 padding 3px；末尾盒子 flex:1
     *  且盒内 input 占满全宽；中间盒子 input 默认 0 宽居中、输入时 JS 扩展；
     *  点击盒子 → 聚焦 input——存在感最低，盒子即胶囊间空隙） */
    function makeInput(isLast) {
      var inp = V.utils.el('input', {
        className: 'vshell-st-input' + (isLast ? ' is-last' : ''),
        type: 'text',
        spellcheck: 'false',
        'aria-label': '搜索关键词',
      });
      inp.addEventListener('keydown', onInputKeydown);
      inp.addEventListener('input', function () {
        if (this.classList.contains('is-last')) return;
        // +2px 余量（caret + 防裁剪）
        this.style.width = this.value === '' ? '' : (Math.max(8, Math.ceil(textW(this.value)) + 2) + 'px');
        refreshEmptyState();
      });
      var box = V.utils.el('span', { className: 'vshell-st-box' + (isLast ? ' is-last' : '') });
      box.appendChild(inp);
      box.addEventListener('click', function () {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      });
      return box;
    }
    /** 删除胶囊并合并前后输入框内容（空格连接）——Backspace/Delete 键与
     *  悬停 × 按钮共用同一逻辑：合并进**后框**（无后框则前框），删前框；
     *  后框为 is-last 时保留（末尾自适应框必须存在）。删前框+删胶囊后
     *  交替布局依然成立（胶囊前仍有输入框）。el = 胶囊或胶囊内删除钮 */
    function removeChipWithMerge(el) {
      var chip = el && el.classList && el.classList.contains('vshell-st-chip')
        ? el : (el && el.parentElement);
      if (!chip || !chip.classList || !chip.classList.contains('vshell-st-chip')) return;
      var front = chip.previousElementSibling;
      var after = chip.nextElementSibling;
      var frontInp = (front && isInputLike(front)) ? inputOf(front) : null;
      var afterInp = (after && isInputLike(after)) ? inputOf(after) : null;
      var merged = [frontInp ? frontInp.value : '', afterInp ? afterInp.value : ''].filter(Boolean).join(' ');
      var target = null;
      if (afterInp) {
        afterInp.value = merged;
        target = afterInp;
        if (front) front.remove();
      } else if (frontInp) {
        frontInp.value = merged;
        target = frontInp;
      }
      chip.remove();
      if (target) {
        target.focus();
        target.setSelectionRange(target.value.length, target.value.length);
        if (!target.classList.contains('is-last')) {
          target.style.width = target.value === '' ? '' : (Math.max(8, Math.ceil(textW(target.value)) + 2) + 'px');
        }
      }
      refreshEmptyState();
    }
    /** 输入框按键：Enter 封装（全量/当前）、Backspace/Delete 删相邻胶囊并合并 */
    function onInputKeydown(e) {
      var inp = e.currentTarget;
      if (e.key === 'Enter') {
        // Ctrl 判定时机（用户需求）：在【按下 Enter 的同一瞬间】采样修饰键；
        // 按住 Enter 不放的自动重复（Ctrl 往往已先松开）必须忽略
        if (e.repeat) return;
        e.preventDefault();
        var ctrl = !!(e.ctrlKey || e.metaKey);   // ← 采样时刻 = 本次 Enter 按下
        handleEnter(ctrl, inp);
        return;
      }
      if (e.key === 'Backspace' && inp.selectionStart === 0 && inp.selectionEnd === 0) {
        // 光标前为空 → 删除前一个胶囊；前后输入框内容合并（空格连接）
        var me = meOf(inp);
        var prev = me.previousElementSibling;
        if (prev && prev.classList.contains('vshell-st-chip')) {
          e.preventDefault();
          removeChipWithMerge(prev);
        }
        return;
      }
      if (e.key === 'Delete' && inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length) {
        // 光标后为空 → 删除后一个胶囊；前后输入框内容合并（空格连接）
        var meD = meOf(inp);
        var next = meD.nextElementSibling;
        if (next && next.classList.contains('vshell-st-chip')) {
          e.preventDefault();
          removeChipWithMerge(next);
        }
        return;
      }
      // v0.3.27：方向键跨输入框移动——光标在最前按左 → 前一个输入框（跨过胶囊），
      // 光标在最后按右 → 后一个输入框
      if (e.key === 'ArrowLeft' && inp.selectionStart === 0 && inp.selectionEnd === 0) {
        var prevInp = meOf(inp).previousElementSibling;
        while (prevInp && !isInputLike(prevInp)) prevInp = prevInp.previousElementSibling;
        if (prevInp) {
          e.preventDefault();
          var pTarget = inputOf(prevInp);
          pTarget.focus();
          pTarget.setSelectionRange(pTarget.value.length, pTarget.value.length);
        }
        return;
      }
      if (e.key === 'ArrowRight' && inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length) {
        var nextInp = meOf(inp).nextElementSibling;
        while (nextInp && !isInputLike(nextInp)) nextInp = nextInp.nextElementSibling;
        if (nextInp) {
          e.preventDefault();
          var nTarget = inputOf(nextInp);
          nTarget.focus();
          nTarget.setSelectionRange(0, 0);
        }
        return;
      }
    }
    /** 封装：胶囊插入输入框前；若输入框前不是输入框（容器起点/胶囊相邻），
     *  先补一个窄输入框盒子——保证布局「首胶囊前、两两之间、末胶囊后」各有输入框 */
    function wrapInput(inp, kw) {
      var me = meOf(inp);
      var prev = me.previousElementSibling;
      if (!prev || !isInputLike(prev)) {
        editor.insertBefore(makeInput(false), me);
      }
      editor.insertBefore(makeChip(kw), me);
    }
    /** 空态类：无胶囊且所有输入框无可见文本 → 显示 placeholder */
    function refreshEmptyState() {
      var hasChip = !!editor.querySelector('.vshell-st-chip');
      var hasText = false;
      Array.prototype.forEach.call(editor.querySelectorAll('.vshell-st-input'), function (i) {
        if (i.value.replace(/[\s\u200B]/g, '') !== '') hasText = true;
      });
      editor.classList.toggle('is-empty', !hasChip && !hasText);
    }
    /** 创建胶囊元素（contenteditable=false）。
     *  v0.3.25：不再渲染 × 删除钮——删除只能用退格/Delete（Blink 会删
     *  contenteditable=false 元素，MutationObserver 同步移除数据——用户需求） */
    /** 胶囊（v0.3.41 用户需求：悬停时右上角圆形删除按钮——压住胶囊边框，
     *  参考主流平台删除历史记录 UI；点击删除 = ST.remove → onChange →
     *  syncEditorChips 移除 DOM；mousedown preventDefault 防失焦） */
    function makeChip(kw) {
      var del = V.utils.el('button', {
        className: 'vshell-st-chip-del',
        title: '删除标签：' + kw,
        'aria-label': '删除标签',
        onmousedown: function (e) { e.preventDefault(); },
        onclick: function (e) {
          e.stopPropagation();
          // 悬停 × 删除：与 Backspace/Delete 一致——先合并前后输入框内容
          // （空格连接）再删胶囊、同步数据（v0.5.6 补齐：此前只 remove 数据）
          removeChipWithMerge(this);
          if (V.searchTags) V.searchTags.remove(kw);
        },
      }, V.utils.el('span', { className: 'codicon codicon-close' }));
      return V.utils.el('span', {
        className: 'vshell-st-chip',
        contenteditable: 'false',
        'data-kw': kw,
        title: kw,
      }, [
        V.utils.el('span', { className: 'vshell-st-chip-name' }, kw),
        del,
      ]);
    }
    /** 编辑器内胶囊与 searchTags 列表同步：列表没有的胶囊移除（面板删除/清空来源） */
    function syncEditorChips() {
      var ks = V.searchTags ? V.searchTags.list() : [];
      Array.prototype.slice.call(editor.querySelectorAll('.vshell-st-chip')).forEach(function (chip) {
        if (ks.indexOf(chip.getAttribute('data-kw')) === -1) chip.remove();
      });
    }
    /** 初始填充：已存在的搜索标签渲染为胶囊；布局 = 交替 [窄输入][胶囊]... + 末尾自适应输入框 */
    function seedEditor() {
      var ks = V.searchTags ? V.searchTags.list() : [];
      ks.forEach(function (kw) {
        editor.appendChild(makeInput(false));
        editor.appendChild(makeChip(kw));
      });
      editor.appendChild(makeInput(true));
      refreshEmptyState();
    }
    /** Enter 语义（v0.3.42 用户需求：搜索按钮按下 = 单独按 Enter）：
     *  ctrl=false → 全量封装所有输入框的自由文本为胶囊 + 跳聚合搜索；
     *  ctrl=true  → 只封装当前输入框（不跳转）。键盘与按钮共用同一实现。 */
    function handleEnter(ctrl, inp) {
      var list = ctrl
        ? [inp]
        : Array.prototype.slice.call(editor.querySelectorAll('.vshell-st-input'));
      list.forEach(function (it) {
        if (!it) return;
        var kw = it.value.trim();
        if (!kw) return;
        wrapInput(it, kw);            // 先插胶囊（onChange 补齐查重 → 不重复插）
        var added = V.searchTags.add(kw);
        it.value = '';
        if (!it.classList.contains('is-last')) it.style.width = '';
        if (added) V.toast.ok('已添加搜索标签：' + kw);
        else V.toast.info('搜索标签已存在：' + kw);
      });
      if (!ctrl) {
        V.router.nav('/tagsearch');
        editor.blur();
      }
    }
    /** 搜索按钮（v0.3.42）：按下 = 单独按 Enter——封装自由文本 + 跳聚合搜索。
     *  不再走 doSearch（普通检索 /search?q=），与键盘行为完全一致 */
    function doSearch() {
      var active = document.activeElement;
      var inp = (active && active.classList && active.classList.contains('vshell-st-input'))
        ? active
        : editor.querySelector('.vshell-st-input.is-last');
      handleEnter(false, inp);
    }
    /** 搜索标签面板（v0.3.41 用户拍板：放弃拼接，走覆盖路线）：
     *  聚焦搜索框 → 弹出整体浮层（.vshell-nav-popover）覆盖原搜索框位置——
     *  编辑器 + 清空/分隔/搜索按钮移入浮层头部（DOM 移动保留事件绑定与焦点），
     *  tag 快捷列表在浮层 body；关闭时全部移回搜索框，浮层移除。
     *  一个完整卡片（surface-background 底 + sideBar-border 框 + shadow-lg），
     *  无拼接边界，无分割线问题 */
    var tagPop = null;
    var popover = null;
    var popTimer = null;
    function openTagPop() {
      if (popover) {
        // v0.3.41 用户需求：消失动画期间重新聚焦 → 取消消失（浮层重新可见）
        if (popover.__leaving) {
          popover.__leaving = false;
          popover.classList.remove('vshell-nav-popover-leaving');
          if (popTimer) { clearTimeout(popTimer); popTimer = null; }
        }
        return;
      }
      // v0.3.41 修复（CDP 实测复现）：创建浮层时若焦点在 input（用户正在点击
      // 搜索框），下面 head.appendChild(editor) 会让 input 短暂脱离文档 →
      // 浏览器触发 blur/focusout → 120ms 后浮层被误关。先记录焦点归属，
      // 移动完成后重新聚焦（focusin → openTagPop guard 已存在，不会重开；
      // focusout 守卫看到 activeElement 在浮层内 → 不关闭）
      var hadFocus = editor.contains(document.activeElement);
      // v0.3.61 用户反馈：未展开点击搜索框时焦点总跳到第一个输入框——
      // 恢复焦点必须记住具体是哪个输入框（点击末尾框/胶囊后邻框都各自保持）
      var focusedInp = hadFocus && document.activeElement && document.activeElement.tagName === 'INPUT'
        ? document.activeElement : null;
      // 创建浮层（挂 searchBox 下，absolute 覆盖其位置）
      popover = V.utils.el('div', { className: 'vshell-nav-popover' }, [
        V.utils.el('div', { className: 'vshell-nav-popover-head' }),
        V.utils.el('div', { className: 'vshell-nav-popover-body' }),
      ]);
      searchBox.appendChild(popover);
      // 编辑器 + 清空移入浮层头部（焦点跟随、事件不丢）；v0.3.48 搜索按钮
      // 在头部最右（与搜索框等高）；v0.3.54 用户需求：去除内搜索框外包盒子
      // （.vshell-popover-searchbox）——控件直接放 head，背景由卡片提供
      var head = popover.querySelector('.vshell-nav-popover-head');
      head.appendChild(editor);
      head.appendChild(clearBtn);
      head.appendChild(divider);     // v0.3.62：清空与搜索按钮之间恢复竖分割线
      head.appendChild(searchBtn);
      // 移动完成后恢复焦点（若原本在编辑器内）——恢复原输入框而非首个
      if (hadFocus) {
        var inp = focusedInp || editor.querySelector('.vshell-st-input');
        if (inp) inp.focus();
      }
      // tag 快捷列表（v0.3.24：面板内任何 mousedown 阻止默认行为——防失焦关闭）
      tagPop = V.utils.el('div', { className: 'vshell-nav-tagpop' });
      tagPop.addEventListener('mousedown', function (e) { e.preventDefault(); });
      renderTagPop();
      popover.querySelector('.vshell-nav-popover-body').appendChild(tagPop);
      // v0.3.41 修复：浮层内点击 input 之外的元素（搜索/清空按钮、空白）时
      // mousedown 默认把焦点抢到可聚焦元素 → input 失焦 → focusout 误关浮层。
      // 委托：input 允许聚焦（正常输入），其余一律阻止默认（焦点保持 input）
      popover.addEventListener('mousedown', function (e) {
        if (e.target && e.target.closest && e.target.closest('.vshell-st-input')) return;
        e.preventDefault();
      });
    }
    function closeTagPop() {
      if (!popover) return;
      if (popover.__leaving) return;   // 已在消失动画中
      // v0.3.41 用户需求：消失动画——先播 leaving（140ms 淡出上移），
      // 动画结束后移回元素并移除浮层；动画期间重新聚焦（openTagPop）
      // 会取消消失
      popover.__leaving = true;
      popover.classList.add('vshell-nav-popover-leaving');
      popTimer = setTimeout(finishClosePop, 150);
    }
    function finishClosePop() {
      popTimer = null;
      if (!popover) return;
      // 元素移回搜索框（保持原顺序 [editor][clearBtn][divider][searchBtn]）：
      // editor 插到 searchBox 首位——参考节点用 firstChild（浮层自身，必然在
      // 容器内），杜绝 insertBefore 抛 NotFoundError（clearBtn 可能不在
      // searchBox 的状态错位）；clear/divider/searchBtn 依次 append 到末尾
      try {
        if (editor.parentNode !== searchBox) searchBox.insertBefore(editor, searchBox.firstChild);
        [clearBtn, divider, searchBtn].forEach(function (el) {
          if (el && el.parentNode !== searchBox) searchBox.appendChild(el);
        });
      } catch (e) {
        // 容错兜底：尽力恢复，绝不让浮层残留
        try { searchBox.appendChild(editor); } catch (e2) {}
        [clearBtn, searchBtn].forEach(function (el) {
          try { if (el && el.parentNode !== searchBox) searchBox.appendChild(el); } catch (e3) {}
        });
      }
      popover.remove();
      popover = null;
      tagPop = null;
    }
    function renderTagPop() {
      if (!tagPop) return;
      tagPop.innerHTML = '';
      // v0.3.25：面板只显示角色快捷区——当前搜索胶囊只在搜索栏编辑器内
      // 展示（与自由文本共同布局，用户需求），不再在面板中重复列出
      // v0.5.0：标签 → 角色（V.characters）
      var tags = V.characters && V.characters.list ? V.characters.list() : [];
      var sec = V.utils.el('div', { className: 'vshell-nav-tagpop-sec' });
      if (!tags.length) {
        sec.appendChild(V.utils.el('div', { className: 'vshell-nav-tagpop-empty' },
          '暂无角色。可在导航栏「角色」面板中添加。'));
      } else {
        var tagList = V.utils.el('div', { className: 'vshell-nav-tagpop-list' });
        tags.forEach(function (t) {
          var name = (t && t.name) || String(t || '');
          var chip = V.utils.el('span', {
            className: 'vshell-nav-tagpop-chip',
            title: '添加为搜索胶囊：' + name,
          }, [
            V.utils.el('span', { className: 'codicon codicon-add vshell-nav-tagpop-addicon' }),
            V.utils.el('span', { className: 'vshell-nav-tagpop-chip-name' }, name),
          ]);
          chip.addEventListener('click', function () {
            if (!V.searchTags) return;
            if (V.searchTags.add(name)) V.toast.ok('已添加搜索标签：' + name);
            else V.toast.info('搜索标签已存在：' + name);
          });
          tagList.appendChild(chip);
        });
        sec.appendChild(tagList);
      }
      tagPop.appendChild(sec);
    }
    // 搜索标签变更 → 面板实时刷新 + 编辑器胶囊同步；
    // v0.3.26：无条件补齐缺失胶囊（quickAdd 点击底部 tag 时编辑器聚焦，
    // 原「未聚焦才补齐」条件导致搜索框内不显示——用户反馈）；
    // 新胶囊插在末尾自适应输入框前（维持输入框/胶囊交替布局）
    var offTagPop = V.searchTags ? V.searchTags.onChange(function () {
      renderTagPop();
      syncEditorChips();
      var ks = V.searchTags ? V.searchTags.list() : [];
      ks.forEach(function (kw) {
        var q = '.vshell-st-chip[data-kw="' + kw.replace(/"/g, '\\"') + '"]';
        if (!editor.querySelector(q)) {
          // v0.3.29：末尾输入框也在盒子内——参考节点用 meOf（盒子）而非 input
          var lastInp = editor.querySelector('.vshell-st-input.is-last');
          var lastPos = lastInp ? meOf(lastInp) : null;
          if (lastPos) {
            editor.insertBefore(makeInput(false), lastPos);
            editor.insertBefore(makeChip(kw), lastPos);
          } else {
            editor.appendChild(makeInput(false));
            editor.appendChild(makeChip(kw));
          }
        }
      });
      refreshEmptyState();
    }) : null;
    var searchBtn = V.utils.el('button', {
      className: 'vshell-nav-search-btn',
      title: '搜索',
      'aria-label': '搜索',
      onclick: doSearch,
    }, V.utils.el('span', { className: 'codicon codicon-search' }));
    // v0.3.25：清空按钮（×）+ VS Code Modern 分隔竖线——清空所有自由文本与胶囊；
    // mousedown 阻止默认（防编辑器失焦），点击后焦点留在编辑器
    var clearBtn = V.utils.el('button', {
      className: 'vshell-nav-clear',
      title: '清空搜索内容',
      'aria-label': '清空搜索内容',
      onmousedown: function (e) { e.preventDefault(); },
      onclick: clearEditor,
    }, V.utils.el('span', { className: 'codicon codicon-close' }));
    // v0.3.62 用户需求：清空按钮与搜索按钮之间恢复竖分割线（v0.3.48 曾移除）
    var divider = V.utils.el('span', { className: 'vshell-nav-divider' });
    /** 清空：所有搜索标签（数据 + 编辑器胶囊）与自由文本 */
    function clearEditor() {
      if (V.searchTags) V.searchTags.clear();   // onChange → 面板刷新 + 编辑器胶囊同步移除
      editor.innerHTML = '';                    // 清自由文本与胶囊 DOM
      editor.appendChild(makeInput(true));      // 重建唯一自适应输入框
      refreshEmptyState();
    }
    var searchBox = V.utils.el('div', { className: 'vshell-nav-search' }, [
      editor,
      clearBtn,
      divider,
      searchBtn,
    ]);
    seedEditor();

    // 右：待看/收藏
    // v0.5.6 用户需求：导航栏右侧按钮去除中文，只保留图标（语义走 title/aria-label）
    var watchBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/watchlist',
      title: '待看 / 收藏',
      'aria-label': '待看收藏',
    }, V.utils.el('span', { className: 'codicon codicon-bookmark' }));

    // 右：观看历史（v0.6.193 用户需求：分源存储 + 聚合展示，独立页 #/history）
    var histBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/history',
      title: '观看历史',
      'aria-label': '观看历史',
    }, V.utils.el('span', { className: 'codicon codicon-history' }));

    // 右：收藏（独立页 #/fav，用户需求：收藏与待看分开）
    var favBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/fav',
      title: '收藏',
      'aria-label': '收藏',
    }, V.utils.el('span', { className: 'codicon codicon-heart' }));

    // 右：角色列表（v0.1.9 tag 系统 → v0.5.0 角色化 →
    // v0.5.6 第十一轮：点击打开**角色列表**浮窗而非角色管理；
    // v0.6.147 用户需求：角色列表改为**独立页** #/characters，此处只做导航）
    var tagBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/characters',
      title: '角色列表',
      'aria-label': '角色列表',
    }, V.utils.el('span', { className: 'codicon codicon-tag' }));

    // 右：黑名单（v0.3.97 用户拍板：独立页面 #/blacklist，列表/墙/刷三视图）
    var blackBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/blacklist',
      title: '黑名单',
      'aria-label': '黑名单',
    }, V.utils.el('span', { className: 'codicon codicon-circle-slash' }));

    // 右：卡片布局切换（v0.3.36：标准网格 / 封面布局 自由选择，持久化）
    // 图标语义：显示「点击后的目标布局」——standard 时显示布局图标（codicon-layout），
    // cover 时显示封面媒体图标（codicon-file-media \eaea）——
    // v0.3.97 用户反馈 \ea8a(array) 与模式按钮重复，重新拟定四图标互斥：
    //   布局按钮：standard→layout \ebeb / cover→file-media \eaea
    //   模式按钮：feed→play-circle \eba6 / wall→array \ea8a
    function layoutIcon() { return V.wall.layout() === 'cover' ? 'codicon-file-media' : 'codicon-layout'; }
    function layoutTitle() { return V.wall.layout() === 'cover' ? '切换到标准布局' : '切换到封面布局'; }
    var layoutBtn = V.utils.el('button', {
      className: 'vshell-nav-btn vshell-nav-layout vshell-nav-dock-btn',
      type: 'button',
      title: layoutTitle(),
      'aria-label': layoutTitle(),
    }, [V.utils.el('span', { className: 'codicon ' + layoutIcon() })]);
    layoutBtn.addEventListener('click', function () {
      V.wall.toggleLayout();
      // 图标/提示随当前布局刷新（墙页经 V.wall.onLayoutChange 重渲染）
      var ic = layoutBtn.querySelector('.codicon');
      ic.className = 'codicon ' + layoutIcon();
      layoutBtn.setAttribute('title', layoutTitle());
      layoutBtn.setAttribute('aria-label', layoutTitle());
    });
    // 布局被外部改变（V.wall.setLayout / 未来功能）时同步按钮图标
    // （navbar 全局单例只渲染一次，订阅一次即可，无需注销）
    V.wall.onLayoutChange(function () {
      var ic = layoutBtn.querySelector('.codicon');
      ic.className = 'codicon ' + layoutIcon();
      layoutBtn.setAttribute('title', layoutTitle());
      layoutBtn.setAttribute('aria-label', layoutTitle());
    });

    /* v0.6.187 用户需求：「顶部的切换视频墙卡片按钮只在显示了视频墙时显示」。
       这个按钮切的是**视频墙卡片布局**（标准/封面）——详情页、抖音刷、我的、
       设置、本地文件夹总览等没有墙的页面上一律隐藏（不占位，搜索框照旧居中）。
       判据 = 页面上确实有 .vshell-wall；墙是页面 mount 之后数据到货才建的，
       所以除路由变化时查一次，墙组件建墙时也会回调这里（components/wall.js、
       pages/role.js），另加两次延迟兜底（见 syncActive 的 hashchange 包装）。 */
    var layoutSyncTimers = [];
    var layoutHideTimer = null;
    function layoutWanted() { return !!document.querySelector('.vshell-wall'); }
    function layoutRouteName() {
      try { return (V.router.resolve(location.hash || '#/') || {}).name || ''; } catch (e) { return ''; }
    }
    /* ★★v0.6.203 用户需求：「从视频墙点到详情页，新按钮先出现、旧按钮后消失，
       我希望是同时的动画」——**本路由根本没有墙**时立刻收起（与右钮的出现动画
       同帧开始），不再等 320ms 防闪断延迟。
       判据来自实测（`_e_wallroute_clean.js`：每个路由都从无墙页 /settings 出发、
       停留 2.5s 后数 .vshell-wall，并核对墙的宿主 .vshell-page 类名）：
         无墙 = video / feed / settings / characters / role / mine / downloads
         有墙 = home / category / watchlist / history / search / blacklist / local(内容层)
       `local`（文件夹总览无墙、内容层有墙）与 `searchtags`（无标签时无墙、有标签有墙）
       都**故意不列入**——它们走下面的 320ms 延迟兜底，避免「进页面先收起、墙来了又弹回」。*/
    // ★★v0.6.251 用户报告：「角色页顶部导航栏不显示切换卡片布局按钮」——`role` 原被
    // 列进无墙名单（v0.6.203 那次实测把角色页判成没墙），但角色页**确实有墙**
    // （renderMerged 建的 .vshell-role-gridhost > .vshell-wall，本会话多次取证），
    // 于是这个早退分支把 syncLayoutBtn 的显示逻辑短路了。现已移出名单，
    // 角色页改为走通用判据：页面上有 .vshell-wall 就显示。
    var NO_WALL_ROUTES = {
      video: 1, feed: 1, settings: 1, characters: 1, mine: 1, downloads: 1,
    };
    syncLayoutBtn = function () {
      var apply = function () {
        if (NO_WALL_ROUTES[layoutRouteName()]) {
          // 路由本身没有墙（详情/抖音刷/设置…）→ 立刻收起，与右钮出现同帧
          if (layoutHideTimer) { clearTimeout(layoutHideTimer); layoutHideTimer = null; }
          setNavBtnShown(layoutBtn, false);
          return;
        }
        if (layoutWanted()) {
          // 立即显示（并打断进行中的隐藏）——墙重建期间按钮不再闪断
          if (layoutHideTimer) { clearTimeout(layoutHideTimer); layoutHideTimer = null; }
          setNavBtnShown(layoutBtn, true);
        } else if (!layoutHideTimer) {
          /* ★v0.6.201 延迟 320ms 再隐藏：切换卡片布局会**重建墙**，`wall.grid()`
             又是在把 .vshell-wall 挂进文档**之前**回调这里（components/wall.js:59）
             → 那一瞬查不到墙。立即隐藏 = 用户看到的「点一下按钮先消失、再冒出一个
             新按钮」（实测 display:none 持续 ~380ms，期间墙其实一直在）。
             隐藏期间墙若回来就取消 —— 同一颗按钮，只换图标。 */
          layoutHideTimer = setTimeout(function () {
            layoutHideTimer = null;
            if (!layoutWanted() && !NO_WALL_ROUTES[layoutRouteName()]) {
              setNavBtnShown(layoutBtn, false);
            }
          }, 320);
        }
      };
      apply();
      /* v0.6.198：墙是**数据到货后**才建的；冷启直接落在主页时初次调用也看不到墙。
         每次调用自带 3 次延迟自检（幂等、无轮询），避免「该出现的按钮不出现」。 */
      layoutSyncTimers.forEach(function (t) { clearTimeout(t); });
      layoutSyncTimers = [
        setTimeout(apply, 400),
        setTimeout(apply, 1500),
        setTimeout(apply, 4000),
      ];
    };
    syncLayoutBtn();

    // 右：本地视频（v0.5.6 第十二轮需求 2：批量导入本地视频数据源）
    var localBtn = V.utils.el('button', {
      className: 'vshell-nav-btn',
      type: 'button',
      title: '本地视频',
      'aria-label': '本地视频',
      onclick: function () {
        // v0.6.128 用户需求：本地视频改用独立页面（#/local）——
        // 导入/管理浮窗由页面内的按钮打开（V.localPanel 不变）
        if (V.router && V.router.nav) V.router.nav('/local');
        else if (V.localPanel && V.localPanel.open) V.localPanel.open();
      },
    }, V.utils.el('span', { className: 'codicon codicon-file-media' }));

    // 右：下载管理
    var dlBtn = V.utils.el('a', {
      className: 'vshell-nav-btn',
      href: '#/downloads',
      title: '下载管理',
      'aria-label': '下载管理',
    }, V.utils.el('span', { className: 'codicon codicon-cloud-download' }));

    // 右：设置（v0.5.6 用户需求：导航栏右侧设置按钮，最右端；
    // v0.5.12 用户需求：设置不再浮窗 → 页面 #/settings）
    var settingsBtn = V.utils.el('a', {
      className: 'vshell-nav-btn vshell-nav-settings',
      href: '#/settings',
      title: '设置',
      'aria-label': '设置',
    }, V.utils.el('span', { className: 'codicon codicon-gear' }));

    // 中部组合（v0.6.143：主页按钮已移除，中部只剩搜索框，仍整体居中）
    var center = V.utils.el('div', { className: 'vshell-nav-center' }, [
      searchBox,
    ]);

    // v0.3.97 用户需求：标题栏左侧新增「抖音刷 / 视频墙」全局模式切换按钮
    // （受影响页面：主页/搜索/待看/收藏/黑名单；统一默认墙——用户拍板）
    // v0.6.162 用户拍板：视频列表只显示视频墙 → 顶栏的「抖音刷/视频墙」切换
    // 按钮（原 modeBtn + modeIcon/modeTitle/syncModeUI）整块移除；抖音刷改为
    // 从视频详情页进入的独立页（#/feed，见 pages/feedview.js）。
    // 由此布局按钮（layoutBtn）恒显示——不再有 feed 模式需要隐藏它。

    // v0.3.49 用户需求：布局/模式按钮放左端——v0.3.50 澄清：在 VShell logo
    // 的右边（brand 之后）；v0.5.6：深浅色按钮已移除（设置面板「主题」项
    // 承担切换，用户需求）→ 左端顺序 brand, mode, layout
    // v0.6.139 用户需求（UI 重构）：右端 7 个按钮不再留在顶栏——
    //   桌面端 → 左侧导航栏 .vshell-sidebar（图标 + 文字，常驻）；
    //   移动端 → 悬浮圆角底栏 .vshell-nav-bottombar（只留「主页 / 我的」，
    //   待看/收藏/本地/下载/黑名单/角色/设置 聚合进「我的」页 #/mine）。
    //   旧的顶部右端按钮组 .vshell-nav-actions 退役。
    nav.appendChild(brand);
    /* v0.6.211 用户需求：「桌面端将详情页返回按钮升级为全页面路由导航，只要按下
       这个按钮就能回到上一个页面，同时添加一个效果与此按钮相反的按钮，这两个
       按钮显示为左右箭头，显示在导航栏中」。
       → 品牌右侧放一对路由历史箭头：← 回上一个页面 / → 回到被回退掉的下一个
       页面（canBack/canForward 见 core/router.js 的路由栈镜像）。历史到头时
       按钮**置灰不可点但仍占位**（位置稳定，不像「卡片布局」那样收放跳位）；
       移动端整对收起（用户要求移动端不显示返回按钮，见 responsive.css ≤768）。 */
    backArrowBtn = V.utils.el('button', {
      className: 'vshell-nav-btn vshell-nav-hist-btn vshell-nav-hist-back',
      type: 'button', title: '返回上一个页面', 'aria-label': '返回上一个页面',
    }, [V.utils.el('span', { className: 'codicon codicon-arrow-left' })]);
    fwdArrowBtn = V.utils.el('button', {
      className: 'vshell-nav-btn vshell-nav-hist-btn vshell-nav-hist-fwd',
      type: 'button', title: '前进到下一个页面', 'aria-label': '前进到下一个页面',
    }, [V.utils.el('span', { className: 'codicon codicon-arrow-right' })]);
    backArrowBtn.addEventListener('click', function () {
      if (backArrowBtn.disabled) return;
      /* v0.6.211：原详情页浮动返回按钮的「返回要恢复原页滚动位置」语义搬到这里
         （app.js 的 render 读 window.__VS_KEEP_SCROLL__ 决定是否恢复目标页滚动）——
         历史导航（← 与 →）都算「回到已看过的页面」，两边都恢复。 */
      window.__VS_KEEP_SCROLL__ = true;
      try { V.router.back(); } catch (e) { /* noop */ }
      syncHistBtns();   // 立刻反映（hashchange 还会再同步一次）
    });
    fwdArrowBtn.addEventListener('click', function () {
      if (fwdArrowBtn.disabled) return;
      window.__VS_KEEP_SCROLL__ = true;
      try { V.router.forward(); } catch (e) { /* noop */ }
      syncHistBtns();
    });
    histBox = V.utils.el('div', { className: 'vshell-nav-hist' }, [backArrowBtn, fwdArrowBtn]);
    nav.appendChild(histBox);
    nav.appendChild(layoutBtn);
    nav.appendChild(center);

    // ---- v0.6.170 用户需求：取消系统标题栏，三键放到自绘导航栏右上角 ----
    // 只在带窗口的桌面壳渲染：flutter-adapter.js 的 __VS_PLATFORM__.win 仅在
    // Windows WebView2 下非 null（Android/浏览器为 null → 整块跳过）。
    // 拖动区 = 导航栏空白处（按下非交互元素 → 原生 startDragging，等价系统标题栏拖动），
    // 双击 = 最大化/还原；最大化状态由 Dart（main.dart 的 _pushWinState）经
    // window.__VS_WIN_STATE__(bool) 推回来换图标。
    var winApi = (window.__VS_PLATFORM__ && window.__VS_PLATFORM__.win) || null;
    // v0.6.171：三键容器**先不挂**——它必须在 crossBtn 之后 append，
    // 否则 DOM 顺序变成 [搜索框, 三键, 切换键]，详情↔抖音刷 的切换键
    // 被挤到三键右边（用户报「切换按钮位置不对了」）。
    var winCtl = null;
    if (winApi) {
      var maxIcon = V.utils.el('span', { className: 'codicon codicon-chrome-maximize' });
      var maxBtn = V.utils.el('button', {
        className: 'vshell-win-btn vshell-win-max', type: 'button',
        title: '最大化', 'aria-label': '最大化',
      }, [maxIcon]);
      var minBtn = V.utils.el('button', {
        className: 'vshell-win-btn vshell-win-min', type: 'button',
        title: '最小化', 'aria-label': '最小化',
      }, [V.utils.el('span', { className: 'codicon codicon-chrome-minimize' })]);
      var closeBtn = V.utils.el('button', {
        className: 'vshell-win-btn vshell-win-close', type: 'button',
        title: '关闭', 'aria-label': '关闭',
      }, [V.utils.el('span', { className: 'codicon codicon-chrome-close' })]);
      function applyMax(max) {
        maxIcon.className = 'codicon ' + (max ? 'codicon-chrome-restore' : 'codicon-chrome-maximize');
        var t = max ? '向下还原' : '最大化';
        maxBtn.setAttribute('title', t);
        maxBtn.setAttribute('aria-label', t);
      }
      minBtn.addEventListener('click', function (e) { e.stopPropagation(); winApi.minimize(); });
      maxBtn.addEventListener('click', function (e) { e.stopPropagation(); winApi.toggleMax(); });
      closeBtn.addEventListener('click', function (e) { e.stopPropagation(); winApi.close(); });
      // 拖动/双击只在导航栏的**非交互**区域生效（按钮/搜索框/链接除外）
      function isInteractive(t) {
        while (t && t !== nav) {
          var tag = (t.tagName || '').toLowerCase();
          if (tag === 'button' || tag === 'input' || tag === 'a' || tag === 'select') return true;
          if (t.classList && (t.classList.contains('vshell-win-btn')
            || t.classList.contains('vshell-nav-search')
            || t.classList.contains('vshell-nav-cross'))) return true;
          t = t.parentNode;
        }
        return false;
      }
      nav.addEventListener('mousedown', function (e) {
        if (e.button !== 0 || isInteractive(e.target)) return;
        winApi.startDrag();
      });
      nav.addEventListener('dblclick', function (e) {
        if (isInteractive(e.target)) return;
        winApi.toggleMax();
      });
      window.__VS_WIN_STATE__ = applyMax;
      try { winApi.isMaximized().then(function (m) { applyMax(!!m); }).catch(function () {}); } catch (e) { /* noop */ }
      nav.classList.add('has-win-controls');
      winCtl = V.utils.el('div', { className: 'vshell-win-controls' }, [minBtn, maxBtn, closeBtn]);
    }

    /* v0.6.163 用户需求：详情页 ↔ 抖音刷 的切换按钮放**标题栏**——
       只在 #/video 与 #/feed 两种上下文显示（其余路由整颗隐藏，不占位）。
       视频→刷：优先用详情页登记的 V.detailCtx（组卡解析出的真实成员源只有
       详情页知道），否则退回路由参数；刷→视频：用 feed 路由的 key（已含源前缀）。 */
    crossBtn = V.utils.el('button', {
      className: 'vshell-nav-btn vshell-nav-cross vshell-nav-dock-btn',
      type: 'button',
    });
    crossBtn.addEventListener('click', function () {
      var r = V.router.resolve(location.hash || '#/');
      if (r.name === 'video') {
        var ctx = V.detailCtx || null;
        var csrc = (ctx && ctx.src) || r.params.src || null;
        var cid = (ctx && ctx.id) || r.params.id || '';
        var pre = (csrc && csrc !== 'local' && csrc !== 'grp') ? csrc + ':' : '';
        V.router.nav('/feed/' + encodeURIComponent(pre + cid));
      } else if (r.name === 'feed') {
        // v0.6.182：刷页滑动时会把当前屏 replaceState 回 URL（pages/feedview.js 的 onSlide
        // → publishCurrent），所以 r.params.key 已经是当前屏那条；V.feedCurrent 作兜底
        //（replaceState 被拒 / 极端时序下 URL 还没跟上时用）。修的是用户报的
        //「刷到下一个再切回详情，回到的却是第一条」。
        var fc = (V.feedCurrent && (Date.now() - V.feedCurrent.ts) < 60000) ? V.feedCurrent : null;
        var fpre = (fc && fc.src && fc.src !== 'local' && fc.src !== 'grp') ? fc.src + ':' : '';
        var key = r.params.key || (fc ? (fpre + fc.id) : '');
        if (key) V.router.nav('/video/' + encodeURIComponent(key));
      }
    });
    nav.appendChild(crossBtn);
    // v0.6.171：三键永远挂在最后（最右）。顺序 = [品牌, 布局, 搜索框, 切换键, 三键]
    if (winCtl) nav.appendChild(winCtl);

    var sidebarHome = V.utils.el('a', {
      className: 'vshell-sidebar-item',
      href: '#/',
      title: '主页',
      'aria-label': '主页',
      'data-route': '/',
    }, [
      V.utils.el('span', { className: 'codicon codicon-home' }),
      V.utils.el('span', { className: 'vshell-sidebar-label' }, '主页'),
    ]);

    // [元素, 文字, 路由]（路由 '' = 不参与高亮——v0.6.147 起角色也是独立页，
    // 故全项都有路由）
    var SIDEBAR_ITEMS = [
      [sidebarHome, '主页', '/'],
      [tagBtn, '角色', '/characters'],
      [watchBtn, '待看', '/watchlist'],
      [histBtn, '观看历史', '/history'],
      [favBtn, '收藏', '/fav'],
      [blackBtn, '黑名单', '/blacklist'],
      [localBtn, '本地视频', '/local'],
      [dlBtn, '下载管理', '/downloads'],
      [settingsBtn, '设置', '/settings'],
    ];
    var sidebar = V.utils.el('aside', { className: 'vshell-sidebar' });
    // 图标统一：顶栏「角色列表」原用 tag 图标（工具栏语义），左栏与
    // 「我的」页一致改为 account（人物语义）
    var SIDEBAR_ICON_FIX = { '角色': 'codicon-account' };
    SIDEBAR_ITEMS.forEach(function (it) {
      var el = it[0], label = it[1], route = it[2];
      if (el === sidebarHome) { sidebar.appendChild(el); return; }   // 主页项已建好
      el.className = 'vshell-sidebar-item';       // 顶栏图标按钮 → 左栏行样式
      el.setAttribute('aria-label', label);
      if (route) el.setAttribute('data-route', route);
      if (SIDEBAR_ICON_FIX[label]) {
        var ic = el.querySelector('.codicon');
        if (ic) ic.className = 'codicon ' + SIDEBAR_ICON_FIX[label];
      }
      el.appendChild(V.utils.el('span', { className: 'vshell-sidebar-label' }, label));
      if (route === '/settings') {
        sidebar.appendChild(V.utils.el('div', { className: 'vshell-sidebar-divider' }));
      }
      sidebar.appendChild(el);
    });
    // ---- v0.6.145 用户需求：侧栏「宽栏 / 窄栏」切换 ----
    // 宽栏 168px（图标+文字）/ 窄栏 56px（纯图标，靠 title 提示）。
    // 状态持久化在 store 键 sidebarCollapsed（非会话缓存类 → 跨进程保留）；
    // 内容区让位由 components.css 的 body.vshell-rail-narrow 规则接管
    // （只在 ≥769px 生效；≤768 侧栏本就 display:none）。
    var SIDEBAR_COLLAPSED_KEY = 'sidebarCollapsed';
    var sidebarToggle = V.utils.el('button', {
      className: 'vshell-sidebar-item vshell-sidebar-toggle',
      type: 'button', title: '收起侧栏', 'aria-label': '收起侧栏',
    }, [
      V.utils.el('span', { className: 'codicon codicon-chevron-left' }),
      V.utils.el('span', { className: 'vshell-sidebar-label' }, '收起'),
    ]);
    function applySidebarMode(collapsed) {
      collapsed = !!collapsed;
      sidebar.classList.toggle('is-narrow', collapsed);
      document.body.classList.toggle('vshell-rail-narrow', collapsed);
      var ic = sidebarToggle.querySelector('.codicon');
      var lb = sidebarToggle.querySelector('.vshell-sidebar-label');
      if (ic) {
        ic.className = 'codicon ' +
          (collapsed ? 'codicon-chevron-right' : 'codicon-chevron-left');
      }
      if (lb) lb.textContent = collapsed ? '展开' : '收起';
      var t = collapsed ? '展开侧栏' : '收起侧栏';
      sidebarToggle.setAttribute('title', t);
      sidebarToggle.setAttribute('aria-label', t);
    }
    sidebarToggle.addEventListener('click', function () {
      var next = !sidebar.classList.contains('is-narrow');
      try { V.store.set(SIDEBAR_COLLAPSED_KEY, next); }
      catch (e) { /* 存储失败不影响本次切换 */ }
      applySidebarMode(next);
    });
    // v0.6.146 用户需求：切换按钮放侧栏**最上面**（收起/展开是整栏级动作，
    // 不跟在列表尾部）。最终顺序 = [切换按钮, 分隔线, 主页, 角色, …, 分隔线, 设置]
    sidebar.insertBefore(
      V.utils.el('div', { className: 'vshell-sidebar-divider' }), sidebar.firstChild);
    sidebar.insertBefore(sidebarToggle, sidebar.firstChild);
    applySidebarMode(V.store.get(SIDEBAR_COLLAPSED_KEY) === true);
    sidebarEl = sidebar;

    // 移动端悬浮底栏（桌面 display:none；≤768px 见 responsive.css）
    bottombarEl = V.utils.el('div', { className: 'vshell-nav-bottombar' }, [
      V.utils.el('a', {
        className: 'vshell-nav-pill-item', href: '#/', title: '主页',
        'aria-label': '主页', 'data-route': '/',
      }, [
        V.utils.el('span', { className: 'codicon codicon-home' }),
        V.utils.el('span', { className: 'vshell-nav-pill-label' }, '主页'),
      ]),
      // v0.6.147 用户需求：底栏 = 主页 / 待看 / 角色 / 我的
      // （下载入口收进「我的」页；角色 = 独立页 #/characters，原浮窗）
      V.utils.el('a', {
        className: 'vshell-nav-pill-item', href: '#/watchlist', title: '待看',
        'aria-label': '待看', 'data-route': '/watchlist',
      }, [
        V.utils.el('span', { className: 'codicon codicon-bookmark' }),
        V.utils.el('span', { className: 'vshell-nav-pill-label' }, '待看'),
      ]),
      V.utils.el('a', {
        className: 'vshell-nav-pill-item', href: '#/characters', title: '角色',
        'aria-label': '角色', 'data-route': '/characters',
      }, [
        V.utils.el('span', { className: 'codicon codicon-account' }),
        V.utils.el('span', { className: 'vshell-nav-pill-label' }, '角色'),
      ]),
      V.utils.el('a', {
        className: 'vshell-nav-pill-item', href: '#/mine', title: '我的',
        'aria-label': '我的', 'data-route': '/mine',
      }, [
        V.utils.el('span', { className: 'codicon codicon-person' }),
        V.utils.el('span', { className: 'vshell-nav-pill-label' }, '我的'),
      ]),
    ]);

    /* v0.6.204 用户需求「高亮在导航条内各个按钮切换时要有动画」：
       高亮背景由这颗**绝对定位的指示器**绘制，切页时 transform/width 过渡
       → 高亮从旧按钮滑到新按钮（条目自身只改颜色，见 responsive.css）。
       is-init 首帧抑制过渡（否则会从 x=0 滑过来），is-hidden 无高亮项时淡出。 */
    pillInd = V.utils.el('span', {
      className: 'vshell-nav-pill-ind is-hidden', 'aria-hidden': 'true',
    });
    bottombarEl.insertBefore(pillInd, bottombarEl.firstChild);

    /* v0.6.198 用户需求（移动端底部导航重构）：底栏不再是「一条占满宽度的胶囊」，
       而是 **中心导航条 + 左右各一颗圆形按钮** 的三段结构：
         左 = 卡片布局（.vshell-nav-layout，只在页面上有视频墙时出现）
         中 = 主页 / 待看 / 角色 / 我的（.vshell-nav-bottombar，弹性占满）
         右 = 详情 ↔ 抖音刷（.vshell-nav-cross，只在 #/video、#/feed 出现）
       两颗按钮**按需出现**：不显示时（display:none）不占位，导航条 flex:1
       自动拉伸占满整行——不会在左右留下空档（用户明确要求）。
       桌面端整颗 dock 隐藏，两颗按钮留在导航栏原位
       （[品牌, 布局, 搜索框, 切换键, 三键]），由 applyDock 双向搬运 DOM。 */
    dockEl = V.utils.el('div', { className: 'vshell-nav-dock' }, [bottombarEl]);
    applyDock = function () {
      var mobile = !!(window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
      if (mobile) {
        dockEl.appendChild(layoutBtn);      // 左圆钮
        dockEl.appendChild(bottombarEl);    // 中心导航条（顺序：左钮 → 条 → 右钮）
        dockEl.appendChild(crossBtn);       // 右圆钮
      } else {
        nav.insertBefore(layoutBtn, center);
        nav.insertBefore(crossBtn, winCtl || null);
        dockEl.appendChild(bottombarEl);    // 条回到 dock（桌面 dock 整颗 display:none）
      }
    };
    applyDock();

    return nav;
  }

  /** v0.6.163：标题栏「详情 ↔ 抖音刷」切换按钮（仅 #/video 与 #/feed 上下文显示） */
  var crossBtn = null;
  /* v0.6.211：路由历史箭头（← 上一个页面 / → 下一个页面）——render 里创建，
     禁用态由 syncHistBtns() 每次路由变化同步 */
  var histBox = null;
  var backArrowBtn = null;
  var fwdArrowBtn = null;
  /** 单枚箭头按钮的可用/置灰（置灰时仍占位，保持左右箭头位置稳定） */
  function applyHistBtn(el, on) {
    if (!el) return;
    el.disabled = !on;
    el.classList.toggle('is-disabled', !on);
    el.setAttribute('aria-disabled', on ? 'false' : 'true');
  }
  /** v0.6.211：← / → 可用态同步（历史到头 → 置灰）。由 syncActive() 在每次
   *  hash 变化后调用，按钮自身点击后也立即调一次。 */
  function syncHistBtns() {
    var cb = false, cf = false;
    try {
      if (V.router && typeof V.router.canBack === 'function') cb = !!V.router.canBack();
      if (V.router && typeof V.router.canForward === 'function') cf = !!V.router.canForward();
    } catch (e) { /* noop */ }
    applyHistBtn(backArrowBtn, cb);
    applyHistBtn(fwdArrowBtn, cf);
  }
  // v0.6.187：顶栏「卡片布局」按钮的显隐同步（render 里赋值，墙组件也回调它）
  var syncLayoutBtn = function () {};
  function syncCross() {
    if (!crossBtn) return;
    var r = V.router.resolve(location.hash || '#/');
    var toFeed = r.name === 'video';
    var toDetail = r.name === 'feed';
    var showCross = !!(toFeed || toDetail);
    setNavBtnShown(crossBtn, showCross);
    // v0.6.174：切换键留在导航栏左端、与「卡片布局」按钮并排（用户要求），
    // 不再是 v0.6.173 的右对齐——故此处不再打 has-cross 类。
    if (!toFeed && !toDetail) return;
    crossBtn.innerHTML = '';
    crossBtn.appendChild(V.utils.el('span', {
      className: 'codicon ' + (toFeed ? 'codicon-play-circle' : 'codicon-arrow-right'),
    }));
    var label = toFeed ? '抖音刷（视频来源与主页视频墙相同）' : '视频详情';
    crossBtn.setAttribute('title', label);
    crossBtn.setAttribute('aria-label', '切换到' + label);
  }

  /** v0.6.204/208：把高亮指示器对齐到当前激活条目。
   *  ★设计：指示器是**当前高亮按钮的子元素**（`position:absolute; inset:0`），
   *  所以静止态由 CSS 保证永远与按钮同框——圆钮收放把条挤宽、窗口缩放、断点切换
   *  全都不需要 JS 重算（早先「绝对定位在条里 + ResizeObserver 重算」的写法在条
   *  被挤宽时会每帧重定向，CSS 过渡被反复重启 → 高亮「追着跑」爬行；直接落位又会
   *  瞬跳一格，两种都试过）。
   *  切页动画用 FLIP：先量旧框（First）→ 搬进新按钮（Last）→ 用 transform/width
   *  反向补偿（Invert）→ 下一帧清空触发过渡（Play）。 */
  function movePillIndicator(animate) {
    if (!pillInd || !bottombarEl) return;
    var active = bottombarEl.querySelector('.vshell-nav-pill-item.is-active');
    if (!active || !bottombarEl.offsetWidth) {
      pillInd.classList.add('is-hidden');
      return;
    }
    pillInd.classList.remove('is-hidden');
    if (pillInd.parentElement === active) return;   // 已就位（同一条目反复 sync 时不做无谓重排）
    var prev = pillInd.getBoundingClientRect();     // First
    active.appendChild(pillInd);                    // Last（inset:0 → 与新按钮同框）
    if (animate === false) return;                  // 直接就位：交给 CSS 落位即可
    var next = pillInd.getBoundingClientRect();
    if (!prev.width || !next.width || pillInd.parentElement !== active) return;
    pillInd.style.transition = 'none';              // Invert
    pillInd.style.width = prev.width.toFixed(2) + 'px';
    pillInd.style.transform = 'translateX(' + (prev.left - next.left).toFixed(2) + 'px)';
    void pillInd.offsetWidth;                       // 让补偿值生效
    pillInd.style.transition = '';                  // Play（下一帧清空 → 过渡回自然位）
    requestAnimationFrame(function () {
      pillInd.style.transform = '';
      pillInd.style.width = '';
    });
  }

  /** 左栏/底栏当前项高亮（hash 变化同步；详情/分类等路由不点亮任何项） */
  function syncActive() {
    var h = (location.hash || '#/').replace(/^#/, '');
    var path = h.split('?')[0] || '/';
    var items = document.querySelectorAll(
      '.vshell-sidebar-item[data-route], .vshell-nav-pill-item[data-route]');
    Array.prototype.forEach.call(items, function (el) {
      var r = el.getAttribute('data-route');
      var on = r === path || (r !== '/' && path.indexOf(r) === 0);
      el.classList.toggle('is-active', !!on);
    });
    movePillIndicator(true);   // ★v0.6.204：高亮滑到新条目（无高亮项 → 淡出）
    syncCross();
    syncHistBtns();            // ★v0.6.211：路由历史箭头可用态（← / → 置灰）
  }

  function mount(container) {
    if (!root) {
      root = render();
      // 左栏 / 悬浮底栏挂 body 直系：navbar 的 backdrop-filter 会创建
      // containing block，fixed 后代相对 navbar 而非视口（旧底部工具条
      // "不在屏幕底部"的根因）。桌面用左栏、移动端用底栏，互斥显示。
      if (sidebarEl) document.body.appendChild(sidebarEl);
      // v0.6.198：挂 dock（内含中心导航条 + 两颗圆钮），不再是光秃秃的底栏
      if (dockEl) document.body.appendChild(dockEl);
      /* v0.6.208：指示器挂进「当前高亮按钮」内部（inset:0）→ 静止态由 CSS 保证
         永远对齐，**不需要** ResizeObserver 重算（早先的绝对定位方案在条被圆钮
         挤宽时会每帧重定向，把过渡反复重启成「高亮追着跑」）。 */
      if (V.router && typeof V.router.onHistory === 'function') {
        // v0.6.211：路由历史按钮的可用态**必须**在 router 更新完栈之后再同步
        // （hashchange 监听器顺序不可控，先跑会读到上一跳的栈 → 状态慢一拍）
        V.router.onHistory(syncHistBtns);
      }
      syncActive();
      /* v0.6.198：跨过 768px 断点时把两颗圆钮在「导航栏 / 底部 dock」之间搬家
         （移动端窗口可自由缩放——main.dart 不限最小宽度，用户在桌面上拉窄也走这里） */
      if (window.matchMedia) {
        var mq768 = window.matchMedia('(max-width: 768px)');
        var onMq = function () {
          applyDock();
          syncLayoutBtn();
          syncCross();
          movePillIndicator(false);   // v0.6.204：断点切换后条宽变化 → 直接就位
        };
        if (mq768.addEventListener) mq768.addEventListener('change', onMq);
        else if (mq768.addListener) mq768.addListener(onMq);   // 旧 WebView 兜底
      }
      /* v0.6.187：路由变化除了导航高亮，还要重算「卡片布局」按钮显隐；页面 mount
         之后墙可能还没建出来（数据到货才建）→ 补两次延迟检查兜底。 */
      window.addEventListener('hashchange', function () {
        syncActive();
        syncLayoutBtn();
        setTimeout(syncLayoutBtn, 250);
        setTimeout(syncLayoutBtn, 900);
      });
      // 悬浮阴影：页面不处于顶端时加 .is-scrolled（用户需求：常驻无框线）
      // 页面在 .vshell-page 容器内滚动（滚动条附着内容区）——window.scrollY 恒 0，
      // 需读当前页面容器的 scrollTop；scroll 事件在捕获阶段可达 window。
      var onScroll = function () {
        var page = document.querySelector('.vshell-page');
        var y = page ? page.scrollTop : (window.scrollY || 0);
        root.classList.toggle('is-scrolled', y > 0);
      };
      window.addEventListener('scroll', onScroll, true);
      onScroll();
    }
    container.appendChild(root);
  }

  V.navbar = { mount: mount, syncLayoutBtn: function () { syncLayoutBtn(); } };
})();
