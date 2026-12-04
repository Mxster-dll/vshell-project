/* ============================================================
 * video-card — 视频卡片（视频墙视图）
 * 结构/样式/行为完全照搬 vscode-modern-ui skill 范例
 * examples/video-card.html（video-card 交互模式）：
 *   媒体区 16:9 = 链接（点击整图跳详情，a.vsc-video-media）：
 *     video 悬停预览 + shade 反向压暗 + 时长徽章 +
 *     悬停浮层「收藏♥左上 / 待看+右上」+ 静音钮右下 +
 *     数据源名+播放/弹幕 icon+数字左下（v0.6.189：播放量退役后该位置
 *     改显示**所属数据源**；学 bilibili 悬停隐藏）+ 播放进度条
 *   文字区（标题两行截断 + meta 两端：UP名(icon+名字)左 / 日期右，
 *     meta 相对卡片底部固定，不随标题高度漂移）
 * 行为：
 *   1) 悬停预览：mouseenter → V.preview.enter（帧采样预览——不连续
 *      播放解码全部帧，定时 seek 只取部分帧，目标倍速
 *      rate = min(15, max(0.1, duration/10))；paused 下 seek 不触发
 *      原生 timeupdate，preview 手动派发驱动底部进度条；
 *      prefers-reduced-motion 时不自动预览），
 *      mouseleave → V.preview.leave（停止采样、复位首帧）
 *   2) 点击图片 / 标题 / Enter：跳详情（#/video/<id>）；
 *      右下静音钮：切换静音（stopPropagation 不导航）
 *   3) 收藏/待看纯图标按钮：激活态切换（图标 + aria-pressed +
 *      aria-label/title），并持久化到 V.saved
 *   4) 时长徽章：优先 metadata 真实时长，失败回退 data-duration
 *   5) 播放中底部进度条（is-previewing 时显示，leave 复位 0）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /* ---- v0.6.245：同一视频的多张卡（墙卡 ↔ 代表作滚动排卡）状态同步 ----
   * 收藏/待看状态按 (源,id) 存在 V.saved（组卡按 'grp' 桶 + 组 id），**状态本身
   * 是全局的**，但圆点/悬停按钮是**每张卡各自的 DOM**，原先只有被点的那张卡
   * 调 syncMarks() → 另一张（代表作滚动排、镜像卡）停在旧圆点，直到重建才刷新
   * （用户报告：「点原卡片的收藏、待看，代表作卡片圆点不动；反过来也一样」）。
   * 现在由 V.saved 的 'change' 事件统一驱动：按 data-id（组卡 = 组 id、普通卡
   * = 真实 id，正是 V.saved 的查询键）找回全部同视频卡，各自重算。 */
  var markSubbed = false;
  function ensureMarkSync() {
    if (markSubbed || !V.saved || typeof V.saved.on !== 'function') return;
    markSubbed = true;
    V.saved.on(function (data, info) {
      // 只有收藏/待看需要同步（face/absorb/source 由各自页面处理）
      if (!info || !info.id) return;
      if (info.kind !== 'watch' && info.kind !== 'fav') return;
      var nodes = document.querySelectorAll('.vsc-video-card');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].getAttribute('data-id') !== info.id) continue;
        if (typeof nodes[i].__syncMarks === 'function') {
          try { nodes[i].__syncMarks(); } catch (e) { /* noop */ }
        }
      }
    });
  }

  /** 卡片：item = { id, title, pic, duration, owner, stat }
   *  opts.layout：'cover' → 封面布局（图片占满卡片、标题浮封面顶部、
   *    UP 不显示、日期放时长左侧）；默认 standard（封面 + 文字区） */
  function create(item, opts) {
    opts = opts || {};
    // v0.5.6 需求：角色主页视频墙不显示左上角角色头像角标（noTagIcon）
    var noTagIcon = !!opts.noTagIcon;
    // v0.6.32 角色主页：不显示**当前角色**头像，但多角色视频仍显示
    // 其他角色头像（excludeRole = 当前角色名；与 noTagIcon 互斥）
    var excludeRole = opts.excludeRole ? String(opts.excludeRole) : null;
    // v0.5.6 第二十二轮需求 2：本地视频卡封面兜底——saved 快照（待看/收藏
    // 页）/旧角色快照在导入时 cover 可能为空，卡片渲染时从 localVideos
    // 内存补（find 同时会触发懒截帧自愈，封面稍后生成）
    if ((item.local || /^local:/.test(item.id || '')) && !item.cover
      && V.localVideos && V.localVideos.find) {
      var lv = V.localVideos.find(item.id);
      if (lv && lv.cover) item.cover = lv.cover;
    }
    // v0.6.1 视频聚合：成员卡折叠成组卡——显示主成员封面+标题，
    // id 换组 id、href 进组详情（#/video/grp:<id>），右上角加组角标。
    // 两种来源：①成员卡（item.id 真实 id，按（源,id）反查组）
    // ②组项快照（待看/收藏/黑名单存组 id，item.id 即 grp:xxx）
    var grp = null;
    var origItem = item;   // 组卡时保留原始成员引用（懒扫描/状态用）
    if (V.aggregations) {
      if (V.aggregations.isGroupId(item.id)) {
        grp = V.aggregations.getGroup(item.id);
      } else if (item.sourceId) {
        // v0.6.224：原先排除 sourceId==='local'（未分组本地源）——于是「下载到
        // 未分组」的本地副本虽然是组成员，却渲染成普通本地卡，同组的在线成员
        // 又各自出一张 → 同一视频两张卡。现与 local-private 一致：组成员一律
        // 出组卡（组角标 + 聚合 N 个视频 + 进组详情）。
        grp = V.aggregations.groupOf(item.sourceId, item.id);
      }
    }
    if (grp) {
      var _gid = grp.id;
      // v0.6.58：组卡**保留触发成员信息**（标题/封面/源/时长/统计用成员自身，
      // id 换组 id、href 进组详情、右上角组角标）——否则角色页/主页折叠后
      // 卡片变成「组主成员」的内容（可能是未启用源/不含关键词标题），
      // 用户看到「什么视频都有、还有未启用数据源的视频」。
      item = {
        id: _gid,
        // v0.6.258：用户在详情页「设置」里显式改过标题/封面（customTitle/customCover）
        // 时，组卡用**组自己的**值；否则沿用 v0.6.58 的「显示触发成员」行为。
        title: (grp.customTitle && grp.title) ? grp.title : (item.title || grp.title),
        pic: (grp.customCover && grp.cover) ? grp.cover : (item.pic || grp.cover),
        cover: (grp.customCover && grp.cover) ? grp.cover : (item.cover || grp.cover),
        duration: item.duration,
        owner: item.owner,
        stat: item.stat,
        // 自定封面来自被选中的那个成员 → 图源也随之切换（解密/拼 baseUrl 都对）
        sourceId: (grp.customCover && grp.coverSrc) ? grp.coverSrc : (item.sourceId || grp.coverSrc),
        _grp: true,
        _gid: _gid,
      };
    }
    var cover = opts.layout === 'cover';
    var saved = V.saved || {};
    // v0.5.7 多源：收藏/待看状态按（源,id）查（item.sourceId 标注归属）
    var isWatch = saved.isWatch(item.id, item.sourceId);
    var isFav = saved.isFav(item.id, item.sourceId);
    // v0.2.0 观看历史：看过（连续播放满 5s）的卡片背景 #181818，未看过 #1f1f1f
    // v0.6.117 修复 B4：按条目归属源查观看记录（旧实现查「当前源」桶）
    var watched = !!(V.watched && V.watched.isWatched(item.id, item.sourceId));

    var card = V.utils.el('article', {
      className: 'vsc-video-card' + (watched ? ' is-watched' : ''),
      'data-id': item.id,
      'data-src': item.sourceId || '',   // v0.5.7 多源：归属源（差量删除按（源,id）匹配）
    });

    // v0.5.7：源未启用（角色页/收藏页全源快照可见但源未激活，**含内置源**）→
    // 卡片置灰+角标（与详情页「数据源未启用」提示一致）
    var srcDisabled = item.sourceId && item.sourceId !== 'local'
      && V.multisource && V.multisource.activeSources().indexOf(item.sourceId) < 0;
    if (srcDisabled) card.classList.add('src-disabled');

    // ===== 媒体区（链接：点击整图跳详情；demo 结构 + 进度条）=====
    // v0.6.1 聚合：组卡 href = #/video/grp:<组id>（进组详情切源页）
    var cardHref = item._grp
      ? '#/video/grp:' + encodeURIComponent(item.id.slice(4))
      : '#/video/' + (item.sourceId && item.sourceId !== 'local'
          ? item.sourceId + ':' : '') + encodeURIComponent(item.id);
    var media = V.utils.el('a', {
      className: 'vsc-video-media',
      href: cardHref,
      'aria-label': item.title,
    });
    var video = V.utils.el('video', {
      className: 'vsc-video',
      // v0.6.236：poster 走 absPic——缓存分片里的根相对路径必须补主机，
      // 否则无解密器的源（kkav 等）直接把 /data/cover/… 当页面相对路径 → 404 黑卡
      poster: absPic(picSrcHint(item, grp), item.pic || item.cover || ''),
      muted: '',
      playsinline: '',
      preload: 'metadata',
      tabindex: '0',
      'aria-label': item.title,
      // 禁用浏览器视频浮层（Edge 快速操作 / PiP 按钮）：无原生 UI
      disablepictureinpicture: '',
      controlslist: 'nodownload noremoteplayback noplaybackrate',
    });
    // 保险：setAttribute('muted','') 后 property 在部分环境（headless 实测）为 false——
    // 显式赋值保证初始静音预览（用户取消静音后由 toggleMute 驱动）
    video.muted = true;
    // 通用封面兜底（v0.6.5 提升到解密分支外）：解密失败（auth_key 过期/域名
    // 失效 403）→ 详情接口刷新 pic（新 auth_key）；仍失败 → 渐变占位不黑。
    // v0.6.217（用户报「主页 17c/91n 都是黑色封面」）：详情刷新**必须有超时**。
    // 91n/17c 的 API 阶梯是 ATTEMPT_TIMEOUTS=[5000,6000,8000,10000,12000] + 入口
    // 切换，一次 getVideoDetail 可挂 40s+；而卡片此刻已 removeAttribute('poster')
    // ⇒ 整段时间「无 poster 且无占位层」= 空媒体区（暗色主题下就是黑封面）。
    // 实测 v0.6.216 主页 72 卡里 26 张如此（17c 10 / 91n 16）。
    var DETAIL_TIMEOUT = 8000;
    function refreshCover() {
      var ad;
      try { ad = V.siteAdapters.adapterFor(item.sourceId); } catch (e) { ad = null; }
      if (!ad || typeof ad.getVideoDetail !== 'function') { showCoverPlaceholder(); return; }
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        showCoverPlaceholder();   // 超时按硬失败处理（占位 + 首帧兜底 + 退避重试）
      }, DETAIL_TIMEOUT);
      function done(d) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (d && d.pic && d.pic !== _raw) {
          video.poster = d.pic;   // 17c 详情 pic 为解密后 blob
          // v0.6.194：**回填 poster 就必须撤占位层**——占位层是不透明渐变
          // （inset:0 / opacity:1 / z-index:1），只设 poster 不移除它 = 用户
          // 看到「明明拿到封面却还是占位」（本地导入热更新同款缺陷）
          clearCoverPlaceholder();
          if (d.pic.indexOf('blob:') === 0) return;
        }
        showCoverPlaceholder();
      }
      ad.getVideoDetail(item.id).then(done, function () { done(null); });
    }
    function showCoverPlaceholder() {
      showSoftPlaceholder();
      requestFallbackCover();   // v0.6.216：先从视频流抓首帧兜底（有缓存则立即回填）
      scheduleCoverRetry();   // v0.6.113：占位不再等于永久黑（见下）
    }
    // ---- v0.6.217 过渡态占位（软）----
    // 解密/详情还在飞时先亮出占位层：**只插层**，不排重试、不抓首帧
    //（避免给「马上就会成功」的封面白拉一路视频流）。封面到达时
    // clearCoverPlaceholder() 自动撤掉（applyCover 内已接）。
    var SOFT_PLACEHOLDER_DELAY = 1200;
    var softTimer = null;
    function armSoftPlaceholder() {
      if (softTimer) clearTimeout(softTimer);
      softTimer = setTimeout(function () {
        softTimer = null;
        showSoftPlaceholder();
      }, SOFT_PLACEHOLDER_DELAY);
    }
    function disarmSoftPlaceholder() {
      if (softTimer) { clearTimeout(softTimer); softTimer = null; }
    }
    function showSoftPlaceholder() {
      if (!card.classList.contains('is-local-nocover')) {
        card.classList.add('is-local-nocover');
        if (!placeholder) {
          placeholder = V.utils.el('span', { className: 'vsc-video-placeholder' },
            V.utils.el('span', { className: 'codicon codicon-file-media' }));
          media.appendChild(placeholder);
        }
      }
    }
    // v0.6.216 用户裁定：封面在站点/CDN 侧取不到的卡，用**视频首帧**兜底
    //（只对可见卡、每页限量、结果缓存；详见 core/coverfallback.js）。
    // 每次进占位都调一次：命中缓存会立刻回填，未命中才占配额。
    function requestFallbackCover() {
      try {
        if (!V.coverFallback || typeof V.coverFallback.request !== 'function') return;
        V.coverFallback.request(item, function (u) { if (u) applyCover(u); }, null, card);
      } catch (e) { /* noop */ }
    }
    // ---- v0.6.113 封面自动重试（用户需求：失败一次不再永久黑）----
    // 背景：封面可能因网络抖动 / auth_key 过期一次性失败，旧实现直接打占位
    // 且**永不回填**（用户看到「卡片一直黑」）。这里按 2.5s / 8s / 20s 有界
    // 退避重试：优先重跑封面解密（原生 fetch 拉 CDN，成本低），无解密器时
    // 才回落到详情接口刷新（refreshCover）；成功后热更新 poster 并撤占位。
    // 卡片已被移除/重渲染（!isConnected）时不再重试，避免无谓请求。
    var COVER_RETRY_DELAYS = [2500, 8000, 20000];
    var coverRetryIdx = 0;
    var coverRetryTimer = null;
    // v0.6.217：退避用尽 ≠ 永久放弃。应用侧 `registerPicDecryptor` 包装有
    // PIC_FAIL_TTL=60000 硬失败冷却（同 URL 60s 内直接短路返回 ''），而
    // COVER_RETRY_DELAYS 三轮合计仅 30.5s ⇒ 全部落在冷却窗口内、等于白试。
    // 故再加 COVER_RETRY_ROUNDS 轮「长间隔」重试（90s > 冷却），总时长约 4 分钟，
    // 站点/CDN 抖动恢复后卡片能自愈出封面。
    var COVER_RETRY_ROUNDS = 2;
    var COVER_RETRY_ROUND_GAP = 90000;
    var coverRetryRound = 0;
    function clearCoverPlaceholder() {
      if (!card.classList.contains('is-local-nocover')) return;
      card.classList.remove('is-local-nocover');
      if (placeholder && placeholder.parentNode) placeholder.remove();
      placeholder = null;
    }
    function applyCover(u) {
      if (!u) return false;
      disarmSoftPlaceholder();
      video.poster = u;
      clearCoverPlaceholder();
      return true;
    }
    function attemptCoverReload() {
      if (!card.isConnected) return;
      var dec = null;
      try {
        if (!item._grp && item.pic && item.sourceId && V.siteAdapters
            && V.siteAdapters.picDecryptorFor) {
          dec = V.siteAdapters.picDecryptorFor(item.sourceId);
        }
      } catch (e) { dec = null; }
      function onRetryFail() {
        // 退避用尽 → 回落详情接口刷新（失败会落到 showCoverPlaceholder 的
        // 渐变占位）。否则卡片会停在「空 poster + 无占位类」= 静默黑卡
        //（2026-09-25 实测：16 张里 13 张如此；原实现这条路终点必有占位）。
        if (coverRetryIdx < COVER_RETRY_DELAYS.length) { scheduleCoverRetry(); return; }
        refreshCover();
        scheduleLongRetry();   // v0.6.217：跨过 60s 冷却再试一轮（有界）
      }
      if (dec) {
        dec(item.pic).then(function (u) {
          if (!applyCover(u)) onRetryFail();
        }).catch(onRetryFail);
        return;
      }
      refreshCover();   // 失败会再次落到 showCoverPlaceholder → 续排下一次
    }
    function scheduleCoverRetry() {
      if (coverRetryTimer || coverRetryIdx >= COVER_RETRY_DELAYS.length) return;
      var wait = COVER_RETRY_DELAYS[coverRetryIdx++];
      coverRetryTimer = setTimeout(function () {
        coverRetryTimer = null;
        attemptCoverReload();
      }, wait);
    }
    /** v0.6.217：长间隔重试（≥60s 硬失败冷却），有界 COVER_RETRY_ROUNDS 轮 */
    function scheduleLongRetry() {
      if (coverRetryTimer || coverRetryRound >= COVER_RETRY_ROUNDS) return;
      coverRetryRound++;
      coverRetryIdx = 0;   // 新一轮重新走完整退避梯度
      coverRetryTimer = setTimeout(function () {
        coverRetryTimer = null;
        attemptCoverReload();
      }, COVER_RETRY_ROUND_GAP);
    }
    // v0.6.0 加密封面懒解密：源注册了解密器（pic 是加密 URL，blob 不可持久化）
    // → poster 先空，异步解密后回填。否则缓存加载的 blob URL 重启失效 → 封面黑。
    // v0.6.5 组卡（item._grp）不走此分支：组封面统一走 picUrlOf（见下）。
    if (!item._grp && item.pic && item.sourceId && V.siteAdapters && V.siteAdapters.picDecryptorFor) {
      var _dec = V.siteAdapters.picDecryptorFor(item.sourceId);
      if (_dec) {
        var _raw = item.pic;
        video.removeAttribute('poster');
        video.poster = '';
        armSoftPlaceholder();   // v0.6.217：解密期间先亮占位层（不再空白黑卡）
        _dec(_raw).then(function (u) {
          if (u) {
            disarmSoftPlaceholder();
            video.poster = u;
            clearCoverPlaceholder();   // 占位层不透明，回填就必须撤（v0.6.194 教训）
          } else { refreshCover(); }
        }).catch(refreshCover);
      }
    }
    // v0.6.5 组卡封面：grp.cover 可能是相对路径（kkav 需拼 baseUrl）或密文
    // URL（17c 需 XOR 解密）——统一走 aggregations.picUrlOf 解析（resolvePicUrl
    // 自动解密 + wallBaseUrl 拼域名）。
    // v0.6.10 解密失败（17c auth_key 过期 403）→ 用组**主成员**详情刷新封面
    //（17c 详情 pic 为解密后 blob，新 auth_key），仍失败 → 渐变占位不黑。
    if (item._grp && item.pic && V.aggregations && V.aggregations.picUrlOf) {
      var _raw = item.pic;
      video.removeAttribute('poster');
      video.poster = '';
      armSoftPlaceholder();   // v0.6.217：解析期间先亮占位层（同解密分支）
      V.aggregations.picUrlOf(picSrcHint(item, grp), { pic: _raw }).then(function (u) {
        if (u) {
          disarmSoftPlaceholder();
          video.poster = u;
          clearCoverPlaceholder();
        } else { refreshGroupCover(); }
      }).catch(refreshGroupCover);
      function refreshGroupCover() {
        var g = V.aggregations.getGroup(item.id);
        var ms = (g && g.members) || [];
        if (!ms.length) { showCoverPlaceholder(); return; }
        var ad;
        try { ad = V.siteAdapters.adapterFor(ms[0].src); } catch (e) { ad = null; }
        if (!ad || typeof ad.getVideoDetail !== 'function') { showCoverPlaceholder(); return; }
        var settled = false;
        var gTimer = setTimeout(function () {
          if (settled) return;
          settled = true;
          showCoverPlaceholder();   // v0.6.217：组卡详情刷新同样必须有超时
        }, DETAIL_TIMEOUT);
        ad.getVideoDetail(ms[0].id).then(function (d) {
          if (settled) return;
          settled = true;
          clearTimeout(gTimer);
          if (d && d.pic) {
            disarmSoftPlaceholder();
            video.poster = d.pic;
            clearCoverPlaceholder();
            return;
          }
          showCoverPlaceholder();
        }, function () {
          if (settled) return;
          settled = true;
          clearTimeout(gTimer);
          showCoverPlaceholder();
        });
      }
    }
    // v0.5.6 第二十三轮：**无封面占位**——本地视频无任何封面图（截帧未
    // 完成/失败）时卡片不显示纯黑：media 上盖渐变+文件 icon 占位层（悬停
    // 时淡出让位给视频预览；懒截帧成功热更新 poster 并移除占位）
    // 注意：cover 变量已被布局标志占用（opts.layout==='cover'），此处按
    // 封面 URL 判定
    // v0.5.7 扩展：**所有源** pic/cover 都缺的卡片也占位（缓存里残留的
    // 幽灵条目——封面 URL 缺失——不再显示空白/破图，统一渐变+icon）
    var noCover = !item.cover && !item.pic;
    if (noCover) card.classList.add('is-local-nocover');
    var placeholder = noCover
      ? V.utils.el('span', { className: 'vsc-video-placeholder' },
          V.utils.el('span', { className: 'codicon codicon-file-media' }))
      : null;
    var shade = V.utils.el('div', { className: 'vsc-video-shade' });

    // 悬停浮层：待看=右上（primary）、收藏=左上（secondary）
    // v0.5.6 第十三轮曾加 noActions（代表作排纯展示），第十四轮需求 3
    // 撤销——滚动排卡也要显示收藏/待看/代表作按钮（黑名单/静音一直在，
    // 只藏 actions 会让按钮"残缺"）
    var actions = V.utils.el('div', { className: 'vsc-video-actions' });
    var watchBtn = V.utils.el('button', {
      className: 'vsc-video-btn primary vsc-video-btn-watch' + (isWatch ? ' is-active' : ''),
      type: 'button',
      'aria-label': isWatch ? '已加入待看' : '加入待看',
      title: isWatch ? '已加入待看' : '加入待看',
      'aria-pressed': isWatch ? 'true' : 'false',
    }, [V.utils.el('span', { className: 'codicon ' + (isWatch ? 'codicon-check' : 'codicon-add') })]);
    var favBtn = V.utils.el('button', {
      className: 'vsc-video-btn secondary vsc-video-btn-star' + (isFav ? ' is-active' : ''),
      type: 'button',
      'aria-label': isFav ? '已收藏' : '收藏',
      title: isFav ? '已收藏' : '收藏',
      'aria-pressed': isFav ? 'true' : 'false',
    }, [V.utils.el('span', { className: 'codicon ' + (isFav ? 'codicon-heart-filled' : 'codicon-heart') })]);
    actions.appendChild(watchBtn);
    actions.appendChild(favBtn);

    // 时长徽章（常驻右下，纯文字；metadata 就绪后按真实时长校正）
    var badgeText = V.utils.el('span', {
      className: 'vsc-video-badge-text',
      'data-duration': V.utils.fmtTime(item.duration),
    }, V.utils.fmtTime(item.duration));
    var badge = V.utils.el('span', { className: 'vsc-video-badge' }, [badgeText]);

    // v0.6.170 用户拍板：**不再关心播放量**——卡片不再显示播放数（也不再按它排序），
    // 只保留弹幕数（有则显示）。播放量相关的请求/回写/存储一并退役。
    var _st = item.stat || {};
    var stats = _st.danmaku ? V.utils.el('span', { className: 'vsc-video-stats' }, [
      V.utils.el('span', { className: 'codicon codicon-comment' }),
      V.utils.el('span', { className: 'vsc-video-stats-num' }, V.utils.fmtCount(_st.danmaku)),
    ]) : null;

    // v0.6.189 用户需求：**卡片图片区左下角**（= 之前显示播放量的地方，v0.6.170
    // 播放量退役后空出来的位置）改显示**所属数据源**。源名在前（占原播放量位），
    // 弹幕数有则排在其右；两者同处 .vsc-video-media-left 一行（悬停一起隐藏
    // 让位左下角黑名单按钮，见 components.css:1023 同款约定）。
    // v0.6.218 用户需求：「聚合视频卡片左下角要显示的不是具体哪个数据源，而是
    // 有多少个数据源」→ 组卡（grp）改显示聚合信息，具体源名进 title 提示。
    // v0.6.220 用户澄清：「不是显示几个数据源，而是显示由多少个视频聚合起来」
    // → 显示**成员视频数**（`grp.members.length`，含本地成员），源清单只进 title。
    var srcName = '', srcTip = '';
    if (grp) {
      var gsrc = groupSourceNames(grp);
      var gcount = (grp.members || []).length;
      srcName = '聚合 ' + gcount + ' 个视频';
      srcTip = '已聚合 ' + gcount + ' 个视频（' + gsrc.names.join(' / ') + '）· 点击查看全部来源';
    } else if (item.sourceId) {
      srcName = sourceLabel(item.sourceId);
      srcTip = '数据源：' + srcName;
    }
    var srcEl = srcName ? V.utils.el('span', {
      className: 'vsc-video-src',
      title: srcTip,
    }, srcName) : null;
    var leftKids = [];
    if (srcEl) leftKids.push(srcEl);
    if (stats) leftKids.push(stats);
    var mediaLeft = leftKids.length
      ? V.utils.el('div', { className: 'vsc-video-media-left' }, leftKids)
      : null;

    // 静音钮（右下，悬停浮现）
    var mute = V.utils.el('button', {
      className: 'vsc-video-mute is-muted',
      type: 'button',
      'aria-label': '取消静音',
    }, [V.utils.el('span', { className: 'codicon codicon-mute' })]);

    // 黑名单按钮（左下角，悬停浮现；用户需求 v0.3.2：屏蔽单个视频）
    // 点击 → 加入黑名单 + 卡片立即从当前墙移除（全站过滤由各页 load 时
    // V.blacklist.filter 兜底；待看/收藏不受影响，面板可解除）
    // v0.3.85：黑名单页（opts.blacklistMode）按钮反转为「解除屏蔽」
    var blackBtn = V.utils.el('button', {
      className: 'vsc-video-blacklist',
      type: 'button',
      title: opts.blacklistMode ? '解除屏蔽' : '屏蔽该视频',
      'aria-label': opts.blacklistMode ? '解除屏蔽' : '屏蔽该视频',
    }, [V.utils.el('span', { className: 'codicon codicon-circle-slash' })]);

    // 播放进度条（预览播放时图片内底部；leave 复位）
    var progressFill = V.utils.el('div', { className: 'vsc-video-progress-fill' });
    var progress = V.utils.el('div', { className: 'vsc-video-progress' }, [progressFill]);

    // 状态点（v0.3.0 用户需求改义）：右上角常驻——蓝点=已加入待看、
    // 红点=已收藏（红与收藏按钮 active 一致 errorForeground）；悬停隐藏
    // v0.5.6 第十二轮需求 9：圆点**3x3 网格**布局（位置编号按矩阵
    //   5 2 1 / 6 4 3 / 9 8 7：1=右上角、2=1左边、3=2左边（第一行）
    //   →4=第二行右、5=第二行中、6=第二行左→…）
    // 需求 2：本地视频追加 .is-local 圆点；需求 8：代表作卡追加
    // .is-featured-mark 圆点
    // v0.5.6 第十九轮需求 2：顺序改为**本地 → 收藏 → 代表作 → 待看**
    // （用户改序）；代表作圆点**全局生效**——opts.featured 未显式指定时
    // 用 characters.featuredOf(item.id) 查（任何页面的卡，只要该视频是
    // 某角色的代表作就显示金点，不只在角色主页）
    // v0.5.6 第十八轮需求 2：MARK_POS 映射修正——按用户矩阵
    //   5 2 1 / 6 4 3 / 9 8 7
    // 位置 1=右上(row1col3)、2=中上(row1col2)、**3=中右(row2col3)**、
    // 4=中中、5=左上(row1col1)、6=左中、7=右下、8=下中、9=左下。
    // 此前 3:[1,1]、4:[2,3]、5:[2,2] 错位 → 三个点（收藏/本地/代表作）
    // 显示成右上+中上+左上（第一行一条线），用户指出与 demo 不一致
    var MARK_POS = { 1: [1, 3], 2: [1, 2], 3: [2, 3], 4: [2, 2], 5: [1, 1], 6: [2, 1], 7: [3, 3], 8: [3, 2], 9: [3, 1] };
    var marks = [];
    // v0.6.1 聚合：组角标（新颜色 is-group-mark，固定占矩阵位置 1=右上角，
    // 其余状态点顺延——placeMarks 按可见点 1..n 动态分配）
    // ★ v0.6.196 用户需求：**圆点语义分家**——「聚合」只指聚合了别的**在线**
    // 数据源，「下载」指这条视频本地有副本（绿色 .is-local 复用，含义即本地副本）：
    //   1 在线 + 1 本地 → 只显示下载点（不显示聚合点）；
    //   2 在线 + 1 本地 → 下载点 + 聚合点；
    //   2+ 在线 + 0 本地 → 只显示聚合点。
    // 组成员形状 = [{src,id,part?}]（与 aggregations.orderMembers 同源）。
    var grpOnline = 0;
    var grpLocal = null;
    ((grp && grp.members) || []).forEach(function (m) {
      if (!m) return;
      if (m.src === 'local' || /^local:/.test(m.id || '')) {
        if (!grpLocal) grpLocal = m;
        return;
      }
      grpOnline += 1;
    });
    if (grp && grpOnline >= 2) {
      // v0.6.219：tooltip 原文「已聚合 N 个在线数据源」里的 N 其实是**成员数**
      // （同源两个成员也被算成两个源）——与左下角新标签「N 个数据源」（按源去重）
      // 自相矛盾。改为「视频数 + 去重后的源清单」（groupSourceNames 复用同一口径）。
      var gs = groupSourceNames(grp);
      marks.push(V.utils.el('span', {
        className: 'vsc-video-saved-mark is-group-mark',
        title: '已聚合 ' + ((grp.members || []).length) + ' 个视频（'
          + gs.names.join(' / ') + '）· 点击查看全部来源',
      }));
    }
    // 顺序：下载/本地 → 收藏 → 代表作 → 待看（v0.5.6 第十九轮；组角标仍在最前）
    // v0.5.6 第二十轮需求 1：快照（charVideos/fm）可能丢 local 字段——
    // 用 id 前缀 'local:' 兜底识别本地视频（marquee 卡补圆点）
    var isLocalItem = !!(item.local || /^local:/.test(item.id || ''));
    var localMark = (isLocalItem || grpLocal)
      ? V.utils.el('span', {
        className: 'vsc-video-saved-mark is-local',
        title: isLocalItem ? '本地视频' : '已下载到本地',
      })
      : null;
    if (localMark) marks.push(localMark);
    var favMark = V.utils.el('span', {
      className: 'vsc-video-saved-mark is-fav' + (V.saved.isFav(item.id, item.sourceId) ? '' : ' is-hidden'),
      title: '已收藏',
    });
    marks.push(favMark);
    // v0.5.6 第十九轮需求 2：代表作点全局——opts.featured 显式指定优先
    // （角色主页传显式值），否则查 characters.featuredOf
    var isFeat = opts.featured !== undefined ? !!opts.featured
      : !!(V.characters && V.characters.featuredOf && V.characters.featuredOf(item.id));
    var featMark = isFeat
      ? V.utils.el('span', { className: 'vsc-video-saved-mark is-featured-mark', title: '代表作' })
      : null;
    if (featMark) marks.push(featMark);
    var watchMark = V.utils.el('span', {
      className: 'vsc-video-saved-mark is-watch' + (V.saved.isWatch(item.id, item.sourceId) ? '' : ' is-hidden'),
      title: '已加入待看',
    });
    marks.push(watchMark);
    var savedMarks = V.utils.el('div', { className: 'vsc-video-saved-marks' }, marks);
    // 位置按**可见点**动态分配（按本地→收藏→代表作→待看顺序依次填
    // 1..n）——is-hidden 的点不占位（v0.5.6 第十三/十四轮；第十七轮把
    // 分配抽成 placeMarks() 供 syncMarks 重排——收藏/待看切换后点不串位）
    function placeMarks() {
      var vi = 0;
      marks.forEach(function (m) {
        if (!m || m.classList.contains('is-hidden')) return;
        vi += 1;
        var p = MARK_POS[vi];
        if (!p) return;
        m.style.gridRow = String(p[0]);
        m.style.gridColumn = String(p[1]);
      });
    }
    placeMarks();
    function syncMarks() {
      watchMark.classList.toggle('is-hidden', !V.saved.isWatch(item.id, item.sourceId));
      favMark.classList.toggle('is-hidden', !V.saved.isFav(item.id, item.sourceId));
      placeMarks();   // 收藏/待看切换后重新分配位置
    }

    // 角色（v0.5.0，标签功能升级）：首次加载自动匹配赋予（v0.6.30 多角色）
    // charFor 结果：char（已赋予/自动匹配，chars 数组）/ none
    var charsMod = V.characters;
    var cres = charsMod && charsMod.charFor ? charsMod.charFor(item.id, item) : { kind: 'none' };
    var charList = cres.kind === 'char' ? (cres.chars || []) : [];
    var conflictChars = null;   // v0.6.30：冲突概念废弃（一个视频可属多个角色）

    // 标题高亮素材：全部已赋予角色的关键词
    var hlChars = charList;

    // 角色角标（v0.5.0）：左上角——已赋予 → 角色图/白底首字；
    // 冲突 → 冲突 icon（可点击打开处理弹窗，用户拍板：不自动弹窗）；
    // 无角色 → 不显示
    // v0.5.6 第七轮曾把已赋予角标改为可点击进角色主页（用户需求 1），
    // 用户反馈"不实用"回退：已赋予角标恢复纯展示 span，不可点击；
    // 进主页入口统一走左下角角色名（meta-owner button）
    // v0.5.6 OOM 修复：tagIcons **始终创建**（无角色 display:none）——
    // card.__updateChar 差量更新只需改 innerHTML/display，无需动态建删
    var tagIcons = V.utils.el('div', { className: 'vsc-video-tag-icons' });
    /** 视频快照（conflict 弹窗 meta 参数；角色主页「手动添加」列表数据源） */
    function metaSnap() {
      return {
        id: item.id,
        bvid: item.bvid || item.id,
        title: item.title || '',
        cover: item.cover || item.pic || '',
        url: item._grp
          ? '#/video/grp:' + encodeURIComponent(item.id.slice(4))
          : '#/video/' + (item.sourceId && item.sourceId !== 'local'
              ? item.sourceId + ':' : '') + item.id,
        pubdate: item.pubdate || '',
      };
    }
    /** 差量更新：重算 charFor → 重建角标（v0.6.30：多个角色 icon 并排，
     *  最多 3 个 + 超出「+N」计数；无角色 → 隐藏） */
    function renderTagIcons() {
      if (noTagIcon) { tagIcons.style.display = 'none'; return; }   // 角色主页：不显示角标
      var cres2 = charsMod && charsMod.charFor ? charsMod.charFor(item.id, item) : { kind: 'none' };
      var charList2 = cres2.kind === 'char' ? (cres2.chars || []) : [];
      // v0.6.32：角色主页排除当前角色头像（多角色时显示其他角色）
      if (excludeRole) {
        charList2 = charList2.filter(function (rc) { return rc.name !== excludeRole; });
      }
      tagIcons.innerHTML = '';
      var MAX_ICONS = 3;
      charList2.slice(0, MAX_ICONS).forEach(function (rc) {
        var box2 = V.utils.el('span', {
          className: 'vsc-video-tag-icon',
          title: '角色：' + rc.name,
        });
        if (rc.icon) {
          var img2 = V.utils.el('img', {
            src: rc.icon,
            alt: '',
            loading: 'lazy',
            onerror: function () {
              box2.innerHTML = '';
              box2.appendChild(V.utils.el('span', { className: 'codicon codicon-tag' }));
            },
          });
          box2.appendChild(img2);
        } else {
          // 无图角色（沿用 v0.3.3 惯例）：白底圆角方框 + 角色首字
          box2.classList.add('is-letter');
          box2.appendChild(V.utils.el('span', { className: 'vsc-video-tag-letter' },
            String(rc.name).charAt(0) || '?'));
        }
        tagIcons.appendChild(box2);
      });
      if (charList2.length > MAX_ICONS) {
        tagIcons.appendChild(V.utils.el('span', {
          className: 'vsc-video-tag-icon is-more',
          title: '角色：' + charList2.map(function (c) { return c.name; }).join('、'),
        }, '+' + (charList2.length - MAX_ICONS)));
      }
      tagIcons.style.display = charList2.length ? '' : 'none';
      // v0.5.6 用户需求：无角色角标（display:none）时标题浮层不避让——
      // has-char 类驱动 CSS 的 padding-left:54px（兄弟选择器只认元素存在，
      // 不认 display:none，必须显式类切换）
      tagIcons.classList.toggle('has-char', !!charList2.length);
    }
    renderTagIcons();

    // 标题（v0.3.0 起：标题内高亮匹配关键词；tag 对象数组 [{name, icon}]）
    // standard：文字区链接；cover：封面顶部浮层（media 是链接，h3 不挡点击）。
    // 注意：cover 的 h3 不能带 vsc-video-title 类——`.vshell .vsc-video-title`
    //   color: surface-foreground（0,2,0）会盖过 title-cover 的 #fff（0,1,0），
    //   实测标题变灰 #ccc（用户需求：增亮）
    var title = cover
      ? V.utils.el('h3', {
          className: 'vsc-video-title-cover',
          title: item.title,
        })
      : V.utils.el('a', {
          className: 'vsc-video-title',
          // v0.5.7 多源：卡片 href 带源前缀 #/video/<源>:<id>（跨源同 id
          // 是不同实体；本地视频 sourceId='local' 用原 id 含 local: 前缀）
          // v0.6.1 聚合：组卡 href = #/video/grp:<组id>
          href: item._grp
            ? '#/video/grp:' + encodeURIComponent(item.id.slice(4))
            : '#/video/' + (item.sourceId && item.sourceId !== 'local'
                ? item.sourceId + ':' : '') + encodeURIComponent(item.id),
          title: item.title,
        });
    /** 差量更新：重算角色 → 重建标题关键词高亮（不改标题文本/href） */
    function renderTitle() {
      var cres2 = charsMod && charsMod.charFor ? charsMod.charFor(item.id, item) : { kind: 'none' };
      var hlChars2 = cres2.kind === 'char' ? (cres2.chars || []) : [];
      var nodes = highlightTitle(item.title, hlChars2);
      title.replaceChildren.apply(title, [].concat(nodes));
    }
    renderTitle();

    media.appendChild(video);
    media.appendChild(shade);
    if (placeholder) media.appendChild(placeholder);
    media.appendChild(actions);
    // v0.6.189：左下角容器（数据源名 + 弹幕数）—— 替代原 stats 单元素
    // （stats 若存在必已挂进 mediaLeft；hotUpdateStats 的后代选择器不受影响）
    if (mediaLeft) media.appendChild(mediaLeft);
    if (cover) {
      // 封面布局：日期 + 时长徽章 → 右下角一排（日期在时长左侧，用户需求）
      var dateEl = V.utils.el('span', { className: 'vsc-video-cover-date' },
        item.pubdate ? fmtDate(item.pubdate) : '');
      var rightBox = V.utils.el('div', { className: 'vsc-video-cover-right' }, [dateEl, badge]);
      media.appendChild(rightBox);
    } else {
      media.appendChild(badge);
    }
    media.appendChild(mute);
    media.appendChild(blackBtn);
    media.appendChild(progress);
    // v0.5.7：源未启用角标（角色页全源快照卡——源未激活时置灰+提示）
    if (srcDisabled) {
      media.appendChild(V.utils.el('span', { className: 'vsc-video-src-disabled' },
        V.utils.el('span', { className: 'codicon codicon-unverified' })));
    }
    if (savedMarks) media.appendChild(savedMarks);
    if (tagIcons && (!noTagIcon || excludeRole)) media.appendChild(tagIcons);
    // 封面布局：标题浮层最后渲染（层叠最高，悬停浮层 z-3 仍可盖住角落按钮）
    if (cover) media.appendChild(title);

    // ===== 文字区（standard 布局：meta 两端——角色名/空 靠左、日期靠右）=====
    // v0.5.0 用户需求：底部不再显示 UP 名——视频包含角色 → 原 UP 位置
    // 以完全相同的方式显示角色名；无角色 → 什么都不显示（含 UP icon）
    // v0.5.6 第七轮：①角色名可点击 → 角色主页（统一入口，需求 1）
    //   ②opts.noRoleMeta：角色主页内不显示角色名（需求 5）
    // 注意：media 必须先 append（卡片 flex column 下 body 在 media 下方——
    // 顺序颠倒会让标题跑到图片上方，用户反馈 bug）
    card.appendChild(media);
    if (!cover) {
      var body = V.utils.el('div', { className: 'vsc-video-body' });
      var meta = V.utils.el('div', { className: 'vsc-video-meta' });
      /** 差量更新：重建 meta 行（v0.6.30：全部角色名按钮并排 / 无 → 日期 flex-end） */
      function renderMeta() {
        var cres2 = charsMod && charsMod.charFor ? charsMod.charFor(item.id, item) : { kind: 'none' };
        var charList2 = cres2.kind === 'char' ? (cres2.chars || []) : [];
        meta.innerHTML = '';
        if (!opts.noRoleMeta && charList2.length) {
          charList2.forEach(function (rc) {
            meta.appendChild(V.utils.el('button', {
              className: 'vsc-video-meta-owner',
              type: 'button',
              title: '角色：' + rc.name + '——点击进入角色主页',
              'aria-label': '角色：' + rc.name + '，点击进入角色主页',
              onclick: function (e) {
                e.preventDefault(); e.stopPropagation();
                if (V.router) V.router.nav('/role/' + encodeURIComponent(rc.name));
              },
            }, [
              // v0.5.4：角色名前显示 icon（用户需求：原 UP 名位置显示角色时加 icon）
              V.utils.el('span', { className: 'codicon codicon-account vsc-video-meta-owner-icon' }),
              V.utils.el('span', { className: 'vsc-video-meta-owner-name' }, rc.name),
            ]));
          });
        }
        meta.appendChild(V.utils.el('span', { className: 'vsc-video-meta-date' },
          item.pubdate ? fmtDate(item.pubdate) : ''));
        // v0.5.6 第八轮：左下角无角色名/icon 时 meta 行只有日期——
        // .vsc-video-meta 的 justify-content:space-between 会把唯一子元素推到
        // **左侧**（用户反馈"日期也被去除了"——实为位置漂移）；加 .no-owner
        // 类改 flex-end，日期回到右下角
        meta.classList.toggle('no-owner', !charList2.length);
      }
      renderMeta();
      body.appendChild(title);
      body.appendChild(meta);
      card.appendChild(body);
    }

    // ===== 行为（demo video-card 交互模式）=====
    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    /* 时长徽章：metadata 就绪后按真实时长格式化（失败保留 data-duration） */
    video.addEventListener('loadedmetadata', function () {
      badgeText.textContent = V.utils.fmtTime(video.duration);
    });
    /* 播完一遍（用户需求）：画面停最后一帧、结束预览
       （移除 is-previewing → 进度条消失、静音按钮下移；不回封面） */
    video.addEventListener('ended', function () {
      if (card.classList.contains('is-previewing')) V.preview.finish(card);
    });

    /* 播放进度条：预览播放时底部细条随 currentTime 推进 */
    video.addEventListener('timeupdate', function () {
      var dur = video.duration;
      if (isFinite(dur) && dur > 0) {
        progressFill.style.width = Math.min(100, (video.currentTime / dur) * 100) + '%';
      }
    });
    video.addEventListener('pause', function () {
      if (!card.classList.contains('is-previewing')) progressFill.style.width = '0%';
    });

    /* 悬停预览（比例倍速：rate = min(15, max(1, duration/10))）/ 离开复位。
       v0.3.71 用户需求：触发区域只有图片（media）——鼠标移到标题/meta 区
       不触发倍速预览（原挂在 card 上） */
    /* v0.6.246：组卡也能悬停预览——组卡自己没有播放地址，取组内**任一可用成员**
     * 作为预览源（用户需求「随便用一个都行」）。选择顺序：与卡片封面同源的在线
     * 成员 → 其它在线且已激活的成员（按 sourceHealth 排序，ok 优先、down 排除）
     * → 本地成员（objectURL 直链，preview 里已有 local: 特判）。结果缓存在
     * card.__pvItem：同一张卡反复悬停固定用同一条，不会每次换源。 */
    function previewItem() {
      if (!item._grp) return item;
      if (card.__pvItem) return card.__pvItem;
      var gid = item._gid || item.id;
      var grp = (V.aggregations && V.aggregations.getGroup) ? V.aggregations.getGroup(gid) : null;
      var members = (grp && grp.members) || [];
      var active = (V.multisource && V.multisource.activeSources) ? V.multisource.activeSources() : [];
      var coverSrc = item.sourceId || (grp && grp.coverSrc) || '';
      var online = [], locals = [];
      members.forEach(function (m) {
        if (!m || !m.id) return;
        if (/^local:/.test(m.id) || m.src === 'local' || m.src === 'local-private') { locals.push(m); return; }
        if (active.indexOf(m.src) < 0) return;   // 源未激活 → 取不到播放地址
        var a = V.siteAdapters && V.siteAdapters.adapterFor && V.siteAdapters.adapterFor(m.src);
        if (!a || typeof a.getPlayInfo !== 'function') return;
        online.push(m);
      });
      var rank = function (m) {
        var st = '';
        try { st = (V.sourceHealth && V.sourceHealth.state) ? V.sourceHealth.state(m.src).status : ''; } catch (e) { st = ''; }
        return st === 'down' ? 3 : (st === 'degraded' ? 2 : (st === 'unknown' ? 1 : 0));
      };
      var pick = null;
      if (online.length) {
        online.sort(function (a, b) {
          var ca = (a.src === coverSrc ? 0 : 1), cb = (b.src === coverSrc ? 0 : 1);
          if (ca !== cb) return ca - cb;         // 优先卡片展示的那条
          return rank(a) - rank(b);              // 其次按源健康状况
        });
        if (rank(online[0]) < 3) pick = online[0];   // 全是 down 源 → 先不用（免得白等）
      }
      if (!pick && locals.length) pick = locals[0];  // 在线源都不可用 → 退到本地副本
      if (!pick) return null;
      card.__pvItem = { id: pick.id, sourceId: pick.src, title: item.title };
      return card.__pvItem;
    }
    media.addEventListener('mouseenter', function () {
      if (reduce) return;                    // demo：reduced-motion 不自动播放
      var pv = previewItem();
      if (!pv) return;                       // 组内无可用成员（源未激活/全不可用）：不预览
      card.classList.add('is-previewing');
      V.preview.enter(card, pv);
    });
    media.addEventListener('mouseleave', function () {
      card.classList.remove('is-previewing');
      // 帧采样下 video 恒 paused，leave 的 pause() 不触发 pause 事件 →
      // 进度条无法靠 pause 监听复位，这里显式清零
      progressFill.style.width = '0%';
      V.preview.leave(card);
    });

    /* 静音切换（仅右下静音钮；stopPropagation 防止触发图片跳转） */
    function toggleMute() {
      video.muted = !video.muted;
      mute.classList.toggle('is-muted', video.muted);
      var icon = mute.querySelector('.codicon');
      icon.className = 'codicon ' + (video.muted ? 'codicon-mute' : 'codicon-unmute');
      mute.setAttribute('aria-label', video.muted ? '取消静音' : '静音');
    }
    mute.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); toggleMute(); });
    /* 防误导航双保险（用户反馈：点取消静音会进视频页）：
       media 内任何 button 的点击都绝不触发 a 的默认导航——
       若按钮自身 stopPropagation 失效（如被浮层截走事件），
       冒泡到 media 时在此兜底 preventDefault */
    media.addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('button')) e.preventDefault();
    });
    /* 黑名单（v0.3.2）：屏蔽单个视频 → 卡片局部移除 + toast；面板可解除
       v0.3.85：黑名单页反转为解除屏蔽 */
    blackBtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (opts.blacklistMode) {
        if (V.blacklist && V.blacklist.remove(item.id, item.sourceId)) {
          V.toast.ok('已解除屏蔽');
          if (card.parentNode) card.remove();
        }
        return;
      }
      var added = V.blacklist && V.blacklist.add(item);
      if (added) {
        V.toast.info('已屏蔽：' + (item.title || '该视频'));
        if (card.parentNode) card.remove();
      } else if (V.blacklist) {
        V.toast.info('该视频已在黑名单');
      }
    });
    /* video 键盘（Enter/空格）：跳详情（与整图点击一致；a 内 video 点击默认导航） */
    video.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); media.click(); }
    });

    /* 待看 / 收藏（纯图标按钮）：激活态切换 + 持久化
       demo 文案：加入待看↔已加入待看、收藏↔已收藏 */
    function setBtn(btn, icon, on, labelOn, labelOff, iconOn, iconOff) {
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('aria-label', on ? labelOn : labelOff);
      btn.setAttribute('title', on ? labelOn : labelOff);
      icon.className = 'codicon ' + (on ? iconOn : iconOff);
    }
    /* v0.6.245：本卡两个面的重算入口（圆点 + 悬停按钮态）。除按钮 handler 直接
     * 调用外，还挂到 card.__syncMarks，供 V.saved 'change' 订阅在**另一张卡**
     * 切换时刷新本卡（同一视频的墙卡 ↔ 代表作滚动排卡同步）。 */
    function syncCardMarks() {
      syncMarks();
      setBtn(watchBtn, watchBtn.querySelector('.codicon'),
        V.saved.isWatch(item.id, item.sourceId),
        '已加入待看', '加入待看', 'codicon-check', 'codicon-add');
      setBtn(favBtn, favBtn.querySelector('.codicon'),
        V.saved.isFav(item.id, item.sourceId),
        '已收藏', '收藏', 'codicon-heart-filled', 'codicon-heart');
    }
    card.__syncMarks = syncCardMarks;
    ensureMarkSync();   // 模块级订阅（幂等），跨卡同步靠它

    watchBtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      V.saved.toggleWatch(item);
      syncCardMarks();
    });
    favBtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      V.saved.toggleFav(item);
      syncCardMarks();
    });

    // v0.5.6 第十五轮需求 5：返回恢复后的静默窗（app.js reveal 置
    // __VS_SILENT__ 1.5s）——网络刷新（refreshFromNet）重建的新卡
    // 同样禁止入场动画（返回过程要"非常干净"，不能有卡片加载动画）
    if (window.__VS_SILENT__) card.classList.add('no-anim');

    // v0.5.6 OOM 修复：差量更新入口——characters.onChange 时各页面
    // 调用 card.__updateChar() 只重建角色相关 DOM（角标/标题高亮/meta 行），
    // **不重建卡片**（80 卡 poster/video 元素重建解码峰值 ~500MB 曾致渲染
    // 进程 OOM "此页存在问题"）。角色无关部分（图片/进度/交互）完全不动。
    card.__updateChar = function () {
      renderTagIcons();
      renderTitle();
      if (!cover) renderMeta();
    };

    // v0.6.1 聚合：后台增量扫描——卡片渲染时对**原始成员**入队算 phash
    // （组卡/组项快照/已扫过跳过；scanned 会话级去重，串行节流不抢首屏）
    if (V.aggregations && origItem && origItem.sourceId && origItem.sourceId !== 'local'
        && !V.aggregations.isGroupId(origItem.id)) {
      V.aggregations.scheduleScan(origItem);
    }

    // v0.6.2 聚合二期：交互代理——右键菜单 / 长按拖拽 / 多选。
    // __item = 渲染项（组卡含 _grp），__orig = 原始成员/组项快照，
    // agg-ui 的 memberOf 用 __item 反查组或成员引用。
    card.__item = item;
    card.__orig = origItem;
    // v0.6.23：点击快照退役——详情页加载中占位统一读每源 id 表
    // （V.videoTable，由 feed 拉取时写入），此处不再记录 __VS_LAST_CARD__。
    if (V.aggUi) {
      card.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        V.aggUi.openMenu(card, item, { x: e.clientX, y: e.clientY });
      });
      card.addEventListener('pointerdown', function (e) {
        V.aggUi.dragStart(card, e);
      });
      if (V.aggUi.isMultiActive()) V.aggUi.registerCard(card);
    }

    return card;
  }

  /** 日期格式化：pubdate（秒）→ YYYY-MM-DD（本地时区） */
  function fmtDate(pubdate) {
    var d = new Date(pubdate * 1000);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /**
   * v0.6.218 用户需求：组卡左下角显示**多少个数据源**而非某个具体源名。
   * 计数口径：在线源按 srcId **去重**（同一源的两个成员只算一个），
   * 本地系（`local` / `local-private` / id 前缀 `local:`，与上方圆点判定
   * 同一套条件）合并计 **1 个**。返回 {count, names}（names 供 title 提示）。
   */
  function groupSourceNames(grp) {
    var seen = {}, names = [], local = false;
    var ms = (grp && grp.members) || [];
    for (var i = 0; i < ms.length; i++) {
      var m = ms[i] || {};
      var sid = String(m.src || '');
      var isLocal = sid === 'local' || sid === 'local-private'
        || /^local:/.test(String(m.id == null ? '' : m.id));
      if (isLocal) { local = true; continue; }
      if (!sid || seen[sid]) continue;
      seen[sid] = 1;
      names.push(sourceLabel(sid));
    }
    if (local) names.push(sourceLabel('local') || '本地视频');
    return { count: names.length, names: names };
  }

  /**
   * v0.6.189 用户需求：卡片图片区左下角显示**所属数据源**的显示名。
   * 解析顺序（与 pages/category.js:28 / pages/detail.js:349 / pages/home.js:86
   * 完全一致，避免另造一套名字）：适配器 meta.name（插件源的自命名，
   * 如 91n/17c/kkav；内置源 local → '本地视频'，本地文件夹源 → 文件夹名）
   * → dataSources 注册表的 name → 原样 id（兜底，绝不返回空串）。
   */
  function sourceLabel(sourceId) {
    if (!sourceId) return '';
    var name = '';
    try {
      var ad = V.siteAdapters && V.siteAdapters.adapterFor
        ? V.siteAdapters.adapterFor(sourceId) : null;
      if (ad && ad.meta && ad.meta.name) name = String(ad.meta.name);
    } catch (e) { name = ''; }
    if (!name) {
      var reg = null;
      try { reg = V.store && V.store.get ? V.store.get('dataSources') : null; } catch (e2) { reg = null; }
      if (typeof reg === 'string') {
        try { reg = JSON.parse(reg); } catch (e3) { reg = null; }
      }
      if (reg && reg.length) {
        for (var i = 0; i < reg.length; i++) {
          if (reg[i] && reg[i].id === sourceId && reg[i].name) {
            name = String(reg[i].name);
            break;
          }
        }
      }
    }
    return name || String(sourceId);
  }

  /** v0.6.236：封面 URL 补全主机（根相对路径 → 绝对）。
   *  为什么：墙分片（vshell.wall.*）持久化时 source-feed 会把 pic 的域名剥成
   *  根相对路径（`/data/cover/2025/…`），分片自带 `baseUrl`。**注册了解密器的源**
   *  （17c/91n）由解密器自己补主机；而**没有解密器**的源（kkav）走不到
   *  aggregations.resolvePicUrl 的 baseUrl 分支——卡片直接把相对路径塞进
   *  `<video poster>` → 浏览器按页面地址解析成 `https://app.local/data/…` → 404
   *  → 黑封面（实测某次会话角色页 11 张 kkav 卡 poster 全是相对路径）。
   *  这里用 aggregations.wallBaseUrl(源) 兜底；已是绝对 URL / blob / data 原样返回。 */
  function absPic(sourceId, u) {
    var s = String(u || '');
    if (!s || /^(?:https?:|blob:|data:)/i.test(s)) return s;
    if (s.indexOf('//') === 0) return 'https:' + s;
    if (s.charAt(0) !== '/') return s;   // 其它形态（相对文件名等）交给浏览器
    try {
      var b = V.aggregations && V.aggregations.wallBaseUrl
        ? V.aggregations.wallBaseUrl(sourceId) : '';
      if (b) return String(b).replace(/\/+$/, '') + s;
    } catch (e) { /* noop */ }
    return s;
  }

  /** 本地系源（local / local-private / local:…）：没有墙分片 ⇒ wallBaseUrl 取不到主机 */
  function isLocalishSrc(s) {
    s = String(s || '');
    return s === 'local' || /^local[-_:]/.test(s);
  }

  /** v0.6.236：封面基址用的源。组卡的 sourceId 可能是本地源（历史页按成员源建项、
   *  组 coverSrc 也是 local），而封面路径实际来自在线成员（如 kkav 的 `/data/cover/…`）
   *  → 本地源拿不到 baseUrl、poster 停在相对路径 404。这里退到组内第一个在线成员源。 */
  function picSrcHint(item, grp) {
    var s = (item && item.sourceId) || '';
    if (grp && isLocalishSrc(s)) {
      var ms = grp.members || [];
      for (var i = 0; i < ms.length; i++) {
        if (ms[i] && ms[i].src && !isLocalishSrc(ms[i].src)) return ms[i].src;
      }
    }
    return s;
  }

  /**
   * v0.2.7 标题关键词高亮（v0.5.0 角色化：按角色**关键词**高亮）：
   * 命中的角色对象数组（{name, keywords}）→ 每个角色的全部关键词在
   * 标题中的全部出现（大小写不敏感）→ 区间合并重叠 →
   * 匹配段包 <span class="vsc-video-title-tag">，其余为文本节点。
   * 无匹配/无角色时原样返回字符串。
   */
  function highlightTitle(title, chars) {
    if (!title) return '';
    if (!chars || !chars.length) return title;
    var lower = String(title).toLowerCase();
    var ranges = [];
    chars.forEach(function (c) {
      var kws = (c && c.keywords && c.keywords.length) ? c.keywords : [c && c.name];
      kws.forEach(function (kw) {
        var t = String(kw).toLowerCase();
        if (!t) return;
        var i = lower.indexOf(t);
        while (i >= 0) {
          ranges.push([i, i + t.length]);
          i = lower.indexOf(t, i + t.length);
        }
      });
    });
    if (!ranges.length) return title;
    ranges.sort(function (a, b) { return a[0] - b[0]; });
    var merged = [ranges[0]];
    for (var j = 1; j < ranges.length; j++) {
      var last = merged[merged.length - 1];
      if (ranges[j][0] <= last[1]) last[1] = Math.max(last[1], ranges[j][1]);
      else merged.push(ranges[j]);
    }
    var nodes = [];
    var pos = 0;
    for (var k = 0; k < merged.length; k++) {
      var rg = merged[k];
      if (rg[0] > pos) nodes.push(String(title).slice(pos, rg[0]));
      nodes.push(V.utils.el('span', { className: 'vsc-video-title-tag' }, String(title).slice(rg[0], rg[1])));
      pos = rg[1];
    }
    if (pos < String(title).length) nodes.push(String(title).slice(pos));
    return nodes;
  }

  /**
   * v0.6.20 已渲染卡片 stat 热更新：后台预取（source-feed onData）刷新缓存后，
   * 原地更新 DOM 上已有卡片的播放/弹幕数——不重建 DOM、不动滚动位置。
   * list = feed.items()（最新合并 history，含 stat）。
   * 匹配：data-id 相同 + data-src 相同（防跨源同 id 碰撞，如 17c/kkav 纯数字 id）。
   * 组卡（data-id=grp:xxx）不在列表内自然跳过。cover 布局无 .vsc-video-stats 跳过。
   */
  function hotUpdateStats(list) {
    if (!list || !list.length) return;
    var map = {};
    list.forEach(function (it) {
      if (it && it.id) map[String(it.id)] = it;
    });
    var cards = document.querySelectorAll('.vsc-video-card');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var vid = card.getAttribute('data-id');
      if (!vid || !map[vid]) continue;
      var it = map[vid];
      if (it.sourceId && card.getAttribute('data-src') !== it.sourceId) continue;
      // v0.6.170：播放量退役——只热更新弹幕数
      if (!it.stat || !it.stat.danmaku) continue;
      var nums = card.querySelectorAll('.vsc-video-stats .vsc-video-stats-num');
      if (!nums || !nums.length) continue;
      nums[0].textContent = V.utils.fmtCount(it.stat.danmaku);
    }
  }

  // v0.6.193：sourceLabel 一并导出——观看历史页（pages/history.js）的源筛选
  // chips 与卡片左下角标签必须用**同一套**源名解析，否则同一源两处不同名。
  V.videoCard = { create: create, hotUpdateStats: hotUpdateStats, sourceLabel: sourceLabel };
})();
