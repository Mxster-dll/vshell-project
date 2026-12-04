/* ============================================================
 * settings — 设置页（v0.5.12 用户需求：设置不再用浮窗，改成页面
 *   #/settings；多源预取倍率 k 放到数据源列表顶部并改成拖动条）
 *
 * v0.6.152 用户需求「重新设计设置页的ui」：
 *  - 分组从「朴素列表」改为**浮动卡片网格**——卡片 token 与侧栏/分类卡/
 *    视频卡完全一致（sideBar-border + cornerRadius-large +
 *    surface-background + shadow-lg），卡片间距用用户可调的
 *    --vshell-card-gap；宽屏两列、窄屏单列，「数据源」卡横跨整行
 *  - 控件升级：单选行组 → 分段控件（.vshell-seg）；勾选 → 开关
 *    （.vshell-toggle）；拖动条 → 标签行 + 数值胶囊 + 满宽 range；
 *    数据源行 → .vshell-src-row（开关 + 名称/元信息 + 操作按钮组）
 *  - **逻辑与语义一字未改**：dirty/离开页面 reload、隐私源勾选写
 *    sessionStorage skipPrivCheck、插件行缓存与并集、二次确认按钮、
 *    添加数据源后的 refreshRegistry 等全部保留
 *
 * 原 components/settings-panel.js 浮窗形态整体移植为页面：
 *  - 主题：深色 / 浅色（V.theme.set，持久化）
 *  - 默认视图：视频墙 / 抖音刷（V.viewMode.set，onChange 各页重渲染）
 *  - 卡片布局：标准 / 封面（V.wall.setLayout，onLayoutChange 重渲染）
 *  - 卡片间距/卡片大小：拖动条（即时生效）
 *  - 数据源：预取倍率 k 拖动条（卡内顶部）+ 插件行（多选启用/
 *    隐私标记/热更/删除/添加）
 *  - 数据：请求调试开关 / 清除观看记录 / 清除缓存（二次确认变红）
 *  - 关于：版本信息
 * dirty 语义保持（v0.5.7）：数据源/预取改动**离开设置页时生效**——
 * destroy（路由切走）时统一遮罩 + reload；__VS_SETTINGS_OPEN__ 标记
 * 抑制 multisource onChange 广播（防页面闪动）。
 * 入口：导航栏设置按钮 → #/settings（V.pages.settings）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var dirty = false;  // 数据源勾选/预取倍率改动待生效标记（离开页面时应用）
  // 插件行缓存（web 注册表 ∪ VsStore sourceList 并集结果）——
  // 复用缓存立即渲染，不再每次异步重查（sourceList 桥往返导致
  // 插件行"闪没又出现"）；delBtn 删除 / 添加成功后失效重查。
  var pluginRowsCache = null;

  /** 离开设置页：数据源/预取改动**离开时才生效**（用户需求）——
   *  勾选只改状态，退出时统一遮罩 + reload 应用 */
  function applyPending() {
    // 设置操作结束——恢复 multisource onChange 广播
    try { delete window.__VS_SETTINGS_OPEN__; } catch (e) { window.__VS_SETTINGS_OPEN__ = undefined; }
    if (dirty) {
      dirty = false;
      if (V.switchOverlay) V.switchOverlay.show('正在应用设置…');
      setTimeout(function () {
        // 用户需求「更改数据源后自动回到主页」：reload 前先回 #/
        if (location.hash && location.hash !== '#/' && location.hash !== '') {
          location.hash = '#/';
        }
        location.reload();
      }, 200);
    }
  }

  /* ============================================================
   * 展示层小部件（v0.6.152）
   * ============================================================ */

  /** 卡片：图标 + 标题 + 内容（is-wide = 横跨网格整行） */
  function card(icon, title, children, opts) {
    opts = opts || {};
    var c = V.utils.el('div', {
      className: 'vshell-settings-card' + (opts.wide ? ' is-wide' : ''),
    });
    var head = V.utils.el('div', { className: 'vshell-settings-card-head' }, [
      V.utils.el('span', { className: 'codicon ' + icon }),
      V.utils.el('span', { className: 'vshell-settings-card-title' }, title),
    ]);
    if (opts.aside) head.appendChild(opts.aside);
    c.appendChild(head);
    var body = V.utils.el('div', { className: 'vshell-settings-card-body' });
    (Array.isArray(children) ? children : [children]).forEach(function (n) {
      if (n) body.appendChild(n);
    });
    c.appendChild(body);
    return c;
  }

  /** 行：左（标签 + 说明）右（控件） */
  function setRow(label, hint, control) {
    var left = V.utils.el('div', { className: 'vshell-set-left' }, [
      V.utils.el('div', { className: 'vshell-set-label' }, label),
      hint ? V.utils.el('div', { className: 'vshell-set-hint' }, hint) : null,
    ]);
    return V.utils.el('div', { className: 'vshell-set-row' }, [left, control]);
  }

  /** 块：标签行（含数值胶囊）+ 满宽控件（拖动条用） */
  function setBlock(label, hint, valueEl, control) {
    var head = V.utils.el('div', { className: 'vshell-set-row' }, [
      V.utils.el('div', { className: 'vshell-set-left' }, [
        V.utils.el('div', { className: 'vshell-set-label' }, label),
        hint ? V.utils.el('div', { className: 'vshell-set-hint' }, hint) : null,
      ]),
      valueEl || null,
    ]);
    return V.utils.el('div', { className: 'vshell-set-block' }, [head, control]);
  }

  /** 分段控件（替代原单选行组：is-active 驱动选中态，点击即应用并重绘） */
  function segGroup(options, valueOf, onPick, ariaLabel) {
    var wrap = V.utils.el('div', {
      className: 'vshell-seg', role: 'radiogroup', 'aria-label': ariaLabel || '',
    });
    var render = function () {
      wrap.innerHTML = '';
      var cur = valueOf();
      options.forEach(function (o) {
        var b = V.utils.el('button', {
          className: 'vshell-seg-item' + (o.value === cur ? ' is-active' : ''),
          type: 'button',
          role: 'radio',
          'aria-checked': o.value === cur ? 'true' : 'false',
        }, o.label);
        b.addEventListener('click', function () {
          if (o.value !== valueOf()) { onPick(o.value); render(); }
        });
        wrap.appendChild(b);
      });
    };
    render();
    return wrap;
  }

  /** 开关（勾选类设置） */
  function toggleEl(on, onChange, ariaLabel) {
    var b = V.utils.el('button', {
      className: 'vshell-toggle' + (on ? ' is-on' : ''),
      type: 'button', role: 'switch',
      'aria-checked': on ? 'true' : 'false',
      'aria-label': ariaLabel || '',
    }, V.utils.el('span', { className: 'vshell-toggle-knob' }));
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      var next = !b.classList.contains('is-on');
      b.classList.toggle('is-on', next);
      b.setAttribute('aria-checked', next ? 'true' : 'false');
      onChange(next);
    });
    return b;
  }

  /** 拖动条（返回 { block, range, valEl }；调用方自定义 onInput 语义） */
  function sliderEl(o) {
    var valEl = V.utils.el('span', { className: 'vshell-set-val' }, o.format(o.value));
    var range = V.utils.el('input', {
      type: 'range',
      min: String(o.min),
      max: String(o.max),
      step: String(o.step),
      className: 'vshell-settings-range',
      value: String(o.value),
      'aria-label': o.aria || o.label || '',
    });
    range.addEventListener('input', function () {
      var v = parseFloat(range.value);
      if (!isFinite(v)) return;
      o.onInput(v);
      valEl.textContent = o.format(v);
    });
    return { valEl: valEl, range: range };
  }

  function mount(outlet) {
    // 设置操作期间抑制 multisource onChange 广播（防页面闪动）；
    // 离开设置页整页 reload 重建一切，中间状态无需任何页面反应
    try { window.__VS_SETTINGS_OPEN__ = true; } catch (e) { /* noop */ }

    var page = V.utils.el('div', { className: 'vshell-page vshell-page-settings' });
    var head = V.utils.el('div', { className: 'vshell-page-head' }, [
      V.utils.el('button', {
        className: 'vshell-icon-btn vshell-page-back',
        type: 'button', 'aria-label': '返回',
        onclick: function () {
          if (history.length > 1) history.back();
          else V.router.nav('/');
        },
      }, V.utils.el('span', { className: 'codicon codicon-arrow-left' })),
      V.utils.el('h1', { className: 'vshell-page-title' }, '设置'),
      V.utils.el('span', { className: 'vshell-page-sub' },
          V.version ? ('v' + V.version) : ''),
    ]);
    page.appendChild(head);

    var grid = V.utils.el('div', { className: 'vshell-settings-grid' });

    /* ---------- 外观卡：主题 / 卡片布局 / 卡片间距 / 卡片大小 ---------- */
    var gapCur = V.cardGap ? V.cardGap.get() : 6;
    var gapS = sliderEl({
      label: '卡片间距', aria: '卡片间距', min: 0, max: 24, step: 1, value: gapCur,
      format: function (v) { return v + 'px'; },
      onInput: function (v) { if (V.cardGap) V.cardGap.set(v); },
    });
    var sizeCur = V.cardSize ? V.cardSize.get() : 400;
    var sizeS = sliderEl({
      label: '卡片大小', aria: '卡片大小', min: 240, max: 560, step: 10, value: sizeCur,
      format: function (v) { return v + 'px'; },
      onInput: function (v) { if (V.cardSize) V.cardSize.set(v); },
    });
    grid.appendChild(card('codicon-symbol-color', '外观', [
      setRow('主题', '深色 / 浅色', segGroup(
        [{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }],
        function () { return V.theme ? V.theme.current() : 'dark'; },
        function (v) { if (V.theme) V.theme.set(v); },
        '主题'
      )),
      setRow('卡片布局', '标准：标题在图片下方 · 封面：标题浮在图片上', segGroup(
        [{ value: 'standard', label: '标准' }, { value: 'cover', label: '封面' }],
        function () { return V.wall ? V.wall.layout() : 'standard'; },
        function (v) { if (V.wall) V.wall.setLayout(v); },
        '卡片布局'
      )),
      setBlock('卡片间距', '视频卡片间距与分类卡片下边距', gapS.valEl, gapS.range),
      setBlock('卡片大小', '视频卡片最小宽度（越大每行卡片越少）', sizeS.valEl, sizeS.range),
    ]));

    /* v0.6.162 用户拍板：视频列表只显示视频墙 → 原「浏览卡：默认视图（视频墙/
       抖音刷）」整块移除（抖音刷改为详情页进入的独立页 #/feed，见
       pages/feedview.js；core/viewmode.js 已把模式钉死为 'wall'）。 */

    /* ---------- 下载卡：下载位置（v0.6.135 用户需求 1） ----------
     * 口径：选一次目录 → 目录句柄存 IndexedDB → 之后所有下载直接写进去、
     * 不再弹保存框；权限失效时在下一次下载手势内自动重请，仍不行 → 回退到
     * 「每次询问」。FSA 拿不到绝对路径，界面只能显示目录名。
     * 下载完成后按句柄自动登记为本地视频（用户需求 2；只登记引用不复制内容）。 */
    grid.appendChild(card('codicon-cloud-download', '下载', (function () {
      var wrap = V.utils.el('div', { className: 'vshell-set-block' });
      var nameEl = V.utils.el('div', { className: 'vshell-set-label' });
      var hint = V.utils.el('div', { className: 'vshell-set-hint' });
      var cachedName = '';

      function paint() {
        var fw = V.fswriter || {};
        var nm = cachedName || (fw.downloadDirName ? fw.downloadDirName() : '');
        nameEl.textContent = nm ? ('目录：' + nm) : '未设置（每次下载时询问）';
        hint.textContent = nm
          ? '下载完成后自动加入本地视频（只登记文件引用，不复制内容）'
          : '选定目录后，下载不再弹保存框；下载完自动加入本地视频';
      }
      var pickBtn = V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary', type: 'button',
        onclick: function () {
          var fw = V.fswriter;
          if (!fw || !fw.pickDownloadDir) return;
          if (fw.dirPickerSupported && !fw.dirPickerSupported()) {
            V.toast.error('当前环境不支持目录选择');
            return;
          }
          fw.pickDownloadDir().then(function (h) {
            if (!h) { V.toast.info('已取消'); return; }
            cachedName = h.name || '';
            V.toast.ok('下载位置已设为：' + cachedName);
            paint();
          });
        },
      }, [V.utils.el('span', { className: 'codicon codicon-folder-opened' }),
          V.utils.el('span', {}, '选择目录')]);
      var clearBtn = V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary', type: 'button',
        onclick: function () {
          var fw = V.fswriter;
          if (!fw || !fw.clearDownloadDir) return;
          fw.clearDownloadDir().then(function () {
            cachedName = '';
            V.toast.info('已改为每次下载时询问');
            paint();
          });
        },
      }, '清除');
      var actions = V.utils.el('div', { className: 'vshell-settings-actions' }, [pickBtn, clearBtn]);
      wrap.appendChild(V.utils.el('div', { className: 'vshell-set-block' }, [nameEl, hint]));
      wrap.appendChild(actions);
      // 首次渲染先读 IDB 里的句柄（异步）→ 读到再刷一次文案
      if (V.fswriter && V.fswriter.downloadDir) {
        V.fswriter.downloadDir().then(function (h) {
          cachedName = (h && h.name) || '';
          paint();
        });
      }
      paint();
      return wrap;
    })()));

    /* ---------- 数据源卡（横跨整行） ----------
     * v0.5.10 独立化：**无内置数据源**——acfun/bilibili 也是插件文件，由用户
     * 「添加数据源」手动注册；本区只渲染注册表行 + v0.6.132 的内置源行。
     * v0.5.7 多源（用户需求）：**多选启用**——勾选 = 启用集
     * （multisource.enabledSources）；启动挂载 = 勾选 ∩ 非隐私。
     * v0.5.12 用户需求：预取倍率 k 拖动条放到数据源列表**顶部**。 */
    var srcBody = V.utils.el('div');
    grid.appendChild(card('codicon-server', '数据源', [srcBody], {
      wide: true,
      aside: V.utils.el('span', { className: 'vshell-settings-card-hint' },
          '点击卡片启用 / 停用'),
    }));
    (function () {
      var kHost = V.utils.el('div', { className: 'vshell-settings-src-k' });
      var wrap = V.utils.el('div', { className: 'vshell-settings-src-list' });
      var divider = V.utils.el('div', { className: 'vshell-settings-src-divider' });
      var addHost = V.utils.el('div', { className: 'vshell-settings-src-add' });
      var comboHost = V.utils.el('div', { className: 'vshell-combo-row' });   // v0.6.155 组合行
      var srcCards = [];   // v0.6.155：已渲染的源卡（应用组合后同步勾选态用）
      function isPriv(id) {
        return !!(V.dataSource && V.dataSource.isPrivate && V.dataSource.isPrivate(id));
      }
      /* ---------- v0.6.227 用户需求：指示各数据源状况 ----------
       * 状态来源 = core/sourcehealth.js（适配器自报入口熔断 + 应用侧方法包装）；
       * 设置页每张源卡上就地显示状态点 + 文案，5s 兜底刷新 + 健康变化即刷。 */
      function srcHealthOf(id) {
        try { if (V.sourceHealth && V.sourceHealth.state) return V.sourceHealth.state(id); } catch (e) { /* noop */ }
        return { srcId: id, name: String(id), status: 'unknown', label: '未使用', reason: '' };
      }
      function syncHealthAll() {
        srcCards.forEach(function (c) { if (c && c.__syncHealth) c.__syncHealth(); });
      }
      var offHealth = (V.sourceHealth && V.sourceHealth.subscribe)
        ? V.sourceHealth.subscribe(syncHealthAll) : null;
      var healthTimer = setInterval(syncHealthAll, 5000);
      /** 数据源卡（v0.6.153 用户需求：去掉前置开关、不显示插件路径、
       *  每源一张宽度贴合内容的卡片；**整卡点击 = 启用/停用**，
       *  启用态 = 强调色边框 + 勾，停用态 = 普通边框 + 空心圈 + 名称转灰） */
      function makeSrcCard(value, label, tagText, extra) {
        var on = !!(V.multisource && V.multisource.isEnabled(value));
        var card = V.utils.el('div', {
          className: 'vshell-src-card' + (on ? ' is-on' : ''),
          role: 'checkbox',
          'aria-checked': on ? 'true' : 'false',
          tabindex: 0,
          title: (on ? '点击停用 ' : '点击启用 ') + label,
        });
        var check = V.utils.el('span', {
          className: 'codicon ' + (on ? 'codicon-check' : 'codicon-circle-outline') + ' vshell-src-check',
        });
        var head = V.utils.el('div', { className: 'vshell-src-card-head' }, [
          check,
          V.utils.el('span', { className: 'vshell-src-name' }, label),
          tagText ? V.utils.el('span', { className: 'vshell-src-tag' }, tagText) : null,
        ]);
        var acts = V.utils.el('div', { className: 'vshell-src-actions' });
        if (extra) {
          (Array.isArray(extra) ? extra : [extra]).forEach(function (n) { acts.appendChild(n); });
        }
        // v0.6.227：状态点 + 文案（就地更新，不重建卡片——重建会丢勾选动画与焦点）。
        // 单独一行（源卡是纵向 flex），避免与 head 里右对齐的 tag 抢 margin:auto
        var healthDot = V.utils.el('span', { className: 'vshell-srcstatus-dot is-unknown' });
        var healthText = V.utils.el('span', { className: 'vshell-srcstatus-text is-unknown' }, '');
        var healthRow = V.utils.el('div', { className: 'vshell-src-health' }, [healthDot, healthText]);
        card.__syncHealth = function () {
          var st = srcHealthOf(value);
          healthDot.className = 'vshell-srcstatus-dot is-' + st.status;
          healthText.className = 'vshell-srcstatus-text is-' + st.status;
          var label2 = st.status === 'unknown' ? '' : st.label;
          if (healthText.textContent !== label2) healthText.textContent = label2;
          var tip = st.name + ' · ' + st.label + '：' + (st.reason || '');
          var d = st.diag;
          if (d) tip += '\n调用 ' + d.calls + ' · 成功 ' + d.ok + ' · 重试 ' + d.retries;
          healthDot.title = tip;
          healthText.title = tip;
          healthRow.hidden = st.status === 'unknown';   // 没启用/没用过 → 不占行
          card.setAttribute('data-health', st.status);
        };
        card.appendChild(head);
        card.appendChild(healthRow);   // v0.6.227：数据源状况行（见 __syncHealth）
        card.appendChild(acts);
        function setOn(next) {
          card.classList.toggle('is-on', next);
          card.setAttribute('aria-checked', next ? 'true' : 'false');
          card.title = (next ? '点击停用 ' : '点击启用 ') + label;
          check.className = 'codicon ' +
            (next ? 'codicon-check' : 'codicon-circle-outline') + ' vshell-src-check';
        }
        card.__setOn = setOn;   // privBtn 标记隐私时同步卡片状态用
        card.__id = value;      // v0.6.155：应用组合后按 id 同步勾选态
        srcCards.push(card);
        function flip() {
          var next = !(V.multisource && V.multisource.isEnabled(value));
          var en = (V.multisource && V.multisource.enabled())
            || (V.multisource ? V.multisource.activeSources() : []);
          if (next) {
            if (en.indexOf(value) < 0) en.push(value);
            // v0.5.7 用户澄清：勾选隐私源 = **手动加载**——写会话标记，
            // reload 后不再冷启动清洗（保持加载）；下次进程冷启动自动取消
            if (isPriv(value)) {
              try { sessionStorage.setItem('vshell.skipPrivCheck', '1'); } catch (e) { /* noop */ }
            }
          } else {
            en = en.filter(function (x) { return x !== value; });
          }
          if (V.multisource) V.multisource.setEnabled(en);
          if (next && !(V.multisource && V.multisource.isBuiltin && V.multisource.isBuiltin(value))
              && V.dataSource && V.dataSource.isPlugin && V.dataSource.isPlugin(value)
              && V.dataSource.ensureLoaded) {
            V.dataSource.ensureLoaded(value);   // 预注入（离开设置页 reload 后生效）
          }
          dirty = true;   // v0.5.7：不立即 reload，离开设置页时统一应用
          // v0.5.8：局部更新卡片状态（不调 render()）——render 会清空重绘整个
          // 数据源区 + 插件行异步重查（sourceList 往返），页面闪动
          setOn(next);
        }
        // 整卡点击 = 切换；操作按钮区内的点击不触发（各自 stopPropagation 兜底）
        card.addEventListener('click', function (e) {
          if (e.target && e.target.closest && e.target.closest('.vshell-src-actions')) return;
          flip();
        });
        card.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); }
        });
        return card;
      }
      /* ---------- v0.6.155 数据源组合（用户需求：一键选取需要的一组数据源） ----------
       * 组合行在数据源卡上方：每个组合 chip = 一键把「启用集」整体切成该组合；
       * chip 右侧 × 删除；「保存当前」把当前勾选存成组合（同名覆盖）。
       * 语义与单卡勾选一致：只改启用集 + dirty，离开设置页统一 reload 生效。 */
      function syncSrcCards() {
        srcCards.forEach(function (c) {
          if (!c || !c.__setOn || !c.__id) return;
          c.__setOn(!!(V.multisource && V.multisource.isEnabled(c.__id)));
        });
      }
      function applyComboNow(c) {
        if (!V.multisource || !V.multisource.applyCombo) return;
        var applied = V.multisource.applyCombo(c);
        var anyPriv = false;
        applied.forEach(function (id) {
          if (isPriv(id)) anyPriv = true;
          if (!(V.multisource.isBuiltin && V.multisource.isBuiltin(id))
              && V.dataSource && V.dataSource.isPlugin && V.dataSource.isPlugin(id)
              && V.dataSource.ensureLoaded) {
            V.dataSource.ensureLoaded(id);   // 预注入（与单卡勾选同语义）
          }
        });
        // v0.5.7 口径：只有「组合里真的含隐私源」才写会话标记，
        // 否则普通切组合会顺带关掉本次冷启动的隐私保护（B2 那类坑）
        if (anyPriv) {
          try { sessionStorage.setItem('vshell.skipPrivCheck', '1'); } catch (e) { /* noop */ }
        }
        dirty = true;
        syncSrcCards();
        V.toast.ok('已选择组合：' + c.name + '（' + applied.length + ' 个源）');
      }
      var comboBox = V.utils.el('span', { className: 'vshell-combo-save' });
      var comboSaveBtn = V.utils.el('button', {
        className: 'vshell-combo-add', type: 'button',
        title: '把当前勾选的数据源保存为一个组合',
      }, [V.utils.el('span', { className: 'codicon codicon-add' }),
          V.utils.el('span', {}, '保存当前')]);
      comboSaveBtn.addEventListener('click', function () {
        var en = (V.multisource && V.multisource.enabled()) || [];
        if (!en.length) { V.toast.info('先勾选至少一个数据源'); return; }
        if (comboBox.firstChild) { comboBox.innerHTML = ''; return; }   // 再点一次收起输入框
        var input = V.utils.el('input', {
          className: 'vshell-combo-input', type: 'text', placeholder: '组合名称',
        });
        input.value = '组合 ' + (V.multisource.combos().length + 1);
        function commit() {
          var c = V.multisource.saveCombo(input.value, V.multisource.enabled() || []);
          comboBox.innerHTML = '';
          renderCombos();
          V.toast.ok('已保存组合：' + c.name);
        }
        input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
          else if (e.key === 'Escape') { comboBox.innerHTML = ''; }
        });
        comboBox.appendChild(input);
        comboBox.appendChild(V.utils.el('button', {
          className: 'vshell-combo-ok', type: 'button', onclick: commit,
        }, '保存'));
        try { input.focus(); input.select(); } catch (e) { /* noop */ }
      });
      function renderCombos() {
        comboHost.innerHTML = '';
        comboHost.appendChild(V.utils.el('span', { className: 'vshell-combo-label' }, '组合'));
        var list = (V.multisource && V.multisource.combos) ? V.multisource.combos() : [];
        if (!list.length) {
          comboHost.appendChild(V.utils.el('span', { className: 'vshell-combo-empty' },
              '把常用的一组数据源存成组合，以后一键选取'));
        }
        list.forEach(function (c) {
          var chip = V.utils.el('span', {
            className: 'vshell-combo-chip',
            title: '一键启用：' + (c.sources.length ? c.sources.join('、') : '（空组合）'),
          });
          chip.appendChild(V.utils.el('button', {
            className: 'vshell-combo-name', type: 'button',
            'aria-label': '应用组合 ' + c.name,
            onclick: function () { applyComboNow(c); },
          }, c.name));
          chip.appendChild(V.utils.el('button', {
            className: 'vshell-combo-del', type: 'button',
            'aria-label': '删除组合 ' + c.name, title: '删除组合',
            onclick: function (e) {
              e.stopPropagation();
              V.multisource.removeCombo(c.id);
              renderCombos();
            },
          }, V.utils.el('span', { className: 'codicon codicon-close' })));
          comboHost.appendChild(chip);
        });
        comboHost.appendChild(comboSaveBtn);
        comboHost.appendChild(comboBox);   // appendChild 是移动语义 → 输入框内容跨重渲染保留
      }
      /** 隐私标记按钮（v0.5.6 用户需求；v0.5.7 语义：隐私 = 启动时自动取消
       *  加载、设置里显示未勾选，但**允许手动加载**）。标记隐私时把该源从
       *  启用集剔除（即时反映"取消加载状态"）；局部 toggle 不整体重绘
       *  （避免 sourceList 异步重排），只同步行状态 */
      function privBtn(id) {
        var priv = isPriv(id);
        var b = V.utils.el('button', {
          className: 'vshell-settings-source-priv' + (priv ? ' is-priv' : ''),
          title: priv ? '隐私数据源：启动时自动取消加载（可手动加载）'
                      : '标记为隐私数据源（启动时自动取消加载）',
          'aria-label': '隐私数据源',
          'aria-pressed': priv ? 'true' : 'false',
          type: 'button',
          onclick: function (e) {
            e.stopPropagation();
            if (!V.dataSource || !V.dataSource.setPrivate) return;
            var nv = !V.dataSource.isPrivate(id);
            V.dataSource.setPrivate(id, nv);
            if (nv) {
              // v0.5.7 用户澄清：标记隐私 = 取消加载状态 → 从启用集剔除
              var en = (V.multisource && V.multisource.enabled()) || [];
              if (en.indexOf(id) >= 0 && V.multisource) {
                V.multisource.setEnabled(en.filter(function (x) { return x !== id; }));
              }
              dirty = true;   // 数据源改动：离开设置页时统一应用
            }
            b.classList.toggle('is-priv', nv);
            b.title = nv ? '隐私数据源：启动时自动取消加载（可手动加载）'
                         : '标记为隐私数据源（启动时自动取消加载）';
            b.setAttribute('aria-pressed', nv ? 'true' : 'false');
            var row = b.closest ? b.closest('.vshell-src-card') : null;
            if (row && row.__setOn) row.__setOn(false);
          },
        }, V.utils.el('span', { className: 'codicon codicon-lock' }));
        return b;
      }
      function delBtn(id) {
        var b = V.utils.el('button', {
          className: 'vshell-settings-source-del',
          title: '移除数据源',
          'aria-label': '移除数据源',
          type: 'button',
          onclick: function (e) {
            e.stopPropagation();
            var p = window.__VS_PLATFORM__;
            if (p && p.sourceRemove) {
              p.sourceRemove(id).then(function () {
                // v0.5.7 双删：web 注册表（权威）同步移除 + 写穿 VsStore——
                // 否则 refreshRegistry 并集又把删掉的源合回来
                try {
                  var rg = V.store.get('dataSources');
                  if (Array.isArray(rg)) {
                    var nx = rg.filter(function (s) { return !s || s.id !== id; });
                    V.store.set('dataSources', nx);
                    var b2 = window.__VS_STORE_BRIDGE__;
                    if (b2 && b2.push) b2.push('dataSources', JSON.stringify(nx));
                  }
                } catch (err) { /* noop */ }
                if (V.dataSource && V.dataSource.get() === id) {
                  // v0.5.10 独立化：无内置默认源——删除当前源后回退
                  // 注册表第一个非隐私（dataSource.set 内部处理），
                  // 注册表空 → null（无数据源空态）
                  var fb = V.dataSource.firstNonPrivate ? V.dataSource.firstNonPrivate() : null;
                  V.dataSource.set(fb || null);
                }
                dirty = true;   // v0.5.7：删除也是数据源改动，离开设置页时生效
                pluginRowsCache = null;   // v0.5.8：删除后缓存失效，render 重查
                render();
              });
            }
          },
        }, V.utils.el('span', { className: 'codicon codicon-close' }));
        return b;
      }
      /** 热更按钮（用户需求）：源码修改后点击——location.reload() 后
       *  ensureLoaded 的 loadedId 是内存态自动重置，重新 sourceLoad 读取
       *  最新文件内容注入，页面即用新适配器（无需重启应用） */
      function reloadBtn(id) {
        var b = V.utils.el('button', {
          className: 'vshell-settings-source-reload',
          title: '重新加载数据源（修改源码后点此热更）',
          'aria-label': '重新加载数据源',
          type: 'button',
          onclick: function (e) {
            e.stopPropagation();
            if (V.dataSource && V.dataSource.get() === id) {
              V.toast.ok('正在重新加载数据源…');
              setTimeout(function () { location.reload(); }, 150);
            } else {
              V.toast.info('当前未使用该数据源，无需重新加载');
            }
          },
        }, V.utils.el('span', { className: 'codicon codicon-refresh' }));
        return b;
      }
      /** v0.6.24 清理单源缓存按钮（用户需求）：清除该数据源的全部缓存
       *  （墙分片 vshell.wall.*.<id> + 搜索缓存 vshell.searchCache.<id>/
       *  searchCache.<id>）；**不动**用户数据键与 id 表（vshell.videos.<id>）。
       *  二次确认（is-confirm 红态，同「清除缓存」全局按钮语义）→ 执行 →
       *  toast → reload（缓存重建） */
      function clearCacheBtn(id) {
        var b = V.utils.el('button', {
          className: 'vshell-settings-source-clear',
          title: '清除该数据源的全部缓存（墙缓存+搜索缓存）',
          'aria-label': '清除数据源缓存',
          type: 'button',
          onclick: function (e) {
            e.stopPropagation();
            if (!b.__confirming) {
              b.__confirming = true;
              b.classList.add('is-confirm');
              b.title = '再次点击确认清除';
              setTimeout(function () {
                if (b.__confirming) {
                  b.__confirming = false;
                  b.classList.remove('is-confirm');
                  b.title = '清除该数据源的全部缓存（墙缓存+搜索缓存）';
                }
              }, 3000);
              return;
            }
            b.__confirming = false;
            b.classList.remove('is-confirm');
            var r = (V.multisource && V.multisource.clearSourceCache)
              ? V.multisource.clearSourceCache(id) : { count: 0, bytes: 0 };
            if (r.count > 0) {
              V.toast.ok('已清除「' + id + '」' + r.count + ' 个缓存（约 '
                + Math.round(r.bytes / 1024) + ' KB），正在刷新…');
              setTimeout(function () { location.reload(); }, 350);
            } else {
              V.toast.info('「' + id + '」没有缓存需要清除');
            }
          },
        }, V.utils.el('span', { className: 'codicon codicon-clear-all' }));
        return b;
      }
      function render() {
        wrap.innerHTML = '';
        var p = window.__VS_PLATFORM__;
        var regRows = [];
        try {
          var rg = V.store.get('dataSources');
          if (Array.isArray(rg)) regRows = rg;
        } catch (e) { /* noop */ }
        function makePluginRow(s) {
          return makeSrcCard(s.id, s.name || s.id, '插件',
            [privBtn(s.id), reloadBtn(s.id), clearCacheBtn(s.id), delBtn(s.id)]);
        }
        /** v0.6.132 内置数据源行（本地视频）：可勾选启用/停用 + 清缓存；
         *  无插件文件 → 不给「重新加载」。
         *  v0.6.156：文件夹源（用户需求「本地按文件夹管理」）额外给
         *  **重新扫描 / 隐私标记 / 移除**（移除不动磁盘文件）。 */
        function makeBuiltinRow(s) {
          var acts = [clearCacheBtn(s.id)];
          if (s.folder) {
            acts.push(privBtn(s.id));   // 用户需求：本地数据源也可以设为隐私
            acts.push(V.utils.el('button', {
              className: 'vshell-settings-source-del',
              type: 'button',
              title: '删除该文件夹（只解除聚合：里面的视频回到「未分组」，不删视频）',
              'aria-label': '删除文件夹',
              onclick: function (e) {
                e.stopPropagation();
                var n = V.localVideos.deleteFolder(s.id);
                V.toast.ok('已删除文件夹「' + s.name + '」：' + n + ' 个视频回到「未分组」');
                pluginRowsCache = null;
                render();
              },
            }, V.utils.el('span', { className: 'codicon codicon-trash' })));
          }
          return makeSrcCard(s.id, s.name || s.id, s.folder ? '文件夹' : '内置', acts);
        }
        function builtins() {
          return (V.multisource && V.multisource.builtinSources)
            ? V.multisource.builtinSources() : [];
        }
        function commitRows(rows) {
          // v0.6.154 用户需求：预取倍率 k **独占一行**（不能与数据源卡片同排）
          // → 分隔线 → 内置源卡 → 插件卡（换行排列）→ 添加按钮（独占一行）
          srcCards = [];   // v0.6.155：卡片重建 → 重建同步表
          kHost.innerHTML = '';
          kHost.appendChild(kBlock);
          builtins().forEach(function (s) { wrap.appendChild(makeBuiltinRow(s)); });
          rows.forEach(function (s) {
            if (!s || !s.id) return;
            wrap.appendChild(makePluginRow(s));
          });
          addHost.innerHTML = '';
          addHost.appendChild(add);
          addHost.appendChild(addFolder);   // v0.6.156：本地文件夹源入口
          syncHealthAll();   // v0.6.227：新卡片就位 → 立刻打一次状态（否则要等 5s 兜底）
        }
        // 预取倍率 k 拖动条（v0.5.12 用户需求：数据源列表**顶部** +
        // 拖动条）。默认 2.0；渲染窗口 = 视口页容量 × k。拖动实时写存储
        // （setK），离开设置页时 reload 生效（dirty）。
        var kCur = V.multisource ? V.multisource.k() : 2.0;
        var kS = sliderEl({
          label: '多源预取倍率 k', aria: '多源预取倍率',
          min: 0.5, max: 5, step: 0.5, value: kCur,
          format: function (v) { return v.toFixed(1) + '×'; },
          onInput: function (v) {
            if (!isFinite(v) || v <= 0) v = 2.0;
            if (V.multisource) V.multisource.setK(v);
            dirty = true;   // v0.5.7：离开设置页时生效
          },
        });
        var kBlock = setBlock('多源预取倍率 k', '渲染窗口 = 视口页容量 × k',
            kS.valEl, kS.range);
        // 添加按钮（v0.5.11：位于所有数据源行之后）
        var add = V.utils.el('button', {
          className: 'vshell-btn vshell-btn-secondary vshell-settings-source-add',
          type: 'button',
        }, [V.utils.el('span', { className: 'codicon codicon-add' }),
            V.utils.el('span', {}, '添加数据源')]);
        add.addEventListener('click', function () {
          var pf = window.__VS_PLATFORM__;
          if (!pf || !pf.sourceAdd) { V.toast.info('当前环境不支持添加数据源'); return; }
          pf.sourceAdd().then(function (r) {
            if (!r || !r.added) return;   // 用户取消
            pluginRowsCache = null;   // v0.5.8：新源不在缓存，render 重查
            // v0.6.117 修复 B6：Dart 侧 sourceAdd 只写 VsStore，而
            // allCandidates()/activeSources() 读的是**web 注册表** → 不同步
            // 时新源本次会话永远是「勾了也不生效」，必须重启应用。
            // refreshRegistry() 正是这个并集合并（启动时调的那一处），此处补上。
            if (V.multisource && V.multisource.refreshRegistry) {
              V.multisource.refreshRegistry().then(function () { render(); },
                function () { render(); });
              return;
            }
            render();
          });
        });
        // 新建本地文件夹（v0.6.158 用户需求：本地按**虚拟文件夹**聚合，
        // 每个文件夹 = 独立数据源——可独立开关、可标隐私；与系统文件夹无关）
        var addFolder = V.utils.el('button', {
          className: 'vshell-btn vshell-btn-secondary vshell-settings-source-add',
          type: 'button',
          title: '新建一个本地文件夹（只用于聚合本地视频，与系统文件夹无关）',
        }, [V.utils.el('span', { className: 'codicon codicon-new-folder' }),
            V.utils.el('span', {}, '新建本地文件夹')]);
        addFolder.addEventListener('click', function () {
          if (!V.localVideos || !V.localVideos.createFolder) return;
          var n = V.localVideos.folderSources().length;
          var f = V.localVideos.createFolder('新建文件夹 ' + (n + 1));
          pluginRowsCache = null;
          render();
          V.toast.ok('已新建「' + f.name + '」——可在本地视频页重命名；导入时选它即可归类');
        });
        if (pluginRowsCache) {
          // v0.5.8：缓存复用——render() 不再异步重查 sourceList（桥往返
          // 造成插件行"闪没又出现"），立即渲染缓存行
          commitRows(pluginRowsCache);
        } else if (p && p.sourceList) {
          p.sourceList().then(function (list) {
            if (!Array.isArray(list)) return;
            var byId = {};
            regRows.forEach(function (s) { if (s && s.id) byId[s.id] = s; });
            list.forEach(function (s) { if (s && s.id) byId[s.id] = s; });
            pluginRowsCache = Object.keys(byId).map(function (id) { return byId[id]; });
            commitRows(pluginRowsCache);
          });
        } else {
          pluginRowsCache = regRows;
          commitRows(pluginRowsCache);
        }
      }
      render();
      renderCombos();   // v0.6.155：组合行（独立于源卡重渲染，输入框内容不被清掉）
      // 顺序：组合行 → 预取倍率 k（独占一行）→ 分隔线 → 数据源卡列表 → 添加按钮
      srcBody.appendChild(comboHost);
      srcBody.appendChild(kHost);
      srcBody.appendChild(divider);
      srcBody.appendChild(wrap);
      srcBody.appendChild(addHost);
    })();

    /* ---------- 数据卡：调试开关 + 清除操作 ---------- */
    // 右下角显示网络请求（调试）开关（v0.6.4：原硬编码固定开启，
    // 用户需求可关）——即时生效：reqDebugOn() 每次实时读 store 键，
    // 无需 dirty/reload
    var reqOn = !!(V.store && V.store.get('reqDebug', true) !== false);
    var reqRow = setRow('右下角显示网络请求', '调试用：显示每次网络请求', toggleEl(reqOn, function (next) {
      if (V.store) V.store.set('reqDebug', next);
      (V.toast ? V.toast.ok : function (m) { alert(m); })(
        next ? '已开启网络请求显示' : '已关闭网络请求显示');
    }, '右下角显示网络请求'));
    // 清除观看记录
    var btn = V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary vshell-settings-clear',
      type: 'button',
    }, '清除观看记录');
    var confirming = false;
    btn.addEventListener('click', function () {
      if (!confirming) {
        confirming = true;
        btn.classList.add('is-confirm');
        btn.textContent = '再次点击确认清除';
        return;
      }
      var n = V.watched ? V.watched.clear() : 0;
      confirming = false;
      btn.classList.remove('is-confirm');
      btn.textContent = '清除观看记录';
      V.toast.ok(n ? ('已清除 ' + n + ' 条观看记录') : '没有观看记录');
    });
    // 清除缓存（用户需求：手动清除搜索/主页/角色聚合缓存按钮）——
    // 只清 searchCache 系列（vshell.searchCache.<源> + 无前缀遗留
    // searchCache.*），**用户数据键**（saved/watched/blacklist/characters
    // 等）一律不动；localStorage + VsStore 桥双删；清后 reload 复位
    // 内存缓存与页面状态（searchcache.js 模块级 cache 持有旧副本）。
    var cbtn = V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary vshell-settings-clear vshell-settings-clear-cache',
      type: 'button',
    }, '清除缓存');
    var cConfirming = false;
    cbtn.addEventListener('click', function () {
      if (!cConfirming) {
        cConfirming = true;
        cbtn.classList.add('is-confirm');
        cbtn.textContent = '再次点击确认清除';
        return;
      }
      var n = 0, bytes = 0;
      try {
        for (var ci = localStorage.length - 1; ci >= 0; ci--) {
          var ck = localStorage.key(ci);
          if (!ck) continue;
          if (ck.indexOf('vshell.searchCache.') !== 0
              && ck.indexOf('searchCache.') !== 0) continue;
          var raw = localStorage.getItem(ck) || '';
          bytes += raw.length * 2;   // UTF-16 近似字节
          localStorage.removeItem(ck);
          // v0.6.116 修复 B1：桥删除必须传裸键（原实现传全键 → 删
          // vshell.vshell.* = 空操作，宿主副本残留并回流）
          if (V.store && V.store.bridgeDel) V.store.bridgeDel(ck);
          n++;
        }
      } catch (e) { /* noop */ }
      // 当前源内存缓存同步复位（store.mem 里的副本 reload 后重建）
      if (V.searchCache && V.searchCache.reload) {
        try { V.searchCache.reload(); } catch (e) { /* noop */ }
      }
      cConfirming = false;
      cbtn.classList.remove('is-confirm');
      cbtn.textContent = '清除缓存';
      if (n > 0) {
        V.toast.ok('已清除 ' + n + ' 个缓存（约 ' + Math.round(bytes / 1024) + ' KB），正在刷新…');
        setTimeout(function () { location.reload(); }, 350);
      } else {
        V.toast.info('没有缓存需要清除');
      }
    });
    grid.appendChild(card('codicon-database', '数据', [
      reqRow,
      V.utils.el('div', { className: 'vshell-settings-actions' }, [btn, cbtn]),
    ]));

    /* ---------- 关于卡 ---------- */
    grid.appendChild(card('codicon-info', '关于', [
      V.utils.el('div', { className: 'vshell-settings-about-row' }, [
        V.utils.el('span', {}, 'VShell ' + (V.version ? 'v' + V.version : '')),
        V.utils.el('span', {}, 'VS Code Modern 主题'),
      ]),
    ]));

    page.appendChild(grid);
    outlet.appendChild(page);
    syncHealthAll();   // v0.6.227：源卡就位后立刻打一次状态（异步插件行随后由订阅/定时器补齐）
    // 离开设置页时应用待生效改动（数据源/预取倍率）
    return {
      destroy: function () {
        if (offHealth) { try { offHealth(); } catch (e) { /* noop */ } offHealth = null; }
        clearInterval(healthTimer);
        applyPending();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.settings = { mount: mount };
})();
