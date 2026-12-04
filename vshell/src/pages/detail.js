/* ============================================================
 * detail — 视频详情页（通用模板，布局学 bilibili 网页版）
 * 结构（学 bilibili 网页版两栏）：
 *   左栏 .vshell-detail-main：
 *     1. 标题（顶部，大字）+ 复制按钮
 *     2. 信息条：播放量 · 弹幕数 · 发布日期 · 时长（· 分区标签）
 *     3. UP 主行：头像 + 名字
 *     4. 播放卡片（自研播放器，带全屏；播放必原速；控件常驻）
 *     5. 操作行：待看 / 收藏 / 下载
 *     6. 简介（超长折叠）
 *   右栏 .vshell-detail-side：相关推荐（列表：缩略图 + 标题 + UP·播放数）
 * 数据走适配器契约（VideoDetail: title/pubdate/owner.face/stat.view|
 *   danmaku/desc/cid/pages），任何站点实现契约即得此布局。
 * 下载：默认合并 MP4（无损 remux）；合并不可用/超 1GB/合并失败
 *   → 自动降级双文件（视频+音频），全程提示不弹选项
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  function mount(outlet, params) {
    // v0.5.7 多源：URL 带源（#/video/<源>:<id>）→ 该源适配器；
    // 旧格式（无源）→ 主源；本地视频（src='local' 或 id 含 local: 前缀）
    // v0.6.1 聚合：URL #/video/grp:<组id> → 组详情（顶部源切换器）
    var src = params.src || null;
    var id = params.id;
    var isLocal = src === 'local' || /^local:/.test(id || '');
    if (src === 'local' && /^local:/.test(id || '')) {
      // 旧格式本地 id（local:xxx）拆出裸 id（新格式 src 已含源）
      id = String(id).replace(/^local:/, '');
    }
    // v0.6.1 组详情：当前成员状态由 loadMember 赋值（成员切换时变化）
    var adapter = null;
    var detailSrc = 'acfun';
    var done = false;
    var player = null;
    var playInfo = null;
    // v0.6.1：组路由解析 + 切换清理
    var isGroup = src === 'grp' || /^grp:/.test(id || '');
    var gid = isGroup ? (src === 'grp' ? 'grp:' + id : id) : null;
    var curCleanup = null;
    // v0.5.6 分镜/角色监听（mount 级声明——render 内 offChars 曾遮蔽导致
    // destroy 引用 ReferenceError，提升后成员切换/卸载统一清理）
    var offChars = null, offGapChange = null;
    var shotsDetach = null, shotsStopScan = null, scanWin = null;
    // v0.6.12：静态框架组件（返回按钮/操作行）——不随数据加载，始终可见可用
    var curDetail = null;      // 当前已加载详情（供操作行点击/状态刷新）
    var pendingAction = null;  // 详情未就绪时的待执行操作（watch/fav）
    var actionsRow = null, watchBtn = null, favBtn = null;
    // v0.6.27：当前成员的表快照（loadMember 存）——详情缺失字段（如 17c 详情
    // 接口无日期）回退预览值，信息行/角色卡快照不丢日期
    var curSnap = null;

    var page = V.utils.el('div', { className: 'vshell-page vshell-page-detail' });
    outlet.appendChild(page);
    // v0.6.11：内容区两栏容器（首次 loadMember 创建，成员切换复用）——
    // 页面框架先出，主视频区/相关推荐区各自独立加载
    var contentBox = V.utils.el('div', { className: 'vshell-detail-content' });
    page.appendChild(contentBox);
    var layout = null, main = null, side = null;

    // v0.6.12：操作行（待看/收藏/下载/重新识别）**静态框架**——
    // 不随详情加载出现，加载中也可见可用；操作按钮在详情未就绪时点击
    // 记录意图（pendingAction），详情到达后自动执行
    /* v0.6.211 用户需求：详情页原浮动返回按钮（.vshell-detail-back）退役——
       移动端不显示返回按钮；桌面端升级为**全页面路由导航**，即导航栏里的一对
       左右箭头（components/navbar.js 的 ← / →，历史栈见 core/router.js）。
       「返回时恢复原页滚动」语义随之搬到那两颗按钮上。 */
    buildActions();

    /** v0.6.12 静态操作行（不挂载——由 loadMember 挂到主区底部，
     *  数据到达后 renderMain 移至播放卡片正下方；v0.6.12b 修正位置） */
    function buildActions() {
      actionsRow = V.utils.el('div', { className: 'vshell-detail-actions' });
      watchBtn = actionBtn('codicon-add', '待看', 'watch');
      favBtn = actionBtn('codicon-heart', '收藏', 'fav');
      watchBtn.addEventListener('click', function () { doSaveAction('watch'); });
      favBtn.addEventListener('click', function () { doSaveAction('fav'); });
      actionsRow.appendChild(watchBtn);
      actionsRow.appendChild(favBtn);
      actionsRow.appendChild(V.utils.el('button', {
        className: 'vshell-btn vshell-btn-primary vshell-detail-download',
        type: 'button',
        onclick: startDownload,
      }, [
        V.utils.el('span', { className: 'codicon codicon-cloud-download' }),
        V.utils.el('span', { className: 'vshell-btn-text' }, '下载'),
      ]));
      // 重新识别分镜：清除本视频缓存/标记 + 立即重扫（绕过旧版误标、
      // 快扫失败残留；用户可主动触发）
      actionsRow.appendChild(V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary vshell-detail-rescan',
        type: 'button',
        title: '清除分镜缓存并重新识别（扫描期间播放器右上角显示进度）',
        onclick: rescanShots,
      }, [
        V.utils.el('span', { className: 'codicon codicon-sync' }),
        V.utils.el('span', { className: 'vshell-btn-text' }, '重新识别'),
      ]));
      /* ★ v0.6.195 用户需求：详情页底部的「抖音刷」按钮已移除（入口改由导航栏的
         详情↔抖音刷切换按钮提供，见 components/navbar.js 的 toFeed 按钮）。
         端点函数 openFeedView 随之删除（全仓只有那个按钮引用它）。 */
    }

    /** v0.6.12 待看/收藏点击（详情未就绪 → 记录意图，到达后自动执行） */
    function doSaveAction(kind) {
      if (!curDetail || typeof curDetail !== 'object') {
        pendingAction = kind;
        V.toast.info('正在加载详情，操作稍后自动生效');
        return;
      }
      if (kind === 'watch') V.saved.toggleWatch(curDetail);
      else if (kind === 'fav') V.saved.toggleFav(curDetail);
      refreshSaveBtns();
    }

    /** v0.6.12 mount 级状态刷新（引用 curDetail；render 后与 pendingAction 执行时调用） */
    function refreshSaveBtns() {
      if (!watchBtn || !curDetail || typeof curDetail !== 'object') return;
      watchBtn.classList.toggle('is-active', V.saved.isWatch(curDetail.id, curDetail.sourceId));
      favBtn.classList.toggle('is-active', V.saved.isFav(curDetail.id, curDetail.sourceId));
    }

    /** v0.6.12b：清空主区但保留静态操作行（从 main 摘下后重新挂回底部；
     *  调用方在 clearMain 后把骨架/空态 insertBefore(actionsRow)）
     *  ★ v0.6.177 修：不能再假设 actionsRow 是 main 的直接子节点——首次
     *  renderMain 成功后操作行已被移进**播放卡片内部**，旧代码此时
     *  `actionsRow.parentNode === main` 为 false → ak = null → 紧接着的
     *  `main.innerHTML = ''` 把操作行连同卡片一起从 DOM 摘掉（JS 变量还留着
     *  这个游离节点）→ 下一步 `main.insertBefore(x, actionsRow)` 必抛
     *  「The node before which the new node is to be inserted is not a child of
     *  this node」→ 换源后整页空白。现在：**无条件**摘下（无论在谁下面），
     *  清空 main 后再挂回末尾。 */
    function clearMain() {
      var ak = (actionsRow && actionsRow.parentNode)
        ? actionsRow.parentNode.removeChild(actionsRow) : null;
      main.innerHTML = '';
      main.appendChild(ak || actionsRow);
    }

    /** 在主区里、静态操作行之前插入节点。操作行不在 main 直接子层时退回 append——
     *  绝不让 insertBefore 抛异常（抛了就是整页空白，见 clearMain 的注释）。 */
    function insertBeforeActions(node) {
      if (node && actionsRow && actionsRow.parentNode === main) {
        main.insertBefore(node, actionsRow);
      } else {
        main.appendChild(node);
      }
    }

    /* v0.6.228 用户报「17c/91n 即使在数据源提示好的时候，点视频也一直在加载」：
       详情与播放源两条请求都加**硬超时**，到点不再无限转骨架——给出「数据源当前
       不可达」+ 重试。背景（实测）：适配器失败是「降级返回空值」而非 reject，单次
       调用预算可达 20s（CALL_BUDGET 16s + 4s 兜底），叠加上层缓存自愈会挂更久；
       站点数据节点不可达时用户只看到永远转圈的骨架，且没有任何原因说明。
       12s = 略大于适配器「快失败 6s+4s」与正常路径首跳的结论时间。 */
    var DETAIL_DEADLINE = 12000;
    var PLAY_DEADLINE = 12000;

    /** 源不可达空态（统一走 core/sourcehealth 的文案与外观，附「重试」） */
    function unreachableNode(srcId, fallback) {
      var retry = function () { loadMember(srcId, id); };
      if (V.sourceHealth && V.sourceHealth.emptyState) {
        return V.sourceHealth.emptyState(srcId, fallback, retry);
      }
      return V.wall.empty(fallback, 'codicon-error', V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary vshell-detail-retry',
        type: 'button', onclick: retry,
      }, '重试'));
    }

    /** 播放源/播放器异常提示条：挂在播放卡片内（找不到卡片时只留 toast）。
     *  withRetry → 附「重试」按钮（重走 loadMember：详情命中缓存，只重取播放源）。 */
    function showPlayNotice(text, withRetry) {
      try { V.toast.error(text); } catch (e) { /* noop */ }
      var card = main.querySelector('.vshell-detail-player-card');
      if (!card) return;
      var old = card.querySelector('.vshell-detail-playnotice');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var box = V.utils.el('div', { className: 'vshell-detail-playnotice' }, [
        V.utils.el('span', { className: 'codicon codicon-warning' }),
        V.utils.el('span', { className: 'vshell-detail-playnotice-text' }, text),
      ]);
      if (withRetry) {
        box.appendChild(V.utils.el('button', {
          className: 'vshell-btn vshell-btn-secondary vshell-detail-playnotice-retry',
          type: 'button',
          onclick: function () {
            if (box.parentNode) box.parentNode.removeChild(box);
            loadMember(src, id);
          },
        }, '重试'));
      }
      card.appendChild(box);
    }

    // v0.6.23：详情加载中占位统一读**每源视频 id 表**（V.videoTable）——
    // 表由 feed 拉取/卡片渲染时写入（预览首写）+ 详情加载覆盖（touchDetail），
    // 与视频卡片共一个本地源；读限启用源（未启用源 → null → 骨架）。
    // 组详情（grp:）不落表 → 占位回退骨架。
    function tableSnap(mSrc, mId) {
      if (!V.videoTable || !V.videoTable.queryDetail) return null;
      if (isGroup) {
        // v0.6.25：组详情占位用**组数据**（聚合组标题/封面 = 预览获得的数据，
        // 组卡上已经显示）——组不落 videos 表（组不是视频），但加载中不应
        // 退回骨架。成员详情加载完成后由 renderMain 整体替换（并 touchDetail
        // 更新该成员的后端数据）。coverSrc 供封面解密/拼 baseUrl 用。
        var g = (V.aggregations && V.aggregations.getGroup)
          ? V.aggregations.getGroup(gid) : null;
        if (g && g.title) {
          return {
            title: g.title, pic: g.cover || '',
            coverSrc: g.coverSrc || mSrc,
            view: null, danmaku: null, pubdate: null, duration: 0,
          };
        }
        return null;
      }
      var s = null;
      try { s = V.videoTable.queryDetail(mSrc, mId); } catch (e) { return null; }
      if (!s) return null;
      // 表存相对化 pic（feed 持久化形态）——拼当前 baseUrl（17c 等加密源
      // 保持密文原样，由 skeletonMain 异步 picUrlOf 解密）
      if (s.pic && s.pic.charAt(0) === '/') {
        var b = (V.aggregations && V.aggregations.wallBaseUrl)
          ? V.aggregations.wallBaseUrl(mSrc) : '';
        if (b) s.pic = b + s.pic;
      }
      return s;
    }

    /* v0.6.170 用户拍板：不再关心播放量 —— 原 refreshCachedStat（v0.6.19
     * 「详情加载后把最新播放/弹幕数回写各墙缓存分片」）整段退役：
     * 播放量既不显示也不再回写，避免为了一个不展示的数字反复读写所有墙分片。 */

    /** v0.6.14：同构骨架——主区骨架与真实 renderMain 布局一致：
     *  标题行（条+禁用复制钮）→ 信息条（播放量行）→
     *  UP 行（头像圆+名字条）→ 播放卡片（16:9 大块）；
     *  操作行（真实静态）与简介骨架由 loadMember 在外部按序挂载。
     *  v0.6.15/18：snap 为来源卡片快照——标题/封面/播放量行（播放/弹幕/
     *  日期）先显示卡片真实值（无快照/无值则回落骨架占位）；
     *  加载完成后 renderMain 整体替换为详情数据 */
    function skeletonMain(snap, mSrc, mId) {
      snap = snap || null;
      var titleEl = (snap && snap.title)
        ? V.utils.el('h1', { className: 'vshell-detail-title' }, snap.title)
        : V.utils.el('span', { className: 'vshell-skeleton-line', style: { width: '62%' } });
      var playerBody = (snap && snap.pic)
        ? V.utils.el('img', {
            className: 'vshell-detail-poster-skel', src: snap.pic, alt: '',
          })
        : V.utils.el('div', { className: 'vshell-skeleton-block vshell-skeleton-player' });
      // v0.6.23：加密图源（17c）占位封面异步解密（picUrlOf 拼 baseUrl+解密）
      // v0.6.25：解密用 snap.coverSrc 优先（组封面可能来自非当前成员源）
      if (snap && snap.pic && mSrc && V.aggregations && V.aggregations.picUrlOf
        && V.siteAdapters && V.siteAdapters.picDecryptorFor) {
        var decSrc = snap.coverSrc || mSrc;
        if (V.siteAdapters.picDecryptorFor(decSrc)) {
          var imgEl = playerBody.tagName === 'IMG' ? playerBody : null;
          if (imgEl) {
            V.aggregations.picUrlOf(decSrc, { pic: snap.pic }).then(function (u) {
              if (u && imgEl.isConnected) imgEl.src = u;
            }).catch(function () { /* 保持原样 */ });
          }
        }
      }
      // v0.6.18：信息条先显示卡片弹幕/日期（无快照值 → 骨架条）
      // v0.6.170：播放量退役（快照里的 view 不再参与判断与渲染）
      var statsBody;
      if (snap && (snap.danmaku || snap.pubdate)) {
        statsBody = [
          snap.danmaku
            ? V.utils.el('span', { className: 'vshell-detail-stats-item' },
                V.utils.fmtCount(snap.danmaku) + ' 弹幕')
            : null,
          snap.pubdate
            ? V.utils.el('span', { className: 'vshell-detail-stats-item' }, fmtDate(snap.pubdate))
            : null,
        ];
      } else {
        statsBody = [V.utils.el('span', { className: 'vshell-skeleton-line', style: { width: '45%' } })];
      }
      return V.utils.el('div', { className: 'vshell-detail-skeleton vshell-detail-skeleton-iso' }, [
        // 1. 标题行：标题（快照文本或骨架条）+ 禁用的复制按钮（布局与真实一致）
        V.utils.el('div', { className: 'vshell-detail-title-row' }, [
          titleEl,
          V.utils.el('button', {
            className: 'vshell-icon-btn vshell-detail-copy',
            type: 'button', disabled: 'disabled',
            title: '复制视频标题（加载中）', 'aria-label': '复制视频标题',
          }, V.utils.el('span', { className: 'codicon codicon-copy' })),
        ]),
        // 2. 信息条：卡片播放量/弹幕/日期（或骨架条）
        V.utils.el('div', { className: 'vshell-detail-stats' }, statsBody),
        // 3. UP/角色行：v0.6.22 先用卡片角色信息（角色头像+名字/冲突红字），
        //    v0.6.23 角色从表标题实时 charFor 匹配（与卡片同一匹配逻辑，快照退役）；
        //    无角色信息才回落骨架（圆+条）；加载完成后由 renderUpRow 替换
        (function () {
          var upBody;
          // v0.6.30 多角色：快照标题实时 charFor → 全部角色头像+名字并排
          var snapChars = [];
          if (snap && snap.title && V.characters && V.characters.charFor) {
            var cres3 = V.characters.charFor(mId, { id: mId, title: snap.title, sourceId: mSrc });
            if (cres3.kind === 'char') {
              snapChars = (cres3.chars || []).map(function (c) {
                return { name: c.name, icon: c.icon || '' };
              });
            }
          }
          if (snapChars.length) {
            upBody = [];
            snapChars.forEach(function (sc) {
              var upAvatarEl = V.utils.el('span', { className: 'vshell-detail-up-avatar' });
              var setLetter3 = function () {
                upAvatarEl.innerHTML = '';
                upAvatarEl.appendChild(V.utils.el('span', {
                  className: 'vshell-detail-up-avatar-letter',
                }, String(sc.name).charAt(0) || '?'));
              };
              if (sc.icon) {
                upAvatarEl.appendChild(V.utils.el('img', { src: sc.icon, alt: '', onerror: setLetter3 }));
              } else {
                setLetter3();
              }
              upBody.push(upAvatarEl);
              upBody.push(V.utils.el('span', { className: 'vshell-detail-up-name' }, sc.name));
            });
          } else {
            upBody = [
              V.utils.el('span', { className: 'vshell-skeleton-circle' }),
              V.utils.el('span', { className: 'vshell-skeleton-line', style: { width: '96px' } }),
            ];
          }
          return V.utils.el('div', { className: 'vshell-detail-up' }, upBody);
        })(),
        // 4. 播放卡片：封面图（快照）或 16:9 大块（骨架）
        V.utils.el('div', { className: 'vshell-detail-player-card' }, [playerBody]),
      ]);
    }
    /** v0.6.23：简介区加载效果——空白文本（保高度）+ shimmer 扫光背景；
     *  简介只有详情接口才有（预览/表无 desc），加载完成后由 renderMain 替换 */
    function skeletonDesc() {
      return V.utils.el('div', { className: 'vshell-detail-desc-skeleton vshell-detail-desc-loading' });
    }
    /** v0.6.14：相关推荐骨架（5 项：缩略图块 + 标题/元信息两行条，同真实列表） */
    function skeletonSide() {
      var items = [];
      for (var i = 0; i < 5; i++) {
        items.push(V.utils.el('li', null, [
          V.utils.el('span', { className: 'vshell-detail-related-thumb' }),
          V.utils.el('span', { className: 'vshell-detail-related-info' }, [
            V.utils.el('span', { className: 'vshell-skeleton-line', style: { width: '92%' } }),
            V.utils.el('span', { className: 'vshell-skeleton-line', style: { width: '55%', height: '12px' } }),
          ]),
        ]));
      }
      return V.utils.el('ul', { className: 'vshell-detail-related vshell-detail-related-skel' }, items);
    }

    var currentTitle = '';
    var currentPic = '';
    var copyTimer = null;   // 复制按钮动画复位定时器

    // v0.6.11：不再整块骨架屏——页面框架（两栏布局）先出，
    // 主视频区/相关推荐区在 loadMember 内各自显示局部加载动画

    // ---- 加载数据 ----
    // v0.5.7：源未启用（角色页/收藏页全源快照可见但源未激活，**含内置源**）→
    // 明确提示去设置启用，不发起网络请求
    function srcDisabledMsg() {
      try {
        if (V.multisource && src && !isLocal
            && V.multisource.activeSources().indexOf(src) < 0) {
          var nm = (adapter && adapter.meta && adapter.meta.name) || src;
          if (V.dataSource && V.dataSource.isPrivate && V.dataSource.isPrivate(src)) {
            return '隐私数据源未加载：可在设置中手动启用「' + nm + '」';
          }
          return '数据源未启用：请先在设置中启用「' + nm + '」';
        }
      } catch (e) { /* noop */ }
      return null;
    }

    /** v0.6.1 加载单个成员详情（组详情切换/普通详情共用）：
     *  切换时清理上一次渲染（curCleanup），内容区整体重建
     *  v0.6.11 页面框架先出：两栏布局容器首次创建后复用；主视频区与
     *  相关推荐区各自独立请求 + 各自局部加载动画，数据到达分别填充 */
    function loadMember(mSrc, mId) {
      src = mSrc; id = mId;
      isLocal = mSrc === 'local';
      // v0.6.196：本地分支期望**裸 id**（历史路由 #/video/local:<裸id> 在 mount 处剥过
      // 前缀），而聚合组成员 m.id 是完整形态（local:<标题>:<ts>）——旧实现
      // `find('local:' + mId)` 会查成 local:local:… → 恒 null → 组详情里点「本地」源
      // pill 永远显示「本地视频不存在或已删除」（本地文件其实完好）。统一剥一次前缀。
      var localBare = String(mId == null ? '' : mId).replace(/^local:/, '');
      adapter = isLocal ? null
        : (mSrc ? V.siteAdapters.adapterFor(mSrc) : V.siteAdapters.current());
      detailSrc = isLocal ? 'local'
        : (mSrc || (V.multisource ? V.multisource.primary() : 'acfun'));
      /* v0.6.163：把「当前详情真正的源 + id」登记到全局——顶栏的
         「详情 ↔ 抖音刷」切换按钮读它（组卡经 orderMembers 解析出的真实
         成员源只有这里知道；路由参数在组路由下是 grp:xxx）。 */
      V.detailCtx = { src: detailSrc, id: id };
      if (curCleanup) { try { curCleanup(); } catch (e) { /* noop */ } curCleanup = null; }
      // 两栏容器（首次创建，成员切换复用）
      if (!layout) {
        layout = V.utils.el('div', { className: 'vshell-detail-layout' });
        main = V.utils.el('div', { className: 'vshell-detail-main' });
        side = V.utils.el('div', { className: 'vshell-detail-side' });
        layout.appendChild(main);
        layout.appendChild(side);
        contentBox.appendChild(layout);
        // v0.6.12b：静态操作行挂主区底部——加载中/空态也可见，
        // 数据到达后由 renderMain 移至播放卡片正下方（紧贴卡片）
        main.appendChild(actionsRow);
      }
      // v0.6.12b：清空主区但保留操作行
      clearMain();
      side.innerHTML = '';
      // v0.6.14：同构骨架——与真实详情布局一致（标题行/信息条/UP 行/视频卡/
      // 简介/相关推荐项），各元素为加载动效占位；操作行/返回按钮为真实静态组件
      // v0.6.15：有卡片快照时，标题/封面先用卡片值（真实文本/封面图）占位
      // v0.6.27：快照存 mount 级 curSnap——详情缺失字段回退预览值
      var snap = curSnap = tableSnap(mSrc, mId);
      insertBeforeActions(skeletonMain(snap, mSrc, mId));
      main.appendChild(skeletonDesc());      // 简介骨架：操作行之后（真实顺序一致）
      side.appendChild(skeletonSide());
      // 源未启用：直接空态，不发起网络请求（避免网络失败提示掩盖未启用提示）
      var disMsg2 = srcDisabledMsg();
      if (disMsg2) {
        clearMain();
        insertBeforeActions(V.wall.empty(disMsg2, 'codicon-error'));
        return;
      }
      if (!adapter && !isLocal) {
        clearMain();
        insertBeforeActions(V.wall.empty(srcDisabledMsg() || '数据源不可用', 'codicon-error'));
        return;
      }
      // v0.5.6 第十二轮需求 2：本地视频数据源——不查网站接口，
      // 由 localVideos 快照构造 detail + 直链播放源（objectURL）
      if (isLocal && V.localVideos) {
        var lv = V.localVideos.find('local:' + localBare);
        if (!lv) {
          clearMain();
          insertBeforeActions(V.wall.empty('本地视频不存在或已删除', 'codicon-error'));
        } else {
          var ldetail = {
            id: 'local:' + localBare, bvid: 'local:' + localBare, cid: 0,
            title: lv.title || '', pic: lv.cover || '',
            stat: { danmaku: 0 },
            pubdate: lv.pubdate || 0, duration: lv.duration || 0,
            tname: '本地视频', local: true,
          };
          clearMain();
          // v0.6.130 修复（本地视频详情页永远没有播放源的真因）：renderMain 里
          // buildTimeline()→tlRow() 会写 mount 级时间轴状态（tlEl/tlRows/tlVideo
          // 声明在 mount 底部 ~945 行），而本分支是**同步**执行到这里的（~414 行，
          // loadMember 在 mount 主体 ~594 行被直接调用）——var 提升使 tlRows 仍是
          // undefined → `tlRows[key] = ...` 抛
          // TypeError: Cannot set properties of undefined (setting 'cache')
          // → 异常冒泡出 loadMember（被 app.js 路由层 try/catch 记成
          // 「[vshell] page mount error」）→ 下面的 playInfo().then(setupPlayer)
          // 永不执行 → 播放器拿不到源、详情页永远 00:00。
          // 适配器路径在 .then 回调里跑（晚于 mount 主体）故不受影响——这里改成
          // 同样延到微任务，与适配器路径同形（微任务按入队顺序先于下面的
          // playInfo().then，player 实例已由 renderMain 创建，顺序不变）。
          Promise.resolve().then(function () {
            if (done) return;
            renderMain(ldetail);
          });
          V.localVideos.playInfo(lv).then(function (pi) {
            if (done) return;
            playInfo = pi;
            setupPlayer(pi);
          }).catch(function (e) {
            if (done) return;
            V.toast.error('本地视频播放失败：' + e.message);
          });
        }
        return;
      }
      // ---- 主视频区：详情独立加载 ----
      // v0.6.228：硬超时看门狗（见 DETAIL_DEADLINE 注释）——到点仍未拿到详情
      // （适配器失败常表现为「降级返回空值」，即不 reject、只是长时间不返回）
      // 时不再无限转骨架，直接给「数据源当前不可达」+ 重试。
      var detSettled = false;
      var detTimer = setTimeout(function () {
        if (done || detSettled) return;
        detSettled = true;
        clearMain();
        side.innerHTML = '';
        insertBeforeActions(unreachableNode(src, '详情加载超时（12 秒无响应）：数据源当前不可达'));
      }, DETAIL_DEADLINE);
      adapter.getVideoDetail(mId).then(function (detail) {
        if (done) { clearTimeout(detTimer); return; }
        detSettled = true; clearTimeout(detTimer);
        // v0.5.7：详情数据不存在（幽灵卡 id 已失效 / adapter 返回 null）→
        // 空态而非崩溃（修复 "Cannot set properties of null (setting 'sourceId')"）；
        // 源未启用时优先提示去设置启用（角色页快照卡常见）
        if (!detail || typeof detail !== 'object') {
          clearMain();
          // v0.6.228：源不可达时不再谎报「视频不存在或已失效」——按源健康状态
          // 给出真实原因（仍然附「重试」）；源未启用时保留原「去设置启用」提示。
          var disM = srcDisabledMsg();
          insertBeforeActions(disM
            ? V.wall.empty(disM, 'codicon-error')
            : unreachableNode(src, '详情加载失败：视频不存在或已失效'));
          return;
        }
        clearMain();
        // v0.6.23 详情加载完成 → 全量覆盖 id 表（标题/封面/时长/UP/简介 +
        // firstDetailAt；详情永远最准，自愈首次预览坏数据）
        if (V.videoTable && V.videoTable.touchDetail && src && src !== 'local') {
          try { V.videoTable.touchDetail(src, id, detail); } catch (e) { /* noop */ }
        }
        renderMain(detail);
        // 播放源（可失败：未登录/风控 → toast）
        // v0.6.228：同样加硬超时——站点节点不可达时 getPlayInfo 会长时间不返回，
        // 播放器停在「永远转圈」且没有任何说明；到点改为卡片内提示 + 重试。
        var piSettled = false;
        var playTimer = setTimeout(function () {
          if (done || piSettled) return;
          piSettled = true;
          var why = (V.sourceHealth && V.sourceHealth.downText)
            ? V.sourceHealth.downText(src, '数据源可能不可达')
            : '数据源可能不可达';
          showPlayNotice('播放源获取超时（12 秒无响应）：' + why, true);
        }, PLAY_DEADLINE);
        adapter.getPlayInfo(mId, detail.cid).then(function (pi) {
          if (done) { clearTimeout(playTimer); return; }
          piSettled = true; clearTimeout(playTimer);
          playInfo = pi;
          setupPlayer(pi);
        }).catch(function (e) {
          if (done) { clearTimeout(playTimer); return; }
          piSettled = true; clearTimeout(playTimer);
          showPlayNotice('播放源获取失败：' + ((e && e.message) ? e.message : e), true);
        });
      }).catch(function (e) {
        if (done) return;
        detSettled = true; clearTimeout(detTimer);
        clearMain();
        insertBeforeActions(unreachableNode(src, '详情加载失败：' + ((e && e.message) ? e.message : e)));
      });
      // ---- 相关推荐区：独立加载（失败静默清空） ----
      adapter.getRelated(mId).then(function (related) {
        if (done) return;
        side.innerHTML = '';
        renderRelated(related || []);
      }).catch(function () {
        if (done) return;
        side.innerHTML = '';
      });
    }

    /** v0.6.254/259 组详情「播放源」胶囊行（重做 v0.6.1/104/196 的「源N」胶囊行）
     *  用户需求原话：「每个源显示其所属数据源、时长、标题前几个字，然后不要显示
     *  "源x"；然后此行最右侧显示一个设置按钮，用于设置当前组的标题和封面」，
     *  随后澄清：「大体应该还是原来那种一排显示多个数据源的形式，只是数据源胶囊
     *  的样式要变」→ **一排横向胶囊**（不是竖排列表）：
     *  - 胶囊内容 = 数据源名 + 时长 + 标题（CSS ellipsis 截前几字）+ 片段/完整版开关；
     *  - 本地副本胶囊紧随其下载来源（dlSrc）那颗之后，绿边 + 文件图标；
     *  - 同行最右侧 = 「解除聚合」+「设置」（tools margin-left:auto）；
     *  - 元数据（标题/时长/封面）先查 V.videoTable，缺的按波次向适配器补拉
     *    （META_WAVE=3 / GAP=250ms / 超时 8s），拿到就地填胶囊，不重建 DOM。 */
    var memMeta = {};        // 'src:id' → {title, duration, pic}
    var metaTried = {};      // 'src:id' → 1（已成功补到标题 → 不再重复请求）
    var metaFail = {};       // 'src:id' → 失败次数（≥2 放弃，避免每次渲染都重试）
    var srcRowRecs = {};     // 'src:id' → { row, durEl, titleEl, m, pic }
    var needMeta = [];       // 缺元数据的成员（pumpMeta 按波次消费）
    var memWaveTimer = null;
    var curSrcBar = null;    // 当前「播放源」块（重渲染前先摘 → 幂等）
    var META_WAVE = 3, META_GAP = 250, META_TIMEOUT = 8000;

    function memKey(src, id) { return String(src) + ':' + String(id); }
    function metaStore(src, id, o) {
      if (!src || id === undefined || id === null) return null;
      var k = memKey(src, id);
      var cur = memMeta[k] || (memMeta[k] = { title: '', duration: 0, pic: '' });
      if (o) {
        if (o.title) cur.title = o.title;
        if (o.duration) cur.duration = o.duration;
        if (o.pic) cur.pic = o.pic;
      }
      return cur;
    }
    /** 成员元数据：内存缓存 → V.videoTable（每源视频表快照）→ null */
    function metaOf(m) {
      if (!m) return null;
      var k = memKey(m.src, m.id), cur = memMeta[k] || null;
      if (cur && (cur.title || cur.duration)) return cur;
      var t = null;
      try { t = (V.videoTable && V.videoTable.get) ? V.videoTable.get(m.src, String(m.id)) : null; } catch (e) { t = null; }
      if (t && (t.title || t.name || t.duration || t.pic || t.cover)) {
        return metaStore(m.src, m.id, {
          title: t.title || t.name || '', duration: t.duration || 0, pic: t.pic || t.cover || '',
        });
      }
      return cur;
    }
    function srcDispName(src) {
      try {
        var ad = V.siteAdapters.adapterFor(src);
        if (ad && ad.meta && ad.meta.name) return ad.meta.name;
      } catch (e) { /* noop */ }
      return src;
    }
    /** 元数据写进行内文本（就地更新，不重建行）
     *  v0.6.260 用户要求：胶囊**不再显示标题** → 标题只写进 `row.title` 悬浮提示 */
    function fillRow(rec) {
      if (!rec || !rec.row || !rec.row.isConnected) return;
      var meta = metaOf(rec.m) || {};
      rec.durEl.textContent = meta.duration ? V.utils.fmtTime(meta.duration) : '--:--';
      rec.pic = meta.pic || '';
      rec.row.title = srcDispName(rec.m.src)
        + (meta.duration ? ' · ' + V.utils.fmtTime(meta.duration) : '')
        + ' · ' + (meta.title || (rec.m.src + ':' + rec.m.id));
    }
    function refreshRow(src, id) {
      var rec = srcRowRecs[memKey(src, id)];
      if (rec) fillRow(rec);
    }
    /** v0.6.257 ★必需：行是在**挂进文档之前**建好的，那时 fillRow 会被 isConnected
     *  守卫挡掉；补拉回来的元数据只 refresh 了自己那一行，于是"重建过一轮"的行会
     *  永远停在「标题获取中…」（实测 5/6 行）。接上 DOM 后再整体刷一遍。 */
    function refillAll() {
      Object.keys(srcRowRecs).forEach(function (k) { fillRow(srcRowRecs[k]); });
    }
    /** 按波次补拉成员详情（标题/时长/封面）——拿到就地填行 */
    function pumpMeta() {
      if (done || memWaveTimer || !needMeta.length) return;
      var wave = needMeta.splice(0, META_WAVE);
      var left = 0;
      wave.forEach(function (m) {
        var ad = null;
        try { ad = V.siteAdapters.adapterFor(m.src); } catch (e) { ad = null; }
        if (!ad || !ad.getVideoDetail) return;
        var p = null;
        try { p = ad.getVideoDetail(String(m.id)); } catch (e) { p = null; }
        if (!p || typeof p.then !== 'function') return;
        left++;
        var to = new Promise(function (_, rej) { setTimeout(function () { rej(new Error('meta timeout')); }, META_TIMEOUT); });
        Promise.race([p, to]).then(function (d) {
          if (d) metaStore(m.src, m.id, { title: d.title || d.name || '', duration: d.duration || 0, pic: d.pic || d.cover || '' });
        }).catch(function () { /* 拉不到：保留占位 */ }).then(function () {
          // ★记账：只在**真拿到东西**（标题/时长/封面任一）时才算"试过"；失败/空结果只累计
          // 失败次数（上限 2），这样"胶囊被重建过一轮"时还能重试（v0.6.236 同款教训）
          var got = memMeta[memKey(m.src, m.id)];
          if (got && (got.title || got.duration || got.pic)) { metaTried[memKey(m.src, m.id)] = 1; delete metaFail[memKey(m.src, m.id)]; }
          else { metaFail[memKey(m.src, m.id)] = (metaFail[memKey(m.src, m.id)] || 0) + 1; }
          left--;
          refreshRow(m.src, m.id);
          if (left <= 0 && !done) {
            memWaveTimer = setTimeout(function () { memWaveTimer = null; pumpMeta(); }, META_GAP);
          }
        });
      });
      if (left === 0) memWaveTimer = setTimeout(function () { memWaveTimer = null; pumpMeta(); }, META_GAP);
    }

    function renderGroupBar(grpObj) {
      if (curSrcBar && curSrcBar.parentNode) curSrcBar.remove();
      srcRowRecs = {};
      needMeta = [];
      var ordered = V.aggregations.orderMembers(grpObj.id);
      // v0.6.52：未激活源成员「仅隐藏」（数据保留，重新启用即恢复）——
      // 不渲染未激活源
      var activeList = (V.multisource && V.multisource.activeSources) ? V.multisource.activeSources() : [];
      var chips = [];
      var srcsBox = V.utils.el('div', { className: 'vshell-detail-srcbar' });
      var listBox = V.utils.el('div', { className: 'vshell-srcbar-list' });
      curSrcBar = srcsBox;
      function isLocalMember(m) { return m.src === 'local' || /^local:/.test(m.id || ''); }
      var online = [];
      var locals = [];
      ordered.forEach(function (m) {
        if (!m) return;
        if (isLocalMember(m)) { locals.push(m); return; }
        if (activeList.indexOf(m.src) < 0) return;   // 未激活源：隐藏
        online.push(m);
      });
      /** 本地成员的列号（1-based）：dlSrc → 标题匹配 → 组 coverSrc → 第一列
       *  （标题匹配是给「加 dlSrc 之前就下载好的」旧条目兜底：本地标题来自下载
       *   任务的标题 = 原站标题，与对应在线成员的表快照标题一致） */
      function normTitle(s) {
        return String(s || '').toLowerCase()
          .replace(/[\s\-_.,:;!?()[\]{}'"“”‘’·|/\\]+/g, '');
      }
      function localCol(m) {
        var it = null;
        try { if (V.localVideos && V.localVideos.find) it = V.localVideos.find(m.id); } catch (e) { it = null; }
        var want = (it && it.dlSrc) || '';
        if (!want && online.length === 1) want = online[0].src;
        var idx = -1;
        if (want) online.forEach(function (om, i) { if (idx < 0 && om.src === want) idx = i; });
        if (idx < 0 && it && it.title) {
          var mine = normTitle(it.title).slice(0, 24);
          if (mine) {
            online.forEach(function (om, i) {
              if (idx >= 0) return;
              var c = (V.videoTable && V.videoTable.get) ? V.videoTable.get(om.src, om.id) : null;
              var t = normTitle(c && (c.title || c.name));
              if (!t) return;
              var a = t.slice(0, 24);
              if (a === mine || t.indexOf(mine) >= 0 || mine.indexOf(a) >= 0) idx = i;
            });
          }
        }
        if (idx < 0 && grpObj.coverSrc) {
          online.forEach(function (om, i) { if (idx < 0 && om.src === grpObj.coverSrc) idx = i; });
        }
        return idx < 0 ? 1 : idx + 1;
      }
      /** 造一个成员行：数据源名 + 时长 + 标题（CSS 截断）+ 片段/完整版开关
       *  （opts.local → 本地副本：绿边 + 文件图标 + 「本地」标） */
      function memberRow(m, opts) {
        opts = opts || {};
        var rec = { m: m };
        var row = V.utils.el('div', {
          className: 'vshell-srcrow' + (opts.local ? ' is-local' : ''),
          role: 'button',
          tabindex: '0',
          title: m.src + ':' + m.id + (opts.local ? '（本地副本）' : ''),
        });
        if (opts.local) row.appendChild(V.utils.el('span', { className: 'codicon codicon-file-media vshell-srcrow-icon' }));
        row.appendChild(V.utils.el('span', { className: 'vshell-srcrow-src' }, srcDispName(m.src)));
        rec.durEl = V.utils.el('span', { className: 'vshell-srcrow-dur' }, '--:--');
        row.appendChild(rec.durEl);
        /* ★v0.6.260 用户要求（原话）：「现在的源胶囊既不要显示标题、也不要显示
           最右端的调整"片段""完整"的标识按钮」→ 胶囊只剩 [数据源名][时长]：
           - 标题改为只写 `row.title` 悬浮提示（fillRow），不占胶囊宽度；
           - 片段/完整版开关整颗撤掉（`.vshell-srcrow-partbtn` 不再创建）——
             片段状态只影响播放排序，需要改时走组管理入口，不在胶囊行上挤按钮；
           - 于是单颗胶囊回到 ~100px，6 个源也能排在**同一排**。 */
        // v0.6.259：本地副本不再加「本地」文字标——胶囊里的数据源名本身就是「本地」，
        // 再加一个标会把胶囊撑长（绿边 + 文件图标已足够区分）
        function go() { loadMember(m.src, m.id); }
        row.addEventListener('click', go);
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
        });
        rec.row = row;
        rec.chip = row;      // updateChip / refreshChipPart 沿用 chip 键
        srcRowRecs[memKey(m.src, m.id)] = rec;
        chips.push(rec);
        fillRow(rec);
        // v0.6.254：判定「缺元数据」只看**胶囊上真正要用的字段**（时长 + 悬浮提示的标题）
        // ★不能写成 `if (!metaOf(m))`：视频表里常有 pic 而无 title → metaOf 返回对象
        // → 永不入队 → 全卡在「--:--」（实测）。已发起过的不再重复排。
        var mm0 = metaOf(m), mk0 = memKey(m.src, m.id);
        if ((!mm0 || !mm0.duration || !mm0.title) && !metaTried[mk0] && (metaFail[mk0] || 0) < 2) {
          needMeta.push({ src: m.src, id: m.id });
        }
        return row;
      }
      // 一排横向胶囊：在线源依次排列；其本地副本紧随该在线源那颗之后（v0.6.196 的
      // dlSrc 归列语义保留，只是不再另起一排/另起一行）
      var byCol = {};
      locals.forEach(function (m) {
        var c = Math.min(localCol(m), Math.max(1, online.length || 1));
        (byCol[c] = byCol[c] || []).push(m);
      });
      online.forEach(function (m, i) {
        listBox.appendChild(memberRow(m, {}));
        (byCol[i + 1] || []).forEach(function (lm) { listBox.appendChild(memberRow(lm, { local: true })); });
      });
      if (!online.length) {
        locals.forEach(function (lm) { listBox.appendChild(memberRow(lm, { local: true })); });
      }
      // 冷启动竞态：本地库（IndexedDB）可能尚未 load 完 → dlSrc 查不到 → 先按兜底
      // 归列；init 完成后整块重排一次（renderGroupBar 幂等：先摘旧块）
      if (locals.length && V.localVideos && V.localVideos.init && !localColsResolved()) {
        Promise.resolve().then(function () { return V.localVideos.init(); }).then(function () {
          if (done) return;
          renderGroupBar(grpObj);
        }).catch(function () { /* noop */ });
      }
      function localColsResolved() {
        var ok = false;
        try {
          ok = !!(V.localVideos.find && V.localVideos.find(locals[0].id));
        } catch (e) { ok = false; }
        return ok;
      }
      /* ---- 同行最右侧：左「解除聚合」右「设置」 ---- */
      var tools = V.utils.el('div', { className: 'vshell-srcbar-tools' });
      // v0.6.2 解除聚合：拆出当前播放成员（组>1 时显示；src/id 为闭包当前成员）
      // v0.6.52：按**可见成员**（激活源）计数——未激活源成员已隐藏
      if (chips.length > 1) {
        tools.appendChild(V.utils.el('button', {
          className: 'vshell-detail-actions-unmerge',
          type: 'button',
          title: '从聚合组中拆出当前播放的视频',
          onclick: function () {
            if (!V.aggUi) return;
            var curSrc = src, curId = id;      // ★闭包里的"当前播放成员"（换源后会被 loadMember 改写）
            var preOrd = [];
            try { preOrd = V.aggregations.orderMembers(grpObj.id) || []; } catch (e) { preOrd = []; }
            var n = V.aggUi.unmerge(grpObj.id, src, id);
            if (n < 0) return;
            V.toast.ok(n <= 1 ? '组只剩 1 个成员，已解除聚合' : '已从组中拆出该视频');
            /* ★v0.6.261 用户要求（原话）：「我希望点击解除聚合后，不要退出当前页，而是切换
               一个源继续播放」。旧实现是 `V.router.nav(location.hash)`（整页重渲染 = 观感上
               被踢出当前播放）。现在分两种收场：
                 · 组还在（≥2 成员）→ 就地换源继续播：重画胶囊行（去掉刚拆出那颗）+ loadMember
                   切到**原列表里它的下一位**（到底回绕第一个）→ hash 不变、不重渲染整页；
                 · 组被拆散（≤1 成员，grp:xxx 路由已失效）→ 回这条视频自己的详情页
                   （#/video/<源>:<id>），仍在同一个视频上。 */
            var rest = [];
            try {
              var act = (V.multisource && V.multisource.activeSources) ? V.multisource.activeSources() : [];
              (V.aggregations.orderMembers(grpObj.id) || []).forEach(function (m) {
                if (!m || m.src === 'local' || /^local:/.test(m.id || '')) return;   // 本地副本不参与换源
                if (act.indexOf(m.src) < 0) return;                                   // 未启用源不可播
                rest.push(m);
              });
            } catch (e) { rest = []; }
            if (rest.length) {
              var pick = rest[0];
              if (rest.length > 1 && preOrd.length) {
                var at = -1;
                preOrd.forEach(function (m, i) {
                  if (m && m.src === curSrc && String(m.id) === String(curId)) at = i;
                });
                if (at >= 0) {
                  for (var k = 1; k <= preOrd.length && pick === rest[0]; k++) {
                    var cand = preOrd[(at + k) % preOrd.length];
                    if (!cand) continue;
                    rest.forEach(function (r) {
                      if (pick === rest[0] && r.src === cand.src && String(r.id) === String(cand.id)) pick = r;
                    });
                  }
                }
              }
              renderGroupBar(grpObj);          // 幂等：先摘旧块再重建 → 拆出的那颗胶囊消失
              loadMember(pick.src, pick.id);   // 就地换源（src/id 闭包同步更新）
              return;
            }
            V.router.nav('#/video/' + curSrc + ':' + curId);
          },
        }, '解除聚合'));
      }
      // v0.6.254 用户需求：「此行最右侧显示一个设置按钮，用于设置当前组的标题和封面」
      tools.appendChild(V.utils.el('button', {
        className: 'vshell-srcbar-set',
        type: 'button',
        title: '设置这张聚合卡片的标题与封面',
        'aria-label': '设置聚合卡片的标题与封面',
        onclick: function () { openGroupDlg(); },
      }, [
        V.utils.el('span', { className: 'codicon codicon-settings-gear' }),
        V.utils.el('span', {}, '设置'),
      ]));
      // v0.6.259：整排**一起**入 DOM——胶囊行 + 行末工具同属 .vshell-srcbar-list
      //（用户要「一排显示多个数据源」+「此行最右侧一个设置按钮」）
      listBox.appendChild(tools);
      srcsBox.appendChild(listBox);
      // v0.6.254/261：整块挂在**操作行里**，靠 margin-left:auto 推到与「待看/收藏」同一行的右端
      // ★作为操作行的子项（操作行 flex-wrap:wrap：放不下时整块折到下一行、仍靠右端）。
      // 不能用 insertBefore 挂到操作行后面：renderGroupBar 跑在 main.appendChild(actionsRow)
      // （约 415 行）之前，那时 parentNode 还是 null → 插入被静默跳过（实测 srcbar 根本不进
      // DOM）；且操作行在 renderDetail 里会被 removeChild + 重新 append（约 1006 行），挂在外
      // 面的兄弟节点会被落下。放进行内 → 跟着操作行一起搬，始终停在那一行的右端。
      actionsRow.appendChild(srcsBox);
      // v0.6.257：挂进文档后再整体刷一遍（建胶囊时还没接上 DOM → 初次 fillRow 被守卫跳过）
      setTimeout(function () { if (!done) refillAll(); }, 0);
      setTimeout(function () { if (!done) refillAll(); }, 700);

      /** 聚合卡片设置弹窗（标题 + 封面；写 core/aggregations 的 setTitleCover） */
      function openGroupDlg() {
        var g = (V.aggregations && V.aggregations.getGroup(grpObj.id)) || grpObj;
        if (!g || !g.members) return;
        var overlay = V.utils.el('div', { className: 'vshell-modal-backdrop vshell-picker-backdrop' });
        var box = V.utils.el('div', { className: 'vshell-modal vshell-grpmeta-box' });
        box.appendChild(V.utils.el('div', { className: 'vshell-modal-title-row' }, [
          V.utils.el('div', { className: 'vshell-modal-title' }, '聚合卡片'),
        ]));
        box.appendChild(V.utils.el('div', { className: 'vshell-modal-sub' },
          '设置这张卡片在视频墙上的标题与封面（组内 ' + g.members.length + ' 个视频）'));
        // 标题
        var inp = V.utils.el('input', {
          className: 'vshell-grpmeta-input', type: 'text', maxlength: '120',
          placeholder: '留空 = 保持当前标题',
        });
        try { inp.value = g.title || ''; } catch (e) { /* noop */ }
        box.appendChild(V.utils.el('div', { className: 'vshell-grpmeta-field' }, [
          V.utils.el('span', { className: 'vshell-grpmeta-label' }, '标题'), inp,
        ]));
        // 封面：从组内成员的封面里选一张
        var pick = { cover: g.cover || '', coverSrc: g.coverSrc || '', changed: false };
        var gridEl = V.utils.el('div', { className: 'vshell-grpmeta-covers' });
        var cells = [];
        function syncCells() {
          cells.forEach(function (c) {
            c.el.classList.toggle('is-picked', c.cover === pick.cover && c.src === pick.coverSrc);
          });
        }
        g.members.forEach(function (m) {
          var meta = metaOf(m) || {};
          var url = '';
          if (meta.pic) {
            try { url = V.aggregations.picUrlOf(m.src, { pic: meta.pic }) || ''; } catch (e) { url = ''; }
          }
          var cell = V.utils.el('button', {
            className: 'vshell-grpmeta-cover', type: 'button',
            title: srcDispName(m.src) + '：' + (meta.title || m.id),
          });
          if (url) cell.appendChild(V.utils.el('img', { src: url, alt: '', loading: 'lazy' }));
          else cell.appendChild(V.utils.el('span', { className: 'codicon codicon-file-media' }));
          cell.addEventListener('click', function () {
            pick.cover = meta.pic || '';
            pick.coverSrc = m.src;
            pick.changed = true;
            syncCells();
          });
          cells.push({ el: cell, cover: meta.pic || '', src: m.src });
          gridEl.appendChild(cell);
        });
        box.appendChild(V.utils.el('div', { className: 'vshell-grpmeta-field' }, [
          V.utils.el('span', { className: 'vshell-grpmeta-label' }, '封面'), gridEl,
        ]));
        function close() {
          overlay.remove();
          document.removeEventListener('keydown', esc);
        }
        function esc(e) { if (e.key === 'Escape') close(); }
        box.appendChild(V.utils.el('div', { className: 'vshell-grpmeta-foot' }, [
          V.utils.el('button', {
            className: 'vshell-btn vshell-btn-primary', type: 'button',
            onclick: function () {
              var t = String(inp.value || '').trim();
              // ★只在**真的改了**时才传值：传 undefined 才不会写覆写标记——
              // 否则「打开就保存」会把组卡永久钉在当前标题/封面上，破坏 v0.6.58 的
              // 「组卡显示触发成员」默认行为（组成员变了卡片却不跟着变）
              var titleArg = (t && t !== g.title) ? t : undefined;
              var coverArg = pick.changed ? pick.cover : undefined;
              var srcArg = pick.changed ? pick.coverSrc : undefined;
              if (titleArg === undefined && coverArg === undefined) {
                close();
                V.toast.ok('没有改动');
                return;
              }
              V.aggregations.setTitleCover(grpObj.id, titleArg, coverArg, srcArg);
              if (titleArg !== undefined) grpObj.title = titleArg;
              if (coverArg !== undefined) { grpObj.cover = coverArg; grpObj.coverSrc = srcArg; }
              close();
              V.toast.ok('已更新聚合卡片的标题/封面');
            },
          }, '保存'),
          V.utils.el('button', {
            className: 'vshell-btn vshell-btn-secondary', type: 'button', onclick: close,
          }, '取消'),
        ]));
        overlay.appendChild(box);
        overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
        document.addEventListener('keydown', esc);
        document.body.appendChild(overlay);
        syncCells();
        try { inp.focus(); inp.select(); } catch (e) { /* noop */ }
      }
      V.__groupChips = chips;
      pumpMeta();
    }
    /** 更新成员 chip 的片段/完整版徽标与三态按钮（v0.6.2）
     *  v0.6.260：胶囊上的片段开关已按用户要求撤掉 → 无 partBtn 时直接返回（只记状态） */
    function refreshChipPart(chipObj, part) {
      if (!chipObj || !chipObj.chip) return;
      chipObj.m.part = part;
      if (!chipObj.partBtn) return;
      chipObj.chip.querySelectorAll('.vshell-group-chip-part').forEach(function (p) { p.remove(); });
      var icon = chipObj.partBtn.querySelector('.codicon');
      if (part === 1) {
        chipObj.chip.appendChild(
          V.utils.el('span', { className: 'vshell-group-chip-part is-full' }, '完整版'));
        if (icon) icon.className = 'codicon codicon-check';
      } else if (part === 2) {
        chipObj.chip.appendChild(
          V.utils.el('span', { className: 'vshell-group-chip-part' }, '片段'));
        if (icon) icon.className = 'codicon codicon-remove';
      } else {
        if (icon) icon.className = 'codicon codicon-circle-outline';
      }
    }
    /** 回填当前成员行激活态 + 就地填标题（render 后调用；
     *  v0.6.254：标题直接进元数据缓存并由 fillRow 填行，不再只写 tooltip） */
    function updateChip(mSrc, mId, title) {
      if (title) {
        metaStore(mSrc, mId, { title: title });
        refreshRow(mSrc, mId);
      }
      refillAll();          // v0.6.257：此刻 DOM 必已接上 → 把缓存里的元数据全部落行
      if (!V.__groupChips) return;
      V.__groupChips.forEach(function (c) {
        if (c.m.src === mSrc && String(c.m.id) === String(mId)) {
          c.chip.classList.add('is-active');
        } else {
          c.chip.classList.remove('is-active');
        }
      });
    }

    // v0.6.1 组详情入口：成员条 + 默认选第一个可用成员；否则普通详情
    if (isGroup) {
      var grpObj = V.aggregations ? V.aggregations.getGroup(gid) : null;
      if (!grpObj || !grpObj.members || !grpObj.members.length) {
        contentBox.appendChild(V.wall.empty('聚合组不存在或已删除', 'codicon-error'));
        return {
          destroy: function () { page.remove(); },
        };
      }
      renderGroupBar(grpObj);
      var ordered = V.aggregations.orderMembers(gid);
      var picked = null;
      for (var oi = 0; oi < ordered.length; oi++) {
        var ok2 = ordered[oi].src === 'local'
          || (V.multisource && V.multisource.activeSources().indexOf(ordered[oi].src) >= 0);
        if (ok2) { picked = ordered[oi]; break; }
      }
      if (!picked) {
        contentBox.appendChild(V.wall.empty('组内没有可播放的成员（请先在设置中启用对应数据源）', 'codicon-error'));
        return {
          destroy: function () { page.remove(); },
        };
      }
      loadMember(picked.src, picked.id);
    } else {
      loadMember(src, id);
    }

    // ---- 渲染 ----
    // v0.6.11：render 拆分 renderMain（主视频区）+ renderRelated（相关推荐区）
    // ——两栏容器由 loadMember 创建，主区/相关区独立填充
    function renderMain(detail) {
      // v0.6.1 聚合：组详情——收藏/待看/黑名单按**组 id**存（组级一条），
      // 标题/封面用组主成员；播放/分镜/相关仍用当前成员（闭包 id 变量）
      // v0.6.254：先把**成员自身**的标题/时长/封面喂进「播放源」行元数据缓存——
      // 下面的 isGroup 分支会把 detail.title/pic 换成**组的**标题/封面，之后就取不到了
      if (isGroup) {
        metaStore(detailSrc, id, {
          title: detail.title || '', duration: detail.duration || 0, pic: detail.pic || '',
        });
      }
      if (isGroup) {
        detail.id = gid;
        detail.title = (grpObj && grpObj.title) || detail.title;
        detail.pic = (grpObj && grpObj.cover) || detail.pic;
        detail.sourceId = 'grp';
      } else {
        detail.sourceId = detailSrc;   // v0.5.7 多源：标注归属（收藏/角色按源）
      }
      currentTitle = detail.title || '';
      currentPic = detail.pic || '';
      /* v0.6.187 用户需求：从「相关视频推荐」进抖音刷时，那个视频往往不在主页
         视频流里（详见 pages/feedview.js 的相关视频链）→ 刷页用这里登记的条目
         当第一屏。id/源/标题/封面/时长齐了，feed 就能取播放源并渲染卡片。 */
      V.detailItem = {
        id: id, sourceId: detailSrc,
        title: detail.title || '', pic: detail.pic || '', duration: detail.duration || 0,
      };
      // v0.6.12：静态操作行的当前详情 + 状态刷新 + 意图补执行
      curDetail = detail;
      // v0.6.254：组详情下 detail.title 已是**组标题**，不能拿来喂成员行（传空）
      updateChip(src, id, isGroup ? '' : detail.title);
      // v0.6.19：详情加载后回写最新播放/弹幕数到墙缓存（下次卡片显示新值）
      // v0.6.170：播放量退役（不再显示、不再回写墙分片）
      refreshSaveBtns();
      if (pendingAction) {
        var pa = pendingAction;
        pendingAction = null;
        doSaveAction(pa);
      }
      // v0.6.12b：操作行从主区底部摘下——内容按序填充后，
      // 在播放卡片正下方挂回（紧贴视频卡片，简介在其后）
      // ★ v0.6.177：无条件摘下（操作行可能在播放卡片内部，不是 main 的直接子节点）
      var akMain = actionsRow.parentNode ? actionsRow.parentNode.removeChild(actionsRow) : null;

      // 两栏容器已在 loadMember 建好（v0.6.11），main 直接填充
      // 1. 标题（顶部）+ 复制按钮（点击后按钮自身有小动画：图标变对勾 + 脉冲）
      // v0.6.12：返回按钮已静态创建（mount 时挂 page，CSS 固定定位）——加载中
      // 也可见可用，不再由 JS 定位
      var copyBtn = V.utils.el('button', {
        className: 'vshell-icon-btn vshell-detail-copy',
        type: 'button', title: '复制视频标题', 'aria-label': '复制视频标题',
        onclick: function () { copyTitle(detail.title, copyBtn); },
      }, V.utils.el('span', { className: 'codicon codicon-copy' }));
      var titleRow = V.utils.el('div', { className: 'vshell-detail-title-row' }, [
        V.utils.el('h1', { className: 'vshell-detail-title' }, detail.title || ''),
        copyBtn,
      ]);
      main.appendChild(titleRow);

      // 2. 信息条：弹幕 · 日期（· 分区标签）——v0.6.17 不再显示时长；
      // v0.6.170 用户拍板：**播放量退役**（不显示也不请求）
      var stats = V.utils.el('div', { className: 'vshell-detail-stats' }, [
        detail.stat && detail.stat.danmaku
          ? V.utils.el('span', { className: 'vshell-detail-stats-item' },
              V.utils.fmtCount(detail.stat.danmaku) + ' 弹幕')
          : null,
        // v0.6.27：详情接口无日期（17c）→ 回退表快照日期（预览值），不丢日期
        (detail.pubdate || (curSnap && curSnap.pubdate))
          ? V.utils.el('span', { className: 'vshell-detail-stats-item' },
              fmtDate(detail.pubdate || (curSnap && curSnap.pubdate)))
          : null,
        detail.tname
          ? V.utils.el('span', { className: 'vshell-detail-meta-tag' }, detail.tname)
          : null,
      ]);
      main.appendChild(stats);

      // 3. UP/角色行（v0.5.0 角色系统）：头像 = 角色图（圆形）/ 冲突 icon
      //（可点击处理）/ UP 头像兜底；名字 = 角色名（无角色时不显示 UP 名）；
      // 右侧编辑按钮 → 手动赋予/删除角色（用户拍板：详情页弹窗）
      // v0.5.3：UP 行可重渲染（characters.onChange → renderUpRow）——
      // 用户需求：点击添加角色后页面立即生效，无需刷新
      // v0.5.6：已有角色头像点击 → 角色主页（用户需求）；更改走独立按钮
      var upRow = V.utils.el('div', { className: 'vshell-detail-up' });
      offChars = null;   // v0.6.1：复用 mount 级声明（曾为 render 局部遮蔽 → destroy ReferenceError）
      /** 视频快照（角色主页「手动添加」列表数据；v0.5.6） */
      function detailMeta() {
        return {
          id: id,
          bvid: detail.bvid || id,
          title: detail.title || '',
          cover: detail.pic || '',
          url: '#/video/' + id,
          pubdate: detail.pubdate || (curSnap && curSnap.pubdate) || '',   // v0.5.6 第八轮：快照带日期（角色主页卡片右下角）；v0.6.27：详情缺失回退预览
        };
      }
      function renderUpRow() {
        upRow.innerHTML = '';
        var cres2 = (V.characters && V.characters.charFor)
          ? V.characters.charFor(id, detail) : { kind: 'none' };
        // v0.6.30 多角色：每个角色一组头像+名字（点击各自进主页），
        // 末尾独立「更改角色」铅笔按钮（单角色时代名字点击即更改）
        var charList2 = cres2.kind === 'char' ? (cres2.chars || []) : [];
        if (charList2.length) {
          charList2.forEach(function (rc) {
            var av2 = V.utils.el('button', {
              className: 'vshell-detail-up-avatar',
              type: 'button',
              title: '角色：' + rc.name + '——点击进入角色主页',
              'aria-label': '角色主页：' + rc.name,
            });
            av2.addEventListener('click', function () {
              V.router.nav('/role/' + encodeURIComponent(rc.name));
            });
            var setLetter2 = function () {
              av2.innerHTML = '';
              av2.appendChild(V.utils.el('span', { className: 'vshell-detail-up-avatar-letter' },
                String(rc.name).charAt(0) || '?'));
            };
            if (rc.icon) {
              av2.appendChild(V.utils.el('img', { src: rc.icon, alt: '', onerror: setLetter2 }));
            } else {
              setLetter2();
            }
            upRow.appendChild(av2);
            upRow.appendChild(V.utils.el('button', {
              className: 'vshell-detail-up-name',
              type: 'button',
              title: '角色：' + rc.name + '——点击进入角色主页',
              'aria-label': '角色主页：' + rc.name,
              onclick: function (e) {
                e.preventDefault(); e.stopPropagation();
                V.router.nav('/role/' + encodeURIComponent(rc.name));
              },
            }, rc.name));
          });
          upRow.appendChild(V.utils.el('button', {
            className: 'vshell-detail-up-edit',
            type: 'button',
            title: '更改角色',
            'aria-label': '更改角色',
            onclick: function () {
              if (V.charPicker && V.charPicker.edit) {
                V.charPicker.edit(id, detail.title, '更改角色', detailMeta(), detail.sourceId);
              }
            },
          }, V.utils.el('span', { className: 'codicon codicon-edit' })));
        } else {
          // v0.5.1：无角色 → 不显示 UP 头像（用户需求）；保留圆形 → 显示 + 号按钮，
          // 文本「添加角色」，点击唤出添加角色 UI（角色列表选择）
          var avAdd = V.utils.el('button', {
            className: 'vshell-detail-up-avatar is-add',
            type: 'button',
            title: '添加角色',
            'aria-label': '添加角色',
          }, [V.utils.el('span', { className: 'codicon codicon-add' })]);
          avAdd.addEventListener('click', function () {
            if (V.charPicker && V.charPicker.edit) {
              V.charPicker.edit(id, detail.title, '添加角色', detailMeta(), detail.sourceId);
            }
          });
          upRow.appendChild(avAdd);
          upRow.appendChild(V.utils.el('span', {
            className: 'vshell-detail-up-name',
          }, '添加角色'));
        }
      }
      renderUpRow();
      if (V.characters && V.characters.onChange) {
        offChars = V.characters.onChange(renderUpRow);
      }
      main.appendChild(upRow);

      // 4. 播放卡片（左栏全宽 → 主视频放大）
      var playerCard = V.utils.el('div', { className: 'vshell-detail-player-card' });
      // v0.6.117 修复 B4：观看历史带归属源（旧实现只有 watchId，watched 模块
      // 按「当前源」取桶 → 播 kkav/17c 的视频会记进 watched.acfun 桶）。
      // v0.6.132：local 已升格一等源 → 一并按源记（watched.local 独立分桶；
      // app.js 启动时把升级前误记在当前源桶里的 local:* 记录搬过去）。
      // 仅组源（grp）不传：一个组跨多源，没有单一归属。
      var watchSrc = (detailSrc && detailSrc !== 'grp') ? detailSrc : null;
      // v0.6.183 用户需求「抖音刷与详情页相互切换时，要自动同步进度」：从刷页交接过来的
      // 秒数（core/playpos.js）随播放器创建带上，装载源时一次性 seek 过去
      var startAt = V.playPos ? V.playPos.take(detailSrc, id) : 0;
      player = V.player.create({ watchId: id, sourceId: watchSrc, poster: currentPic, startAt: startAt,
        // v0.6.228：hls.js/dash.js 致命错误（清单/分片拉不到 = 源不可达）不再只弹
        // 一闪而过的 toast——在播放卡片内落一条带「重试」的提示条。
        onFatal: function (msg) {
          var why = (V.sourceHealth && V.sourceHealth.downText)
            ? V.sourceHealth.downText(detailSrc, '数据源可能不可达')
            : '数据源可能不可达';
          showPlayNotice('播放失败：' + msg + '（' + why + '）', true);
        } });   // v0.2.6：加载背景用封面
      playerCard.appendChild(player.root);
      main.appendChild(playerCard);
      // v0.6.254：「播放源」行要显示时长，但 17c/91n 的详情响应**没有时长字段**
      // （v0.6.242 已记录）→ 等播放器元数据就绪后回填当前成员那一行（就地填，不重建 DOM）
      if (player && player.video) {
        player.video.addEventListener('loadedmetadata', function () {
          var d = player && player.video ? player.video.duration : 0;
          if (!d || !isFinite(d)) return;
          metaStore(detailSrc, id, { duration: Math.round(d) });
          refreshRow(detailSrc, id);
        });
      }

      // v0.6.84 时间轴：播放卡底部（操作行之后、简介之前）三行区间——
      // 已缓存（buffered）/已分镜识别（快扫或边播覆盖）/已播（播放历史分段）
      buildTimeline();

      // 5. 操作行（v0.6.12 静态创建，加载中/空态也可见可用；
      // v0.6.12b：紧贴播放卡片正下方——播放卡后挂回，简介在其后）
      if (akMain) main.appendChild(akMain);
      if (tlEl) main.appendChild(tlEl);   // v0.6.84 时间轴：操作行之后、简介之前
      refreshSaveBtns();

      // 6. 简介（超长折叠）
      if (detail.desc) {
        var descBox = V.utils.el('div', { className: 'vshell-detail-desc' });
        var descText = V.utils.el('p', { className: 'vshell-detail-desc-text' }, detail.desc);
        descBox.appendChild(descText);
        if (detail.desc.length > 120) {
          descBox.classList.add('is-collapsed');
          var more = V.utils.el('button', {
            className: 'vshell-detail-desc-toggle', type: 'button',
            onclick: function () {
              var collapsed = descBox.classList.toggle('is-collapsed');
              more.textContent = collapsed ? '展开' : '收起';
            },
          }, '展开');
          descBox.appendChild(more);
        }
        main.appendChild(descBox);
      }

      // v0.6.1：当前渲染的清理函数（成员切换/页面卸载时统一销毁，
      // 避免 player/监听/分镜任务泄漏到下一次渲染）
      // v0.6.11：layout 由 loadMember 复用（成员切换不销毁），
      // 页面卸载时随 page.remove() 一起移除
      curCleanup = function () {
        if (offChars) { try { offChars(); } catch (e) { /* noop */ } offChars = null; }
        if (offGapChange) { try { offGapChange(); } catch (e) { /* noop */ } offGapChange = null; }
        if (shotsDetach) { try { shotsDetach(); } catch (e) { /* noop */ } shotsDetach = null; }
        if (shotsStopScan) { try { shotsStopScan(); } catch (e) { /* noop */ } shotsStopScan = null; }
        hideScanProgress();
        // v0.6.84 时间轴清理：闭合当前播放段（持久化）+ 移除监听 + 移除 DOM
        closeSeg();
        if (tlOff) {
          for (var ti = 0; ti < tlOff.length; ti++) {
            try { tlVideo.removeEventListener(tlOff[ti][0], tlOff[ti][1]); } catch (e) { /* noop */ }
          }
          tlOff = [];
        }
        tlVideo = null; tlEl = null; tlRows = null; tlScanPct = null; tlScanDone = false;
        tlCacheHist = [];   // v0.6.90 会话内缓存历史随播放器一起清理
        stopCacheScan();    // v0.6.98 缓存驱动识别随播放器一起清理
        if (player) { try { player.destroy(); } catch (e) { /* noop */ } player = null; }
      };
    }

    /** v0.6.11 相关推荐区独立渲染（右栏列表，学 bilibili：缩略图 + 标题 +
     *  UP·播放数）；v0.3.2 黑名单：全站过滤（相关推荐也隐藏被屏蔽的视频） */
    function renderRelated(related) {
      var relatedOk = V.blacklist ? V.blacklist.filter(related) : related;
      if (!relatedOk || !relatedOk.length) return;
      var list = V.utils.el('ul', { className: 'vshell-detail-related' });
      // v0.6.117 修复 B7：相关推荐链接必须带**归属源**前缀——旧实现
      // '#/video/'+id 丢源 → 非同源相关视频按主源打开（两个源 id 撞车时
      // 打开的是另一部片）。local 的 id 本身已带 'local:' 前缀，不再叠加。
      var relHref = function (rid) {
        var pre = (detailSrc && detailSrc !== 'local') ? detailSrc + ':' : '';
        return '#/video/' + encodeURIComponent(pre + rid);
      };
      relatedOk.forEach(function (r) {
        // v0.6.170：不再取相关视频的播放量（只留归属源与角色信息）
        var thumb = V.utils.el('span', { className: 'vshell-detail-related-thumb' }, [
          r.pic
            ? V.utils.el('img', { src: r.pic, alt: '', loading: 'lazy' })
            : V.utils.el('span', { className: 'codicon codicon-play' }),
          r.duration
            ? V.utils.el('span', { className: 'vshell-detail-related-dur' }, V.utils.fmtTime(r.duration))
            : null,
        ]);
        var info = V.utils.el('span', { className: 'vshell-detail-related-info' }, [
          V.utils.el('span', { className: 'vshell-detail-related-name' }, r.title || ''),
          V.utils.el('span', { className: 'vshell-detail-related-meta' },
            ((r.owner && r.owner.name) || '')),   // v0.6.170：播放量退役
        ]);
        var li = V.utils.el('li');
        li.appendChild(V.utils.el('a', {
          className: 'vshell-detail-related-item',
          href: relHref(r.id),
          title: r.title || '',
        }, [thumb, info]));
        list.appendChild(li);
      });
      side.appendChild(list);
    }

    function actionBtn(icon, label, kind) {
      var b = V.utils.el('button', {
        className: 'vshell-btn vshell-btn-secondary vshell-detail-save',
        type: 'button', 'data-kind': kind, 'aria-pressed': 'false',
      }, [
        V.utils.el('span', { className: 'codicon ' + icon }),
        V.utils.el('span', { className: 'vshell-btn-text' }, label),
      ]);
      return b;
    }

    function copyTitle(title, btn) {
      // 按钮自身小动画：图标变对勾 + 脉冲（用户需求：不只 toast 提示）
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

    // ---- 播放 ----
    function setupPlayer(pi) {
      if (pi.type === 'url' && pi.url) {
        player.load(pi.url);        // v0.5.6 第十二轮：本地视频直链 / 17c 等插件 m3u8 直链
      } else if (pi.type === 'hls' && pi.url) {
        // m3u8 直链（AcFun 桥返回 type:'hls'）：hls.js 播放；
        // 有 master（h264 各档合成 playlist）时转 blob: URL 让 hls.js 原生 ABR
        var hlsUrl = pi.url;
        if (pi.master && pi.master.indexOf('#EXT-X-STREAM-INF') !== -1) {
          try {
            hlsUrl = URL.createObjectURL(new Blob([pi.master],
              { type: 'application/vnd.apple.mpegurl' }));
          } catch (e) { /* noop */ }
        }
        player.load(hlsUrl, { hls: true });   // v0.6.129：显式声明走 hls.js（blob 不再自动判定）
      } else if (pi.type === 'durl' && pi.durl && pi.durl.length) {
        player.load(pi.durl[0].url);
      } else if (pi.dash && pi.dash.video) {
        try {
          player.loadDash(pi);
        } catch (e) {
          V.toast.error('DASH 播放初始化失败：' + e.message);
          return;
        }
      } else {
        V.toast.error('无可用播放源');
        return;
      }
      // 进入详情页自动播放（用户需求）：player.play() 自带
      // 「有声被拒 → 静音兜底」策略（无手势有声播放可能被浏览器拒绝）
      player.play();
      setupShots(pi);
    }

    // ---- v0.6.84 时间轴：播放卡底部三行区间（已缓存/已分镜识别/已播）----
    // 每行 = label + track（.vshell-tl-seg 绝对定位区间段），只画有数据的段
    var tlEl = null, tlRows = {}, tlVideo = null;
    var curSeg = null;              // 当前播放会话段 {s, e}（播放中延伸，暂停/跳转闭合）
    var tlScanPct = null;           // 快扫进度 0-100（onProgress 回调）
    var tlScanDone = false;         // 快扫已结束（onDone）
    var tlOff = [];                 // [ev, fn] 待移除监听
    var tlCacheHist = [];           // v0.6.90 会话内累计缓冲区间（seek 后旧段保留）
    // v0.6.98 缓存驱动识别：缓存新增 → 用这部分缓存做分镜识别
    var cacheScanStop = null, cacheScanBusy = false, cacheScanWin = null;
    var scannedRanges = [];         // 会话级已完成识别的缓存区间（识别行显示）
    function tlOn(ev, fn) {
      if (!tlVideo) return;
      tlVideo.addEventListener(ev, fn);
      tlOff.push([ev, fn]);
    }
    function tlDur() {
      var d = tlVideo ? tlVideo.duration : 0;
      if (isFinite(d) && d > 0) return d;
      return (playInfo && playInfo.duration) || 0;
    }
    function tlRow(key) {
      var row = V.utils.el('div', { className: 'vshell-tl-row' }, [
        V.utils.el('div', { className: 'vshell-tl-track' }),
      ]);
      tlRows[key] = { track: row.querySelector('.vshell-tl-track') };
      return row;
    }
    // v0.6.96 悬停进度条 → 三条时间轴对应位置竖线（挂在 row 上——renderSegs
    // 只清 track，竖线不受区间重绘影响；row 与 track 同宽，pct 直接可对齐）
    function showTimelineHover(pct) {
      if (!tlRows) return;
      var key;
      for (key in tlRows) {
        var row = tlRows[key].track.parentNode;
        if (!row) continue;
        var line = row.querySelector('.vshell-tl-hover-line');
        if (!line) {
          line = document.createElement('div');
          line.className = 'vshell-tl-hover-line';
          row.appendChild(line);
        }
        line.style.left = pct + '%';
      }
    }
    function hideTimelineHover() {
      if (!tlRows) return;
      var key;
      for (key in tlRows) {
        var row = tlRows[key].track.parentNode;
        if (!row) continue;
        var line = row.querySelector('.vshell-tl-hover-line');
        if (line) line.remove();
      }
    }
    function legendItem(label, key) {
      return V.utils.el('span', { className: 'vshell-tl-legend-item vshell-tl-legend-' + key }, [
        V.utils.el('span', { className: 'vshell-tl-legend-swatch' }),
        V.utils.el('span', { className: 'vshell-tl-legend-text' }, label),
      ]);
    }
    function renderSegs(row, segs, dur) {
      var track = row.track;
      track.innerHTML = '';
      // v0.6.92：移除播放位置指示线（用户反馈：三行灰色短条混淆——
      // 时间轴只显示区间，不显示同步位置）
      if (!segs || !segs.length) return;
      // v0.6.102 dur 防御：无效时长不渲染（避免 NaN% 污染）
      if (!(isFinite(dur) && dur > 0)) dur = 1;
      segs.forEach(function (r) {
        var el = document.createElement('div');
        el.className = 'vshell-tl-seg';
        var s = Math.max(0, r.s), e = Math.min(dur, r.e);
        // v0.6.102 短段过滤：<1s 的瞬态段（扫描间隙/缓存边缘抖动）不显示，
        // 只渲染有意义的区间
        if (e - s < 1) return;
        el.style.left = ((s / dur) * 100).toFixed(2) + '%';
        // v0.6.94 最小显示宽度 = 1px（按轨道实际像素宽动态换算百分比）
        var pct = ((e - s) / dur) * 100;
        var trackW = track.clientWidth || 300;
        var minPct = Math.max(0, (1 / trackW) * 100);
        el.style.width = Math.max(minPct, pct).toFixed(3) + '%';
        el.title = V.utils.fmtTime(s) + ' — ' + V.utils.fmtTime(e);
        track.appendChild(el);
      });
    }
    function renderCache() {
      // v0.6.90 累计显示：把当前 buffered 并进会话历史（seek 丢弃的旧段保留），
      // 渲染全部缓冲过的区间（多段）
      var b = tlVideo && tlVideo.buffered;
      if (b && b.length) {
        for (var i = 0; i < b.length; i++) {
          try {
            tlCacheHist = V.playHistory._merge(tlCacheHist, b.start(i), b.end(i));
          } catch (e) { /* noop */ }
        }
      }
      // v0.6.97 悬停预览（独立隐藏 video）实际加载的数据也计入缓存条
      if (player && player.getPrevBuffered) {
        var pb = player.getPrevBuffered();
        for (var j = 0; j < pb.length; j++) {
          try { tlCacheHist = V.playHistory._merge(tlCacheHist, pb[j].s, pb[j].e); } catch (e) { /* noop */ }
        }
      }
      var track = tlRows && tlRows.cache && tlRows.cache.track;
      if (!track) return;
      track.innerHTML = '';
      var dur = tlDur();
      if (!dur) return;
      renderSegs(tlRows.cache, tlCacheHist, dur);
      // v0.6.98 缓存新增即触发分镜识别（利用已缓冲字节本地 seek 即时出帧）
      feedCacheScan();
    }
    // v0.6.98 把缓存并集中「未识别」的区间交给 scanRanges 串行扫描
    function feedCacheScan() {
      // v0.6.103 快扫完成且已打标记（全片已识别）→ 缓存驱动识别冗余，不再启动
      // （此前快扫 onDone 后 stopCacheScan 清了 scannedRanges，下一次
      //   progress/timeupdate 又会把全片重新交给 scanRanges 重扫一遍）
      if (tlScanDone && V.shots.isScanned(id)) return;
      if (cacheScanBusy || !playInfo || !V.shots.scanRanges) return;
      if (!tlCacheHist || !tlCacheHist.length) return;
      // 直链守卫：HLS（17c）无 durl/dash 直链，scanRanges 空跑会立即
      // onDone → feedCacheScan 死循环；无直链源跳过缓存驱动识别
      var hasSrc = (playInfo.type === 'durl' && playInfo.durl && playInfo.durl.length) ||
        (playInfo.dash && playInfo.dash.video);
      if (!hasSrc) return;
      var todo = [];
      var dur = tlDur();
      tlCacheHist.forEach(function (r) {
        // v0.6.103 快扫（全片 8x 从 0 覆盖）已扫过的区间不做缓存识别——
        // 缓存识别只补快扫未覆盖的区间（seek 后中段/尾部的新缓存），
        // 避免头段反复重扫拖累中段（「只能从头跑」根因之一）
        if (!tlScanDone && tlScanPct != null && tlScanPct > 0 &&
          isFinite(dur) && dur > 0 && r.e <= (tlScanPct / 100) * dur + 1) {
          return;
        }
        var covered = false;
        for (var i = 0; i < scannedRanges.length && !covered; i++) {
          var c = scannedRanges[i];
          // v0.6.102 容差 1s：seek 钳制让区间尾可能差零点几秒未扫到，
          // 0.3s 容差会判「未覆盖」→ 无限重扫同一区间；1s 视为已覆盖
          if (c.s <= r.s + 1 && c.e >= r.e - 1) covered = true;
        }
        if (!covered) todo.push({ s: r.s, e: r.e });
      });
      // v0.6.103 末段优先：seek 后的中/尾部新缓存最先建立识别
      // （边播/快扫天然覆盖从头开始的区域，头段排最后）
      todo.sort(function (a, b) { return b.s - a.s; });
      if (!todo.length) return;
      cacheScanBusy = true;
      if (!cacheScanWin) {
        cacheScanWin = V.utils.el('div', { className: 'vshell-scan-window' });
        if (player && player.root) player.root.appendChild(cacheScanWin);
      }
      cacheScanStop = V.shots.scanRanges(playInfo, {
        id: id, container: cacheScanWin, ranges: todo,
        // v0.6.103 缓存扫描产点 → 进度条节点实时刷新（此前只有时间轴识别行更新）
        onUpdate: function () {
          try {
            var bar = player.root.querySelector('.vshell-player-bar');
            if (bar) V.shots.renderNodes(bar, V.shots.get(id), tlDur());
          } catch (e) { /* noop */ }
        },
        onProgress: function (coveredRanges) {
          // v0.6.101 累计合并：本次覆盖并进会话已识别（新实例从空开始，
          // 若直接替换会丢失之前已识别的区间，识别行只剩当前段）
          var acc = scannedRanges.slice();
          (coveredRanges || []).forEach(function (r) {
            acc = V.playHistory._merge(acc, r.s, r.e);
          });
          scannedRanges = acc;
          renderIdentified();
        },
        onDone: function () {
          cacheScanBusy = false;
          cacheScanStop = null;
          renderIdentified();
          feedCacheScan();   // 队列续扫（扫描期间又有新缓存）
        },
      });
    }
    function stopCacheScan() {
      if (cacheScanStop) { try { cacheScanStop(); } catch (e) { /* noop */ } cacheScanStop = null; }
      cacheScanBusy = false;
      if (cacheScanWin) { try { cacheScanWin.remove(); } catch (e) { /* noop */ } cacheScanWin = null; }
      scannedRanges = [];
    }
    function renderPlayed() {
      var track = tlRows && tlRows.played && tlRows.played.track;
      if (!track) return;
      track.innerHTML = '';
      var dur = tlDur();
      if (!dur) return;
      // 闭合段（store）+ 当前播放段（curSeg，实时延伸）
      var segs = V.playHistory.get(id).slice();
      if (curSeg) segs.push({ s: curSeg.s, e: curSeg.e });
      renderSegs(tlRows.played, segs, dur);
    }
    function renderIdentified() {
      var track = tlRows && tlRows.scan && tlRows.scan.track;
      if (!track) return;
      track.innerHTML = '';
      var dur = tlDur();
      if (!dur) return;
      var covered = null;
      if (tlScanDone && (V.shots.get(id) || V.shots.isScanned(id))) {
        covered = [0, dur];                       // 快扫完成/已识别 → 整条
      } else if (scannedRanges && scannedRanges.length) {
        // v0.6.98 缓存驱动识别：显示已识别的缓存区间（缓存新增即扫）
        renderSegs(tlRows.scan, scannedRanges, dur);
        return;
      } else if (tlScanPct != null && !tlScanDone) {
        covered = [0, (tlScanPct / 100) * dur];   // 快扫进行中 → 扫到哪画到哪
      } else {
        var t = tlVideo ? tlVideo.currentTime : 0;
        covered = [0, Math.min(t, dur)];          // 仅边播分析 → 覆盖到播放位置
      }
      if (covered[1] > covered[0] + 0.1) renderSegs(tlRows.scan, [covered], dur);
    }
    function closeSeg() {
      if (curSeg) {
        V.playHistory.addSegment(id, curSeg.s, curSeg.e);
        curSeg = null;
        renderPlayed();
      }
    }
    function buildTimeline() {
      tlScanPct = null; tlScanDone = false;
      tlCacheHist = [];
      /* ★ v0.6.178 修（用户报「视频聚合后播放时换源会有问题，会不显示东西」）：
         上一次渲染的清理（curCleanup，~844 行 `tlRows = null`）把行表清成了 null，
         而 buildTimeline 重建时没有重新初始化它 → 成员换源（第二次 loadMember →
         renderMain → buildTimeline → tlRow('cache')）时 `tlRows['cache'] = …` 抛
         TypeError: Cannot set properties of null (setting 'cache') → 被 loadMember
         的 catch 吞成「详情加载失败：…」空态，换源后整页只剩一行错误文字。
         DOM 行也重建，所以旧的 track 引用必须丢弃——这里重置为空的空表。
         （同类坑的 undefined 版见 ~427 行 v0.6.130 的注释：本地视频同步 renderMain
         时 tlRows 还没初始化。） */
      tlRows = {};
      var tlLastPlayedRender = -1;   // 已播段实时刷新节流（timeupdate 回调闭包）
      var tlLastCacheRender = -1;    // 缓存段实时刷新节流（同）
      // v0.6.87：三行纯色条 + 底部图例（色块+名称，常驻）——不再用行内悬停 label
      tlEl = V.utils.el('div', { className: 'vshell-detail-timeline' }, [
        tlRow('cache'),
        tlRow('scan'),
        tlRow('played'),
        V.utils.el('div', { className: 'vshell-tl-legend' }, [
          legendItem('已缓存', 'cache'),
          legendItem('已分镜识别', 'scan'),
          legendItem('已播', 'played'),
        ]),
      ]);
      tlVideo = player && player.video;
      // v0.6.96 悬停进度条 → 三条时间轴对应位置竖线（不需要 video 就绪）
      if (player && player.onBarHover) {
        player.onBarHover(function (pct) {
          if (pct === null) { hideTimelineHover(); }
          else {
            showTimelineHover(pct);
            renderCache();   // v0.6.97 悬停加载的预览数据尽快计入缓存条（有节流）
          }
        });
      }
      if (!tlVideo) return;
      // 播放历史会话段：play/timeupdate 延伸，pause/seeked/ended 闭合落盘。
      // seek 跳转：timeupdate 会在 seeked 前用新 currentTime 触发——若直接
      // curSeg.e = t 会把旧段错误延伸到跳转目标（用户实测「已播显示成从头
      // 开始的条」）。修复：timeupdate 检测大跳跃（>2s）→ 先闭合旧段再开新段。
      tlOn('play', function () {
        if (!curSeg) curSeg = { s: tlVideo.currentTime, e: tlVideo.currentTime };
        renderPlayed();
      });
      tlOn('timeupdate', function () {
        var t = tlVideo.currentTime;
        if (curSeg) {
          if (Math.abs(t - curSeg.e) > 2) {
            // 大跳跃（seek/跳转）：闭合旧段（用跳转前的 e），开新段
            V.playHistory.addSegment(id, curSeg.s, curSeg.e);
            curSeg = { s: t, e: t };
            renderPlayed();
          } else {
            curSeg.e = t;
          }
        } else if (!tlVideo.paused) {
          curSeg = { s: t, e: t };
        }
        renderIdentified();                       // attach 覆盖跟随播放位置
        // 实时刷新「已播」段（节流：段长增长 >0.5s 才重建，避免 4 次/s 重建）
        if (curSeg && Math.abs(curSeg.e - tlLastPlayedRender) > 0.5) {
          tlLastPlayedRender = curSeg.e;
          renderPlayed();
        }
        // v0.6.87 缓存条实时刷新：progress 事件在部分源（HLS/dash）不触发，
        // 补 timeupdate 通道（节流同已播段）
        if (Math.abs(t - tlLastCacheRender) > 0.5) {
          tlLastCacheRender = t;
          renderCache();
        }
      });
      tlOn('pause', closeSeg);
      tlOn('seeked', closeSeg);
      tlOn('ended', closeSeg);
      tlOn('progress', renderCache);              // buffered 推进时刷新
      renderCache();
      renderPlayed();
      renderIdentified();
    }

    // ---- 分镜识别（shots.js）：进度条节点 + 边播分析 + 快扫 ----
    // 渲染统一读合并缓存（单一事实源）——attach/scan 任何一方产点都
    // 立即持久化到缓存，节点单调增长，杜绝「两套节点来回切」。
    // 不重复识别：已识别（缓存非空或 scanned 标记）不再快扫；
    // 未识别：快扫全量 → 完成后才挂边播分析（串行，不并行重复识别）
    function setupShots(pi) {
      var bar = player.root.querySelector('.vshell-player-bar');
      function render() {
        V.shots.renderNodes(bar, V.shots.get(id), pi.duration);
      }
      // 间隔 t 变化（控制栏滑块）→ 重新约束渲染节点（含回溯复活）
      if (offGapChange) { try { offGapChange(); } catch (e) {} offGapChange = null; }
      offGapChange = V.shots.onGapChange(render);
      var scanned = V.shots.get(id) || V.shots.isScanned(id);
      if (scanned) {
        render();
        // 已识别 → 边播分析补充（不再触发快扫）
        shotsDetach = V.shots.attach(player, { id: id, onUpdate: render });
      } else {
        // 未识别 → **并行**：立即挂边播分析（播放即产点，用户马上看到节点）
        // + 后台快扫补全片（真实长视频快扫要几分钟，不能干等）
        shotsDetach = V.shots.attach(player, { id: id, onUpdate: render });
        scanWin = V.utils.el('div', { className: 'vshell-scan-window' });
        player.root.appendChild(scanWin);
        // v0.4.5：已识别进度不再显示在进度条内（用户回退）——快扫静默进行
        shotsStopScan = V.shots.scan(pi, {
          id: id, duration: pi.duration,
          container: scanWin,
          onUpdate: render,
          // v0.6.84 时间轴：快扫进度 → 「已分镜识别」行动态增长
          onProgress: function (pct) { tlScanPct = pct; renderIdentified(); },
          onDone: function () {
            tlScanDone = true;
            stopCacheScan();    // v0.6.98 快扫完成=全片已识别，缓存驱动识别冗余
            renderIdentified();
            hideScanProgress();
            render();
            // 全覆盖无上限（用户需求）：完成即全片节点
            V.toast.ok('分镜识别完成（' + ((V.shots.get(id) || []).length) + ' 个节点）');
          },
        });
      }
    }
    // 重新识别：清缓存/标记 → 停旧任务 → 重跑 setupShots
    function rescanShots() {
      if (!playInfo) { V.toast.error('播放源尚未就绪，请稍候'); return; }
      if (shotsStopScan) { try { shotsStopScan(); } catch (e) {} shotsStopScan = null; }
      if (shotsDetach) { try { shotsDetach(); } catch (e) {} shotsDetach = null; }
      hideScanProgress();
      stopCacheScan();   // v0.6.98 重新识别：缓存驱动扫描一并重置
      V.shots.clear(id);
      setupShots(playInfo);
      V.toast.info('已清除分镜缓存，重新识别中…');
    }
    function hideScanProgress() {
      if (scanWin) { scanWin.remove(); scanWin = null; }
    }

    // ---- 下载：先嗅探当前视频的媒体地址 → medl 直链下载（m3u8 转 MP4 /
    //      直链并发分块）→ 进度显示在下载面板（v0.5.6 用户需求：
    //      「点击下载按钮后，先以嗅探的方式获取到当前视频的下载地址，
    //      然后自动调用此方式下载，并在下载面板中显示进度」）----
    function sniffCurrentUrl() {
      // 1) 播放器 video 元素直链（video src 非 blob = 可直接下载）
      try {
        if (player && player.root) {
          var v = player.root.querySelector('video');
          var s = v ? (v.currentSrc || v.src || '') : '';
          if (s && !/^blob:/.test(s)) return s;
        }
      } catch (e) { /* noop */ }
      // 2) 嗅探缓存兜底：MSE/blob 流时 video.src 不可用，但
      //    PerformanceObserver 捕获的最近一个可下载媒体请求（m4s/ts/
      //    mp4 分片）通常就是当前视频的源
      if (V.sniffer && V.sniffer.list) {
        var items = V.sniffer.list();
        // v0.6.159：先找**播放列表**（m3u8）——分片只是几秒钟的一段，
        // 拿它当下载目标会得到一个碎片（用户反馈「下载有问题」的形态之一）；
        // 没有播放列表时才退回「最近一个可下载媒体请求」。
        for (var j = items.length - 1; j >= 0; j--) {
          var pl = items[j];
          if (pl && pl.ok && pl.url && !/^blob:/.test(pl.url) && /\.m3u8(\?|#|$)/i.test(pl.url)) return pl.url;
        }
        for (var i = items.length - 1; i >= 0; i--) {
          var it = items[i];
          if (it && it.ok && it.url && !/^blob:/.test(it.url)) return it.url;
        }
      }
      return null;
    }
    /** v0.6.159 下载目标解析（用户反馈「kkav/17c 的下载功能有问题」的主因）：
     *  修复前只用 sniffCurrentUrl()——**HLS 源（17c 的 m3u8、acfun 的 hls）在
     *  hls.js + MSE 下 video.src 是 blob:** → 回退到嗅探表，而嗅探表里只有分片
     *  （如 .../0000.ts；播放列表 m3u8 不在 sniffer 的 MEDIA_RE 里，从未被记录）
     *  → 下载按钮实际只抓到一个几秒的碎片，kind 还被判成 media（走直链分支）。
     *  改为**优先用适配器给出的播放源**（类型 type 与地址 url 都是权威的），
     *  嗅探只作兜底（dash 音视频分轨、以及取不到 playInfo 的场合）。 */
    function downloadTarget() {
      // v0.6.165：目标解析收敛到 V.downloader.targetFromPlayInfo——抖音刷右侧
      // 新增的「下载」动作共用同一份规则；嗅探结果只作兜底传入。
      return V.downloader.targetFromPlayInfo(playInfo, sniffCurrentUrl());
    }
    function startDownload() {
      var name = V.utils.sanitizeFilename(currentTitle) || 'video';
      var t = downloadTarget();
      // v0.6.159 诊断钩子：记录本次下载最终选定的目标（类型 + URL），
      // 便于探针核对「下载按钮到底下了什么」（同 __VS_17C_DIAG__ 风格）
      try {
        window.__VS_DL_TARGET__ = (window.__VS_DL_TARGET__ || []).slice(-19);
        window.__VS_DL_TARGET__.push({
          t: Date.now(), type: playInfo && playInfo.type, url: t ? String(t.url).slice(0, 160) : null,
          kind: t ? t.kind : null, ok: !!t,
        });
      } catch (e) { /* noop */ }
      if (!t) {
        V.toast.error('未嗅探到可下载的媒体地址（当前视频可能是加密/MSE 流）');
        return;
      }
      // v0.6.192：带上来源与视频 id——直链任务现在会落盘，「重试」时用它们向适配器
      // 重新取**新鲜**播放地址（站点直链带 1 小时签名，旧地址重放必 403）
      V.downloader.addMedl(t.url, {
        title: name, pic: currentPic || '', kind: t.kind,
        srcId: (detailSrc && detailSrc !== 'grp') ? detailSrc : '', vid: id,
      });
    }

    return {
      destroy: function () {
        done = true;
        // v0.6.183：离开详情页前把当前播放秒数交接出去（切到抖音刷时接上）——
        // 必须在 curCleanup（会销毁播放器）之前取
        if (V.playPos && player && player.video) {
          try { V.playPos.set(detailSrc, id, player.video.currentTime); } catch (e) { /* noop */ }
        }
        // v0.6.1：统一走 curCleanup（含成员切换残留的 player/监听/分镜任务）
        if (curCleanup) { try { curCleanup(); } catch (e) { /* noop */ } curCleanup = null; }
        page.remove();
      },
    };
  }

  /** 日期格式化：pubdate（秒）→ YYYY-MM-DD（本地时区） */
  function fmtDate(pubdate) {
    var d = new Date(pubdate * 1000);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  V.pages = V.pages || {};
  V.pages.video = { mount: mount };
})();
