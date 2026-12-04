/* ============================================================
 * localvideos — 本地视频数据源（v0.5.6 第十二轮，用户需求 2）
 *
 * 用户需求：「批量导入视频，将文件名作为视频名，然后也要参与搜索/
 * 角色主页的聚合搜索，也可以添加待看…总之与来源于网站的视频没有任何
 * 区别，是一个与网站数据源几乎平级的数据源，唯一的区别是，本地数据源
 * 显示在网站数据源前，然后还有一个小区别，就是视频卡片的右上角…给
 * 所有的本地视频也添加一个小圆点」
 *
 * 实现：
 *  - IndexedDB（vshell-local / files）持久化 File 本体 + 元数据
 *    （File 可结构化克隆；重启后由 init() 重建 objectURL）
 *  - 内存 items = 卡片元数据（id 'local:'+basename+ts、title=文件名
 *    去扩展名、cover=导入截帧 dataURL 320x180 JPEG、url=objectURL、
 *    pubdate、duration、local:true、stat.view、size、addedAt）
 *  - 注入点（页面层合并）：home 第一页前置、search 命中合并、
 *    role.js searchAll（kwHit 精确过滤）、searchtags bootstrap、
 *    detail 页 'local:' id 特判、feed loadPlayInfo 直链分支
 *  - 卡片：.is-local 圆点（video-card.js savedMarks，绿色）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var DB_NAME = 'vshell-local';
  var STORE = 'files';
  /* v0.6.132：本地视频升格为一等数据源——源 id 常量。与 #/video/local:... 路由
     前缀、既有 id 形态 'local:<标题>:<时间戳>' 同字面量（**不做 id 迁移**：既有
     收藏/待看/黑名单记录、IndexedDB 主键、旧链接都依赖该形态）。 */
  var LOCAL_ID = 'local';
  var items = [];        // 内存元数据（含会话级 objectURL）
  var db = null;
  var loaded = false;
  var readyChain = null;

  /** v0.6.128：集合变更通知（本地视频独立页 #/local 监听后重渲染；
   *  浮窗自己也会重渲染，两者互不依赖） */
  function notify() {
    try { window.dispatchEvent(new CustomEvent('vshell-local-change')); } catch (e) { /* noop */ }
  }

  function openDb() {
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise(function (resolve) {
      try {
        var req = window.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          var d = req.result;
          if (!d.objectStoreNames.contains(STORE)) {
            d.createObjectStore(STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = function () { db = req.result; resolve(db); };
        req.onerror = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }

  function fromRow(r) {
    if (!r) return null;
    var it = {
      id: r.id, title: r.title || '未命名视频',
      cover: r.cover || '', pic: r.cover || '',   // v0.6.132：pic 是适配器契约字段（双写）
      url: '',                                // url 会话级 objectURL
      pubdate: r.pubdate || 0, duration: r.duration || 0,
      local: true, sourceId: r.sourceId || LOCAL_ID, stat: { view: r.view || 0 },
      size: r.size || 0, addedAt: r.addedAt || 0,
      handle: r.handle || null,               // v0.6.135：磁盘引用（结构化克隆，跨会话）
      _file: r.file || null,                  // 旧版复制条目：IDB 里的 File 本体
      _fileRef: null,                         // 引用型：本次会话取到的 File（懒截帧用）
      _lastModified: r.lastModified || 0,
      // v0.6.196：下载来源的在线源/视频 id（播放页源切换器要把它挂在对应源下方）
      dlSrc: r.dlSrc || '', dlVid: r.dlVid || '',
      // v0.6.197：封面生成口径版本（2 = 16:9 居中裁切；0/缺省 = 旧口径拉伸图）
      _thumbV: r.thumbV || 0,
    };
    it.ref = !!it.handle;                     // true = 引用型（v0.6.135）／false = 旧版复制型
    // 旧版复制条目：内容就在 IDB 里 → 直接给 objectURL（保持旧数据可播）
    if (!it.ref && r.file && window.URL && URL.createObjectURL) {
      try { it.url = URL.createObjectURL(r.file); } catch (e) { it.url = ''; }
    }
    return it;
  }

  /* ================= v0.6.135 按引用管理（用户永久口径） =================
   * 用户裁定原话：「我永远都不希望本地视频是用复制的方式管理的，我希望是
   * 只保存一个路径」。落地口径：
   *   - 导入 = showOpenFilePicker()（或拖拽的 getAsFileSystemHandle()）→ 只把
   *     FileSystemFileHandle 存进 IndexedDB，**不再把文件内容写进 IDB**
   *     （旧版复制整份内容，大文件还会撞 quota，进而出现 file:null 的死条目）；
   *   - 播放/截帧 = 用时才 handle.getFile() → objectURL（会话级，不落库）；
   *   - 文件被删/改名 = getFile() 抛 NotFoundError → missing，于是 v0.6.133 的
   *     「目标文件还在不在」扫描**从此才真正成立**（旧版复制型把文件删了也照播）；
   *   - 权限 = 句柄跨会话会退回 prompt：在用户手势/激活期内自动重请
   *     （requestPermission），拿不到就标 needsPermission，由 UI 给「授权」按钮；
   *   - 旧版复制条目（IDB 里有 file）保持可播，标 ref=false，由 UI 提示清理。
   */
  function fsPickSupported() { return typeof window.showOpenFilePicker === 'function'; }
  function permQuiet(h, mode) {
    return (V.fswriter && V.fswriter.permOf) ? V.fswriter.permOf(h, mode) : Promise.resolve('unsupported');
  }
  function permAsk(h, mode) {
    if (V.fswriter && V.fswriter.requestPerm) return V.fswriter.requestPerm(h, mode);
    return Promise.resolve('denied');
  }
  function activationActive() {
    return !!(navigator.userActivation && navigator.userActivation.isActive);
  }
  function revokeUrl(it) {
    if (it && it._url && window.URL && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(it._url); } catch (e) { /* noop */ }
    }
    if (it) { it._url = ''; it.url = ''; }
  }

  /** 取会话级 objectURL（引用型需读权限；拿不到 → '' 并标状态，不抛） */
  function ensureUrl(it) {
    if (!it) return Promise.resolve('');
    if (it._url) return Promise.resolve(it._url);
    if (!it.ref || !it.handle || typeof it.handle.getFile !== 'function') {
      return Promise.resolve(it.url || '');
    }
    return permQuiet(it.handle, 'read').then(function (p) {
      // 激活期内（刚点过卡片/按钮）顺手把 prompt 变成 granted，省一次按钮
      if (p === 'prompt' && activationActive()) return permAsk(it.handle, 'read');
      return p;
    }).then(function (p) {
      if (p === 'denied') { it.denied = true; it.needsPermission = false; return ''; }
      if (p === 'prompt') { it.needsPermission = true; return ''; }
      return it.handle.getFile().then(function (f) {
        it._fileRef = f;
        it.size = f.size || it.size;
        it.needsPermission = false; it.denied = false; it.missing = false;
        it._url = (window.URL && URL.createObjectURL) ? URL.createObjectURL(f) : '';
        it.url = it._url;
        return it._url;
      }, function (e) {
        var n = (e && e.name) || '';
        if (n === 'NotFoundError' || n === 'NotReadableError' || n === 'TypeMismatchError') {
          it.missing = true; it.missingReason = n;
        } else if (n === 'NotAllowedError' || n === 'SecurityError') {
          it.needsPermission = true;
        }
        return '';
      });
    }).catch(function () { return ''; });
  }

  /** 显式授权（UI「授权」按钮；必须在手势里调用）→ Promise<bool> */
  function requestAccess(item) {
    var it = typeof item === 'string' ? findLoose(item) : item;
    if (!it) return Promise.resolve(false);
    if (!it.ref || !it.handle) return Promise.resolve(!!it.url);
    return permAsk(it.handle, 'read').then(function (p) {
      if (p !== 'granted') { it.denied = (p === 'denied'); it.needsPermission = (p === 'prompt'); return false; }
      it.denied = false; it.needsPermission = false;
      return ensureUrl(it).then(function (u) {
        if (u) { ensureCover(it); notify(); }
        return !!u;
      });
    });
  }

  /* ================= v0.6.133 目标文件存在性扫描 =================
   * 用户需求：「本地视频加载时，要先扫描一下，目标文件还在不在，不在的话，
   * 就跳过此视频」。
   * 判据 = **能不能读到数据**（而不是元数据是否还在）：IDB 里存的 File 是
   * 磁盘文件引用（File 可结构化克隆，Chromium 按文件路径引用保存），文件
   * 被删除/改名/换盘后读取会以 NotFoundError 拒绝；而内容已被内联保存的
   * 小文件仍能读出数据——那种情况视频依然可播，故视为「还在」（判据与
   * 「能不能播」一致，不会误杀）。
   * 读超时（网络盘/休眠）视为「还在」，宁可不跳过也不误杀。
   * 记录**不删除**（文件放回来即恢复）；missing 是会话态，不写回 IDB。 */
  var PROBE_TIMEOUT_MS = 2000;
  var PROBE_BATCH = 8;          // 分批并行（几百个条目也不一次性发起）

  function probeFile(it) {
    return new Promise(function (resolve) {
      var settled = false, timer = null;
      /** kind: 'ok' 在 ｜ 'gone' 文件不在 ｜ 'perm' 未授权（≠ 不在，不跳过） ｜ 'stay' 探测不了当在 */
      function end(kind, why) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (kind === 'gone') {
          it.missing = true;
          it.missingReason = why || 'gone';
          revokeUrl(it);
        } else if (kind === 'perm') {
          it.missing = false;
          it.needsPermission = true;
        } else {
          it.missing = false;
          if (kind === 'ok') { it.needsPermission = false; it.denied = false; }
        }
        resolve(it);
      }
      if (!it) { resolve(it); return; }
      timer = setTimeout(function () { end('stay'); }, PROBE_TIMEOUT_MS);
      if (it.ref) {
        // v0.6.135 引用型：先问权限（queryPermission 不弹窗），再 getFile 取元数据
        permQuiet(it.handle, 'read').then(function (p) {
          if (p === 'denied') { it.denied = true; end('perm'); return null; }
          if (p === 'prompt') { end('perm'); return null; }
          return it.handle.getFile().then(function (f) {
            it._fileRef = f;
            it.size = f.size || it.size;
            end('ok');
          }, function (e) {
            var n = (e && e.name) || '';
            if (n === 'NotAllowedError' || n === 'SecurityError') end('perm');
            else end('gone', n || 'readfail');
          });
        }).catch(function () { end('stay'); });
        return;
      }
      var f = it._file;
      if (!f || typeof f.slice !== 'function') {
        // 旧版复制条目无内容（IDB quota 失败路径）→ 无源可播 → 跳过
        end('gone', 'nohandle');
        return;
      }
      try {
        // 只读 1 字节：文件不在 → NotFoundError；在 → 极小的磁盘 I/O
        f.slice(0, 1).arrayBuffer().then(
          function () { end('ok'); },
          function (e) { end('gone', (e && e.name) || 'readfail'); }
        );
      } catch (e) { end('gone', 'throw'); }
    });
  }

  /** 分批并行探测，结果写回 it.missing；返回同一数组（链式用） */
  function scanMissing(list) {
    var i = 0;
    function step() {
      if (i >= list.length) return Promise.resolve(list);
      var batch = list.slice(i, i + PROBE_BATCH);
      i += PROBE_BATCH;
      return Promise.all(batch.map(probeFile)).then(step);
    }
    return step().then(function () {
      var gone = list.filter(function (it) { return it.missing; });
      if (gone.length) {
        try {
          console.warn('[vshell] 本地视频：' + gone.length + ' 个目标文件已不在，已跳过 → '
            + gone.map(function (it) { return it.title + '(' + (it.missingReason || '') + ')'; }).join('、'));
        } catch (e) { /* noop */ }
      }
      return list;
    });
  }

  /** 可展示的本地视频（跳过目标文件已不在的） */
  function visible() {
    var out = [];
    items.forEach(function (it) { if (it && !it.missing) out.push(it); });
    return out;
  }

  /** 异步恢复（所有读取/写入前先 await；幂等） */
  function loadAll() {
    if (loaded) return Promise.resolve(items);
    if (readyChain) return readyChain;
    readyChain = openDb().then(function (d) {
      loaded = true;
      if (!d) return items;
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction(STORE, 'readonly');
          var req = tx.objectStore(STORE).getAll();
          req.onsuccess = function () {
            items = (req.result || []).map(fromRow).filter(Boolean);
            // v0.6.133：加载即扫描目标文件是否还在（不在 → missing，被跳过；
            // 扫描完成才 resolve，故首次渲染就已排除失效条目）
            scanMissing(items).then(function () {
              // v0.6.158：注册各源适配器（local/未分组 + 各虚拟文件夹源）
              syncAdapters();
              resolve(items);
            });
          };
          req.onerror = function () { resolve(items); };
        } catch (e) { resolve(items); }
      });
    }).catch(function () { loaded = true; return items; });
    return readyChain;
  }

  /** 缩略图裁切矩形（v0.6.197 用户反馈「本地封面会乱拉伸」根因修复）：
   *  旧实现 `drawImage(src, 0, 0, 320, 180)` 把**任意比例**的帧硬拉成 16:9
   *  （竖屏 720x1280 被水平压扁），存进 it.cover 的 dataURL 本身就是畸变的，
   *  卡片再按 object-fit:cover 显示也无法纠正。改为与卡片 CSS
   *  `.vsc-video-media video{object-fit:cover}` **同口径的 16:9 居中裁切**
   *  （太宽→左右裁、太高→上下裁），画布仍 320x180、dataURL 体积不变。
   *  尺寸未知（0）时返回全幅矩形 = 退回旧拉伸行为兜底。 */
  var COVER_AR = 320 / 180;
  function coverRect(sw, sh) {
    if (!(sw > 0) || !(sh > 0)) return { x: 0, y: 0, w: 320, h: 180 };
    var sa = sw / sh;
    if (sa > COVER_AR) {           // 源更宽 → 左右居中裁
      var cw = sh * COVER_AR;
      return { x: (sw - cw) / 2, y: 0, w: cw, h: sh };
    }
    var ch = sw / COVER_AR;        // 源更高 → 上下居中裁
    return { x: 0, y: (sh - ch) / 2, w: sw, h: ch };
  }

  /** 导入截帧：video 加载 → seek 中部 → canvas 320x180 JPEG dataURL
   *  v0.5.6 第十三轮加固：seeked 延迟 50ms 再截帧（部分解码器 seeked
   *  回调时首帧尚未渲染 → 黑帧/抛异常被吞 → 封面空）；另加 timeupdate
   *  兜底（个别格式不派发 seeked）
   *  v0.5.6 第十五轮（用户需求 2：本地视频不显示封面）根因：preload=
   *  'metadata' 只加载元数据——**不派发 loadeddata**（帧数据未取），
   *  4s 超时兜底静默放弃 → cover 恒空。改 preload='auto'（拉取帧数据）
   *  + onloadedmetadata 触发 seek（metadata 一定触发，loadeddata 不稳） */
  function makeThumb(file, it) {
    return new Promise(function (resolve) {
      var el = document.createElement('video');
      el.muted = true;
      el.preload = 'auto';
      // v0.5.6 第二十四轮（根因修复）：**视口外媒体节流**——Chromium 对
      // 完全在视口外/不可见的 video 挂起解码渲染（off-screen 媒体省电
      // 策略）：此前 left:-9999px + 2x2px + opacity 0.01 完全离屏 →
      // 解码器不渲染新帧 → drawImage 恒黑帧/旧帧（换时间点也黑）→ 重试
      // 耗尽 → 强制黑帧 → "封面是黑的"。feed 能正常播放正因为它在视口
      // 内可见。修复：截帧 video 移到**视口内右下角**（真实 320x180 尺寸、
      // opacity 0.05 极淡但非 0 → 参与合成 → 不被节流），完成后立即移除
      try {
        el.style.cssText = 'position:fixed;right:6px;bottom:6px;width:320px;height:180px;opacity:0.05;pointer-events:none;z-index:2147483646;background:#000;border-radius:4px;';
        document.body.appendChild(el);
      } catch (e) { /* noop */ }
      // v0.5.6 第十九轮需求 1（用户建议）：截帧时间点按**时长比例**取
      // （第 x 帧，避开第一帧——很多视频片头是黑场/淡入黑帧，此前固定
      // 0.1s + 递增 0.5s 时间点，片头长的视频全部命中黑帧 → 重试耗尽
      // 放弃 → cover 空 → 卡片黑屏）。依次尝试 10%/20%/30%/50%/75%。
      var FALLBACK_RATIOS = [0.2, 0.3, 0.5, 0.75];
      var grabbed = false;
      var finished = false;   // 超时/错误后禁止在途 grab 再写 cover
      var tries = 0;          // 黑帧重试计数（换时间点）
      var sameTries = 0;      // v0.5.6 第二十三轮需求：**同一位置黑帧重试**
      // 计数——Chromium 的 seeked 在 seek 完成时派发，但**帧的实际渲染可能
      // 在 seeked 之后延迟数百 ms**；此前黑帧立即换时间点 → 每次 grab 都
      // 命中"解码器还没渲染出帧"的黑帧 → 8 次换点耗尽 → 强制黑帧 →
      // 封面全黑。同一位置先等 3 轮（每轮 250ms）再换时间点。
      var readyWaits = 0;     // 帧就绪等待计数（v0.5.6 第二十轮需求 3：与黑帧
      // 重试**分开计数**——此前共用 tries，6 次帧就绪等待就把黑帧重试次数
      // 耗尽（tries=6，黑帧分支 tries<8 只剩 2 次），长视频 seek 慢时黑帧
      // 没有机会换时间点 → 封面黑。v0.5.6 第二十一轮：上限 10→40（解码慢
      // 的大文件最多等 6s 帧就绪——强制用黑帧前多给真实解码时间）
      var timer = null;
      var startWatch = null;
      var done = function () {
        if (finished) return;
        finished = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (startWatch) { clearTimeout(startWatch); startWatch = null; }
        try { el.removeAttribute('src'); el.load(); } catch (e) { /* noop */ }
        try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) { /* noop */ }
        resolve();
      };
      var grab = function () {
        if (grabbed || finished) return;
        // v0.5.6 第十七轮需求 3：**等待可绘制帧**（readyState>=2 且
        // videoWidth>0）再截——部分解码器 seeked 回调时帧尚未就绪 →
        // drawImage 黑帧；此时延迟重试（不消耗黑帧重试次数）
        if (el.readyState < 2 || !el.videoWidth) {
          if (readyWaits < 40) { readyWaits++; setTimeout(grab, 150); return; }
          it._thumbDiag.state = 'noframe';   // 帧就绪等待耗尽
          it._thumbDiag.readyState = el.readyState;
        }
        try {
          var cv = document.createElement('canvas');
          cv.width = 320; cv.height = 180;
          var ctx = cv.getContext('2d');
          if (ctx && el.videoWidth) {
            // v0.6.197：16:9 居中裁切（不再把帧硬拉成 16:9 —— 竖屏封面畸变）
            var cr = coverRect(el.videoWidth, el.videoHeight);
            if (it._thumbDiag) it._thumbDiag.wh = el.videoWidth + 'x' + el.videoHeight;
            ctx.drawImage(el, cr.x, cr.y, cr.w, cr.h, 0, 0, 320, 180);
            // v0.5.6 第十六轮需求 3：**黑帧检测**——部分视频 seek 后的首帧
            // 是黑帧（解码器未渲染），中心像素过暗则换时间点重试
            var dark = true;
            try {
              var px = ctx.getImageData(160, 90, 1, 1).data;
              dark = px[0] < 12 && px[1] < 12 && px[2] < 12;
            } catch (e) { dark = false; }
            if (dark) {
              // v0.5.6 第二十三轮：同一位置先等 3 轮（每轮 250ms——解码器
              // 渲染延迟）仍黑才换时间点；换点也最多 8 次
              if (sameTries < 3) {
                sameTries++;
                it._thumbDiag.state = 'wait' + sameTries;
                setTimeout(grab, 250);
                return;
              }
              if (tries < 8) {
                tries++;
                sameTries = 0;
                it._thumbDiag.state = 'black' + tries;
                var ratio = FALLBACK_RATIOS[Math.min(tries - 1, FALLBACK_RATIOS.length - 1)];
                try {
                  var dur2 = el.duration;
                  if (!isFinite(dur2) || dur2 <= 0) dur2 = 10;
                  el.currentTime = Math.max(0.5, dur2 * ratio);
                } catch (e) { /* noop */ }
                setTimeout(grab, 200);
                return;
              }
            }
            // v0.5.6 第十九轮需求 1：**重试耗尽也强制用当前帧**——有画面
            // （即使偏暗）总比 cover 空（黑屏）强；封面黑的另一个常见
            // 原因就是 cover 为空，而非黑帧本身
            grabbed = true;
            it.cover = cv.toDataURL('image/jpeg', 0.72);
            // v0.6.225：不写哨兵假时长——下载器自写的 fMP4 mvhd duration =
            // 0xFFFFFFFF（未知）⇒ el.duration 报 47722s（13h）。>12h 一律丢弃
            // （身份层的时长信号会因此变成「未知」，而不是错误值）。
            var durEl = Math.round(el.duration || 0);
            if (durEl > 0 && durEl <= 12 * 3600) it.duration = durEl;
            it._thumbDiag.state = 'grabbed';
            it._thumbDiag.dark = dark;
          }
        } catch (e) {
          it._thumbDiag.state = 'drawerr';
          it._thumbDiag.err = e.message;
        }
        done();
      };
      // v0.5.6 第二十轮需求 3：6s→15s 超时——seek 到时长比例处的解码可能
      // 很慢（大文件/慢解码器），6s 常常先到 → cover 空 → 卡片黑屏
      // v0.5.6 第二十四轮：元素法超时 15s → 8s（真实可见页面通常 1-3s
      // 出帧；超时后由 WebCodecs 兜底截帧，总时长仍可接受）
      timer = setTimeout(done, 8000);
      // v0.6.194：**「加载压根没开始」就早退**（不再空耗满 8s）——实测
      // WebView2 外壳里挂到 DOM 的 <video> 有时拿不到资源选择：networkState 0 /
      // readyState 0 / 既无 loadstart 也无 error，1.2s 后仍无动静（同一页里
      // app 自己的播放器元素正常，detached 元素也正常 → 环境级 deferral）。
      // 真实 479MB 本地文件因此白等 8s 才走 WebCodecs（WC 只需 ~1s）。
      // 健康环境 loadstart 立即派发且 networkState 立刻进 LOADING(2)，故
      // 1.2s 后仍 0/0 且无 error ⇒ 判定本路径已死，交给 WebCodecs 兜底。
      startWatch = setTimeout(function () {
        if (finished || grabbed) return;
        if (el.readyState === 0 && el.networkState === 0 && !el.error) {
          it._thumbDiag.state = 'nofetch';
          done();
        }
      }, 1200);
      // v0.5.6 第二十二轮需求 2：**截帧诊断**——it._thumbDiag 记录失败原因
      // （用户反馈黑封面时可通过 window.__VS_THUMB_DIAG__ 定位：error 码/
      // 超时/黑帧耗尽/无帧就绪），toast 与面板可读
      it._thumbDiag = { state: 'start', ts: Date.now() };
      el.onloadedmetadata = function () {
        it._thumbDiag.state = 'metadata';
        it._thumbDiag.duration = el.duration;
        it._thumbDiag.vw = el.videoWidth;
        try {
          // v0.5.6 第二十一轮需求 1：**先 play 再 seek**——play() 让解码器
          // 立即开始出帧（muted 自动播放合法），seek 完成后 timeupdate 会
          // 持续触发 → 兜底 grab 有真实帧可画；纯靠 seeked 事件时解码慢的
          // 文件可能 seeked 已派发但帧未渲染（readyWaits 等待上限不够）
          try { var pp = el.play(); if (pp && pp.catch) pp.catch(function () { /* noop */ }); } catch (e2) { /* noop */ }
          var dur = el.duration;
          // v0.5.6 第二十一轮需求 1：**非有限时长兜底**——流式/异常文件
          // duration 可能为 Infinity/NaN → Math.min(Inf*0.1,30)=30 → seek
          // 超范围 → 黑帧循环耗尽重试 → 封面黑。非有限时长用固定 2s。
          if (!isFinite(dur) || dur <= 0) dur = 10;
          // 首次截帧点 = min(10%, 30s)，至少 2s——避开第一帧黑场（片头
          // 黑场/淡入），且长视频不 seek 过深（seek 越深越慢）
          el.currentTime = Math.max(2, Math.min(dur * 0.1, 30));
          it._thumbDiag.seekTo = el.currentTime;
        } catch (e) { it._thumbDiag.err = 'seek: ' + e.message; grab(); }
      };
      el.onseeked = function () { setTimeout(grab, 50); };
      el.ontimeupdate = function () {
        if (!grabbed && !finished && el.currentTime >= 0.03) setTimeout(grab, 50);
      };
      el.onerror = function () {
        it._thumbDiag.state = 'error';
        it._thumbDiag.err = el.error ? (el.error.code + ':' + el.error.message) : 'unknown';
        done();
      };
      el.src = it.url;
    });
  }

  /** v0.5.6 第二十四轮：**WebCodecs 兜底截帧**——元素法（makeThumb）依赖
   *  媒体元素渲染，在以下场景会失败：视口不可见/后台标签/自动化窗口
   *  （Chromium 对不可见页面的媒体加载与解码渲染做节流压制）。WebCodecs
   *  （VideoDecoder）是纯解码 API，**不依赖元素可见性**，任何环境可用。
   *  链路：MP4Box demux（vendor 已内联）→ 视频轨 → avcC 提取
   *  （AVCDecoderConfigurationRecord = avcC box payload）→ setExtractionOptions
   *  + start() 取样本 → VideoDecoder 解码 → canvas 320x180 JPEG。
   *  实测（probe.mp4 avc1.64001f 960x540）：mp4box 0.4.x 的 is_sync 标记
   *  可能全 false，但首样本实际是关键帧——首个样本按 'key' 提交即可出帧；
   *  若报 "A key frame is required"（真 delta）则依次换下一个样本。
   *  仅支持 MP4 容器（mp4box 限制）；mkv/webm 等走元素法。 */
  function thumbWebCodecs(file, it) {
    return new Promise(function (resolve) {
      if (typeof MP4Box === 'undefined' || typeof VideoDecoder === 'undefined'
        || typeof EncodedVideoChunk === 'undefined' || typeof DataStream === 'undefined') {
        it._thumbDiag.state = 'wc-unavail';
        resolve(false);
        return;
      }
      var timer = setTimeout(function () {
        it._thumbDiag.state = 'wc-timeout';
        resolve(false);
      }, 10000);
      var finish = function (ok) {
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(ok);
      };
      file.arrayBuffer().then(function (buf) {
        var mp4 = null;
        try { mp4 = MP4Box.createFile(); } catch (e) { it._thumbDiag.state = 'wc-init'; finish(false); return; }
        try { buf.fileStart = 0; } catch (e) { /* noop */ }
        mp4.onError = function (e) {
          it._thumbDiag.state = 'wc-mp4err';
          it._thumbDiag.err = String(e);
          finish(false);
        };
        mp4.onReady = function (info) {
          var tr = info.videoTracks && info.videoTracks[0];
          if (!tr) {
            it._thumbDiag.state = 'wc-no-track';
            finish(false);
            return;
          }
          // AVCDecoderConfigurationRecord：stsd entry 的 avcC box payload
          var descBytes = null;
          try {
            var stsdE = mp4.getTrackById(tr.id).mdia.minf.stbl.stsd.entries[0];
            var avcc = stsdE && (stsdE.avcC || null);
            if (avcc && avcc.write) {
              var ds2 = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
              avcc.write(ds2);
              descBytes = new Uint8Array(ds2.buffer).slice(8);
            }
          } catch (e) { /* noop */ }
          it._thumbDiag.wcCodec = tr.codec;
          it._thumbDiag.wcDescLen = descBytes ? descBytes.byteLength : 0;
          var decoder = null;
          var samples = null;
          var idx = 0;
          var decoded = false;
          var tryNext = function () {
            if (decoded) return;
            if (!samples || idx >= samples.length) {
              it._thumbDiag.state = 'wc-no-key';
              finish(false);
              return;
            }
            var s = samples[idx++];
            try {
              decoder.decode(new EncodedVideoChunk({
                // 首个样本按 'key' 试（实测 mp4box is_sync 标记不可靠）；
                // 报 key-required 错误则换下一个样本
                type: idx === 1 ? 'key' : (s.is_sync ? 'key' : 'delta'),
                timestamp: s.cts,
                duration: s.duration,
                data: s.data,
              }));
              decoder.flush().catch(function () { /* ignore（close 竞态） */ });
            } catch (e) {
              if (e && e.name === 'DataError') {
                tryNext();   // 非关键帧 → 换下一个
              } else {
                it._thumbDiag.state = 'wc-decode';
                it._thumbDiag.err = String(e && e.message || e);
                finish(false);
              }
            }
          };
          decoder = new VideoDecoder({
            output: function (frame) {
              if (decoded) { try { frame.close(); } catch (e) { /* noop */ } return; }
              decoded = true;
              try {
                var cv = document.createElement('canvas');
                cv.width = 320; cv.height = 180;
                var ctx = cv.getContext('2d');
                // v0.6.197：同 makeThumb —— 16:9 居中裁切（VideoFrame 的
                // displayWidth/Height 是显示尺寸，已含像素纵横比修正）
                var cr2 = coverRect(frame.displayWidth, frame.displayHeight);
                if (it._thumbDiag) it._thumbDiag.wh = frame.displayWidth + 'x' + frame.displayHeight;
                ctx.drawImage(frame, cr2.x, cr2.y, cr2.w, cr2.h, 0, 0, 320, 180);
                it.cover = cv.toDataURL('image/jpeg', 0.72);
                // v0.6.225：fMP4 的 mvhd duration = 0xFFFFFFFF → 47722s 假时长
                //（见 makeThumb 同处注释）→ 只接受合理范围
                var dTr = Math.round((tr.duration || 0) / (tr.timescale || 1));
                if (dTr > 0 && dTr <= 12 * 3600 && (tr.duration || 0) < 0xFFFFFF00) it.duration = dTr;
                it._thumbDiag.state = 'wc-ok';
                try { decoder.close(); } catch (e) { /* noop */ }
                finish(true);
              } catch (e) {
                it._thumbDiag.state = 'wc-drawerr';
                it._thumbDiag.err = String(e && e.message || e);
                finish(false);
              } finally {
                try { frame.close(); } catch (e) { /* noop */ }
              }
            },
            error: function (e) {
              if (decoded) return;
              if (e && e.name === 'DataError') {
                tryNext();   // 非关键帧错误 → 下一个样本
              } else {
                it._thumbDiag.state = 'wc-dec-err';
                it._thumbDiag.err = String(e && e.message || e);
                finish(false);
              }
            },
          });
          try {
            decoder.configure({
              codec: tr.codec,
              codedWidth: tr.video.width,
              codedHeight: tr.video.height,
              description: descBytes || undefined,
            });
            mp4.setExtractionOptions(tr.id, null, { nbSamples: 60 });
            mp4.onSamples = function (sid, user, sampleList) {
              if (samples || decoded) return;
              samples = sampleList;
              tryNext();
            };
            mp4.start();
          } catch (e) {
            it._thumbDiag.state = 'wc-cfg';
            it._thumbDiag.err = String(e && e.message || e);
            finish(false);
          }
        };
        try { mp4.appendBuffer(buf); } catch (e) {
          it._thumbDiag.state = 'wc-append';
          it._thumbDiag.err = String(e && e.message || e);
          finish(false);
        }
      }).catch(function (e) {
        it._thumbDiag.state = 'wc-read';
        it._thumbDiag.err = String(e && e.message || e);
        finish(false);
      });
    });
  }

  /** v0.5.6 第二十一轮需求 1：**懒截帧自愈**——cover 空的记录（旧数据/
   *  导入时截帧失败/重启后 File 缺失）在**被读取展示时**后台自动补截帧，
   *  用户无需重新导入。防重入（it._thumbing）；补成功后写回 IDB 并广播
   *  （列表/卡片下次渲染即见封面）。headless/异常环境截帧失败也静默
   *  （不阻塞读取）。 */
  /** opts.force=true（v0.6.197）→ **允许重算已有封面**：封面生成口径从「硬拉成
   *  16:9」改为「16:9 居中裁切」后，库里的旧封面仍是畸变图，需要就地重算一次。
   *  重算失败会回滚旧值（宁可留畸变图，也不能让卡片变没封面）。返回 Promise。 */
  function ensureCover(it, opts) {
    var force = !!(opts && opts.force);
    if (!it || it._thumbing || finished) return Promise.resolve(false);
    if (it.cover && !force) return Promise.resolve(false);
    var prev = force ? { cover: it.cover, pic: it.pic } : null;
    if (force) { it.cover = ''; it.pic = ''; }   // 清空才能让双路径真正重算（见下方回滚）
    // v0.6.197：diag 由 makeThumb 初始化；强制重算先走 WC 时它可能还不存在
    // （实测 `it._thumbDiag.state = …` → TypeError: Cannot set properties of
    //  undefined）→ 这里先建，两条路径都可写。
    if (!it._thumbDiag) it._thumbDiag = {};
    var src = it._fileRef || it._file;
    if (!src) {
      // v0.6.135 引用型：先取 File 引用（可能要授权）→ 再截帧
      if (!it.ref || it.missing || it.needsPermission || it.denied) {
        if (prev) { it.cover = prev.cover; it.pic = prev.pic; }
        return Promise.resolve(false);
      }
      it._thumbing = true;
      return ensureUrl(it).then(function (u) {
        it._thumbing = false;
        if (u) return ensureCover(it, opts);
        if (prev) { it.cover = prev.cover; it.pic = prev.pic; }
        return false;
      });
    }
    // v0.5.6 第二十三轮：懒截帧路径补 objectURL（fromRow 重建失败时 src 空
    // → 无事件 → 超时 → cover 永远空）
    if (!it.url && window.URL && URL.createObjectURL) {
      try { it.url = URL.createObjectURL(src); } catch (e) { /* noop */ }
    }
    it._thumbing = true;
    // v0.5.6 第二十四轮：懒截帧同样双路径（元素法 → WebCodecs 兜底）
    // v0.6.197：**强制重算（旧封面自愈）时反过来**——先走 WebCodecs：元素法在大
    // 文件上要等自身超时（实测 6 条重算耗时 70s），而 WC 只需 ~1.3s 且确定性好；
    // WC 失败再回落元素法。
    var chain = force
      ? thumbWebCodecs(src, it).then(function (ok) { return ok ? true : makeThumb(src, it); },
        function () { return makeThumb(src, it); })   // v0.6.197：WC 抛错也要回落元素法
      : makeThumb(src, it).then(function () {
        if (!it.cover) return thumbWebCodecs(src, it);
        return false;
      });
    // v0.6.197：**失败/异常也必须回滚**（`it.cover` 在 force 时被清空过；若不回滚，
    // 一次抛错就会让卡片在本会话里变没封面——宁可留旧的畸变图）
    var done = function () {
      it._thumbing = false;
      if (it.cover) {
        it._thumbV = THUMB_V;   // v0.6.197：标记「已按 16:9 裁切口径生成」→ 不再重算
        if (!it.pic) it.pic = it.cover;   // v0.6.132：契约字段 pic 同步（截帧后立即可见）
        persist(it);
        // v0.5.6 第二十二轮需求 2：**热更新已渲染卡片**——把墙/搜索/角色页
        // 里该本地卡的 video poster 即时换成新封面（懒截帧异步完成时卡片
        // 已渲染，poster 不会自己刷新）
        try {
          document.querySelectorAll('.vsc-video-card[data-id="' + it.id + '"]').forEach(function (c) {
            c.classList.remove('is-local-nocover');
            c.classList.add('has-cover');
            // v0.6.194：**必须把占位层节点摘掉**——.vsc-video-placeholder 是
            // 不透明渐变层（position:absolute; inset:0; opacity:1; z-index:1），
            // 此前只由 CSS `.vsc-video-card.is-local-nocover.has-cover` 组合隐藏；
            // 这里 remove('is-local-nocover') 后该规则**失配** → 占位层继续盖在
            // 刚回填的 poster 上 → 用户所见「本地加完视频一直没封面，重进页面
            // 才有」（重进时 pic 已有 → 卡片根本不建占位层，故正常）。
            var ph = c.querySelector('.vsc-video-placeholder');
            if (ph && ph.parentNode) ph.parentNode.removeChild(ph);
            var v = c.querySelector('video');
            if (v) v.poster = it.cover;
          });
        } catch (e) { /* noop */ }
        // 通知 UI 刷新（local-panel 列表等监听）
        var evt = null;
        try { evt = new CustomEvent('vshell-local-cover', { detail: { id: it.id } }); window.dispatchEvent(evt); } catch (e) { /* noop */ }
        return true;
      }
      // v0.6.197：强制重算失败 → 回滚旧封面（不写标记，下次渲染再试一次）
      if (prev) { it.cover = prev.cover; it.pic = prev.pic; }
      return false;
    };
    return chain.then(done, done);
  }
  var finished = false;

  /** ★ v0.6.197 旧封面自愈队列（用户反馈「本地卡封面乱拉伸」的第二半）：
   *  生成器已改为 16:9 居中裁切，但**库里已存在的封面**是旧口径（把任意比例
   *  的帧硬拉成 320x180）生成的畸变图 ⇒ 只修生成器的话，老条目永远还是拉伸的。
   *  这里在条目**被渲染时**（cardItem / itemsOf）排一次后台重算：串行、每会话
   *  上限 THUMB_REFRESH_MAX 条，成功后由 ensureCover 写 `_thumbV=2` 落库，
   *  下次启动不再重算；失败回滚旧封面（不写标记 → 下次渲染再试）。
   *  只处理引用型（ref）且已有封面的条目——没封面的走正常懒截帧路径。 */
  var THUMB_V = 2;                    // 当前封面生成口径版本（16:9 居中裁切）
  var THUMB_REFRESH_MAX = 60;         // 每会话最多重算条数（防大库长时间占解码器）
  var thumbQueue = [];
  var thumbQueued = {};
  var thumbBusy = false;
  var thumbDone = 0;
  function needsThumbRefresh(it) {
    return !!(it && it.ref && it.cover && !it._thumbing && it._thumbV !== THUMB_V
      && !it.missing && !it.needsPermission && !it.denied);
  }
  function maybeRefreshThumb(it) {
    if (!needsThumbRefresh(it)) return;
    if (thumbQueued[it.id] || thumbDone >= THUMB_REFRESH_MAX) return;
    thumbQueued[it.id] = true;
    thumbQueue.push(it);
    drainThumbQueue();
  }
  function drainThumbQueue() {
    if (thumbBusy) return;
    var it = thumbQueue.shift();
    if (!it) return;
    thumbBusy = true;
    thumbDone++;
    Promise.resolve(ensureCover(it, { force: true })).then(function () {
      delete thumbQueued[it.id];
      thumbBusy = false;
      setTimeout(drainThumbQueue, 400);   // 串行 + 间隔：不抢首屏/不抢播放解码
    }, function () {
      delete thumbQueued[it.id];
      thumbBusy = false;
      setTimeout(drainThumbQueue, 400);
    });
  }

  function persist(it) {
    if (!db) return;
    try {
      // v0.6.135：引用型只存句柄（结构化克隆）+ 元数据，**不写内容**；
      // 旧版复制型仍把 File 内容写回（不主动丢用户已有数据）。
      var meta = {
        id: it.id, title: it.title, cover: it.cover,
        pubdate: it.pubdate, duration: it.duration, view: it.stat.view,
        size: it.size, addedAt: it.addedAt, lastModified: it._lastModified || 0,
        handle: it.handle || null,
        sourceId: it.sourceId || LOCAL_ID,   // v0.6.156：归属源必须落库（否则重启后回到 local）
        // v0.6.196：下载来源（在线源/视频 id）落库——本地副本「绑定到哪个在线源」
        // 必须跨重启可查（播放页源切换器两排布局按它归列）
        dlSrc: it.dlSrc || '', dlVid: it.dlVid || '',
        // v0.6.197：封面口径版本（重算成功后写 2，避免每次渲染都重算）
        thumbV: it._thumbV || 0,
      };
      if (it._file && !it.ref) {
        // 旧版两步写：先落元数据（大文件 quota 失败也不至于连封面都丢）
        var tx0 = db.transaction(STORE, 'readwrite');
        tx0.objectStore(STORE).put({
          id: it.id, title: it.title, cover: it.cover,
          pubdate: it.pubdate, duration: it.duration, view: it.stat.view,
          size: it.size, addedAt: it.addedAt, lastModified: it._lastModified || 0,
          sourceId: it.sourceId || LOCAL_ID,
          thumbV: it._thumbV || 0,
          file: null,
        });
        var tx2 = db.transaction(STORE, 'readwrite');
        tx2.objectStore(STORE).put({
          id: it.id, title: it.title, cover: it.cover,
          pubdate: it.pubdate, duration: it.duration, view: it.stat.view,
          size: it.size, addedAt: it.addedAt, lastModified: it._lastModified || 0,
          sourceId: it.sourceId || LOCAL_ID,
          thumbV: it._thumbV || 0,
          file: it._file,
        });
        return;
      }
      var tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(meta);
    } catch (e) { /* quota/隐私模式 */ }
  }

  /** ★ v0.6.195 用户需求：「如果下载了某个视频，希望这个视频的原数据源与本地视频
   *  触发自动视频聚合」。做法 = 让本地条目与原站条目**共用同一个内容身份（cid）**：
   *  聚合组是从 cid 派生的（aggregations.buildDerived 要求别名 ≥2 条），共用一个
   *  cid 后派生组自动出现「原站条目 + 本地副本」两个成员，墙/聚合搜索即自动合并。
   *  链路：原站条目已在身份层 → 直接挂；否则先用已知元数据轻量 bind 建身份。
   *  失败/无 srcId 静默返回 null（聚合只是增强，绝不影响下载与本地登记）。 */
  function linkLocalToSource(it, srcId, vid) {
    if (!it || !srcId || vid == null || vid === '' || !V.contentId) return Promise.resolve(null);
    var CI = V.contentId;
    function attach(cid) {
      if (!cid || typeof CI.linkAlias !== 'function') return null;
      CI.linkAlias(srcId, vid, cid);
      CI.linkAlias(it.sourceId || LOCAL_ID, it.id, cid);
      try { if (V.aggregations && V.aggregations.notify) V.aggregations.notify(); } catch (e) { /* noop */ }
      return cid;
    }
    try {
      var hit = CI.lookup(srcId, vid);
      if (hit && hit.cid) return Promise.resolve(attach(hit.cid));
      // 原站条目还没进身份层（刚下载完、墙还没扫到它）→ 用缓存元数据登记身份
      var c = (V.videoTable && V.videoTable.get) ? (V.videoTable.get(srcId, vid) || null) : null;
      var item = {
        id: String(vid),
        title: (c && (c.title || c.name)) || it.title || '',
        pic: (c && (c.pic || c.cover)) || '',
        duration: (c && c.duration) || it.duration || 0,
      };
      if (!item.title && !item.duration) return Promise.resolve(null);   // 无有效信号，bind 也建不出身份
      return CI.bind(item, srcId).then(function (r) { return attach(r && r.cid); });
    } catch (e) { return Promise.resolve(null); }
  }

  /** 登记一条磁盘引用（导入 / 下载完成后自动调用）——只存句柄，不复制内容。
   *  同一文件视为同一条目：散装文件按 name+size+lastModified 判重；
   *  **文件夹源的条目按 name 判重**（同一目录下不可能有两个同名文件，
   *  且文件被替换后 lastModified 会变，不该留下第二条）。
   *  v0.6.156：meta.sourceId 决定归属源（缺省 'local'）——文件夹源靠它分家。
   *  v0.6.195：meta.srcId/meta.vid（下载任务的原站身份）→ 登记后自动与原数据源
   *  条目聚合（见 linkLocalToSource）。 */
  function registerHandle(handle, meta) {
    meta = meta || {};
    if (!handle || typeof handle.getFile !== 'function') return Promise.resolve(null);
    var srcId = meta.sourceId || LOCAL_ID;
    var byNameOnly = !!meta.folderId;   // 文件夹源：只看名字
    return loadAll().then(function () {
      return handle.getFile().then(function (f) {
        var fname = f.name || handle.name || 'video';
        var base = fname.replace(/\.[^.]+$/, '');
        var lm = f.lastModified || 0;
        var dup = null;
        items.forEach(function (x) {
          if (!x || !x.ref || x.missing || !x.handle) return;
          if (x.handle.name !== fname) return;
          if ((x.sourceId || LOCAL_ID) !== srcId) return;
          if (byNameOnly || (x.size === (f.size || 0) && (x._lastModified || 0) === lm)) dup = x;
        });
        if (dup) {
          if (meta.title && !dup.title) dup.title = meta.title;
          dup._fileRef = f;
          dup.size = f.size || dup.size;
          dup._lastModified = lm;
          // v0.6.196：补记下载来源（重下/旧版本任务没有 dlSrc，播放页靠它归列）
          if (meta.srcId && !dup.dlSrc) {
            dup.dlSrc = meta.srcId;
            dup.dlVid = (meta.vid != null && meta.vid !== '') ? String(meta.vid) : '';
          }
          persist(dup);
          // v0.6.195：重下同名文件（判重复用）也要补一次身份链接——首次下载时可能
          // 没有 srcId/vid（旧版本任务），或原站条目当时还没进身份层
          linkLocalToSource(dup, meta.srcId, meta.vid);
          return dup;
        }
        var ts = Date.now();
        var it = {
          id: LOCAL_ID + ':' + base + ':' + ts,
          title: meta.title || base, cover: '', pic: '',
          url: '', pubdate: Math.floor(ts / 1000), duration: meta.duration || 0,
          local: true, sourceId: srcId, stat: { view: 0 },
          size: f.size || 0, addedAt: ts,
          handle: handle, ref: true, _fileRef: f, _lastModified: lm,
          fromDownload: !!meta.fromDownload,
          // v0.6.196：记录下载来源（在线源 id + 视频 id）——播放页源切换器
          // 把本地副本挂到「对应在线数据源的下方」，跨重启也要能归列
          dlSrc: meta.srcId || '',
          dlVid: (meta.vid != null && meta.vid !== '') ? String(meta.vid) : '',
        };
        it._url = (window.URL && URL.createObjectURL) ? URL.createObjectURL(f) : '';
        it.url = it._url;
        items.push(it);
        persist(it);
        ensureCover(it);        // 懒截帧（引用型此时已有 File 引用，直接可用）
        notify();
        // v0.6.195：下载完成 → 本地副本与原数据源条目自动聚合（同一 cid）
        linkLocalToSource(it, meta.srcId, meta.vid);
        return it;
      });
    }).catch(function (e) {
      try { console.warn('[vshell] 登记本地视频失败：' + ((e && e.message) || e)); } catch (e2) { /* noop */ }
      return null;
    });
  }

  /** 句柄导入（唯一导入原语；v0.6.135 起不再复制内容）→ Promise<items> */
  function importHandles(handles, folderId) {
    var hs = Array.prototype.slice.call(handles || []).filter(function (h) {
      return h && h.kind === 'file' && typeof h.getFile === 'function';
    });
    var src = (folderId && folderId !== LOCAL_ID && isFolderSource(folderId)) ? folderId : LOCAL_ID;
    if (!hs.length) return Promise.resolve([]);
    return loadAll().then(function () {
      var out = [];
      var chain = Promise.resolve();
      hs.forEach(function (h) {
        chain = chain.then(function () {
          return registerHandle(h, { sourceId: src }).then(function (it) { if (it) out.push(it); });
        });
      });
      return chain.then(function () { if (out.length) notify(); return out; });
    });
  }

  /** 选文件导入（FSA 选择器；必须在用户手势中调用）→ Promise<items> */
  function pickAndImport(folderId) {
    if (!fsPickSupported()) {
      V.toast.error('当前环境不支持按路径引用导入（需要 Chromium 文件系统访问）');
      return Promise.resolve([]);
    }
    return Promise.resolve(window.showOpenFilePicker({
      multiple: true,
      types: [{
        description: '视频文件',
        accept: { 'video/*': ['.mp4', '.webm', '.mkv', '.mov', '.avi', '.flv', '.m4v', '.ts'] },
      }],
    })).then(function (handles) { return importHandles(handles, folderId); })
      .catch(function (e) {
        if (e && e.name === 'AbortError') return [];
        V.toast.error('选择文件失败：' + ((e && e.message) || e));
        return [];
      });
  }

  /* v0.6.135：旧的 importFiles(fileList)（把 File 内容复制进 IDB）已**删除**——
   * 用户永久口径「永远不要复制方式管理本地视频」。导入统一走
   * pickAndImport()（FSA 选择器）/ importHandles()（拖拽句柄）/ registerHandle()。 */
  function importFiles() {
    V.toast.error('导入方式已改为「按路径引用」，请用「选择文件」或拖拽');
    return Promise.resolve([]);
  }

  /** 删除本地视频（IDB + 内存 + 释放 objectURL） */
  function remove(id) {
    return loadAll().then(function () {
      items = items.filter(function (it) {
        if (it.id !== id) return true;
        revokeUrl(it);   // v0.6.135：引用型也走同一释放口径
        return false;
      });
      if (db) {
        try {
          var tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(id);
        } catch (e) { /* noop */ }
      }
      notify();   // v0.6.128：集合变了（独立页据此刷新）
      return true;
    });
  }

  /** v0.6.132：读取时补齐一等数据源字段——兼容升级前已入库的旧条目
   *  （有 cover 无 pic、**无 sourceId**）。所有对外读口径（find/list/search/
   *  适配器方法）先过一遍，避免"旧的本地视频不参与多源/收藏分桶"。
   *  v0.6.156 修正：只在**缺字段**时补——原先写成无条件归一，会把
   *  文件夹源的 sourceId（local-xxx）强行改回 'local'（实测踩到）。 */
  function stampAll() {
    items.forEach(function (it) {
      if (!it) return;
      if (!it.sourceId) it.sourceId = LOCAL_ID;
      if (!it.pic && it.cover) it.pic = it.cover;
    });
  }

  function find(id) {
    stampAll();
    var hit = null;
    items.forEach(function (it) { if (it.id === id && !it.missing) hit = it; });   // v0.6.133：失效条目不返回
    if (hit) ensureCover(hit);   // v0.5.6 第二十一轮：读取即触发懒截帧
    return hit || null;
  }

  function list() {
    // v0.5.6 第二十一轮：读取即触发懒截帧（cover 空的自愈）
    stampAll();
    var vis = visible();         // v0.6.133：目标文件不在的条目不出现在任何列表
    vis.forEach(ensureCover);
    return vis;
  }

  /** 标题包含匹配（搜索/聚合注入用；大小写不敏感） */
  function search(q) {
    var low = V.utils.stripInvis(String(q || '').toLowerCase());   // v0.6.233
    stampAll();
    var vis = visible();         // v0.6.133：同 list
    vis.forEach(ensureCover);    // v0.5.6 第二十一轮：同 list
    return vis.filter(function (it) {
      if (!low) return true;
      var t = V.utils.stripInvis(String(it.title || '')).toLowerCase();
      return t.indexOf(low) >= 0;
    });
  }

  /** 宽容查找：接受 'local:<标题>:<ts>' 或裸 '<标题>:<ts>'（路由剥前缀后）
   *  v0.6.133：目标文件不在 → 视为不存在（详情页报"本地视频不存在"、
   *  取源返回 null，而不是给一个播不出来的空源） */
  function findLoose(id) {
    var s = String(id == null ? '' : id);
    var hit = null;
    items.forEach(function (it) {
      if (!it.missing && (it.id === s || it.id === LOCAL_ID + ':' + s)) hit = it;
    });
    return hit;
  }

  /** 播放源：引用型用时才取句柄内容（未授权/文件不在 → null，不再给空源） */
  function playInfo(item) {
    var it = item && item.id ? findLoose(item.id) : null;
    if (!it) return Promise.resolve(null);
    return ensureUrl(it).then(function (u) {
      if (!u) return null;
      return { type: 'url', url: u, duration: it.duration || 0 };
    });
  }

  /* ================= v0.6.132 一等数据源适配器 =================
   * 需求文档 §9 Q5 裁定：本地视频与其他插件数据源同权。落地口径：
   *   - adapter 注册进 siteAdapters → adapterFor('local') 可用、多源墙按
   *     activeSources 逐源建 feed 时能混入本地视频、聚合分组可按源排序；
   *   - 设置页「数据源」区出现内置行（勾选启用/停用 + 清缓存；无文件路径
   *     → 不给「重新加载 / 移除 / 隐私标记」）；
   *   - **不写 dataSources 注册表**（那是插件文件路径表；内置源由
   *     multisource.builtinSources 注入候选集，排注册表项之后 → primary()
   *     默认仍是用户原有的主源）；
   *   - id 形态、封面（data: URL，无解密器）、播放源（type:'url'）不变。 */
  function cardItem(it) {
    maybeRefreshThumb(it);   // v0.6.197：旧口径封面在渲染时就地自愈
    return {
      id: it.id, title: it.title || '',
      pic: it.pic || it.cover || '', cover: it.cover || it.pic || '',
      duration: it.duration || 0, pubdate: it.pubdate || 0,
      stat: { view: (it.stat && it.stat.view) || 0 },
      size: it.size || 0, local: true, sourceId: it.sourceId || LOCAL_ID,
    };
  }

  /** v0.6.156：把原来的单一 adapter 泛化成按源构造——`local`（散装/下载）
   *  与每个文件夹源各一个 adapter（meta.id = 源 id）；方法体共用，
   *  只把「本源的条目」过滤条件换掉。 */
  function makeAdapter(id, name) {
    function mine() {
      return visible().filter(function (it) { return (it.sourceId || LOCAL_ID) === id; });
    }
    var ad = {
      meta: { id: id, name: name, match: function () { return false; } },
      /* 不在主页分类区造分组（本地视频没有分类体系） */
      getHomeSections: function () { return Promise.resolve([]); },
      getCategoryVideos: function (key, page) {
        if (key === '0' || key == null) return ad.getHomeFeed(page);
        return Promise.resolve({ items: [], hasMore: false });
      },
      /* 墙模式混流入口：第一页给本源全部视频，之后没有更多
       * v0.6.133：目标文件已不在的条目不进墙 */
      getHomeFeed: function (page) {
        return loadAll().then(function () {
          stampAll();
          if ((page || 1) > 1) return { items: [], hasMore: false };
          return { items: mine().map(cardItem), hasMore: false };
        });
      },
      getVideoDetail: function (id) {
        return loadAll().then(function () {
          stampAll();
          var it = findLoose(id);
          if (!it) throw new Error('本地视频不存在：' + id);
          ensureCover(it);
          var c = cardItem(it);
          c.desc = '本地文件' + (it.size ? '（' + (it.size / 1048576).toFixed(1) + ' MB）' : '');
          c.pages = [];
          return c;
        });
      },
      getPlayInfo: function (id) { return playInfo({ id: id }); },
      getRelated: function () { return Promise.resolve([]); },
      search: function (kw, page) {
        return loadAll().then(function () {
          stampAll();
          if (page && page > 1) return { items: [], hasMore: false };
          var low = String(kw || '').toLowerCase();
          var hit = search(kw).filter(function (it) { return (it.sourceId || LOCAL_ID) === id; });
          return { items: hit.map(cardItem), hasMore: false };
        });
      },
      parseVideoId: function (input) {
        var s = String(input || '').trim();
        return /^local:/.test(s) ? s : null;
      },
    };
    return ad;
  }

  var adapter = makeAdapter(LOCAL_ID, '本地视频');

  /* ============================================================
   * v0.6.158 本地「虚拟文件夹」（用户澄清：文件夹与系统文件夹无关，
   *   只用于聚合本地视频；每个文件夹 = 一个独立数据源，可在数据源管理里
   *   独立开关、也可设为隐私）
   *
   * 模型：
   *   - 文件夹元数据存 **settings 类键** `localFolders`：[{id,name,addedAt}]
   *     （localStorage，**同步可读** → multisource 候选集立刻可见）；
   *   - 条目归属 = 条目自身的 `sourceId`（`local` = 未分组；`local-xxx` = 某文件夹），
   *     随 IDB 记录持久化（persist 的 sourceId 字段 / fromRow 回读）；
   *   - 源 id = `local-<slug>`（**不含 ':'**——router 按第一个 ':' 切 src:id）；
   *   - 删除文件夹 = **只解除聚合**：成员回到 `local`（未分组），视频登记与
   *     磁盘文件都不动（"删除"绝不会删掉用户的东西）；
   *   - 导入（选择器/拖拽/下载自动登记）可带目标文件夹 id。
   * v0.6.156 曾按「磁盘目录 = 源」（目录句柄 + 非递归扫描）实现，用户澄清后撤销。
   * ============================================================ */
  var FOLDERS_KEY = 'localFolders';

  function folderSources() {
    var raw = null;
    try { raw = V.store.get(FOLDERS_KEY); } catch (e) { raw = null; }
    if (!Array.isArray(raw)) return [];
    return raw.filter(function (f) { return f && f.id && f.name; })
      .map(function (f) { return { id: f.id, name: f.name, addedAt: f.addedAt || 0 }; });
  }
  function setFolderSources(list) {
    try {
      V.store.set(FOLDERS_KEY, (list || []).filter(function (f) { return f && f.id && f.name; }));
    } catch (e) { /* noop */ }
  }
  function isFolderSource(id) {
    return folderSources().some(function (f) { return f.id === id; });
  }
  /** 源 id：`local-<slug>`（去重；恒不含 ':'） */
  function folderSlugId(name) {
    var s = String(name || 'folder').toLowerCase()
      .replace(/[^0-9a-z\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '');
    if (!s) s = 'folder';
    var base = 'local-' + s, id = base, n = 2;
    var taken = {};
    folderSources().forEach(function (f) { taken[f.id] = 1; });
    while (taken[id] || id === LOCAL_ID) { id = base + '-' + (n++); }
    return id;
  }

  /** 新建文件夹 → {id, name}（只是聚合容器，不碰文件系统） */
  function createFolder(name) {
    var nm = String(name == null ? '' : name).trim() || '新建文件夹';
    var id = folderSlugId(nm);
    var list = folderSources();
    list.push({ id: id, name: nm, addedAt: Date.now() });
    setFolderSources(list);
    syncAdapters();
    notify();
    return { id: id, name: nm };
  }
  function renameFolder(id, name) {
    var nm = String(name == null ? '' : name).trim();
    if (!nm || !isFolderSource(id)) return false;
    var list = folderSources();
    list.forEach(function (f) { if (f.id === id) f.name = nm; });
    setFolderSources(list);
    syncAdapters();
    notify();
    return true;
  }
  /** 删除文件夹：**只解除聚合**——成员回到未分组，视频登记与磁盘文件都不动。
   *  返回被解除聚合的条目数。 */
  function deleteFolder(id) {
    if (!isFolderSource(id)) return 0;
    var n = 0;
    items.forEach(function (it) {
      if (it && it.sourceId === id) { it.sourceId = LOCAL_ID; persist(it); n++; }
    });
    setFolderSources(folderSources().filter(function (f) { return f.id !== id; }));
    syncAdapters();
    notify();
    return n;
  }
  /** 把一条本地视频移到某文件夹（folderId 缺省/`local` = 未分组） */
  function moveItem(itemId, folderId) {
    var it = findLoose(itemId);
    if (!it) return false;
    var target = folderId || LOCAL_ID;
    if (target !== LOCAL_ID && !isFolderSource(target)) return false;
    it.sourceId = target;
    persist(it);
    notify();
    return true;
  }
  /** 本地页文件夹卡片数据：各文件夹计数 + 封面 + 末位「未分组」 */
  function folderList() {
    stampAll();
    function coverOf(list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i].pic || list[i].cover || '';
        if (c) return c;
      }
      return '';
    }
    var out = folderSources().map(function (f) {
      var mine = items.filter(function (it) { return it && !it.missing && it.sourceId === f.id; });
      return { id: f.id, name: f.name, count: mine.length, cover: coverOf(mine), folder: true };
    });
    var loose = items.filter(function (it) {
      return it && !it.missing && (it.sourceId || LOCAL_ID) === LOCAL_ID;
    });
    out.push({ id: LOCAL_ID, name: '未分组', count: loose.length, cover: coverOf(loose), folder: false });
    return out;
  }
  /** 某文件夹（缺省/`local` = 未分组）的成员（已排除目标文件不在的条目） */
  function itemsOf(folderId) {
    stampAll();
    var target = folderId || LOCAL_ID;
    var out = visible().filter(function (it) { return (it.sourceId || LOCAL_ID) === target; });
    out.forEach(maybeRefreshThumb);   // v0.6.197：本地页直接渲染原始条目，同样自愈
    return out;
  }

  /** 注册/刷新适配器：`local`（未分组）+ 每个文件夹源各一个（按 meta.id 去重） */
  function syncAdapters() {
    if (!V.siteAdapters || !V.siteAdapters.register) return;
    try {
      V.siteAdapters.register(adapter);
      folderSources().forEach(function (f) {
        V.siteAdapters.register(makeAdapter(f.id, f.name));
      });
    } catch (e) { /* noop */ }
  }

  V.localVideos = {
    init: loadAll,          // 应用启动时预恢复（build 后 app.js 调）
    /* v0.6.135 导入（按引用，不复制内容） */
    importFiles: importFiles,           // 已废弃：只提示改用引用式导入
    pickAndImport: pickAndImport,       // FSA 选择器（用户手势中调）
    importHandles: importHandles,       // 拖拽（getAsFileSystemHandle）/ 批量
    registerHandle: registerHandle,     // 下载完成自动登记 / 外部登记
    requestAccess: requestAccess,       // UI「授权」按钮
    fsSupported: fsPickSupported,       // 当前环境是否支持引用式导入
    remove: remove,
    find: find,
    list: list,
    search: search,
    playInfo: playInfo,
    adapter: adapter,       // v0.6.132：一等数据源（app.js 启动时注册）
    SOURCE_ID: LOCAL_ID,
    /** v0.6.133：被跳过的条目（目标文件已不在）——诊断用；
     *  记录仍保留在 IDB，文件放回来下次启动即恢复 */
    missing: function () {
      return items.filter(function (it) { return it && it.missing; })
        .map(function (it) {
          return { id: it.id, title: it.title, size: it.size || 0, reason: it.missingReason || '' };
        });
    },
    /** v0.6.135：等待授权的条目（句柄跨会话权限退回 prompt） */
    needsPermission: function () {
      return items.filter(function (it) { return it && it.needsPermission; })
        .map(function (it) { return { id: it.id, title: it.title, size: it.size || 0 }; });
    },
    /** v0.6.135：旧版「复制进 IDB」的条目（内容在库里，占空间）→ UI 提示清理 */
    legacyCopies: function () {
      return items.filter(function (it) { return it && !it.ref && !!it._file; })
        .map(function (it) { return { id: it.id, title: it.title, size: it.size || 0 }; });
    },
    /** 移除所有旧版复制条目（用户确认后调用；不动磁盘文件） */
    removeLegacyCopies: function () {
      var ids = items.filter(function (it) { return it && !it.ref && !!it._file; })
        .map(function (it) { return it.id; });
      var chain = Promise.resolve();
      ids.forEach(function (id) { chain = chain.then(function () { return remove(id); }); });
      return chain.then(function () { return ids.length; });
    },
    /** 诊断/测试用：直接按句柄登记（不经选择器） */
    rescan: function () { return loadAll().then(function () { return scanMissing(items); }); },
    /* ---- v0.6.158 本地虚拟文件夹（每个文件夹 = 一等数据源） ---- */
    folderSources: folderSources,        // [{id,name}]（同步读，候选集用）
    isFolderSource: isFolderSource,
    createFolder: createFolder,          // 新建（只是聚合容器）
    renameFolder: renameFolder,
    deleteFolder: deleteFolder,          // 只解除聚合：成员回到未分组
    moveItem: moveItem,                  // 把一条视频移到某文件夹
    folderList: folderList,              // 本地页文件夹卡片（计数 + 封面 + 未分组）
    itemsOf: itemsOf,                    // 某文件夹（缺省 = 未分组）的成员
    syncAdapters: syncAdapters,          // local + 每个文件夹源各注册一个适配器
  };
})();
