/* ============================================================
 * feed — 共享抖音刷视图组件（v0.3.85 从 watchlist 提取通用化）
 * 主页 / 搜索 / 待看 / 收藏 / 黑名单 共用：
 *   纵向滑动吸附 + 静音自动播放（无全屏）+ 顶部信息（头像/标题
 *   +复制/UP名）+ 右侧动作列 + 滑到底无限加载（getMore）
 *
 * API：V.feed.mount(container, opts) → { destroy }
 *   opts: {
 *     items:  初始条目数组（可选）
 *     getMore: fn → Promise<{items:[...]} | null>  滑到底调用；
 *             返回 null 或空数组 → 停止加载（不再触发）
 *     actions: [{ icon, label, onClick(item) }]    右侧动作列；
 *             默认 [待看, 收藏]（toggleWatch/toggleFav）
 *   }
 * 数据变化（取消待看/收藏/解除屏蔽）由各页面 onChange 整体重渲染，
 * 组件不感知移除。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

    /* v0.5.0 角色头像（刷页/详情页共用语义：圆形）：
     *  - 已赋予角色 → 角色图（无图/加载失败 → 白底首字）
     *  - 冲突 → 冲突 icon（**可点击**打开处理弹窗，用户拍板不自动弹窗）
     *  - 无角色 → + 号添加按钮（v0.5.3：用户需求，点击唤出添加角色弹窗；
     *    v0.5.1 曾为不显示——最新需求覆盖）
     * 返回 {el, role, conflict}（el 可为 null；role = 角色对象|null；
     *  conflict=true 时 meta 行显示「角色冲突」文本，v0.5.3 用户需求） */
  /** 视频快照（角色主页「手动添加」列表数据；v0.5.6） */
  function itemMeta(item) {
    return {
      id: item.id,
      bvid: item.bvid || item.id,
      title: item.title || '',
      cover: item.cover || item.pic || '',   // v0.5.6 第九轮：feed 条目封面在 pic（原取 cover 恒空 → 代表作无图）
      url: '#/video/' + item.id,
      pubdate: item.pubdate || '',   // v0.5.6 第八轮：快照带日期（角色主页卡片右下角）
    };
  }

  /** v0.6.30 多角色：返回 {els:[头像按钮...], roles:[角色...], conflict:false}——
   *  全部角色各一个头像（点击进各自角色主页）；无角色 → + 号添加按钮 */
  function avatarFor(item) {
    var cres = (V.characters && V.characters.charFor)
      ? V.characters.charFor(item.id, item) : { kind: 'none' };
    var chars = cres.kind === 'char' ? (cres.chars || []) : [];
    if (chars.length) {
      var els = chars.map(function (c) {
        // v0.5.3b：图片头像也可点击（v0.5.6：点击 → **角色主页**）
        var btn = V.utils.el('button', {
          className: 'vshell-feed-avatar',
          type: 'button',
          title: '角色：' + c.name + '——点击进入角色主页',
          'aria-label': '角色主页：' + c.name,
        });
        var setLetter = function () {
          btn.innerHTML = '';
          btn.appendChild(V.utils.el('span', { className: 'vshell-feed-avatar-letter' },
            String(c.name).charAt(0) || '?'));
        };
        if (c.icon) {
          btn.appendChild(V.utils.el('img', { src: c.icon, alt: '', onerror: setLetter }));
        } else {
          setLetter();
        }
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          V.router.nav('/role/' + encodeURIComponent(c.name));
        });
        return btn;
      });
      return { els: els, roles: chars, conflict: false };
    }
    // v0.5.3：无角色 → + 号添加按钮（点击 → 添加角色弹窗）
    var addBtn = V.utils.el('button', {
      className: 'vshell-feed-avatar is-add',
      type: 'button',
      title: '添加角色',
      'aria-label': '添加角色',
    }, [V.utils.el('span', { className: 'codicon codicon-add' })]);
    addBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (V.charPicker && V.charPicker.edit) {
        V.charPicker.edit(item.id, item.title, '添加角色', itemMeta(item), item.sourceId);
      }
    });
    return { els: [addBtn], roles: [], conflict: false };
  }

  /** meta 行内容（v0.6.30：全部角色名并排 + 独立「更改角色」编辑按钮；
   *  关注按钮移除——多角色下语义模糊，关注入口保留在角色列表/角色主页。
   *  初渲染与 updateRole 差量刷新共用） */
  function metaContent(av, item) {
    var children = [];
    (av.roles || []).forEach(function (rc) {
      children.push(V.utils.el('button', {
        className: 'vshell-feed-meta-name',
        type: 'button',
        title: '角色：' + rc.name + '——点击进入角色主页',
        'aria-label': '角色主页：' + rc.name,
        onclick: function (e) {
          e.stopPropagation();
          V.router.nav('/role/' + encodeURIComponent(rc.name));
        },
      }, rc.name));
    });
    if ((av.roles || []).length) {
      children.push(V.utils.el('button', {
        className: 'vshell-feed-meta-edit',
        type: 'button',
        title: '更改角色',
        'aria-label': '更改角色',
        onclick: function (e) {
          e.stopPropagation();
          if (V.charPicker && V.charPicker.edit) {
            V.charPicker.edit(item.id, item.title, null, itemMeta(item), item.sourceId);
          }
        },
      }, V.utils.el('span', { className: 'codicon codicon-edit' })));
    }
    return children;
  }

  function mount(container, opts) {
    opts = opts || {};
    var adapter = V.siteAdapters.current();
    var done = false;
    var io = null;
    var playInfoCache = {};
    // v0.6.118：条目 → 封面 URL（解密成功后写入）。离屏释放媒体时要把静态封面
    // 放回去（attachPlayer 已经把原 poster 元素删了），否则滑走就是纯黑。
    var picUrlCache = {};
    var slides = [];          // {item, root, media, poster, player, pi, visible, relPoster}
    var feed = V.utils.el('div', { className: 'vshell-feed' });
    container.appendChild(feed);

    // v0.3.96 用户需求：右侧按钮标准化为四个——详情 / 待看 / 收藏 / 黑名单；
    // 后三个已在对应列表中时用对应色高亮（待看蓝 / 收藏红 / 黑名单橙），
    // 由 feedAction 的 kind + active(item) 驱动（点击后立即 refresh）
    var actions = opts.actions || [
      { icon: 'codicon-arrow-right', label: '详情', onClick: function (item) {
          // v0.5.7 多源：详情跳转带源前缀（跨源同 id 是不同实体）
          V.router.nav('/video/' + (item.sourceId && item.sourceId !== 'local'
            ? item.sourceId + ':' : '') + item.id);
        } },
      {
        /* v0.6.165 用户需求：抖音刷右侧动作列加「下载」——目标解析与详情页
           共用 V.downloader.targetFromPlayInfo，取源复用 primePlayInfo（与
           播放同一条路径 / 同一份缓存，不额外发请求）。 */
        icon: 'codicon-cloud-download', label: '下载',
        onClick: function (item) { startFeedDownload(item); },
      },
      {
        icon: 'codicon-bookmark', label: '待看', kind: 'watch',
        active: function (item) { return !!(V.saved && V.saved.isWatch(item.id, item.sourceId)); },
        onClick: function (item) { V.saved.toggleWatch(item); },
      },
      {
        icon: 'codicon-heart', label: '收藏', kind: 'fav',
        active: function (item) { return !!(V.saved && V.saved.isFav(item.id, item.sourceId)); },
        onClick: function (item) { V.saved.toggleFav(item); },
      },
      {
        icon: 'codicon-circle-slash', label: '黑名单', kind: 'black',
        active: function (item) { return !!(V.blacklist && V.blacklist.isBlocked(item.id, item.sourceId)); },
        onClick: function (item) {
          if (!V.blacklist) return;
          if (V.blacklist.isBlocked(item.id, item.sourceId)) {
            V.blacklist.remove(item.id, item.sourceId);
            V.toast.ok('已解除屏蔽');
          } else {
            V.blacklist.add(item);
            V.toast.ok('已屏蔽：' + (item.title || ''));
          }
        },
      },
    ];

    // ---- v0.3.97 用户需求：取消待看/收藏/黑名单后不立刻让视频消失——
    // 先标记 pendingRemove；直到该 slide 被刷走（向上/向下离开视口）才真正
    // 从列表移除；若在划走前恢复（重新加入）→ 清除标记，什么事都不发生。
    // 仅列表驱动页面生效（opts.inList 提供"该项是否仍属于当前列表"判断；
    // 主页/搜索等非列表 feed 不传 → 取消操作不影响 feed 内容）
    var pendingRemove = {};        // id -> true
    var offSaved = null;
    var offBlack = null;
    if (typeof opts.inList === 'function') {
      offSaved = V.saved ? V.saved.on(onListChange) : null;
      offBlack = V.blacklist ? V.blacklist.onChange(onListChange) : null;
    }
    function onListChange() {
      if (done || typeof opts.inList !== 'function') return;
      var gone = [];
      slides.forEach(function (s) {
        if (opts.inList(s.item)) {
          delete pendingRemove[s.item.id];       // 恢复 → 取消移除
        } else {
          pendingRemove[s.item.id] = true;
          if (!s.visible) gone.push(s.item.id);  // 已划走 → 立即移除
        }
      });
      gone.forEach(function (id) { removeSlide(id); });
    }

    // ---- v0.3.92 用户需求：鼠标静止一段时间 → 隐藏顶部标题/阴影与右侧动作列；
    // 鼠标移动/滚动 → 恢复显示。全部 slide 暂停时不隐藏（否则找不到恢复按钮）。
    // v0.3.93：等待时间 2.5s → 1.5s；v0.3.94：→ 0.7s（用户反馈过长）
    // （播放器控件在 mutedAutoplay 下由播放器自身 0.7s 自动隐藏，节奏一致）
    var UI_HIDE_MS = 700;
    var uiTimer = null;
    // v0.5.4 用户需求：隐藏时悬停的控件保留显示（只隐藏其他）。
    // 实现 = 隐藏前检查（A 方案）：mousemove/scroll 记录最后坐标；
    // uiTimer 到点先 peekUI(最后坐标) 给命中 slide 的 info/actions 加
    // .is-peeked，再加 is-ui-hidden（CSS：隐藏态 info/actions opacity 0，
    // .is-peeked 唯一显示）。mousemove 本身触发 pokeUI 恢复全部，故不做
    // 隐藏态动态 peek（B 方案无效）。
    var lastMX = -1, lastMY = -1;
    function hitRect(x, y, el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 &&
        x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }
    function clearPeek() {
      feed.querySelectorAll('.vshell-feed-info.is-peeked, .vshell-feed-actions.is-peeked')
        .forEach(function (x) { x.classList.remove('is-peeked'); });
    }
    function peekUI(x, y) {
      clearPeek();
      feed.querySelectorAll('.vshell-feed-slide').forEach(function (slide) {
        var info = slide.querySelector('.vshell-feed-info');
        var actions = slide.querySelector('.vshell-feed-actions');
        if (hitRect(x, y, info)) info.classList.add('is-peeked');
        if (hitRect(x, y, actions)) actions.classList.add('is-peeked');
      });
    }
    function pokeUI() {
      feed.classList.remove('is-ui-hidden');
      clearTimeout(uiTimer);
      uiTimer = setTimeout(function () {
        if (done) return;
        var anyPlaying = slides.some(function (s) {
          return s.visible && s.player && s.player.playing;
        });
        if (!anyPlaying) { pokeUI(); return; }   // 暂停中保持可见
        peekUI(lastMX, lastMY);                  // v0.5.4：隐藏前保留悬停控件
        feed.classList.add('is-ui-hidden');
      }, UI_HIDE_MS);
    }
    feed.addEventListener('mousemove', function (e) {
      lastMX = e.clientX; lastMY = e.clientY;
      pokeUI();
    }, { passive: true });
    feed.addEventListener('scroll', pokeUI, { passive: true });
    feed.addEventListener('mouseleave', clearPeek);
    pokeUI();

    (opts.items || []).forEach(function (it) { appendSlide(it); });

    // ---- v0.5.6 第十轮（用户需求 7）：抖音刷全屏——**feed 容器**全屏
    // （需求 7b：全屏后仍可上下滚动——feed 自身是滚动容器，全屏后
    // scroll-snap 继续生效；需求 7a：全屏按钮在**播放器控制条**（与详情页
    // 一致，动作列按钮已移除）；v0.5.6 第十二轮需求 7：全屏态播放控件
    // 正常按 0.7s 隐藏（用户澄清「控件不隐藏」是问题——与其他部分一致）
    // 原生 Fullscreen API 不可用（嵌入/无手势）→ .is-feed-fullscreen-sim
    // 模拟全屏（fixed 铺满）；Esc/系统退出原生全屏 → fullscreenchange 还原
    var feedFs = { on: false, sim: false };
    // 全屏态切换后同步 feed 内所有播放器控制条的全屏按钮图标
    // （feed 容器级全屏：各播放器的 fsBtn 图标统一跟随）
    function syncFeedFsIcons() {
      var ic = feedFs.on ? 'codicon-screen-normal' : 'codicon-screen-full';
      feed.querySelectorAll('.vshell-player-btn').forEach(function (b) {
        var s = b.querySelector('.codicon');
        if (s) s.className = 'codicon ' + ic;
      });
    }
    // ---- v0.6.120 全屏切换不再跳屏 ----
    // 每屏高度 = feed 容器高度（.vshell-feed-slide { height:100% }），全屏会改变
    // 容器高度 → 同一个 scrollTop 数值落到另一屏，甚至停在两屏之间（用户反馈
    // 「全屏/退出全屏后切到前几个或后几个视频」）。修法：切换前快照当前屏序号，
    // 切换后等布局稳定（双 rAF + 260ms + 900ms）把它对齐回去；过渡期间不让
    // onSlideEnter 改写快照（尺寸变化会引发一批 IO 回调，否则会对齐到错的屏）。
    var lastEnterIdx = 0;
    var fsSnapUntil = 0;
    var fsSnapTimer = null;
    /** 当前屏幕中央占比最大的 slide 序号（切换前调用才有意义） */
    function currentSlideIdx() {
      var fr = feed.getBoundingClientRect();
      var best = lastEnterIdx, bestOv = -1;
      for (var i = 0; i < slides.length; i++) {
        var r = slides[i].root.getBoundingClientRect();
        var ov = Math.min(r.bottom, fr.bottom) - Math.max(r.top, fr.top);
        if (ov > bestOv) { bestOv = ov; best = i; }
      }
      return best;
    }
    /** 把 feed 滚回 slides[idx] 的起始位置（容器高度已变，必须按当前几何重算） */
    function alignToSlide(idx) {
      if (done) return;
      var s = slides[idx];
      if (!s || !s.root.isConnected) return;
      var fr = feed.getBoundingClientRect();
      var sr = s.root.getBoundingClientRect();
      var target = sr.top - fr.top + feed.scrollTop;
      if (Math.abs(feed.scrollTop - target) <= 1) return;
      var prev = feed.style.scrollBehavior;
      feed.style.scrollBehavior = 'auto';    // 平滑滚动会把对齐拖成动画
      feed.scrollTop = target;
      feed.style.scrollBehavior = prev || '';
    }
    /** 全屏切换后恢复 idx 那一屏（三次尝试覆盖异步落地的尺寸变化） */
    function resnapFeed(idx) {
      fsSnapUntil = Date.now() + 900;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          alignToSlide(idx);
          clearTimeout(fsSnapTimer);
          fsSnapTimer = setTimeout(function () {
            alignToSlide(idx);
            setTimeout(function () { alignToSlide(idx); }, 640);
          }, 260);
        });
      });
    }
    function toggleFeedFullscreen() {
      var keepIdx = currentSlideIdx();   // v0.6.120：切换前记下当前屏
      if (feedFs.on) {
        if (feedFs.sim) { feedFs.sim = false; feed.classList.remove('is-feed-fullscreen-sim'); }
        if (document.fullscreenElement) document.exitFullscreen().catch(function () { /* noop */ });
        feed.classList.remove('is-feed-fullscreen');
        feedFs.on = false;
        syncFeedFsIcons();
        resnapFeed(keepIdx);            // v0.6.120：退出全屏后回到原来那一屏
        return;
      }
      feed.classList.add('is-feed-fullscreen');
      if (feed.requestFullscreen) {
        feed.requestFullscreen()
          .then(function () { feedFs.on = true; syncFeedFsIcons(); resnapFeed(keepIdx); })
          .catch(function () {
            feedFs.on = true; feedFs.sim = true;
            feed.classList.add('is-feed-fullscreen-sim');
            syncFeedFsIcons();
            resnapFeed(keepIdx);        // v0.6.120：模拟全屏同样要对齐
          });
      } else {
        feedFs.on = true; feedFs.sim = true;
        feed.classList.add('is-feed-fullscreen-sim');
        syncFeedFsIcons();
        resnapFeed(keepIdx);            // v0.6.120
      }
    }
    // 原生全屏退出（Esc/系统）→ 还原（sim 模式退出只走点击 toggle）
    document.addEventListener('fullscreenchange', function () {
      if (!feedFs.on || feedFs.sim) return;
      if (document.fullscreenElement !== feed) {
        // v0.6.120：Esc/系统退出——事件到达时几何已变，用进屏时记下的序号对齐
        var keepIdx = lastEnterIdx;
        feed.classList.remove('is-feed-fullscreen');
        feedFs.on = false;
        resnapFeed(keepIdx);
      }
    });

    // ---- 无限加载：滑到底 getMore（防抖：一次在途只发一个） ----
    var noMore = false;
    var loadingMore = false;
    var loadingMoreAt = 0;        // v0.6.124：在途起点（悬挂解锁用）
    var noMoreTries = 0;          // v0.6.124：null 结果的容忍次数
    var NO_MORE_MAX_TRIES = 3;
    var NO_MORE_RETRY_MS = 2500;
    var LOADING_MORE_TIMEOUT = 20000;
    if (typeof opts.getMore === 'function') {
      feed.addEventListener('scroll', onScroll);
      function onScroll() {
        if (done || noMore) return;
        if (loadingMore) {
          // v0.6.124：适配器调用可能悬挂不 settle（实测有）→ 到点解锁，
          // 否则 loadingMore 永久为 true，无限加载彻底失效
          if (Date.now() - loadingMoreAt < LOADING_MORE_TIMEOUT) return;
          loadingMore = false;
        }
        if (feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 400) {
          loadingMore = true;
          loadingMoreAt = Date.now();
          Promise.resolve(opts.getMore()).then(function (res) {
            loadingMore = false;
            if (done) return;
            if (!res || !res.items || !res.items.length) {
              // v0.6.124：null/空**不等于**「没有更多」——home 的 fetchNext 在
              // 「上一拉在途 / 源未就绪 / 已达上限」时也返回 null（可重试）。
              // 旧实现直接 noMore=true → 一次并发就永久关掉无限加载
              //（实测：冷启动空 feed 期间必中，滑到底再也拉不出第二页）。
              noMoreTries++;
              if (noMoreTries >= NO_MORE_MAX_TRIES) { noMore = true; return; }
              setTimeout(function () {
                if (done || noMore || loadingMore) return;
                onScroll();          // 仍停在底部才继续
              }, NO_MORE_RETRY_MS);
              return;
            }
            noMoreTries = 0;
            res.items.forEach(function (it) { appendSlide(it); });
          }).catch(function () { loadingMore = false; });
        }
      }
    }

    function appendSlide(item) {
      var slide = V.utils.el('section', {
        className: 'vshell-feed-slide',
        'data-idx': String(slides.length),
        'data-id': item.id,
      });

      var media = V.utils.el('div', { className: 'vshell-feed-media' });
      // 占位封面（播放器加载前）；无图/加载失败 → 隐藏露黑底（旧数据无 pic）
      var poster = V.utils.el('img', {
        className: 'vshell-feed-poster', src: item.pic || '', alt: '', loading: 'lazy',
        onerror: function () { this.style.display = 'none'; },
      });
      // v0.6.0 加密封面懒解密（同 video-card）：pic 是加密 URL → 异步解密回填
      if (item.pic && item.sourceId && V.siteAdapters && V.siteAdapters.picDecryptorFor) {
        var _fdec = V.siteAdapters.picDecryptorFor(item.sourceId);
        if (_fdec) {
          var _fraw = item.pic;
          poster.removeAttribute('src');
          poster.src = '';
          // v0.6.113：解密失败不再永久留空——有界退避重试（同 video-card）。
          // poster 一旦被移除（播放器接管，attachPlayer 里 s.poster.remove()）
          // 即停止重试。
          var FEED_PIC_DELAYS = [2500, 8000, 20000];
          var feedPicIdx = 0;
          var tryFeedPic = function () {
            _fdec(_fraw).then(function (u) {
              if (u) {
                poster.src = u; poster.style.display = '';
                picUrlCache[piKey(item)] = u;   // 供离屏释放时回填静态封面
                return;
              }
              nextFeedPic();
            }).catch(nextFeedPic);
          };
          var nextFeedPic = function () {
            if (!poster.isConnected || feedPicIdx >= FEED_PIC_DELAYS.length) return;
            var wait = FEED_PIC_DELAYS[feedPicIdx++];
            setTimeout(function () { if (poster.isConnected) tryFeedPic(); }, wait);
          };
          tryFeedPic();
        }
      }
      media.appendChild(poster);
      slide.appendChild(media);

      // 右侧动作列
      var actionCol = V.utils.el('div', { className: 'vshell-feed-actions' });
      actions.forEach(function (a) {
        actionCol.appendChild(feedAction(a, item));
      });
      slide.appendChild(actionCol);

      // 顶部信息（头像 + 标题 + 复制按钮 + 角色名/空）
      // v0.5.0：头像 = 角色图（圆形）/冲突 icon/UP 兜底；meta = 角色名，
      // 无角色时不显示（含 UP icon 与名字，用户需求）
      var av = avatarFor(item);
      var info = V.utils.el('div', { className: 'vshell-feed-info' }, [
        V.utils.el('div', { className: 'vshell-feed-head' }, [
          // v0.6.30 多角色：头像容器（全部角色并排，更新时整体替换）
          V.utils.el('div', { className: 'vshell-feed-head-avs' }, av.els),
          V.utils.el('div', { className: 'vshell-feed-head-text' }, [
            V.utils.el('div', { className: 'vshell-feed-title-row' }, [
              V.utils.el('div', { className: 'vshell-feed-title' }, item.title || ''),
              V.utils.el('button', {
                className: 'vshell-feed-copy', type: 'button',
                'aria-label': '复制标题', title: '复制标题',
                onclick: function (e) {
                  e.stopPropagation();
                  copyFeedTitle(item.title || '', this);
                },
              }, V.utils.el('span', { className: 'codicon codicon-copy' })),
            ]),
            V.utils.el('div', { className: 'vshell-feed-meta' }, metaContent(av, item)),
          ]),
        ]),
      ]);
      slide.appendChild(info);

      feed.appendChild(slide);
      var rec = { item: item, root: slide, media: media, poster: poster, player: null, pi: null, visible: false };
      slides.push(rec);
      // v0.6.123：mount 之后追加的 slide（滑到底 getMore / 增量 updateItems）也必须
      // 纳入可视性观察——旧实现只在 mount 时对「当时已存在的 slides」调 io.observe，
      // 后追加的 slide 永远收不到进屏回调 → 不建播放器、只显示封面、永不播放
      // （第二页起全中；mount 时 items 为空、靠增量回填时连第一屏也不播）。
      // 初始挂载那批由下方 forEach 统一 observe（那时 io 尚未创建，故此处加守卫）。
      if (io) { io.observe(slide); checkVisible(rec); }
    }

    // 可视性观察：进入 1 屏 → 建播放器加载；过半 → 播放；离开 → 暂停；
    // v0.3.97：离开视口（向上/向下刷走）且带 pendingRemove 标记 → 真正移除
    io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        var s = slides[+en.target.dataset.idx];
        if (!s) return;
        if (en.isIntersecting) {
          onSlideEnter(s);
        } else {
          s.visible = false;
          if (s.player && s.player.playing) s.player.pause();
          if (pendingRemove[s.item.id]) removeSlide(s.item.id);
        }
      });
    }, { root: feed, threshold: 0.55 });
    slides.forEach(function (s) {
      io.observe(s.root);
      // IO 首次回调延迟兜底（headless 虚拟时间下可能不派发）：立即自查一次
      checkVisible(s);
    });
    /** v0.6.118 进屏统一入口：建/恢复播放器 → 播放 → 释放远处 slide 的媒体 */
    function onSlideEnter(s) {
      s.visible = true;
      // v0.6.186 用户需求「抖音刷与详情页相互切换时自动同步进度」：进新屏时先把**上一屏**
      // 的进度交接出去——必须在 releaseFar 之前（之后它可能已被让路重载成 t=0/paused）。
      recordPos(slides[lastCurIdx]);
      // v0.6.120：记下当前屏序号（全屏切换后据此对齐）；过渡期内不写，避免被
      // 尺寸变化引发的那批 IO 回调改写成对齐到错误的屏
      var si = slides.indexOf(s);
      if (si >= 0 && Date.now() > fsSnapUntil) lastEnterIdx = si;
      if (!s.player) attachPlayer(s);
      else restoreMedia(s);
      if (s.pi) s.player.play();
      releaseFar(s);
      s.stallTries = 0;      // v0.6.119：重新进屏 → 重置自愈计数并重新计时
      armStallWatch(s);
      if (si >= 0) warmAhead(si);   // v0.6.137：提前建好后面几屏并开始缓冲
      notifyCurrent(s);             // v0.6.182：当前屏变化 → 通知宿主（同步 URL）
    }
    function checkVisible(s) {
      var fr = feed.getBoundingClientRect();
      var sr = s.root.getBoundingClientRect();
      if (sr.bottom > fr.top && sr.top < fr.bottom) onSlideEnter(s);
    }

    /* v0.6.182 用户报的 bug：详情 → 抖音刷 → 滑到下一屏 → 切回详情，回到的是**第一条**的
       详情（切换键读的是路由 key，而刷页从不更新 URL）。现在刷页把「当前屏」通知给宿主
       （opts.onSlide(item, idx)），宿主据此同步 URL 与 V.feedCurrent。
       判据：与 feed 可视区重叠 ≥50% 才算当前屏——过渡期相邻两屏会同时相交，
       按「相交」通知会让 URL 抖动。同屏重复通知也在这里去重。 */
    var lastCurIdx = -1;
    /* v0.6.183 用户需求「抖音刷与详情页相互切换时，要自动同步进度」：把某屏当前的
       播放秒数交接给 V.playPos（core/playpos.js），详情页装载同一视频时会取走并
       seek 过去。刷页同时有多个播放器（当前屏 + 预取邻居）→ 必须**按屏**取。 */
    function recordPos(s) {
      if (!V.playPos || !s || !s.item || !s.player || !s.player.video) return;
      var v = s.player.video;
      // v0.6.186：只信「真的播过」的读数。被让路/看门狗重载过的屏会变成
      // **paused + currentTime 0 且 src 还在**（实测：滑走 3 屏后锚点屏 t=0/paused=true/
      // hasSrc=true），拿它去 set 会按「<1s = 无进度」把 releaseMedia 刚交接出去的好值
      // 删掉 → 「滑回来接上」失效。判断顺序也有讲究：记录必须在 releaseFar 之前做。
      if (!v.getAttribute('src') && !v.currentSrc) return;
      if (v.paused && v.currentTime < 1) return;
      try { V.playPos.set(s.item.sourceId, s.item.id, v.currentTime); } catch (e) { /* noop */ }
    }
    function notifyCurrent(s) {
      // v0.6.186：进度交接移到 onSlideEnter 开头（releaseFar 之前）——这里不再记，
      // 因为走到这里上一屏可能已经被让路重载（t 归 0）→ 会覆盖好值。
      if (typeof opts.onSlide !== 'function') return;
      var si = slides.indexOf(s);
      if (si < 0 || si === lastCurIdx) return;
      var fr = feed.getBoundingClientRect();
      if (!fr.height) return;
      var sr = s.root.getBoundingClientRect();
      var overlap = Math.min(fr.bottom, sr.bottom) - Math.max(fr.top, sr.top);
      if (overlap / fr.height < 0.5) return;
      lastCurIdx = si;
      try { opts.onSlide(s.item, si); } catch (e) { /* noop */ }
    }

    function feedAction(a, item) {
      var btn = V.utils.el('button', {
        className: 'vshell-feed-action', type: 'button', 'aria-label': a.label, title: a.label,
        onclick: function () {
          try { if (a.onClick) a.onClick(item); } catch (e) { /* noop */ }
          refresh();
        },
      }, [
        V.utils.el('span', { className: 'codicon ' + a.icon }),
        V.utils.el('span', { className: 'vshell-feed-action-label' }, a.label),
      ]);
      // v0.3.96：已在对应列表 → is-active + is-active-<kind>（对应色高亮）
      function refresh() {
        if (a.kind && typeof a.active === 'function') {
          var on = !!a.active(item);
          btn.classList.toggle('is-active', on);
          btn.classList.toggle('is-active-' + a.kind, on);
        }
      }
      refresh();
      return btn;
    }

    // ---- 标题复制（同详情页交互：按钮打勾脉冲动画 + toast）----
    var copyTimer = null;
    function copyFeedTitle(title, btn) {
      function pop() {
        if (!btn) return;
        var icon = btn.querySelector('.codicon');
        if (icon) icon.className = 'codicon codicon-check';
        btn.classList.add('is-copied');
        clearTimeout(copyTimer);
        copyTimer = setTimeout(function () {
          btn.classList.remove('is-copied');
          if (icon) icon.className = 'codicon codicon-copy';
        }, 1200);
      }
      function fallback() {
        var ta = document.createElement('textarea');
        ta.value = title;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); V.toast.ok('已复制标题'); pop(); }
        catch (e) { V.toast.error('复制失败'); }
        ta.remove();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(title).then(function () {
          V.toast.ok('已复制标题');
          pop();
        }).catch(fallback);
      } else fallback();
    }

    /* ---- v0.6.118 离屏释放（用户反馈「抖音刷滑到后面几屏黑屏不播」的修复）----
     * 现象：刷到第 19/21 屏时视频 readyState 恒 0、videoWidth 0、一帧不出，
     *   而封面在 attachPlayer 里已被 remove → 整屏纯黑，且无「无可用播放源」浮层。
     * 根因：每个滑过的 slide 都留着 <video>（主播放器 + 分镜扫描的隐藏 video）。
     *   实测 22 屏 ≈ 42 个带 src 的媒体元素、全指向同一 CDN → 后到的视频连接/解码器
     *   排不上队，永远停在 networkState=2（加载中）。
     * 决定性证据（A/B）：把其余 41 个 video 的 src 清掉后，原先卡住那屏立刻
     *   readyState=4 / videoWidth=1280 / 播放中（ct 8.0s）。
     * 修法：只保留「可见 slide ± LIVE_RADIUS」的媒体；更远的暂停 + 释放 src
     *   （分镜扫描用的隐藏 video 同样占连接，一并停），并把静态封面放回去。
     *   播放器实例与已取到的播放源（s.pi）保留 → 回屏时 applyPi 重装 + 续扫。
     * 注：releaseMedia 反复调用是幂等的（已释放的走空分支）。 */
    var LIVE_RADIUS = 1;
    function releaseMedia(s) {
      // v0.6.119：离屏即停自愈计时与待启动的扫描
      if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
      if (s.scanTimer) { clearTimeout(s.scanTimer); s.scanTimer = null; }
      if (!s.player) return false;
      var v = s.player.video;
      var had = !!(v && (v.getAttribute('src') || v.currentSrc));
      rlogFeed('release', s, { had: had });
      if (had) {
        recordPos(s);   // v0.6.183：释放媒体前先把进度交接出去（回屏重装时接上）
        try { v.pause(); } catch (e) { /* noop */ }
        // 只 pause 不会断开请求；removeAttribute + load() 才真正释放连接与解码器
        try { v.removeAttribute('src'); v.load(); } catch (e) { /* noop */ }
      }
      if (s.player.root) s.player.root.style.display = 'none';
      // v0.6.125：离屏期间别把「首帧前顶着的封面」丢掉（回屏重装还要用它遮黑）
      if (s.posterTimer) { clearTimeout(s.posterTimer); s.posterTimer = null; }
      if (s.offCoverReady) { try { s.offCoverReady(); } catch (e) {} s.offCoverReady = null; }
      // v0.6.127：补封面抽成公共函数（armReveal 藏播放器前也要补）
      ensureCover(s);
      // 分镜扫描（快扫 / 缓存驱动）用独立 <video> 取帧，同样占连接 → 一并停；
      // 已识别结果留在 V.shots 缓存里，回屏时 applyPi 会按未识别区间续扫。
      if (s.shotsStopScan) { try { s.shotsStopScan(); } catch (e) {} s.shotsStopScan = null; }
      if (s.scanWin) { try { s.scanWin.remove(); } catch (e) {} s.scanWin = null; }
      if (s.cacheScanStop) { try { s.cacheScanStop(); } catch (e) {} s.cacheScanStop = null; }
      if (s.cacheScanWin) { try { s.cacheScanWin.remove(); } catch (e) {} s.cacheScanWin = null; }
      s.cacheScanBusy = false;
      if (s.offBuf) { try { s.offBuf(); } catch (e) {} s.offBuf = null; }
      if (s.shotsDetach) { try { s.shotsDetach(); } catch (e) {} s.shotsDetach = null; }
      if (s.offGapChange) { try { s.offGapChange(); } catch (e) {} s.offGapChange = null; }
      return had;
    }
    function releaseFar(keep) {
      var ki = slides.indexOf(keep);
      if (ki < 0) return;
      for (var i = 0; i < slides.length; i++) {
        // v0.6.137：前方窗口放宽到 PRELOAD_AHEAD（预取下一屏），后方仍 LIVE_RADIUS
        if (i > ki && i <= ki + PRELOAD_AHEAD) continue;
        if (Math.abs(i - ki) <= LIVE_RADIUS) continue;
        releaseMedia(slides[i]);
      }
    }

    /* ---- v0.6.137 预取下一屏（用户反馈「抖音刷加载视频好慢」）----
     * 实测（_e_feed_speed2.js）：滑到没去过的屏，到场时**连 <video> 都没有**
     *   （arrivedWithVideo:false）→ 媒体请求当场才开始，而 CDN 单请求 2.6–4.4s
     *   → 出画面要 1.2–2.8s；对照回访「已保留」的屏只要 201ms（rs 已 4）。
     * 根因：attachPlayer 只在某屏**真正可见**时才建，±1 保留窗只「保住」已建过的
     *   邻居，从不提前创建下一屏。
     * 修法：当前屏进屏时，提前把后面 PRELOAD_AHEAD 屏的播放器建好（不播放，只
     *   缓冲；封面照旧顶着、揭示逻辑不变），滑过去时 rs 已就绪 → 立即出画面。
     * 代价：多 1–2 路并发媒体请求（单路约 250 KB/s）——远低于 v0.6.118 那 42 路。
     * 注：离屏的自愈看门狗自带 !s.visible 闸门，不会因预取而触发「让路」。 */
    var PRELOAD_AHEAD = 2;
    /* v0.6.138：播放源（API）再往前预取几屏——A/B 实测 idx4 仍要 2298ms，因为它被
     * 建播放器时取源 API 还没回来；这一层不占媒体带宽，只把那 0.7–1s 提前掉。 */
    var PLAYINFO_AHEAD = 4;
    function warmAhead(fromIdx) {
      if (fromIdx < 0) return;
      for (var k = 1; k <= PLAYINFO_AHEAD; k++) {
        var sp = slides[fromIdx + k];
        if (sp && sp.item) { try { primePlayInfo(sp.item); } catch (e) { /* noop */ } }
      }
      for (var j = 1; j <= PRELOAD_AHEAD; j++) {
        var s2 = slides[fromIdx + j];
        if (!s2 || s2.player) continue;
        if (!s2.item) continue;
        try { attachPlayer(s2); } catch (e) { /* noop */ }
      }
    }
    function restoreMedia(s) {
      if (s.player && s.player.root) s.player.root.style.display = '';
      var v = s.player && s.player.video;
      // 无媒体（被离屏释放过）→ 用已取到的播放源重装；applyPi 对重复调用是幂等的
      if (s.pi && v && !v.getAttribute('src')) {
        // v0.6.125：重装 src 期间保留封面当底图 + 藏起播放器（旧实现先撤封面再重装
        // → 重新下载的 0.5–9s 里是整块黑）
        // v0.6.184：让路/预取释放后回屏重装 → 接回离开时的进度（releaseMedia 里记过）。
        // 只在这一支做：看门狗阶段②「强制重载」有自己的 keep 恢复（见 armStallWatch），
        // 那条路径不能被我这个更旧的记录覆盖。
        if (!s.startAt && V.playPos && s.item) {
          s.startAt = V.playPos.take(s.item.sourceId, s.item.id);
        }
        rlogFeed('restore', s);
        armReveal(s);
        applyPi(s, s.pi);
      } else if (s.relPoster) {
        try { s.relPoster.remove(); } catch (e) {}
        s.relPoster = null;
      }
    }

    /* ---- v0.6.119 卡加载自愈 + 扫描让路 ----
     * 用户反馈：「有的时候抖音刷依旧会视频一直卡在加载，一般前几个视频没这个问题」。
     * 实测该 CDN（down.mm7878.com）单个请求要 1–9 秒，多屏媒体 + 分镜全片快扫同时
     * 下载时必然排队；某个 <video> 一旦落进队尾就长时间 rs:0（偶发、不可预期）。
     * 处置（不改播放语义，只做「让路」与「自愈」）：
     *   ① 可见屏 6 秒还不可播 → 牺牲预取：释放**其它所有**媒体、停其它扫描，给它让路；
     *   ② 再等 6 秒仍不可播 → 强制重载该源（A/B 已证：清掉竞争者后立刻可播）；
     *   ③ 全片快扫延后到本屏视频**可播之后**才开始（见 scheduleScan）。
     * 所有计时器在离屏释放 / 移除 / 销毁时清掉。 */
    var STALL_MS = 6000;
    var STALL_MAX_TRIES = 3;
    function armStallWatch(s) {
      if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
      var check = function () {
        s.stallTimer = null;
        if (done || !s.player || !s.visible || !s.pi) return;
        var v = s.player.video;
        if (!v) return;
        // v0.6.170 用户报「点进度条有时突然回到视频开头」：真凶在这里——
        // seek 期间 readyState 天然掉到 2 甚至更低（目标区还没数据），
        // 旧判据把它当卡死 → 6s×2 后走阶段②「强制重载」→ currentTime 归零。
        // 处置：seek 中直接重新计时；重载时记住并恢复原位置。
        if (v.seeking) { s.stallTimer = setTimeout(check, STALL_MS); return; }
        if (v.readyState >= 3) { s.stallTries = 0; return; }   // 已可播 → 撤掉看门狗
        s.stallTries = (s.stallTries || 0) + 1;
        if (s.stallTries === 1) {
          slides.forEach(function (o) { if (o !== s) releaseMedia(o); });   // ① 让路
        } else if (s.stallTries <= STALL_MAX_TRIES) {
          // ② 强制重载（removeAttribute + load 才会真正重开请求）——重载会丢位置，
          //    所以先记下 currentTime，元数据就绪后跳回去（否则用户看到「弹回开头」）
          var keep = 0;
          try { keep = v.currentTime || 0; } catch (e2) { keep = 0; }
          try { v.removeAttribute('src'); v.load(); } catch (e) { /* noop */ }
          if (keep > 1) {
            var restore = function () {
              v.removeEventListener('loadedmetadata', restore);
              try { v.currentTime = keep; } catch (e3) { /* noop */ }
            };
            v.addEventListener('loadedmetadata', restore);
            setTimeout(function () {
              if (v.currentTime < 1 && v.readyState >= 1) {
                try { v.currentTime = keep; } catch (e4) { /* noop */ }
              }
            }, 3000);
          }
          applyPi(s, s.pi);
          return;   // applyPi 里会重新 arm
        } else {
          return;   // ③ 试满就停（用户划走再回来会重新计时）
        }
        s.stallTimer = setTimeout(check, STALL_MS);
      };
      s.stallTimer = setTimeout(check, STALL_MS);
    }
    var SCAN_DELAY_MS = 2000;
    function scheduleScan(s, pi, renderFeedShots, stopCacheScan) {
      if (s.scanTimer) return;
      var attempt = function () {
        s.scanTimer = null;
        if (done || !s.player || !s.visible || !s.pi) return;   // 已离屏/已销毁 → 不扫
        var v = s.player.video;
        if (!v || v.readyState < 3) {                            // 自己的视频还没可播 → 继续等
          s.scanTimer = setTimeout(attempt, 1500);
          return;
        }
        startScan(s, pi, renderFeedShots, stopCacheScan);
      };
      s.scanTimer = setTimeout(attempt, SCAN_DELAY_MS);
    }
    function startScan(s, pi, renderFeedShots, stopCacheScan) {
      if (done || !s.player || s.shotsStopScan || s.scanWin) return;
      if (V.shots.get(s.item.id) || V.shots.isScanned(s.item.id)) return;
      s.scanWin = V.utils.el('div', { className: 'vshell-scan-window' });
      s.player.root.appendChild(s.scanWin);
      s.shotsStopScan = V.shots.scan(pi, {
        id: s.item.id, duration: pi.duration,
        container: s.scanWin,
        onUpdate: renderFeedShots,
        // v0.6.103 快扫进度：缓存识别据此跳过已覆盖区（避免重复扫描）
        onProgress: function (pct) { s.scanPct = pct; },
        onDone: function () {
          renderFeedShots();
          if (stopCacheScan) stopCacheScan();   // 快扫完成 = 全片已识别，缓存驱动识别冗余
        },
      });
    }

    /* ---- v0.6.125 首帧前不留黑屏 ----
     * 用户反馈「切到抖音刷页全是黑的」。feed 媒体区底色是 #000，而旧实现在
     * **建立播放器时立刻 `s.poster.remove()`**：从那一刻到视频真的能出画
     * （本机实测 0.5–9s；CDN 排队/重试时更久）之间是一整块纯黑 —— 逐屏滑过去
     * 就是「全是黑的」。改为：把封面留在底层当底图，播放器先 `visibility:hidden`，
     * 等 loadeddata/canplay 再显示播放器并撤封面；12s 兜底强制显示（卡加载交给
     * v0.6.119 的 stall 自愈，避免封面永久盖住缓冲指示）。 */
    var REVEAL_TIMEOUT_MS = 12000;
    /** v0.6.126 诊断钩子：首帧揭示时序（用户反馈「封面永久盖住正在播放的视频」）。
     *  window.__VS_REVEAL__ = [{t, ev:'arm'|'reveal'|'drop'|'release'|'restore', idx, d}] */
    function rlogFeed(ev, s, d) {
      try {
        var arr = window.__VS_REVEAL__ || (window.__VS_REVEAL__ = []);
        arr.push({ t: Math.round(performance.now()), ev: ev, idx: slides.indexOf(s), d: d || null });
        if (arr.length > 300) arr.shift();
      } catch (e) { /* noop */ }
    }
    /** v0.6.127：保证「播放器隐藏时封面在场」——armReveal 藏播放器前也补封面。
     *  旧 0.6.125 只在 releaseMedia（离屏释放）里补，于是 12s 兜底揭示撤掉封面后，
     *  自愈强制重载再次 arm 就会变成「无封面 + 隐藏播放器」= 媒体区纯黑（实测复现）。 */
    function ensureCover(s) {
      if ((s.poster && s.poster.isConnected) || (s.relPoster && s.relPoster.isConnected)) return;
      var url = picUrlCache[piKey(s.item)] || (s.item && s.item.pic) || '';
      if (!url) return;
      s.relPoster = V.utils.el('img', {
        className: 'vshell-feed-poster', src: url, alt: '',
        onerror: function () { this.style.display = 'none'; },
      });
      s.media.appendChild(s.relPoster);
      rlogFeed('ensureCover', s);
    }
    function dropCover(s) {
      rlogFeed('drop', s);
      if (s.poster) { try { s.poster.remove(); } catch (e) {} s.poster = null; }
      if (s.relPoster) { try { s.relPoster.remove(); } catch (e) {} s.relPoster = null; }
    }
    function armReveal(s) {
      var player = s.player, v = player && player.video;
      if (s.posterTimer) { clearTimeout(s.posterTimer); s.posterTimer = null; }
      if (s.offCoverReady) { try { s.offCoverReady(); } catch (e) {} s.offCoverReady = null; }
      rlogFeed('arm', s, { rs: v ? v.readyState : -1, hasV: !!v });
      if (!v) { dropCover(s); return; }
      var done = false;
      var reveal = function (why) {
        if (done) return;
        done = true;
        rlogFeed('reveal', s, { why: why || 'event' });
        if (s.posterTimer) { clearTimeout(s.posterTimer); s.posterTimer = null; }
        if (s.offCoverReady) { try { s.offCoverReady(); } catch (e) {} s.offCoverReady = null; }
        if (player.root) {
          player.root.style.visibility = '';
          player.root.classList.remove('is-cover-held');
        }
        dropCover(s);
      };
      if (v.readyState >= 2) { reveal('already'); return; }
      if (player.root) {
        player.root.style.visibility = 'hidden';
        // v0.6.136 用户反馈「抖音刷加载时不显示加载动画」：v0.6.125 起这里把整个
        // 播放器藏了，连带它自带的缓冲指示一起藏 → 首帧前只剩静止封面（用户以为
        // 卡死）。加标记类让**缓冲指示单独透出**（CSS 用 visibility:visible 覆盖），
        // 并确保它处于 buffering 态：此刻通常还没派发 waiting（src 尚未装载）。
        player.root.classList.add('is-cover-held');
        player.root.classList.add('vshell-player-buffering');
      }
      ensureCover(s);   // v0.6.127：藏播放器就必须有封面顶着（否则纯黑）
      var onReady = function () { if (v.readyState >= 2) reveal('event'); };
      // v0.6.126：playing 也作为触发（stall 自愈强制重载后元素/事件时序可能错位）
      v.addEventListener('loadeddata', onReady);
      v.addEventListener('canplay', onReady);
      v.addEventListener('playing', onReady);
      s.offCoverReady = function () {
        v.removeEventListener('loadeddata', onReady);
        v.removeEventListener('canplay', onReady);
        v.removeEventListener('playing', onReady);
      };
      s.posterTimer = setTimeout(function () { reveal('timeout'); }, REVEAL_TIMEOUT_MS);
    }

    function attachPlayer(s) {
      var player = V.player.create({
        mutedAutoplay: true,
        // v0.6.137：feed 里的媒体都在「即将播放」的路径上（含预取的下一屏），
        // preload=metadata 会让提前建好的屏只拉元数据 → 预取白做
        preload: 'auto',
        watchId: s.item ? s.item.id : null,
        // v0.6.117 修复 B4：观看历史带条目归属源（否则记进「当前源」桶）
        sourceId: (s.item && s.item.sourceId) || null,
        poster: s.item ? s.item.pic : null,
        // v0.5.6 第十轮需求 7：抖音刷全屏——播放器控制条提供全屏按钮
        // （与详情页一致），点击切换 feed 容器全屏
        feedFullscreen: true,
        onFullscreenToggle: toggleFeedFullscreen,
      });
      s.player = player;
      // v0.6.183：该条若刚从详情页交接过来，记下待装载秒数；由 loadIntoPlayer 一次性
      // 交给播放器（用完即清）
      s.startAt = (V.playPos && s.item) ? V.playPos.take(s.item.sourceId, s.item.id) : 0;
      s.media.appendChild(player.root);
      // v0.6.125：**不再立刻撤封面**（旧：s.poster.remove()）——见 armReveal 注释
      armReveal(s);
      loadPlayInfo(s);
    }
    /** v0.6.112 修复（用户反馈「多源下刷页/待看/收藏卡在封面 + 提示重试」）：
     *  feed 里的条目**不一定属于当前源**——多源开启后列表可能是别的源的缓存
     *  （实测：首页 feed 恢复的是 acfun 旧列表，而主源已是 kkav），待看/收藏页
     *  更是天生混合多源。旧实现一律用**挂载时捕获的 current() 适配器**取播放源
     *  （adapter.getPlayInfo(item.id)），跨源条目必然取不到源 → 停在封面。
     *  这里按**条目归属源**解析，顺序：
     *    ① item.sourceId 显式归属 → adapterFor(sourceId)
     *    ② id 表反查（videos.<src> 含该 id）→ 对应适配器
     *    ③ 挂载时的 current()（旧行为兜底）
     *  **不**盲目遍历所有激活源：真·无源视频会让每个源都白跑一次长超时
     *  （17c 单次最坏 8+12+15s），故最多「归属源 + 当前源」两个候选。
     *  返回适配器数组（去重、只留有 getPlayInfo 的）。 */
    function adaptersForItem(item) {
      var list = [];
      function add(a) { if (a && list.indexOf(a) < 0) list.push(a); }
      var SA = V.siteAdapters;
      if (item && item.sourceId && SA && SA.adapterFor) add(SA.adapterFor(item.sourceId));
      if (item && item.id && SA && SA.adapterFor && V.videoTable && V.multisource) {
        try {
          V.multisource.activeSources().forEach(function (sid) {
            try { if (V.videoTable.get(sid, item.id)) add(SA.adapterFor(sid)); } catch (e) { /* noop */ }
          });
        } catch (e) { /* noop */ }
      }
      add(adapter);
      return list.filter(function (a) { return a && typeof a.getPlayInfo === 'function'; });
    }

    /** 依次尝试各归属适配器取播放源：第一个「成功且非空」的胜出；全部为空/
     *  失败 → 抛出最后一个错误（调用方按错误文案区分「无源」与「网络失败」） */
    function fetchPlayInfo(item) {
      var list = adaptersForItem(item);
      if (!list.length) return Promise.reject(new Error('无可用数据源适配器'));
      var i = 0;
      var lastErr = null;
      function step() {
        if (i >= list.length) return Promise.reject(lastErr || new Error('无可用播放源'));
        var a = list[i++];
        return Promise.resolve().then(function () { return a.getPlayInfo(item.id); })
          .then(function (pi) { return pi ? pi : step(); },
            function (e) { lastErr = e; return step(); });
      }
      return step();
    }

    /** v0.6.117 修复 B4：播放源缓存必须按「归属源 + id」——旧实现裸 id，
     *  两个源存在相同 id 时会拿 A 源的播放源去播 B 源的条目。 */
    function piKey(item) {
      return (item && item.sourceId ? item.sourceId + ':' : '') + (item ? item.id : '');
    }

    /** v0.6.138：取播放源 + 入缓存（同一 promise，形状 {pi} | {pi:null, err}）。
     *  抽出来是为了让「播放源预取」与真实装载共用同一份缓存——预取只花 API 时间
     *  （约 0.7–1s），不占媒体带宽，滑到那一屏时媒体可以立刻开始下载。 */
    function primePlayInfo(item) {
      var pk = piKey(item);
      if (playInfoCache[pk]) return playInfoCache[pk];
      // v0.5.6 第十二轮：本地视频数据源——播放源 = 文件 objectURL（直链）
      // v0.6.110：保留失败原因（旧实现 .catch(function(){return null;}) 把错误
      // 信息丢掉了 → 无法区分「该视频页面里根本没有播放源」与「网络/接口失败」，
      // 提示文案只能二选一）。缓存形状改为 {pi} | {pi:null, err}。
      var p = (V.localVideos && item && item.local && V.localVideos.playInfo)
        ? V.localVideos.playInfo(item)
        : fetchPlayInfo(item);   // v0.6.112：按条目归属源解析（旧实现恒用 current()）
      var r = Promise.resolve(p).then(function (pi) {
        return { pi: pi };
      }, function (e) {
        return { pi: null, err: (e && e.message) || String(e || '') };
      });
      playInfoCache[pk] = r;
      return r;
    }

    function loadPlayInfo(s) {
      primePlayInfo(s.item).then(function (r) { applyPi(s, r.pi, r.err); });
    }

    /** v0.6.165 用户需求：抖音刷右侧「下载」动作。
     *  - 目标解析与详情页共用 V.downloader.targetFromPlayInfo（规则不分叉）
     *  - 取源复用 primePlayInfo（与播放同一条路径 + 同一份缓存）
     *  - FSA 目录权限必须在**点击的激活窗口内**申请 → 先同步 acquire，
     *    再 await 取源（addMedl 内部还会补一次申请，双保险） */
    function startFeedDownload(item) {
      if (!item) return;
      if (item.local) { V.toast.info('本地视频无需下载'); return; }
      if (!V.downloader || !V.downloader.addMedl || !V.downloader.targetFromPlayInfo) {
        V.toast.error('下载器未就绪');
        return;
      }
      try {
        if (V.fswriter && V.fswriter.acquireDownloadDir) V.fswriter.acquireDownloadDir();
      } catch (e) { /* noop */ }
      var s = null;
      for (var i = 0; i < slides.length; i++) {
        if (slides[i].item && slides[i].item.id === item.id) { s = slides[i]; break; }
      }
      // 兜底地址：该屏播放器当前真实拉流地址（dash 等 playInfo 无单文件时用）
      function pickFallback() {
        var v = s && s.player && s.player.video;
        var u = v && v.currentSrc;
        return (u && !/^blob:/i.test(u)) ? u : null;
      }
      primePlayInfo(item).then(function (r) {
        var t = V.downloader.targetFromPlayInfo(r && r.pi, pickFallback());
        try {
          window.__VS_DL_TARGET__ = (window.__VS_DL_TARGET__ || []).slice(-19);
          window.__VS_DL_TARGET__.push({
            t: Date.now(), from: 'feed', type: r && r.pi && r.pi.type,
            url: t ? String(t.url).slice(0, 160) : null, kind: t ? t.kind : null, ok: !!t,
          });
        } catch (e2) { /* noop */ }
        if (!t) { V.toast.error('没有可下载的地址：' + (item.title || '')); return; }
        var name = (V.utils && V.utils.sanitizeFilename) ? V.utils.sanitizeFilename(item.title || '') : '';
        V.downloader.addMedl(t.url, {
          title: name || 'video',
          pic: picUrlCache[piKey(item)] || item.pic || '',
          kind: t.kind,
          // v0.6.192：带上来源/视频 id，供落盘后的「重试」重新取新鲜播放地址
          srcId: item.sourceId || '', vid: item.id,
        });
        V.toast.ok('已加入下载：' + (item.title || ''));
      });
    }

    /** v0.6.110：区分「视频本身没有播放源」与「可重试的网络/接口失败」。
     *  AcFun 适配器在页面里找不到 ksPlayJson（VIP/失效视频）时抛
     *  「未获取到播放源（ksPlayJson 解析失败）」；其余（超时/DNS/HTTP）算网络失败。 */
    function isNoSourceErr(err) {
      return /解析失败|未获取到播放源|无可用播放源/.test(String(err || ''));
    }

    /** v0.6.110 用户需求：取不到播放源时不要静默停在封面（用户会以为卡住，
     *  正是「一直卡在封面」体感的一部分）——显示明确提示 + 重试按钮。 */
    function hideNoSource(s) {
      if (s && s.noSrcEl) {
        try { s.noSrcEl.remove(); } catch (e) { /* noop */ }
        s.noSrcEl = null;
      }
    }
    function showNoSource(s, text) {
      if (done || !s || s.noSrcEl) return;
      s.noSrcEl = V.utils.el('div', { className: 'vshell-feed-nosrc' }, [
        V.utils.el('div', { className: 'vshell-feed-nosrc-text' }, text),
        V.utils.el('button', {
          className: 'vshell-feed-nosrc-btn', type: 'button', title: '重新获取播放源',
          onclick: function (e) {
            e.stopPropagation();
            delete playInfoCache[piKey(s.item)];   // 失败结果也在缓存里（Promise）→ 必须先清
            hideNoSource(s);
            loadPlayInfo(s);
          },
        }, '重试'),
      ]);
      s.media.appendChild(s.noSrcEl);
    }
    /** v0.6.118：把播放源装进播放器（applyPi 首次装载 / 离屏释放后回屏重装 共用）。
     *  v0.6.109 修复（用户反馈：「抖音刷很容易一直卡在封面转圈、视频不播，
     *  但一点进详情页就正常」）：桥（Dart 内置源）与插件适配器返回的播放源类型是
     *  'hls'（m3u8 直链），旧实现只认 url/durl/dash —— 三个分支全不命中 → 播放源
     *  从不加载，而调用方 play() 照调 → <video> 在无源状态下进入等待 → waiting →
     *  .vshell-player-buffering 永久转圈。现在与详情页 setupPlayer 对齐
     *  （master 转 blob: URL 让 hls.js 原生 ABR）。 */
    function loadIntoPlayer(s, pi) {
      var loaded = false;
      // v0.6.183 跨页进度接力：本屏的接力秒数只在这一轮装载生效
      var startAt = s.startAt || 0;
      s.startAt = 0;
      var lopts = startAt ? { startAt: startAt } : null;
      try {
        if (pi.type === 'url' && pi.url) { s.player.load(pi.url, lopts); loaded = true; }   // v0.5.6 第十二轮：本地视频/插件直链
        else if (pi.type === 'hls' && pi.url) {
          var hlsUrl = pi.url;
          if (pi.master && pi.master.indexOf('#EXT-X-STREAM-INF') !== -1) {
            try {
              hlsUrl = URL.createObjectURL(new Blob([pi.master],
                { type: 'application/vnd.apple.mpegurl' }));
            } catch (e2) { /* noop */ }
          }
          s.player.load(hlsUrl, { hls: true, startAt: startAt });   // v0.6.129：显式声明走 hls.js（blob 不再自动判定）
          loaded = true;
        }
        else if (pi.type === 'durl' && pi.durl && pi.durl.length) { s.player.load(pi.durl[0].url, lopts); loaded = true; }
        else if (pi.dash && pi.dash.video) { s.player.loadDash(pi); loaded = true; }
      } catch (e) { /* noop */ }
      return loaded;
    }
    function applyPi(s, pi, err) {
      if (done || !s.player) return;
      s.pi = pi;
      if (!pi) {
        V.toast.error('播放源获取失败：' + s.item.title);
        showNoSource(s, isNoSourceErr(err) ? '该视频无可用播放源' : '播放源获取失败，可重试');
        return;
      }
      hideNoSource(s);   // 取到源（或重试成功）→ 清掉无源提示
      // 装载播放源（含 v0.6.109 的 hls 分支修复、v0.6.118 的回屏重装）——见 loadIntoPlayer
      var loaded = loadIntoPlayer(s, pi);
      // v0.6.126：**每次装载播放源都重新武装首帧揭示**——旧实现只在 attachPlayer /
      // restoreMedia 里 arm，而 v0.6.119 的 stall 自愈阶段②（强制重载）与重试按钮
      // 都会绕过它们直接重装 src，一旦此前 releaseMedia 清过定时器/监听，播放器就
      // 永久停在 visibility:hidden（封面盖着**正在播放**的画面——本机实测 21s 不变）
      if (loaded) armReveal(s);
      if (loaded && s.visible) s.player.play();
      if (loaded) armStallWatch(s);   // v0.6.119：卡加载自愈（让路 → 强制重载）
      // 没有任何可用源时不要 play（无源播放 = 永久转圈），报错并停在这一屏
      if (!loaded) {
        V.toast.error('无可用播放源：' + ((s.item && s.item.title) || ''));
        showNoSource(s, '该视频无可用播放源');
        return;
      }
      // 分镜节点：渲染统一读合并缓存；边播分析 + 未识别时后台快扫
      var bar = s.player.root.querySelector('.vshell-player-bar');
      if (bar) {
        function renderFeedShots() {
          V.shots.renderNodes(bar, V.shots.get(s.item.id), pi.duration);
        }
        if (s.offGapChange) { try { s.offGapChange(); } catch (e) {} }
        s.offGapChange = V.shots.onGapChange(renderFeedShots);
        renderFeedShots();
        if (s.shotsDetach) { try { s.shotsDetach(); } catch (e) {} }
        s.shotsDetach = V.shots.attach(s.player, { id: s.item.id, onUpdate: renderFeedShots });
        // ---- v0.6.103 缓存驱动识别：seek 后中间缓存增长 → 立即建立分镜识别 ----
        // 旧实现只有「从头快扫」，feed 播放器 seek 到中段后 buffered 增长
        // 没有任何识别触发（用户反馈「分镜识别只能从头跑」）。这里把本 slide
        // 已缓冲区间累计进 bufHist，未识别区间交给 shots.scanRanges（末段优先）
        if (s.offBuf) { try { s.offBuf(); } catch (e) {} s.offBuf = null; }
        s.bufHist = [];           // 会话累计缓冲区间（seek 丢弃的旧段保留）
        s.scanRanges = [];        // 缓存驱动已识别区间（进度覆盖）
        s.scanPct = null;         // 快扫进度 0-100（onProgress）
        function feedCacheScan() {
          if (V.shots.isScanned(s.item.id)) return;   // 全片已识别 → 冗余
          if (s.cacheScanBusy || !pi || !V.shots.scanRanges) return;
          if (!s.bufHist || !s.bufHist.length) return;
          // 直链守卫（同详情页）：HLS 无直链 → 空跑安全降级
          var hasSrc = (pi.type === 'durl' && pi.durl && pi.durl.length) ||
            (pi.dash && pi.dash.video);
          if (!hasSrc) return;
          var todo = [];
          s.bufHist.forEach(function (r) {
            // 快扫（从 0 覆盖）已扫过的区间不重复识别，只补快扫未到的新缓存
            if (s.scanPct != null && s.scanPct > 0 &&
              isFinite(pi.duration) && pi.duration > 0 &&
              r.e <= (s.scanPct / 100) * pi.duration + 1) {
              return;
            }
            var covered = false;
            for (var i = 0; i < s.scanRanges.length && !covered; i++) {
              var c = s.scanRanges[i];
              if (c.s <= r.s + 1 && c.e >= r.e - 1) covered = true;
            }
            if (!covered) todo.push({ s: r.s, e: r.e });
          });
          // 末段优先：seek 后的中/尾部新缓存最先建立识别
          todo.sort(function (a, b) { return b.s - a.s; });
          if (!todo.length) return;
          s.cacheScanBusy = true;
          if (!s.cacheScanWin) {
            s.cacheScanWin = V.utils.el('div', { className: 'vshell-scan-window' });
            s.player.root.appendChild(s.cacheScanWin);
          }
          s.cacheScanStop = V.shots.scanRanges(pi, {
            id: s.item.id, container: s.cacheScanWin, ranges: todo,
            onUpdate: renderFeedShots,      // 产点 → 进度条节点实时刷新
            onProgress: function (coveredRanges) {
              var acc = s.scanRanges.slice();
              (coveredRanges || []).forEach(function (r2) {
                acc = V.playHistory._merge(acc, r2.s, r2.e);
              });
              s.scanRanges = acc;
            },
            onDone: function () {
              s.cacheScanBusy = false;
              s.cacheScanStop = null;
              feedCacheScan();              // 续扫（扫描期间又有新缓存）
            },
          });
        }
        function stopCacheScan() {
          if (s.cacheScanStop) { try { s.cacheScanStop(); } catch (e) {} s.cacheScanStop = null; }
          s.cacheScanBusy = false;
          if (s.cacheScanWin) { try { s.cacheScanWin.remove(); } catch (e) {} s.cacheScanWin = null; }
          s.scanRanges = [];
        }
        // buffered 增长监听（progress 最高 ~4 次/s，节流 0.5s）
        var bufLast = 0;
        function onBuf() {
          if (!s.player || !s.player.video) return;
          var now = Date.now();
          if (now - bufLast < 500) return;
          bufLast = now;
          var b = s.player.video.buffered;
          if (b && b.length) {
            for (var i = 0; i < b.length; i++) {
              try { s.bufHist = V.playHistory._merge(s.bufHist, b.start(i), b.end(i)); } catch (e) { /* noop */ }
            }
          }
          feedCacheScan();
        }
        s.offBuf = function () {
          if (s.player && s.player.video) {
            s.player.video.removeEventListener('progress', onBuf);
            s.player.video.removeEventListener('timeupdate', onBuf);
          }
        };
        if (s.player && s.player.video) {
          s.player.video.addEventListener('progress', onBuf);
          s.player.video.addEventListener('timeupdate', onBuf);
        }
        var scannedF = V.shots.get(s.item.id) || V.shots.isScanned(s.item.id);
        // v0.6.119：全片快扫延后到本屏视频**可播之后**（原来与首帧下载抢同一 CDN，
        // 实测该 CDN 单请求 1–9 秒，扫描一开就把正在加载的首帧挤到队尾 → 一直转圈）
        if (!scannedF && !s.shotsStopScan && !s.scanWin) {
          scheduleScan(s, pi, renderFeedShots, stopCacheScan);
        }
      }
    }

    /** 差量移除一个 slide（v0.3.90：取消待看/收藏/解除屏蔽时局部删除，
     *  不整体重渲染 → 无全量入场动画重播；v0.3.97：feed 内部延迟移除
     *  ——slide 被刷走后调用）。返回是否找到并移除 */
    function removeSlide(id) {
      for (var i = 0; i < slides.length; i++) {
        if (slides[i].item.id === id) {
          var s = slides[i];
          delete pendingRemove[id];
          if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
          if (s.posterTimer) { clearTimeout(s.posterTimer); s.posterTimer = null; }   // v0.6.125
          if (s.offCoverReady) { try { s.offCoverReady(); } catch (e) {} s.offCoverReady = null; }
          if (s.scanTimer) { clearTimeout(s.scanTimer); s.scanTimer = null; }
          if (s.offGapChange) { try { s.offGapChange(); } catch (e) {} s.offGapChange = null; }
          if (s.shotsDetach) { try { s.shotsDetach(); } catch (e) {} s.shotsDetach = null; }
          if (s.shotsStopScan) { try { s.shotsStopScan(); } catch (e) {} s.shotsStopScan = null; }
          if (s.scanWin) { try { s.scanWin.remove(); } catch (e) {} s.scanWin = null; }
          if (s.offBuf) { try { s.offBuf(); } catch (e) {} s.offBuf = null; }
          if (s.cacheScanStop) { try { s.cacheScanStop(); } catch (e) {} s.cacheScanStop = null; }
          if (s.cacheScanWin) { try { s.cacheScanWin.remove(); } catch (e) {} s.cacheScanWin = null; }
          hideNoSource(s);
          if (s.player) { try { s.player.destroy(); } catch (e) {} }
          slides.splice(i, 1);
          // IO 用 data-idx 索引 slides——移除后重排剩余 slide 索引
          slides.forEach(function (s2, j) { s2.root.setAttribute('data-idx', String(j)); });
          if (s.root && s.root.parentNode) s.root.remove();
          return true;
        }
      }
      return false;
    }

    return {
      removeSlide: removeSlide,
      /** 查 slide 是否存在（差量 add 判断用） */
      findSlide: function (id) {
        for (var i = 0; i < slides.length; i++) {
          if (slides[i].item.id === id) return slides[i];
        }
        return null;
      },
      /** 头像回填/角色刷新（setFace / 角色变化后）→ 局部替换头像（不重建）
       *  v0.6.30：整体替换 .vshell-feed-head-avs 容器子节点（多角色） */
      updateFace: function (id) {
        for (var i = 0; i < slides.length; i++) {
          if (slides[i].item.id === id) {
            var avHost = slides[i].root.querySelector('.vshell-feed-head-avs');
            var it = slides[i].item;
            if (!avHost || !it) return;
            var r = avatarFor(it);
            avHost.replaceChildren.apply(avHost, r.els);
            return;
          }
        }
      },
      /** v0.5.5 用户需求：角色改动差量刷新（头像 + meta 角色名），
       *  不重建 feed（重建会回到列表第一个）。id 缺省 = 刷新全部 slide */
      updateRole: function (id) {
        for (var i = 0; i < slides.length; i++) {
          if (!id || slides[i].item.id === id) {
            var s = slides[i];
            var avHost = s.root.querySelector('.vshell-feed-head-avs');
            if (!avHost) continue;
            var r = avatarFor(s.item);
            avHost.replaceChildren.apply(avHost, r.els);
            var meta = s.root.querySelector('.vshell-feed-meta');
            if (meta) {
              meta.textContent = '';                     // 重建内容（含更改按钮）
              metaContent(r, s.item).forEach(function (n) { meta.appendChild(n); });
            }
            if (id) return;
          }
        }
      },
      /** v0.5.6 第五轮：搜索结果增量更新（用户需求：先显示本地缓存、网络
       *  数据到达后动态增量更新——不重建 feed、不丢滚动位置）：
       *  已有 id 的 slide 刷新标题元数据；新 id 追加到列表末尾 */
      updateItems: function (newItems) {
        if (!newItems || !newItems.length) return;
        var known = {};
        slides.forEach(function (s) { known[s.item.id] = s; });
        (newItems || []).forEach(function (it) {
          if (!it || !it.id) return;
          var s = known[it.id];
          if (s) {
            s.item = it;
            if (it.title) {
              var t = s.root.querySelector('.vshell-feed-title');
              if (t) t.textContent = it.title;
            }
          } else {
            appendSlide(it);
          }
        });
      },
      destroy: function () {
        done = true;
        recordPos(slides[lastCurIdx]);   // v0.6.183：离开刷页前交接当前屏进度
        clearTimeout(uiTimer);
        if (io) io.disconnect();
        // 退出 feed 全屏（feed 销毁时清理残留类/状态）
        feed.classList.remove('is-feed-fullscreen', 'is-feed-fullscreen-sim');
        feedFs.on = false; feedFs.sim = false;
        if (offSaved) { try { offSaved(); } catch (e) {} offSaved = null; }
        if (offBlack) { try { offBlack(); } catch (e) {} offBlack = null; }
        pendingRemove = {};
        slides.forEach(function (s) {
          if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
          if (s.posterTimer) { clearTimeout(s.posterTimer); s.posterTimer = null; }   // v0.6.125
          if (s.offCoverReady) { try { s.offCoverReady(); } catch (e) {} s.offCoverReady = null; }
          if (s.scanTimer) { clearTimeout(s.scanTimer); s.scanTimer = null; }
          if (s.offGapChange) { try { s.offGapChange(); } catch (e) {} s.offGapChange = null; }
          if (s.shotsDetach) { try { s.shotsDetach(); } catch (e) {} s.shotsDetach = null; }
          if (s.shotsStopScan) { try { s.shotsStopScan(); } catch (e) {} s.shotsStopScan = null; }
          if (s.scanWin) { try { s.scanWin.remove(); } catch (e) {} s.scanWin = null; }
          if (s.offBuf) { try { s.offBuf(); } catch (e) {} s.offBuf = null; }
          if (s.cacheScanStop) { try { s.cacheScanStop(); } catch (e) {} s.cacheScanStop = null; }
          if (s.cacheScanWin) { try { s.cacheScanWin.remove(); } catch (e) {} s.cacheScanWin = null; }
          if (s.player) s.player.destroy();
        });
        slides = [];
        if (feed.parentNode) feed.remove();
      },
    };
  }

  V.feed = { mount: mount };
})();
