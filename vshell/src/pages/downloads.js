/* ============================================================
 * downloads — 下载管理页
 * 全局：线程数（1/2/4/8）、导入/导出记录、清空已完成
 * 任务卡片：封面/标题/状态/模式徽章/总进度/分轨进度/速度
 *         + 暂停/继续/取消/重试/移除
 * 说明：页面刷新后恢复任务需重新选择保存位置（FSA 手柄不跨页）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  function mount(outlet) {
    var done = false;
    var page = V.utils.el('div', { className: 'vshell-page vshell-page-downloads' });
    outlet.appendChild(page);

    // ---- 头部 ----
    var head = V.utils.el('div', { className: 'vshell-page-head' }, [
      V.utils.el('h1', { className: 'vshell-page-title' }, '下载管理'),
    ]);
    var controls = V.utils.el('div', { className: 'vshell-downloads-controls' });

    var threadWrap = V.utils.el('label', { className: 'vshell-control' }, [
      V.utils.el('span', { className: 'vshell-control-label' }, '并发数'),
      V.utils.el('select', {
        className: 'vshell-select',
        onchange: function () {
          V.downloader.config.threads = parseInt(this.value, 10) || 4;
        },
      }, [4, 2, 8, 1].map(function (n) {
        var o = document.createElement('option');
        o.value = String(n);
        o.textContent = String(n);
        if (n === V.downloader.config.threads) o.selected = true;
        return o;
      })),
    ]);
    threadWrap.querySelector('select').value = String(V.downloader.config.threads);

    controls.appendChild(threadWrap);
    controls.appendChild(V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary', type: 'button',
      onclick: function () { V.store.downloadJSON('vshell-backup.json'); },
    }, [
      V.utils.el('span', { className: 'codicon codicon-export' }),
      V.utils.el('span', { className: 'vshell-btn-text' }, '导出记录'),
    ]));
    controls.appendChild(V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary', type: 'button',
      onclick: function () {
        V.store.importFromFile().then(function (n) {
          V.toast.ok('已导入 ' + n + ' 条记录');
        }).catch(function (e) {
          V.toast.error('导入失败：' + e.message);
        });
      },
    }, [
      V.utils.el('span', { className: 'codicon codicon-import' }),
      V.utils.el('span', { className: 'vshell-btn-text' }, '导入记录'),
    ]));
    controls.appendChild(V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary', type: 'button',
      onclick: function () {
        V.downloader.clearDone();
        V.toast.info('已清空完成/失败/取消的任务');
      },
    }, [
      V.utils.el('span', { className: 'codicon codicon-clear-all' }),
      V.utils.el('span', { className: 'vshell-btn-text' }, '清空已完成'),
    ]));
    // v0.2.0 观看历史：清除按钮（用户拍板入口；二次确认防误触）
    var clearWatchedBtn = null, clearWatchedTimer = null;
    function resetClearWatched() {
      if (!clearWatchedBtn) return;
      clearWatchedBtn.querySelector('.vshell-btn-text').textContent = '清除观看记录';
      clearWatchedBtn.classList.remove('is-confirm');
    }
    clearWatchedBtn = V.utils.el('button', {
      className: 'vshell-btn vshell-btn-secondary vshell-dl-clearwatched', type: 'button',
      onclick: function () {
        if (!clearWatchedBtn.classList.contains('is-confirm')) {
          clearWatchedBtn.querySelector('.vshell-btn-text').textContent = '确认清除？';
          clearWatchedBtn.classList.add('is-confirm');
          if (clearWatchedTimer) clearTimeout(clearWatchedTimer);
          clearWatchedTimer = setTimeout(resetClearWatched, 3000);
          return;
        }
        if (clearWatchedTimer) { clearTimeout(clearWatchedTimer); clearWatchedTimer = null; }
        var n = V.watched ? V.watched.clear() : 0;
        resetClearWatched();
        V.toast.ok(n ? ('已清除 ' + n + ' 条观看记录') : '没有观看记录');
      },
    }, [
      V.utils.el('span', { className: 'codicon codicon-history' }),
      V.utils.el('span', { className: 'vshell-btn-text' }, '清除观看记录'),
    ]);
    controls.appendChild(clearWatchedBtn);
    head.appendChild(controls);
    page.appendChild(head);

    var listHost = V.utils.el('div', { className: 'vshell-downloads-list' });
    page.appendChild(listHost);

    // ---- 渲染 ----
    var STATUS_TEXT = {
      queued: '排队中', downloading: '下载中', merging: '合并中',
      paused: '已暂停', done: '已完成', failed: '失败', canceled: '已取消',
    };
    function opBtn(icon, label, fn) {
      return V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary vshell-dl-op', type: 'button',
        onclick: fn,
      }, [
        V.utils.el('span', { className: 'codicon ' + icon }),
        V.utils.el('span', { className: 'vshell-btn-text' }, label),
      ]);
    }

    /* ---- 渲染：**增量更新**（v0.6.190，用户需求 2「下载管理页一直在闪动」）----
     * 原实现每次 update 都 `listHost.innerHTML = ''` 整表重建。下载中的任务每秒会
     * emit 多次进度（medl 的 onProgress 每次分片回调 + 1s tick），于是整页以最高
     * 4 次/秒的频率被拆掉重建 → 缩略图重新请求、进度条动画重置、悬停/焦点/滚动
     * 位置全丢，看上去就是「一直在闪动」。改为按 task.id 复用卡片节点，只改变动
     * 的字段（宽度/百分比/速度/状态类名），节点一旦建好就不再销毁。 */
    var cards = {};        // task.id → rec（节点引用集合）
    var emptyEl = null;

    function modeText(t) {
      return t.mode === 'merge' ? '合并 MP4'
        : t.mode === 'medl' ? (t.kind === 'm3u8' ? 'm3u8 转 MP4' : '直链多线程')
        : '双文件';
    }
    function progressOf(t) {
      var isMedl = t.mode === 'medl';
      var total = isMedl ? 1 : t.tracks.reduce(function (s, x) { return s + (x.size || 0); }, 0);
      var tdone = isMedl ? (t.progress || 0) : t.tracks.reduce(function (s, x) { return s + (x.doneBytes || 0); }, 0);
      var pct = total ? Math.min(100, tdone / total * 100) : 0;
      return { isMedl: isMedl, total: total, tdone: tdone, pct: pct };
    }

    function createCard(t) {
      var card = V.utils.el('div', { className: 'vshell-dl-card vshell-status-' + t.status });
      var thumb = V.utils.el('img', {
        className: 'vshell-dl-thumb', src: t.pic || '', alt: '', loading: 'lazy',
      });
      var main = V.utils.el('div', { className: 'vshell-dl-main' });
      var titleEl = V.utils.el('div', { className: 'vshell-dl-title' }, t.title || '');
      var statusChip = V.utils.el('span', { className: 'vshell-dl-chip vshell-dl-chip-status' },
        STATUS_TEXT[t.status] || t.status);
      var modeChip = V.utils.el('span', { className: 'vshell-dl-chip vshell-dl-chip-mode' }, modeText(t));
      var qualityChip = t.qualityLabel
        ? V.utils.el('span', { className: 'vshell-dl-chip' }, t.qualityLabel) : null;
      var top = V.utils.el('div', { className: 'vshell-dl-top' }, [titleEl, statusChip, modeChip, qualityChip]);
      main.appendChild(top);

      var barFill = V.utils.el('span', { className: 'vshell-dl-bar-fill' });
      main.appendChild(V.utils.el('div', { className: 'vshell-dl-bar' }, [barFill]));

      var pctEl = V.utils.el('span', {}, '0%');
      var speedEl = V.utils.el('span', {}, '');
      speedEl.style.display = 'none';
      var sizeEl = V.utils.el('span', {}, '');
      main.appendChild(V.utils.el('div', { className: 'vshell-dl-meta' }, [pctEl, speedEl, sizeEl]));

      var opsHost = V.utils.el('div', { className: 'vshell-dl-ops' });
      main.appendChild(opsHost);

      card.appendChild(thumb);
      card.appendChild(main);
      return {
        card: card, thumb: thumb, main: main, titleEl: titleEl, statusChip: statusChip,
        modeChip: modeChip, barFill: barFill, pctEl: pctEl, speedEl: speedEl, sizeEl: sizeEl,
        opsHost: opsHost, errorEl: null, trackNodes: [], trackRefs: [],
        // 上次写入的值（相同就跳过，避免无谓的样式/文本写入触发重排）
        last: { thumb: t.pic || '', cls: card.className, title: t.title || '', status: t.status,
          mode: modeText(t), pctTxt: '', speedTxt: '', sizeTxt: '', trackSig: '', opsKey: '', err: null },
      };
    }

    function updateCard(rec, t) {
      var L = rec.last;
      var cls = 'vshell-dl-card vshell-status-' + t.status;
      if (L.cls !== cls) { L.cls = cls; rec.card.className = cls; }

      var pic = t.pic || '';
      if (L.thumb !== pic) { L.thumb = pic; rec.thumb.src = pic; }

      var title = t.title || '';
      if (L.title !== title) { L.title = title; rec.titleEl.textContent = title; }

      if (L.status !== t.status) {
        L.status = t.status;
        rec.statusChip.textContent = STATUS_TEXT[t.status] || t.status;
      }
      var mt = modeText(t);
      if (L.mode !== mt) { L.mode = mt; rec.modeChip.textContent = mt; }

      var p = progressOf(t);
      var pctTxt = Math.round(p.pct) + '%';
      if (L.pctTxt !== pctTxt) {
        L.pctTxt = pctTxt;
        rec.pctEl.textContent = pctTxt;
        rec.barFill.style.width = p.pct + '%';
      }
      var speedTxt = (t.status === 'downloading' && t.speed) ? V.downloader.fmtBytes(t.speed) + '/s' : '';
      if (L.speedTxt !== speedTxt) {
        L.speedTxt = speedTxt;
        rec.speedEl.textContent = speedTxt;
        rec.speedEl.style.display = speedTxt ? '' : 'none';
      }
      var sizeTxt = p.isMedl
        ? ((t.files && t.files[0] && t.files[0].name) || '')
        : V.downloader.fmtBytes(p.tdone) + ' / ' + V.downloader.fmtBytes(p.total);
      if (L.sizeTxt !== sizeTxt) { L.sizeTxt = sizeTxt; rec.sizeEl.textContent = sizeTxt; }

      // 分轨（medl 任务无分轨）：结构（条数/尺寸）变了才重建行，否则只改宽度
      var tracks = t.tracks || [];
      var sig = tracks.map(function (tr) {
        return tr.kind + ':' + (tr.size || 0) + ':' + (tr.width || 0) + 'x' + (tr.height || 0);
      }).join('|');
      if (L.trackSig !== sig) {
        L.trackSig = sig;
        // 分轨行直接挂在 main 里（保持与旧实现相同的 DOM 形状：main 的 flex gap 生效）
        rec.trackNodes.forEach(function (n) { n.remove(); });
        rec.trackNodes = [];
        rec.trackRefs = tracks.map(function (tr) {
          var fill = V.utils.el('span', { className: 'vshell-dl-track-fill' });
          var pctEl = V.utils.el('span', { className: 'vshell-dl-track-pct' }, '--');
          var row = V.utils.el('div', { className: 'vshell-dl-track' }, [
            V.utils.el('span', { className: 'vshell-dl-track-label' },
              (tr.kind === 'video' ? '视频' : '音频') +
              (tr.width ? ' ' + tr.width + '×' + tr.height : '')),
            V.utils.el('span', { className: 'vshell-dl-track-bar' }, [fill]),
            pctEl,
          ]);
          rec.main.insertBefore(row, rec.opsHost);
          rec.trackNodes.push(row);
          return { fill: fill, pctEl: pctEl, lastW: null, lastT: null };
        });
      }
      for (var i = 0; i < tracks.length && i < rec.trackRefs.length; i++) {
        var tr = tracks[i], ref = rec.trackRefs[i];
        var trPct = tr.size ? Math.min(100, tr.doneBytes / tr.size * 100) : 100;
        var w = (tr.size ? trPct : 100) + '%';
        if (ref.lastW !== w) { ref.lastW = w; ref.fill.style.width = w; }
        var txt = tr.size ? Math.round(trPct) + '%' : '--';
        if (ref.lastT !== txt) { ref.lastT = txt; ref.pctEl.textContent = txt; }
      }

      // 错误行：出现则插入到操作区之前，消失则移除
      var err = t.error || null;
      if (L.err !== err) {
        L.err = err;
        if (rec.errorEl) { rec.errorEl.remove(); rec.errorEl = null; }
        if (err) {
          rec.errorEl = V.utils.el('div', { className: 'vshell-dl-error' }, err);
          rec.main.insertBefore(rec.errorEl, rec.opsHost);
        }
      }

      // 操作按钮：只在「状态 / 模式 / 跳过标记」变化时重建（按钮 set 由它们决定）
      var opsKey = t.status + '|' + t.mode + '|' + (t.skippedExisting ? 's' : '');
      if (L.opsKey !== opsKey) {
        L.opsKey = opsKey;
        rec.opsHost.innerHTML = '';
        if (t.status === 'downloading') {
          if (t.mode !== 'medl') {
            rec.opsHost.appendChild(opBtn('codicon-debug-pause', '暂停', function () { V.downloader.pause(t.id); }));
          }
          rec.opsHost.appendChild(opBtn('codicon-close', '取消', function () { V.downloader.cancel(t.id); }));
        } else if (t.status === 'paused') {
          rec.opsHost.appendChild(opBtn('codicon-play', '继续', function () { V.downloader.resume(t.id); }));
          rec.opsHost.appendChild(opBtn('codicon-close', '取消', function () { V.downloader.cancel(t.id); }));
        } else if (t.status === 'failed') {
          rec.opsHost.appendChild(opBtn('codicon-refresh', '重试', function () { V.downloader.retry(t.id); }));
          rec.opsHost.appendChild(opBtn('codicon-trash', '移除', function () { V.downloader.remove(t.id); }));
        } else if (t.status === 'canceled' || t.status === 'done') {
          // v0.6.191：因「目标目录已有同名文件」被跳过的任务 → 给显式重下入口
          // （retry 走 force，绕过文件存在检查；避免标题撞名时被永久拦住）
          if (t.skippedExisting) {
            rec.opsHost.appendChild(opBtn('codicon-cloud-download', '重新下载', function () { V.downloader.retry(t.id); }));
          }
          rec.opsHost.appendChild(opBtn('codicon-trash', '移除', function () { V.downloader.remove(t.id); }));
        }
      }
    }

    function render(tasks) {
      if (done) return;
      if (!tasks.length) {
        Object.keys(cards).forEach(function (id) {
          cards[id].card.remove();
          delete cards[id];
        });
        if (!emptyEl) {
          var go = V.utils.el('a', {
            className: 'vshell-btn vshell-btn-primary', href: '#/',
          }, '去逛逛');
          emptyEl = V.wall.empty('暂无下载任务', 'codicon-cloud-download', go);
          listHost.appendChild(emptyEl);
        }
        return;
      }
      if (emptyEl) { emptyEl.remove(); emptyEl = null; }
      var alive = {};
      tasks.forEach(function (t) { alive[t.id] = true; });
      // 先摘掉已不存在的任务卡
      Object.keys(cards).forEach(function (id) {
        if (!alive[id]) { cards[id].card.remove(); delete cards[id]; }
      });
      // 再按 list() 顺序复用/新建并就地更新
      var prev = null;
      tasks.forEach(function (t) {
        var rec = cards[t.id];
        if (!rec) { rec = cards[t.id] = createCard(t); }
        updateCard(rec, t);
        var want = prev ? prev.nextSibling : listHost.firstChild;
        if (rec.card !== want) listHost.insertBefore(rec.card, want);
        prev = rec.card;
      });
    }

    var rerender = V.utils.debounce(function () {
      render(V.downloader.list());
    }, 250);
    V.downloader.on(function () { rerender(); });

    render(V.downloader.list());

    return {
      destroy: function () {
        done = true;
        page.remove();
      },
    };
  }

  V.pages = V.pages || {};
  V.pages.downloads = { mount: mount };
})();
