/* ============================================================
 * playpos — 播放进度接力（v0.6.183 用户需求）
 *
 * 用户原话：「我希望抖音刷与详情页相互切换时，要自动同步进度」。
 *
 * 抖音刷与详情页是**两个各自独立的 <video>**（刷页按屏建播放器、详情页自己
 * 建一个），互切必然重新加载媒体 → 需要一次显式的「进度交接」：
 *   - 离开一侧时把「当前视频 + 当前秒数」记进来（set）
 *   - 另一侧建好播放器、装载同一个视频时取走（take）并 seek 过去
 *
 * 键 = 「源:视频id」——与 `#/video/<源>:<id>`、`.vshell-nav-cross` 同一个口径
 * （local / grp 不带源前缀，与 navbar 既有约定一致）。带 TTL：十分钟前的进度
 * 再拿去 seek 是惊吓，不是接力。
 *
 * 与 V.watched 的分工：watched 是**长期观看历史**（待看/已播分段/续播），
 * 这里是**同一会话内两侧播放器的瞬时交接**——不写盘、不进历史、不产生副作用。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var TTL_MS = 10 * 60 * 1000;   // 超时视为无接力
  var MIN_T = 1;                 // <1s 等于「从头开始」，记下来只会制造假接力
  var map = {};                  // key -> { t, ts }

  /** 源 + 视频 id → 接力键（与导航/URL 同口径） */
  function keyOf(srcId, id) {
    if (!id) return null;
    var pre = (srcId && srcId !== 'local' && srcId !== 'grp') ? srcId + ':' : '';
    return pre + id;
  }

  V.playPos = {
    keyOf: keyOf,
    /** 记进度（秒）。t 无效或 < MIN_T → 清除该键（等价于「无进度」） */
    set: function (srcId, id, t) {
      var k = keyOf(srcId, id);
      if (!k) return;
      t = Number(t);
      if (!isFinite(t) || t < MIN_T) { delete map[k]; return; }
      map[k] = { t: t, ts: Date.now() };
    },
    /** 取进度（秒；不消费——同一视频反复来回切都能接上）。过期即清并返回 0 */
    take: function (srcId, id, ttlMs) {
      var k = keyOf(srcId, id);
      if (!k) return 0;
      var e = map[k];
      if (!e) return 0;
      if (Date.now() - e.ts > (ttlMs || TTL_MS)) { delete map[k]; return 0; }
      return e.t;
    },
    clear: function (srcId, id) {
      var k = keyOf(srcId, id);
      if (k) delete map[k];
    },
    /** 调试/探针用：当前全部接力点 */
    dump: function () { return JSON.parse(JSON.stringify(map)); },
  };
})();
