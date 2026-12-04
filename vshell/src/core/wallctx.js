/* ============================================================
 * wallctx — 「来源墙」上下文（v0.6.179 用户需求）
 *
 * 场景（用户原话）：「如果我在角色页点击一个视频卡片，此时切换成抖音刷，
 * 会直接变到别的视频去，我希望此时的内容应该是角色页的视频墙内的内容，
 * 并且一进去就应该是切换前的原视频」。
 *
 * 真因：抖音刷页（pages/feedview.js）固定取**主页**视频流
 * （V.multisource.homeSources() + cacheKey 'wall.home'），角色页的视频不在
 * 那份列表里 → focusLoop 找不到锚点 → 从第 0 屏开始（看起来「跳到别的视频」）。
 *
 * 做法：渲染完墙的页面把「当前墙的条目列表」登记到这里（set），抖音刷页拿
 * 锚点视频（#/feed/<源>:<id>）回查（find）——**锚点确实在这份列表里**才用
 * 这份列表，否则退回主页视频流（原行为不变）。
 *
 * 生命周期：后渲染的墙覆盖前一份（= 用户最后看的那个墙）；set 做浅拷贝，
 * 页面后续 push/重建不会改到这份上下文。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};
  var cur = null;

  /* 时效：墙 → 详情 → 切刷 是秒级动作；超过这个时长就当作「用户早就不在那个墙上了」，
     避免拿一份旧上下文去解释另一个墙进来的视频（该视频恰好也在旧列表里时）。 */
  var TTL_MS = 3 * 60 * 1000;

  function live() {
    if (!cur) return null;
    if (Date.now() - cur.ts > TTL_MS) { cur = null; return null; }
    return cur;
  }

  V.wallCtx = {
    /** ctx = { items:[], title, route, more }（items 必需且非空，否则清空上下文） */
    set: function (ctx) {
      if (!ctx || !ctx.items || !ctx.items.length) { cur = null; return null; }
      cur = {
        items: ctx.items.slice(),
        title: ctx.title || '',
        route: ctx.route || (location.hash || ''),
        more: (typeof ctx.more === 'function') ? ctx.more : null,
        ts: Date.now(),
      };
      return cur;
    },
    get: function () { return live(); },
    clear: function () { cur = null; },
    /** 锚点视频在来源墙列表里的下标；不在 → null（含源前缀时按源严格匹配） */
    find: function (srcId, id) {
      if (!live() || id === undefined || id === null) return null;
      for (var i = 0; i < cur.items.length; i++) {
        var it = cur.items[i];
        if (!it || String(it.id) !== String(id)) continue;
        if (srcId && it.sourceId && it.sourceId !== srcId) continue;
        return { ctx: cur, idx: i };
      }
      return null;
    },
  };
})();
