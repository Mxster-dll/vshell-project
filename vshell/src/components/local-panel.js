/* ============================================================
 * local-panel — 本地视频导入浮窗（v0.5.6 第十二轮，用户需求 2）
 * 导航栏「本地视频」按钮打开：批量选择/拖拽导入 → localVideos 持久化；
 * 列表展示（封面/标题/大小）+ 删除；数据变更 notify（待看/收藏等
 * 页面靠各自 onChange 刷新；本地列表本身重渲染）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var backdrop = null;
  var listEl = null;
  var emptyEl = null;
  var legacyEl = null;      // v0.6.135：旧复制版条目提示条
  var coverBound = false;   // v0.5.6 第二十二轮：懒截帧事件监听只绑一次

  function fmtSize(n) {
    if (!n) return '';
    if (n > 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n > 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function renderList() {
    var items = V.localVideos ? V.localVideos.list() : [];
    listEl.innerHTML = '';
    if (!items.length) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    items.forEach(function (it) {
      var thumb = it.cover
        ? V.utils.el('img', { className: 'vshell-local-thumb-img', src: it.cover, alt: '' })
        : V.utils.el('span', { className: 'codicon codicon-file-media' });
      var delBtn = V.utils.el('button', {
        className: 'vshell-icon-btn vshell-local-del',
        type: 'button', title: '删除', 'aria-label': '删除 ' + it.title,
        onclick: function (e) {
          e.stopPropagation();
          V.localVideos.remove(it.id).then(function () { renderList(); });
        },
      }, V.utils.el('span', { className: 'codicon codicon-trash' }));
      var sub = (it.duration ? V.utils.fmtTime(it.duration) + ' · ' : '') + fmtSize(it.size);
      if (!it.ref) sub += ' · 旧复制版';
      else if (it.needsPermission) sub += ' · 需授权';
      var nodes = [
        V.utils.el('div', { className: 'vshell-local-thumb' }, thumb),
        V.utils.el('div', { className: 'vshell-local-info' }, [
          V.utils.el('div', { className: 'vshell-local-title' }, it.title),
          V.utils.el('div', { className: 'vshell-local-sub' }, sub),
        ]),
      ];
      if (it.needsPermission) nodes.push(permBtnFor(it));
      // v0.6.158：归属文件夹选择（虚拟文件夹 = 聚合容器，与系统文件夹无关）
      var folders = (V.localVideos && V.localVideos.folderSources) ? V.localVideos.folderSources() : [];
      var cur = it.sourceId || 'local';
      var sel = V.utils.el('select', {
        className: 'vshell-local-move', title: '移动到文件夹',
        'aria-label': '移动到文件夹：' + it.title,
      });
      [{ id: 'local', name: '未分组' }].concat(folders).forEach(function (f) {
        var o = V.utils.el('option', { value: f.id }, f.name);
        if (f.id === cur) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('click', function (e) { e.stopPropagation(); });
      sel.addEventListener('change', function (e) {
        e.stopPropagation();
        V.localVideos.moveItem(it.id, sel.value);
        var o = sel.options[sel.selectedIndex];
        V.toast.ok('已移动到「' + ((o && o.text) || '') + '」');
      });
      nodes.push(sel);
      nodes.push(delBtn);
      listEl.appendChild(V.utils.el('div', { className: 'vshell-local-row' }, nodes));
    });
    renderLegacyHint();
  }

  /** 旧版「复制进 IDB」条目提示（v0.6.135：新口径只存引用，复制版占空间） */
  function renderLegacyHint() {
    if (!legacyEl) return;
    legacyEl.innerHTML = '';
    legacyEl.hidden = true;
    if (!V.localVideos || !V.localVideos.legacyCopies) return;
    var old = V.localVideos.legacyCopies();
    if (!old.length) return;
    var total = old.reduce(function (s, x) { return s + (x.size || 0); }, 0);
    legacyEl.hidden = false;
    legacyEl.appendChild(V.utils.el('span', { className: 'vshell-local-legacy-text' },
      old.length + ' 个旧版条目把视频内容复制在了应用数据里（' + fmtSize(total) + '）'));
    legacyEl.appendChild(V.utils.el('button', {
      className: 'vshell-btn', type: 'button',
      title: '只删除应用内的副本，不动磁盘上的原文件',
      onclick: function () {
        V.localVideos.removeLegacyCopies().then(function (n) {
          V.toast.ok('已移除 ' + n + ' 个复制版条目（磁盘文件未动）');
          renderList();
        });
      },
    }, '移除复制版'));
  }

  /* v0.6.135：导入一律按引用（不复制内容）——用户永久口径。
   * 选择器走 V.localVideos.pickAndImport()；拖拽走 DataTransferItem
   * .getAsFileSystemHandle() 拿句柄（拿不到就明确报错，不再退化成复制）。 */
  function doPickImport() {
    if (!V.localVideos || !V.localVideos.pickAndImport) return;
    V.localVideos.pickAndImport().then(function (added) {
      if (added && added.length) V.toast.ok('已添加 ' + added.length + ' 个本地视频（按路径引用）');
      renderList();
    }).catch(function (e) {
      V.toast.error('导入失败：' + ((e && e.message) || e));
    });
  }

  function doDropImport(dt) {
    if (!V.localVideos || !V.localVideos.importHandles) return;
    var raw = dt && dt.items ? Array.prototype.slice.call(dt.items) : [];
    var jobs = [];
    raw.forEach(function (it) {
      if (!it || it.kind !== 'file') return;
      if (typeof it.getAsFileSystemHandle === 'function') {
        jobs.push(Promise.resolve(it.getAsFileSystemHandle()).catch(function () { return null; }));
      }
    });
    if (!jobs.length) {
      V.toast.error('该环境不支持拖拽句柄导入，请点上方按钮用「选择文件」');
      return;
    }
    Promise.all(jobs).then(function (hs) {
      var ok = hs.filter(function (h) { return h && h.kind === 'file'; });
      if (!ok.length) {
        V.toast.error('拖拽的文件拿不到句柄（无法只存路径）；请改用「选择文件」');
        return;
      }
      return V.localVideos.importHandles(ok).then(function (added) {
        if (added && added.length) V.toast.ok('已添加 ' + added.length + ' 个本地视频（按路径引用）');
        renderList();
      });
    }).catch(function (e) {
      V.toast.error('导入失败：' + ((e && e.message) || e));
    });
  }

  /** 一行：需授权（句柄跨会话权限退回 prompt）→ 给一个授权按钮 */
  function permBtnFor(it) {
    return V.utils.el('button', {
      className: 'vshell-btn vshell-local-perm', type: 'button',
      title: '重新授权读取该文件', 'aria-label': '授权 ' + it.title,
      onclick: function (e) {
        e.stopPropagation();
        V.localVideos.requestAccess(it.id).then(function (ok) {
          if (ok) { V.toast.ok('已授权：' + it.title); renderList(); }
          else V.toast.error('授权失败（已拒绝或文件不可读）');
        });
      },
    }, '授权');
  }

  function open() {
    if (backdrop) { backdrop.classList.add('is-open'); return; }
    emptyEl = V.utils.el('div', { className: 'vshell-local-empty' },
      '暂无本地视频，点击上方按钮或拖拽文件到此处添加（只登记文件引用，不复制内容）');
    legacyEl = V.utils.el('div', { className: 'vshell-local-legacy' });
    legacyEl.hidden = true;
    listEl = V.utils.el('div', { className: 'vshell-local-list' });
    var dropZone = V.utils.el('div', { className: 'vshell-local-drop' }, [
      V.utils.el('span', { className: 'codicon codicon-cloud-upload' }),
      V.utils.el('span', null, '选择文件 / 拖拽视频到此处'),
    ]);
    dropZone.addEventListener('click', doPickImport);
    dropZone.addEventListener('dragover', function (e) {
      e.preventDefault();
      dropZone.classList.add('is-dragover');
    });
    dropZone.addEventListener('dragleave', function () { dropZone.classList.remove('is-dragover'); });
    dropZone.addEventListener('drop', function (e) {
      e.preventDefault();
      dropZone.classList.remove('is-dragover');
      doDropImport(e.dataTransfer);
    });
    var box = V.utils.el('div', { className: 'vshell-modal vshell-local-panel' }, [
      V.utils.el('div', { className: 'vshell-modal-title-row' }, [
        V.utils.el('h2', { className: 'vshell-modal-title' }, '本地视频'),
        V.utils.el('button', {
          className: 'vshell-icon-btn', type: 'button',
          title: '关闭', 'aria-label': '关闭',
          onclick: close,
        }, V.utils.el('span', { className: 'codicon codicon-close' })),
      ]),
      dropZone,
      legacyEl,
      listEl,
      emptyEl,
    ]);
    backdrop = V.utils.el('div', { className: 'vshell-modal-backdrop vshell-local-backdrop' }, [box]);
    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) close();
    });
    // v0.5.6 第十三轮需求 7：全屏下浮窗挂全屏元素内（原生 fullscreen
    // 走 top layer，挂 body 会被盖住）——保持全屏状态下正常显示
    var fsEl = document.fullscreenElement
      || document.querySelector('.vshell-feed.is-feed-fullscreen-sim');
    var host = fsEl || document.querySelector('.vshell-app') || document.body;
    host.appendChild(backdrop);
    V.localVideos.init().then(renderList);
    // v0.5.6 第二十二轮需求 2：懒截帧完成 → 列表封面即时刷新
    if (!coverBound) {
      coverBound = true;
      window.addEventListener('vshell-local-cover', function () {
        if (backdrop) renderList();
      });
    }
  }

  function close() {
    if (backdrop) { backdrop.remove(); backdrop = null; }
    legacyEl = null;
  }

  V.localPanel = { open: open, close: close };
})();
