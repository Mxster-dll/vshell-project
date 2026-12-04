/* ============================================================
 * local — 本地视频（两层：#/local 文件夹总览 / #/local/<文件夹> 内容）
 *
 * v0.6.158 用户澄清：本地「文件夹」= 应用内的**虚拟聚合**（与系统文件夹
 *   没有任何关系），每个文件夹 = 一个独立数据源 —— 在设置页的数据源管理里
 *   可以独立开关、也可以设为隐私。「未分组」= 没归入任何文件夹的那部分。
 *
 * 沿革：v0.6.128 独立页面；v0.6.132 升格一等数据源；v0.6.135 按路径引用导入
 *   （不复制内容）；v0.6.156 曾按「磁盘目录 = 源」实现，用户澄清后撤销。
 * 数据：V.localVideos（IndexedDB 'vshell-local'/'files' 存句柄；文件夹元数据
 *   存 settings 类键 localFolders）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  function mount(outlet, params) {
    var done = false;
    var feedInst = null;
    var folderId = (params && params.folderId) || null;   // null = 文件夹总览
    var LV = V.localVideos;

    var page = V.utils.el('div', { className: 'vshell-page vshell-page-local' });
    outlet.appendChild(page);

    var titleEl = V.utils.el('h1', { className: 'vshell-page-title' }, '本地视频');
    var countEl = V.utils.el('span', { className: 'vshell-page-sub' });
    var controls = V.utils.el('div', { className: 'vshell-local-controls' });
    var backBtn = folderId ? V.utils.el('button', {
      className: 'vshell-icon-btn vshell-page-back', type: 'button', 'aria-label': '返回',
      onclick: function () { V.router.nav('/local'); },
    }, V.utils.el('span', { className: 'codicon codicon-arrow-left' })) : null;
    var headKids = [];
    if (backBtn) headKids.push(backBtn);
    headKids.push(titleEl, countEl, controls);
    page.appendChild(V.utils.el('div', { className: 'vshell-page-head' }, headKids));

    var editHost = V.utils.el('div', { className: 'vshell-local-edit' });
    editHost.hidden = true;
    page.appendChild(editHost);
    var notice = V.utils.el('div', { className: 'vshell-local-notice' });
    notice.hidden = true;
    page.appendChild(notice);
    var body = V.utils.el('div', { className: 'vshell-local-body' });
    page.appendChild(body);

    function btn(label, icon, primary, onClick, title) {
      return V.utils.el('button', {
        className: 'vshell-btn ' + (primary ? 'vshell-btn-primary' : 'vshell-btn-secondary'),
        type: 'button', title: title || label, onclick: onClick,
      }, [V.utils.el('span', { className: 'codicon ' + icon }),
          V.utils.el('span', { className: 'vshell-btn-text' }, label)]);
    }
    function openPanel() {
      if (V.localPanel && V.localPanel.open) V.localPanel.open();
    }
    /** 导入到当前层（总览 → 未分组；文件夹内 → 该文件夹） */
    function doImport() {
      if (!LV || !LV.pickAndImport) { openPanel(); return; }
      LV.pickAndImport(folderId).then(function (added) {
        if (added && added.length) {
          V.toast.ok('已添加 ' + added.length + ' 个本地视频（按路径引用）');
          renderAll();
        }
      });
    }
    /** 内联输入（新建/重命名共用；不用 window.prompt——WebView2 会拦） */
    function inlineName(initial, placeholder, onCommit) {
      editHost.innerHTML = '';
      var input = V.utils.el('input', {
        className: 'vshell-local-input', type: 'text', placeholder: placeholder || '名称',
      });
      input.value = initial || '';
      function close() { editHost.innerHTML = ''; editHost.hidden = true; }
      function commit() {
        var v = String(input.value || '').trim();
        if (v) onCommit(v);
        close();
      }
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') close();
      });
      editHost.appendChild(input);
      editHost.appendChild(V.utils.el('button', {
        className: 'vshell-btn vshell-btn-primary', type: 'button', onclick: commit,
      }, '确定'));
      editHost.appendChild(V.utils.el('button', {
        className: 'vshell-btn', type: 'button', onclick: close,
      }, '取消'));
      editHost.hidden = false;
      try { input.focus(); input.select(); } catch (e) { /* noop */ }
    }
    function createFolder() {
      inlineName('', '文件夹名称', function (name) {
        var f = LV.createFolder(name);
        V.toast.ok('已新建文件夹「' + f.name + '」');
        renderAll();
      });
    }
    function renameFolder() {
      var f = (LV.folderSources() || []).filter(function (x) { return x.id === folderId; })[0];
      if (!f) return;
      inlineName(f.name, '文件夹名称', function (name) {
        LV.renameFolder(folderId, name);
        V.toast.ok('已重命名为「' + name + '」');
        renderAll();
      });
    }
    function deleteFolder() {
      var f = (LV.folderSources() || []).filter(function (x) { return x.id === folderId; })[0];
      if (!f) return;
      var n = LV.deleteFolder(folderId);
      V.toast.ok('已删除文件夹「' + f.name + '」：' + n + ' 个视频回到「未分组」（视频登记未删）');
      V.router.nav('/local');
    }

    /* 控制按钮按层装配 */
    if (folderId) {
      controls.appendChild(btn('导入到此', 'codicon-cloud-upload', true, doImport));
      controls.appendChild(btn('重命名', 'codicon-edit', false, renameFolder));
      controls.appendChild(btn('删除文件夹', 'codicon-trash', false, deleteFolder,
        '只解除聚合：里面的视频回到「未分组」，不会删除视频'));
      controls.appendChild(btn('管理', 'codicon-settings-gear', false, openPanel));
    } else {
      controls.appendChild(btn('新建文件夹', 'codicon-new-folder', true, createFolder));
      controls.appendChild(btn('导入视频', 'codicon-cloud-upload', false, doImport,
        '按路径引用添加视频（不复制文件内容）→ 进「未分组」'));
      controls.appendChild(btn('管理', 'codicon-settings-gear', false, openPanel));
    }

    /* v0.6.135 提示条：需授权（句柄跨会话权限被系统收回）/ 旧版复制条目 */
    function renderNotice() {
      if (done) return;
      notice.innerHTML = '';
      notice.hidden = true;
      var kids = [];
      var need = (LV && LV.needsPermission) ? LV.needsPermission() : [];
      if (need.length) {
        kids.push(V.utils.el('span', { className: 'vshell-local-notice-text' },
          need.length + ' 个视频需要重新授权才能播放（重启后系统会收回文件读取权限）'));
        kids.push(V.utils.el('button', {
          className: 'vshell-btn vshell-btn-primary', type: 'button',
          onclick: function () {
            var jobs = need.map(function (x) {
              return LV.requestAccess(x.id).catch(function () { return false; });
            });
            Promise.all(jobs).then(function (rs) {
              V.toast.ok('已授权 ' + rs.filter(Boolean).length + '/' + need.length);
              renderAll();
            });
          },
        }, '全部授权'));
      }
      var old = (LV && LV.legacyCopies) ? LV.legacyCopies() : [];
      if (old.length) {
        kids.push(V.utils.el('span', { className: 'vshell-local-notice-text' },
          old.length + ' 个旧版条目把视频内容复制在应用数据里'));
        kids.push(V.utils.el('button', {
          className: 'vshell-btn', type: 'button',
          title: '只删应用内的副本，不动磁盘文件',
          onclick: function () {
            LV.removeLegacyCopies().then(function (n) {
              V.toast.ok('已移除 ' + n + ' 个复制版条目（磁盘文件未动）');
              renderAll();
            });
          },
        }, '移除复制版'));
      }
      if (!kids.length) return;
      kids.forEach(function (k) { notice.appendChild(k); });
      notice.hidden = false;
    }

    /** 文件夹卡片（总览层） */
    function folderCard(f) {
      var card = V.utils.el('button', {
        className: 'vshell-folder-card' + (f.folder ? '' : ' is-loose'),
        type: 'button',
        title: f.folder ? ('打开文件夹：' + f.name) : '没归入任何文件夹的本地视频',
        onclick: function () { V.router.nav('/local/' + encodeURIComponent(f.id)); },
      });
      var cover = V.utils.el('div', { className: 'vshell-folder-cover' });
      if (f.cover) cover.appendChild(V.utils.el('img', { src: f.cover, alt: '' }));
      else cover.appendChild(V.utils.el('span', {
        className: 'codicon ' + (f.folder ? 'codicon-folder' : 'codicon-file-media'),
      }));
      card.appendChild(cover);
      card.appendChild(V.utils.el('div', { className: 'vshell-folder-meta' }, [
        V.utils.el('span', { className: 'vshell-folder-name' }, f.name),
        V.utils.el('span', { className: 'vshell-folder-count' }, f.count + ' 个视频'),
      ]));
      return card;
    }

    function renderAll() {
      if (done) return;
      if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
      body.innerHTML = '';
      renderNotice();
      if (!folderId) {
        var folders = (LV && LV.folderList) ? LV.folderList() : [];
        var total = folders.reduce(function (a, f) { return a + f.count; }, 0);
        titleEl.textContent = '本地视频';
        countEl.textContent = folders.length + ' 个文件夹 · ' + total + ' 个视频';
        var grid = V.utils.el('div', { className: 'vshell-folders-grid' });
        folders.forEach(function (f) { grid.appendChild(folderCard(f)); });
        body.appendChild(grid);
        return;
      }
      var items = (LV && LV.itemsOf) ? LV.itemsOf(folderId) : [];
      var f0 = (LV.folderSources() || []).filter(function (x) { return x.id === folderId; })[0];
      titleEl.textContent = f0 ? f0.name : '本地视频';
      countEl.textContent = items.length ? (items.length + ' 个视频') : '';
      if (!items.length) {
        body.appendChild(V.wall.empty('这个文件夹里还没有视频', 'codicon-folder',
          btn('导入到此', 'codicon-cloud-upload', true, doImport)));
        return;
      }
      if (V.viewMode.get() === 'wall') body.appendChild(V.wall.grid(items));
      else feedInst = V.feed.mount(body, { items: items });
    }

    /* 懒截帧完成 → 就地回填；总览层要重画（文件夹封面取自成员） */
    function onCover(e) {
      if (done) return;
      if (!folderId) { renderAll(); return; }
      var id = e && e.detail && e.detail.id;
      if (!id) return;
      var lv = (LV && LV.find) ? LV.find(id) : null;
      if (!lv || !lv.cover) return;
      var holder = body.querySelector('.vsc-video-card[data-id="' + id + '"]');
      var card = holder ? holder.querySelector('video.vsc-video') : null;
      if (card && !card.getAttribute('poster')) card.setAttribute('poster', lv.cover);
      // v0.6.194：占位层必须摘掉——它是不透明渐变层（inset:0/opacity:1），
      // 只 remove('is-local-nocover') 会让 CSS 组合规则失配 → poster 被盖住
      // （用户报「加完本地视频没封面，重进页面才有」的根因，见 localvideos.js）
      if (holder) {
        holder.classList.remove('is-local-nocover');
        holder.classList.add('has-cover');
        var ph = holder.querySelector('.vsc-video-placeholder');
        if (ph && ph.parentNode) ph.parentNode.removeChild(ph);
      }
      var poster = body.querySelector('.vshell-feed-slide[data-id="' + id + '"] .vshell-feed-poster');
      if (poster && !poster.getAttribute('src')) {
        poster.src = lv.cover;
        poster.style.display = '';
      }
    }
    function onChange() { if (!done) renderAll(); }

    window.addEventListener('vshell-local-cover', onCover);
    window.addEventListener('vshell-local-change', onChange);
    var offMode = V.viewMode ? V.viewMode.onChange(function () { if (!done) renderAll(); }) : null;
    var offLayout = V.wall ? V.wall.onLayoutChange(function () { if (!done) renderAll(); }) : null;

    renderAll();

    return {
      destroy: function () {
        done = true;
        window.removeEventListener('vshell-local-cover', onCover);
        window.removeEventListener('vshell-local-change', onChange);
        if (offMode) { try { offMode(); } catch (e) { /* noop */ } offMode = null; }
        if (offLayout) { try { offLayout(); } catch (e) { /* noop */ } offLayout = null; }
        if (feedInst) { try { feedInst.destroy(); } catch (e) { /* noop */ } feedInst = null; }
        page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.local = { mount: mount };
})();
