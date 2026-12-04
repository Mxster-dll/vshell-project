/* ============================================================
 * site-adapter — 站点适配器接口契约 + 注册表
 *
 * 通用视频网站套壳的「通用」所在：任何站点实现以下接口即可接入。
 * v0.5.10 独立化：**无内置数据源**——acfun/bilibili 也作为独立插件
 * 文件（用户通过设置面板「添加数据源」注册，startup ensureLoaded 注入）。
 * current()/adapterFor() 纯注册表匹配（按 meta.id）。
 * 契约（全部返回 Promise）：
 *   meta: { id, name, match(location) }
 *   getHomeSections()        → [{ key, title, subs: [{ key, title }] }]   主页大分类+小分类
 *   getCategoryVideos(key, page)  → { items: VideoItem[], hasMore }       分类视频墙（key=小分类）
 *   getHomeFeed(page)        → { items: VideoItem[], hasMore }            主页视频墙
 *   getVideoDetail(id)       → VideoDetail                               详情页
 *   getPlayInfo(id)          → { type:'dash'|'durl', dash?, durl?, duration }  播放/下载源
 *   getRelated(id)           → VideoItem[]                               相关推荐
 *   search(keyword, page)    → { items: VideoItem[], hasMore }            搜索
 *   parseVideoId(input)      → id | null                                 从 URL/文本提取视频 id
 *
 * VideoItem: { id, title, pic, duration, pubdate?, owner:{name, face?},
 *              stat:{view, like?, danmaku?} }
 *   - pubdate: 秒级时间戳（卡片显示日期；缺失则省略）
 *   - stat.danmaku: 弹幕数（卡片图片区左下显示「播放 · 弹幕」；缺失则只显示播放）
 *   - owner.face: 头像 URL（详情页 UP 主行；缺失用图标占位）
 *   - pic/owner.face 可为完整 URL 或相对路径（v0.6.0 相对路径方案）：
 *     源返回可附 baseUrl（当前域名，见下）；source-feed 缓存时把以 baseUrl
 *     开头的 URL 相对化（去域名存相对路径），域名变了下次拉数据自动带新
 *     域名拼回。未提供 baseUrl 时 source-feed 从 items[].pic 自动提取域名。
 *
 * 【v0.6.0 可选返回 baseUrl】所有契约方法（getHomeFeed/search/getCategoryVideos/
 *   getRelated 等返回 {items, hasMore} 的方法）可额外返回 baseUrl 字段——
 *   数据源当前域名（如 'https://imgs.aixifan.com'）。用于缓存相对路径化。
 *   不返回也兼容（source-feed 自动提取）。
 * VideoDetail: VideoItem + { desc, cid, pages? }
 *   pages: [{ cid, page, part, duration }]（分 P；缺失则单 P）
 *
 * 【插件数据源文件格式】（v0.5.6 用户需求：Flutter 添加数据源只记本地文件
 *  路径，切换/启动时读文件注入执行）。文件 = 一个 IIFE，末尾注册：
 *
 *   (function () {
 *     'use strict';
 *     var V = window.VShell;
 *     V.siteAdapters.register({
 *       meta: { id: 'mysite', name: '我的站' },     // id = dataSource 值
 *       getHomeSections: function () { return Promise.resolve([]); },
 *       getCategoryVideos: function (key, page) { ... },
 *       getHomeFeed: function (page) {
 *         return V.net.fetch('https://api.mysite.com/feed?p=' + page)
 *           .then(function (r) {
 *             var j = JSON.parse(r.text);           // V.net.fetch 双路径：
 *             return {                              // 原生 fetch → 失败降级
 *               items: j.list.map(function (v) {    // Flutter 桥代理（无 CORS）
 *                 return { id: v.vid, title: v.title, pic: v.cover,
 *                          duration: v.dur, owner: { name: v.author },
 *                          stat: { view: v.views } };
 *               }),
 *               hasMore: j.has_more,
 *             };
 *           });
 *       },
 *       getVideoDetail: function (id) { ... },
 *       getPlayInfo: function (id) { ... },
 *       getRelated: function (id) { ... },
 *       search: function (q, page) { ... },
 *       parseVideoId: function (s) { ... },
 *     });
 *   })();
 *
 *  注意：域名可变（用户自行维护更新逻辑）——base URL 从 V.net.fetch 的
 *  参数/文件内配置读取即可，改文件即生效（下次切换/启动注入新版）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var adapters = [];

  /** v0.6.116 修复 B3：同 id 二次注册 → **原位替换**。
   *  此前只 push，而 current()/adapterFor() 取**第一个** id 匹配：
   *  dataSource.set() 会清空 loadedIds → 适配器文件被重新注入 → 生效的
   *  仍是旧实现（「改了适配器必须重启应用」的根源，实测踩过多次）。
   *  原位替换（而非 push 到尾部）保持 adapters 顺序稳定，primary() 与
   *  各处按 id 的查找语义不变。 */
  function register(adapter) {
    if (!adapter) return;
    // v0.6.227：健康状况采集——原位包装网络方法（resolve=成功 / reject=失败），
    // 覆盖 acfun/bilibili/kkav 等**没有自报状态**的源；91n/17c 另有
    // <id>.cool / <id>.okAt 自报键（core/sourcehealth.js 只读）。
    try {
      if (V.sourceHealth && typeof V.sourceHealth.instrument === 'function') {
        V.sourceHealth.instrument(adapter);
      }
    } catch (e) { /* 健康采集失败绝不阻断注册 */ }
    var id = adapter.meta && adapter.meta.id;
    if (id) {
      for (var i = 0; i < adapters.length; i++) {
        if (adapters[i] && adapters[i].meta && adapters[i].meta.id === id) {
          adapters[i] = adapter;
          return;
        }
      }
    }
    adapters.push(adapter);
  }

  // ---- v0.6.0 封面解密器注册表 ----
  // 加密封面数据源（如 17c：封面是密文，需 fetch + XOR + blob 才可显示）。
  // blob URL 是会话级对象，无法持久化进 source-feed 缓存（重启失效 → 封面
  // 黑）。约定：这类源返回的 pic 存「原始加密 URL」（可持久化），渲染层
  // （video-card）发现该源注册了解密器 → 懒解密：pic 先空，异步解密后回填。
  //   registerPicDecryptor(id, fn)：fn(rawUrl) → Promise<displayUrl | null>
  //   picDecryptorFor(id) → fn | null
  var picDecryptors = {};
  function registerPicDecryptor(id, fn) {
    if (id && typeof fn === 'function') picDecryptors[String(id)] = picLimited(fn);
  }
  function picDecryptorFor(id) {
    return (id && picDecryptors[String(id)]) || null;
  }

  // ---- v0.6.213 封面解密并发闸（所有源统一）----
  // 上百张卡的页面（角色页 214 卡）会对同一 CDN 同时发起 150+ 个封面请求——
  // 实测角色页：calls 191 / **peak 163 在飞** / 45s 后仅 39 成功、145 仍在等 →
  // CDN 与渲染层双双过载，卡片长时间（甚至一直）没有封面（用户报「大量无封面
  // 视频」）。此处统一限流：最多 PIC_LIMIT 条在飞，其余排队；同一 URL 共享同一
  // 个 promise（去重）；blob:/data: 是已解密结果（video-card/feed 会重复喂）→
  // 直接短路返回，不占闸。契约不变：fn(rawUrl) → Promise<displayUrl | null>。
  var PIC_LIMIT = 6;
  // 单条解密的外层上限。适配器内部自带 8/12/15s 重试梯度 + 「反查 id 拉详情换新签名」
  // 自愈（可达分钟级），而**有些封面在站点/CDN 侧本来就是坏的**（2026-09-28 实测：
  // 91n 用 API 现拉的最新签名直连 CDN 仍 ECONNRESET 6/6，而同批另一条 200 6/6）——
  // 这类请求会把闸位长期占死（实测角色页 36 张坏封面让整条队列几乎不流动，好封面也
  // 排在后面出不来）。到点即让位：调用方拿到空串 → 卡片按既有逻辑走详情刷新/渐变占位/
  // 有界重试（底层请求继续跑完，不影响 iOS/适配器自身的缓存）。
  var PIC_DEADLINE = 12000;
  // 硬失败（适配器在自己的时间预算内就返回空串 = 这条封面确实取不到）后的冷却：
  // 卡片的重试阶梯 / 页面重渲染会反复来问同一条 URL，而对「站点侧已坏」的封面
  // 每次都白占一个闸位（实测 40+ 张坏封面把好封面堵在后面）。60s 内直接秒回空串，
  // 调用方立刻落渐变占位；冷却过后仍会再试（真抖动还能救回来）。
  // 注意：只记**硬失败**——被 PIC_DEADLINE 掐断的不记（那可能只是慢，重试应当允许）。
  var PIC_FAIL_TTL = 60000;
  var picFailAt = {};
  var PIC_FAIL_MAX = 600;
  function picFailMark(key) {
    picFailAt[key] = Date.now();
    var keys = Object.keys(picFailAt);
    if (keys.length > PIC_FAIL_MAX) {
      keys.sort(function (a, b) { return picFailAt[a] - picFailAt[b]; })
        .slice(0, keys.length - PIC_FAIL_MAX).forEach(function (k) { delete picFailAt[k]; });
    }
  }
  var picBusy = 0;
  var picQueue = [];
  var picInflight = {};
  function picDrain() {
    while (picBusy < PIC_LIMIT && picQueue.length) (picQueue.shift())();
  }
  function picLimited(fn) {
    return function (url) {
      var key = String(url == null ? '' : url);
      if (!key || /^blob:|^data:/i.test(key)) return Promise.resolve(key);
      if (picInflight[key]) return picInflight[key];   // 同一 URL 只解一次
      var failedAt = picFailAt[key];
      if (failedAt && Date.now() - failedAt < PIC_FAIL_TTL) return Promise.resolve('');
      var p = new Promise(function (resolve) {
        picQueue.push(function () {
          picBusy++;
          var settled = false, tm = null, cut = false;
          var finish = function (r) {
            if (settled) return;
            settled = true;
            if (tm) clearTimeout(tm);
            if (!r && !cut) picFailMark(key);   // 硬失败才记冷却
            picBusy--; picDrain(); resolve(r);
          };
          tm = setTimeout(function () { cut = true; finish(''); }, PIC_DEADLINE);
          Promise.resolve().then(function () { return fn(key); }).then(finish, function () { finish(''); });
        });
        picDrain();
      });
      picInflight[key] = p;
      // 只做「同时在飞」去重：落定即摘表（成功重复调用会被适配器自身 picCache 秒回，
      // 失败则必须能重新入队，否则卡片的封面重试阶梯会被永久挡住）
      var done = function () { if (picInflight[key] === p) delete picInflight[key]; };
      p.then(done, done);
      return p;
    };
  }
  /** 诊断：封面闸状态（探针/设置页可用） */
  function picQueueStats() {
    return {
      limit: PIC_LIMIT, deadlineMs: PIC_DEADLINE, failTtlMs: PIC_FAIL_TTL,
      busy: picBusy, queued: picQueue.length, inflight: Object.keys(picInflight).length,
      cooling: Object.keys(picFailAt).length,
    };
  }

  // ---- v0.5.9 调试：数据源请求 toast（用户需求：调试时右下角弹信息）----
  // 包装适配器契约方法，调用时 V.toast 右下角提示 [源名] 方法名。
  // 开关：设置页「数据」组「右下角显示网络请求」→ V.store 'reqDebug'
  // 键（默认 true，保持 v0.5.9 起硬编码开启的行为）；window.__VS_REQ_DEBUG__
  // === false 为旧探针兼容通道。
  var DEBUG_METHODS = ['getHomeSections', 'getCategoryVideos', 'getHomeFeed',
    'getVideoDetail', 'getPlayInfo', 'getRelated', 'search', 'parseVideoId'];
  var wrappedCache = new WeakMap();

  function reqDebugOn() {
    try {
      var V = window.VShell;
      if (V && V.store && V.store.get) {
        return V.store.get('reqDebug', true) !== false;
      }
    } catch (e) { /* noop */ }
    return window.__VS_REQ_DEBUG__ !== false;
  }
  function reqToast(name, method, arg0) {
    try {
      var V = window.VShell;
      if (!V || !V.toast || !V.toast.info) return;
      var label = '[' + name + '] ' + method;
      if (method === 'search' && arg0 !== undefined && arg0 !== null && arg0 !== '') {
        label += ' · ' + String(arg0).slice(0, 20);
      }
      V.toast.info(label);
    } catch (e) { /* noop */ }
  }
  function wrapDebug(adapter, id) {
    if (!adapter || typeof adapter !== 'object') return adapter;
    if (!reqDebugOn()) return adapter;
    if (wrappedCache.has(adapter)) return wrappedCache.get(adapter);
    var name = (adapter.meta && adapter.meta.name) || id || 'unknown';
    var wrapped = new Proxy(adapter, {
      get: function (target, prop) {
        var value = target[prop];
        if (DEBUG_METHODS.indexOf(prop) >= 0 && typeof value === 'function') {
          return function () {
            reqToast(name, prop, arguments[0]);
            return value.apply(target, arguments);
          };
        }
        return value;
      },
    });
    wrappedCache.set(adapter, wrapped);
    return wrapped;
  }

  /** 当前站点适配器（v0.5.6 数据源设置决策；v0.5.10 独立化：**无内置源**）：
   *  所有源（含 acfun/bilibili）都是插件——按 meta.id 在注册表匹配。
   *  插件文件已由 data-source.ensureLoaded 注入注册；未加载/不存在 → null，
   *  页面显示无数据源空态。
   *  v0.5.7 多源：ds = multisource.primary()（激活集第一个，隐私已排除）；
   *  multisource 未就绪（加载早期）回退 dataSource.get() */
  function current() {
    var ds = null;
    if (V.multisource && typeof V.multisource.primary === 'function') {
      ds = V.multisource.primary();
    } else if (V.dataSource && V.dataSource.get) {
      ds = V.dataSource.get();
    }
    if (ds == null) return null;
    for (var i = 0; i < adapters.length; i++) {
      if (adapters[i].meta && adapters[i].meta.id === ds) return wrapDebug(adapters[i], ds);
    }
    return null;   // 插件源未注入/不存在
  }

  /** v0.5.7 多源：按源 id 取适配器（详情页/收藏等按视频归属源路由）。
   *  未注入/不存在 → null。v0.5.10 独立化：acfun/bilibili 也是插件，
   *  无特殊分支，纯注册表匹配。 */
  function adapterFor(id) {
    if (!id) return null;
    for (var i = 0; i < adapters.length; i++) {
      if (adapters[i].meta && adapters[i].meta.id === id) return wrapDebug(adapters[i], id);
    }
    return null;
  }

  V.siteAdapters = {
    register: register,
    current: current,
    adapterFor: adapterFor,
    all: function () { return adapters.slice(); },
    registerPicDecryptor: registerPicDecryptor,
    picDecryptorFor: picDecryptorFor,
    picQueueStats: picQueueStats,
  };
})();
