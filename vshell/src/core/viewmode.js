/* ============================================================
 * viewmode — 全局视图模式（v0.3.85，用户需求）
 * 抖音刷（feed）/ 视频墙（wall）双模式，导航栏左侧按钮切换，
 * 受影响的页面：主页 / 搜索 / 待看 / 收藏 / 黑名单
 *
 * 用户拍板：统一默认墙（所有页面默认视频墙视图）
 * 存储：store 键 'viewmode'（'feed' | 'wall'；旧 watchview 键废弃不再读取）
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var KEY = 'viewmode';
  var mode = 'wall';            // 统一默认墙
  var listeners = [];

  try {
    var saved = V.store.get(KEY);
    if (saved === 'feed' || saved === 'wall') mode = saved;
  } catch (e) { /* noop */ }

  function persist() {
    try { V.store.set(KEY, mode); } catch (e) { /* noop */ }
    listeners.forEach(function (fn) { try { fn(mode); } catch (e) { /* noop */ } });
  }

  V.viewMode = {
    /* v0.6.162 用户拍板：**视频列表只显示视频墙**——抖音刷不再是列表的一种
       视图，而是从视频详情页进入的独立页面（#/feed/<源>:<id>，见
       pages/feedview.js），详情页与刷互切。
       这里把模式**钉死为 'wall'**：各列表页（主页/搜索/待看/收藏/黑名单/
       本地/标签/角色）仍按 V.viewMode.get() 判断，因此不必逐页改；
       set/toggle 保留为兼容空操作（顶栏切换按钮与设置页入口已移除）。 */
    /** 当前模式：恒 'wall'（抖音刷已改为独立页 #/feed） */
    get: function () { return 'wall'; },
    set: function () { /* 列表固定墙（兼容空操作） */ },
    /** 切换并返回新模式（恒 'wall'） */
    toggle: function () { return 'wall'; },
    /** 变更监听：onChange(fn) → 注销函数 */
    onChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
})();
