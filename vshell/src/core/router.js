/* ============================================================
 * router — hash 路由
 * 路由表：'/' 主页 | '/category/:tid' 分类墙 | '/video/:id' 详情
 *        '/watchlist' 待看/收藏 | '/downloads' 下载管理 | '/search?q='
 * 页面切换动画 + scroll 复位 + 历史前进后退
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  /** 解析 #/path?query → { path, segs, query } */
  function parse(hash) {
    var h = (hash || '').replace(/^#/, '') || '/';
    var qIdx = h.indexOf('?');
    var path = qIdx >= 0 ? h.slice(0, qIdx) : h;
    var qs = qIdx >= 0 ? h.slice(qIdx + 1) : '';
    // v0.5.6 第十三轮：segs 统一安全解码——调用方（video-card href /
    // feed url / role nav）都经 encodeURIComponent 或浏览器自动编码，
    // 不在此解码会导致参数携带 %3A/%E4%B8%AD 等编码态（本地视频 id
    // 'local:xxx' 被编码成 'local%3Axxx' 后匹配不到 /^local:/ → 误走
    // 网站 API → -400）。query 已有解码，此处只补 segs。
    var segs = path.split('/').filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
    var query = {};
    if (qs) {
      qs.split('&').forEach(function (kv) {
        var i = kv.indexOf('=');
        if (i > 0) query[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1));
        else if (kv) query[decodeURIComponent(kv)] = '';
      });
    }
    return { path: path, segs: segs, query: query };
  }

  /** 解析成路由描述：{ name, params, query }
   *  v0.5.7 多源：/category/<源>/<key>（旧格式 /category/<key> → 主源）；
   *  /video/<源>:<id>（旧格式 /video/<id> → 主源） */
  function resolve(hash) {
    var p = parse(hash);
    var segs = p.segs;
    if (segs.length === 0) return { name: 'home', params: {}, query: p.query };
    switch (segs[0]) {
      case 'category':
        if (segs.length >= 3) {
          return { name: 'category', params: { src: segs[1], tid: segs[2] }, query: p.query };
        }
        return { name: 'category', params: { tid: segs[1] }, query: p.query };
      case 'video': {
        var vid = segs[1] || '';
        var src = null;
        if (vid.indexOf(':') > 0) {
          var ci = vid.indexOf(':');
          src = vid.slice(0, ci);
          vid = vid.slice(ci + 1);
        }
        return { name: 'video', params: { id: vid, src: src }, query: p.query };
      }
      case 'watchlist': return { name: 'watchlist', params: {}, query: p.query };
      case 'history': return { name: 'history', params: {}, query: p.query };   // v0.6.193：观看历史（?src=<源> 预筛选）
      case 'fav': return { name: 'watchlist', params: { type: 'fav' }, query: p.query };
      case 'downloads': return { name: 'downloads', params: {}, query: p.query };
      case 'search': return { name: 'search', params: {}, query: p.query };
      case 'tagsearch': return { name: 'searchtags', params: {}, query: p.query };
      case 'blacklist': return { name: 'blacklist', params: {}, query: p.query };
      case 'local':
        // v0.6.158：本地视频按虚拟文件夹分两层——#/local = 文件夹总览，
        // #/local/<文件夹 id> = 该文件夹的内容
        return { name: 'local', params: { folderId: segs[1] || null }, query: p.query };   // v0.6.128：本地视频独立页（#/local）
      /* v0.6.162 抖音刷独立页：#/feed/<源>:<视频 id>（id 可省 → 从第一屏开始）。
         key 内含 ':'（源前缀），与 video 路由同一约定（源 id 不含 ':'） */
      case 'feed': return { name: 'feed', params: { key: segs[1] || null }, query: p.query };
      case 'settings': return { name: 'settings', params: {}, query: p.query };   // v0.5.12：设置页
      case 'role': return { name: 'role', params: { name: segs[1] }, query: p.query };   // v0.5.6：角色主页
      case 'mine': return { name: 'mine', params: {}, query: p.query };   // v0.6.139：我的（功能聚合页 #/mine）
      case 'characters': return { name: 'characters', params: {}, query: p.query };   // v0.6.147：角色列表独立页（原浮窗）
      default: return { name: 'home', params: {}, query: p.query };
    }
  }

  function nav(path) {
    var target = '#' + path;
    if (location.hash === target) {
      // 同路由重复导航：重新触发渲染
      emit();
    } else {
      location.hash = target;
    }
  }

  var handlers = {};
  function on(name, fn) { (handlers[name] = handlers[name] || []).push(fn); }

  function emit() {
    trackHistory();
    var route = resolve(location.hash);
    var list = handlers[route.name] || [];
    // 依次调用，页面自己负责挂载与清理
    list.forEach(function (fn) {
      try { fn(route); } catch (e) { console.error('[vshell] route handler error', route, e); }
    });
    /* v0.6.211：路由栈更新完毕 → 通知订阅者（导航栏 ← / → 的可用态）。
       为什么不用 window 的 hashchange：监听器顺序取决于注册顺序（router.start 与
       navbar.mount 的先后不确定），订阅者先跑就会读到**上一跳**的栈 → 按钮置灰
       状态慢一拍（实测：后退一步后 ← 才变可点、→ 点了没反应）。 */
    histHooks.forEach(function (fn) {
      try { fn(route); } catch (e) { console.error('[vshell] history hook error', e); }
    });
  }

  var histHooks = [];
  /** 订阅「路由历史已更新」（每次 emit 之后调用；用于路由历史按钮的可用态同步） */
  function onHistory(fn) { if (typeof fn === 'function') histHooks.push(fn); }

  var started = false;
  function start() {
    if (started) return;
    started = true;
    window.addEventListener('hashchange', emit);
    // 首帧
    if (location.hash === '') {
      // 保持空 hash → 主页
      history.replaceState(null, '', '#/');
    }
    emit();
  }

  /** v0.6.108 系统返回（Android 宿主经 window.__VS_BACK__ 调用）：
   *  页面内部能返回 → true（宿主不再处理）；已在最外层 → false（宿主决定：
   *  双击返回退出应用）。优先级：
   *    ① 全屏中 → 先退出全屏（视频/feed 全屏时返回键语义应是退出全屏）
   *    ② 非根路由且存在页内历史 → history.back()
   *    ③ 其余（#/ 主页、深链且无页内历史）→ false
   *  为什么由页面判断而不是宿主：hash 路由的历史栈只有页面自己知道——
   *  深链进入时 history.length 可能只有 1，宿主直接 history.back() 会离开
   *  页面（表现为「应用被关掉」，正是用户反馈的问题）。 */
  function back() {
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(function () { /* noop */ });
        return true;
      }
      var h = (location.hash || '').replace(/^#/, '');
      if (!h || h === '/') return false;
      if (history.length <= 1) return false;
      history.back();
      return true;
    } catch (e) { return false; }
  }

  /** v0.6.211 用户需求：「桌面端把返回按钮升级为全页面路由导航，只要按下这个
   *  按钮就能回到上一个页面，同时添加一个效果相反的按钮」——导航栏的 ← / → 需要
   *  像浏览器那样**前进/后退整个页面路由历史**。
   *  为什么自己记一份栈：浏览器 history 只有 back()/forward()，**没有**
   *  「还能不能前进/后退」的查询接口 —— 按钮要能置灰就必须自己知道位置。
   *  做法：每次 emit()（hash 变化）与栈顶比对 ——
   *    命中当前格 → 同路由重导航（不动）；命中上一格 → 后退；命中下一格 → 前进；
   *    否则 = 新导航（截断前进段后压栈）。因为本应用的导航全部走 hash，
   *  这份镜像与浏览器栈始终同步；点击按钮时仍调 history.back()/forward()
   *  （保留浏览器/手势/系统返回语义，两边一起动）。 */
  var hist = [];
  var histIdx = -1;
  var HIST_MAX = 200;   // 会话内上限（防长会话无限增长；越界后老条目自然淘汰）
  function trackHistory() {
    var key = location.hash || '#/';
    if (histIdx >= 0 && hist[histIdx] === key) return;   // 同路由重复导航
    if (histIdx > 0 && hist[histIdx - 1] === key) { histIdx -= 1; return; }   // 后退
    if (histIdx >= 0 && histIdx < hist.length - 1 && hist[histIdx + 1] === key) {
      histIdx += 1;                                      // 前进
      return;
    }
    hist = hist.slice(0, histIdx + 1);                   // 新导航：截断前进段
    hist.push(key);
    if (hist.length > HIST_MAX) hist = hist.slice(hist.length - HIST_MAX);
    histIdx = hist.length - 1;
  }
  function canBack() { return histIdx > 0; }
  function canForward() { return histIdx >= 0 && histIdx < hist.length - 1; }
  /** 前进一步（效果与 back 相反）：无可前进项 → false，调用方无需处理 */
  function forward() {
    try {
      if (!canForward()) return false;
      history.forward();
      return true;
    } catch (e) { return false; }
  }
  /** 路由栈快照（仅诊断/探针用；顺序 = 访问顺序，末项为当前项） */
  function routeStack() { return hist.slice(); }

  V.router = {
    parse: parse,
    resolve: resolve,
    nav: nav,
    on: on,
    start: start,
    back: back,
    forward: forward,
    canBack: canBack,
    canForward: canForward,
    routeStack: routeStack,
    onHistory: onHistory,
  };

  // Android 宿主（lib/ui/android_shell.dart 的 PopScope）调用：
  // true = 页面已处理（宿主什么都不做）；false = 已在最外层。
  window.__VS_BACK__ = function () { return V.router.back(); };
})();
