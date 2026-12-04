/* ============================================================
 * contentid — 内容身份索引（v0.6.166，用户拍板规则）
 *
 * 目的：站点会换 id / 换域名 / 换签名，`src:id` 是服务端句柄而不是内容身份。
 * 这里按**内容元信息**给视频分配稳定的内容身份 cid，使「同一个视频」在换 id 后
 * 仍能被认出来（后续可用于收藏/进度/角色/分镜的按内容归并）。
 *
 * ★ 判定规则（用户原话：「时长、标题、封面hash，三者中有两个完全相同
 *   （要求有效，就是时长不能是0，标题不能为空，封面不能是纯色、占位），
 *   就认为是同一个视频」）
 *
 *   「完全相同」的口径：
 *     - 时长：**取整到秒**后相等（站点按 "MM:SS"/"H:MM:SS" 上报，整秒即其精度；
 *       实测 17c 的 m3u8 清单 EXTINF 累加与站点值差 0.06~0.13s）
 *     - 标题：**规范化后逐字符相等**（NFC/全角→半角 + 折叠空白 + 转小写 +
 *       去标点）。实测 543 条语料（kkav 440 + 17c 103）规范化后零碰撞，
 *       故精确相等是强判据；**不做相似度**——实测「…做爱 二 / 三」只差一字
 *       且同为 269s，相似度会让它们互相误并
 *     - 封面：**图片内容字节的 SHA-256**（不是 URL 字符串——CDN 签名每次都变）
 *
 *   「有效」的口径：
 *     - 时长：有限数且 > 0。**0 一律视为未知**（站点用 0 表示缺失；17c 的详情/
 *       取源接口 duration 恒为 0，只有列表层有真值），未知不能当证据
 *     - 标题：规范化后非空
 *     - 封面：能取到字节 AND 不是纯色/占位图 —— 解码到 16×16 灰度后
 *       **灰度极差 ≥ 6 且标准差 ≥ 1.5**（整图一个颜色 = 纯色图，出局；
 *       整幅透明 = 解码失败，出局）。注：**不要用 phash 的 1-bit 占比判纯色**
 *       —— 实测真实暗色封面占比可达 87.5%，[15%,85%] 波段会误杀；
 *       另加**复用度守卫**：同一封面字节哈希被 ≥ COVER_MAX_TITLES 个不同标题
 *       共用 → 判为占位/模板图，不作为证据
 *
 * 存储：`vshell.contentIds`（**持久**——它是学到的身份，不是远端内容的缓存；
 *   会话缓存清理名单见 core/store.js 的 CACHE_PREFIXES，本键不在其中）
 *   { v:1, cids: { [cid]: {th,dur,ch,ph,title,aliases:[],updatedAt} },
 *     byAlias: { 'src:id': cid }, byTh: { th: [cid] }, byCh: { ch: [cid] } }
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var KEY = 'contentIds';
  var VER = 1;

  var DUR_TOL = 0;              // 秒；用户口径「完全相同」→ 0（时长已是整秒）
  var UNIFORM_RANGE = 6;        // 16×16 灰度极差小于此值 → 判为纯色（不可作证据）
  var UNIFORM_SD = 1.5;         // 灰度标准差小于此值 → 同上（实测口径见 imageStats 注释）
  var COVER_MAX_TITLES = 4;   // 同一封面字节哈希最多被几个不同标题共用（超过 → 占位图）
  var MAX_CIDS = 4000;        // 索引上限（超出按 updatedAt 淘汰最旧）
  var MAX_ALIAS = 8;          // 单个 cid 保留的别名上限

  // ---------------- 规范化 ----------------
  /** 标题规范化：NFC/全角→半角 + 折叠空白 + 转小写 + 去标点 */
  function normalizeTitle(s) {
    s = String(s == null ? '' : s);
    // v0.6.233：先剥不可见字符（U+00AD 等），否则同一标题的两种拼写不会归并
    if (V.utils && V.utils.stripInvis) s = V.utils.stripInvis(s);
    try { s = s.normalize('NFKC'); } catch (e) { /* 老引擎无 normalize，跳过 */ }
    s = s.replace(/\s+/g, ' ').trim().toLowerCase();
    s = s.replace(/[\[\]【】()（）<>《》「」『』{}"'`~!@#$%^&*_+=|\\\/:;,.?，。、！？；：—\-–…·]+/g, '');
    return s.replace(/\s+/g, '');
  }
  /** 一次绘制拿全：64 位 phash + 灰度极值/标准差（后者用于「纯色」判定）
   *  注：**不要用 phash 的 1-bit 占比判「纯色」**——实测两张真实暗色封面
   *  （成人视频缩略图，大面积黑边）占比高达 87.5%，会被 [15%,85%] 波段误杀；
   *  16×16 灰度极差才是「整图一个颜色」的准确判据。 */
  function imageStats(img) {
    var c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    var ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 16, 16);
    var d = ctx.getImageData(0, 0, 16, 16).data;
    var g = [], sum = 0, i, v, alpha0 = 0;
    for (i = 0; i < 256; i++) {
      v = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
      g.push(v); sum += v;
      if (d[i * 4 + 3] === 0) alpha0++;
    }
    var mean = sum / 256, mn = g[0], mx = g[0], sd = 0;
    for (i = 0; i < 256; i++) {
      if (g[i] < mn) mn = g[i];
      if (g[i] > mx) mx = g[i];
      sd += (g[i] - mean) * (g[i] - mean);
    }
    sd = Math.sqrt(sd / 256);
    var h1 = 0, h2 = 0;
    for (i = 0; i < 256; i++) {
      if (g[i] >= mean) {
        if (i < 128) h1 |= (1 << (i % 32));
        else h2 |= (1 << ((i - 128) % 32));
      }
    }
    return {
      ph: [h1 >>> 0, h2 >>> 0], min: mn, max: mx, sd: sd, alpha0: alpha0,
      // 纯色（整图同色）或整幅透明（解码失败）→ 不可作证据
      uniform: (mx - mn) < 6 || sd < 1.5 || alpha0 === 256,
    };
  }
  /** phash 是否非退化（全 0/全 1 = 纯色图的表现）。仅用于「组内已有信号」的回退判断；
   *  新记录的封面有效性由 imageStats().uniform 决定。 */
  function phashInfoValid(h) {
    if (!h) return false;
    var ones = 0, x, i;
    for (i = 0; i < 2; i++) { x = h[i] >>> 0; while (x) { ones += x & 1; x >>>= 1; } }
    var ratio = ones / 64;
    return ratio > 0.02 && ratio < 0.98;
  }
  function toHex(buf) {
    var b = new Uint8Array(buf), out = '';
    for (var i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return out;
  }
  function sha256Hex(blob) {
    if (!(window.crypto && crypto.subtle && crypto.subtle.digest)) return Promise.resolve(null);
    return blob.arrayBuffer().then(function (ab) {
      return crypto.subtle.digest('SHA-256', ab).then(toHex);
    });
  }

  /** 时长 → 整秒（无效/未知 → null；0 一律视为未知）
   *  v0.6.225：**哨兵值防护**——下载器自写的 fMP4（fswriter/medl 的分片拼接产物）
   *  mvhd 里 duration = 0xFFFFFFFF（未知占位），按 track timescale 90000 换算恰好
   *  是 47722 秒（13 小时）⇒ 本地副本会带着这个假时长进身份层（实测 4 个互不
   *  相关的下载视频全是 47722），既污染时长信号、又可能与别的条目凑成「2 信号」
   *  误并。这里把 >12 小时的时长一律当未知（本应用的真实视频没有 12 小时以上的）。 */
  var DUR_SANE_MAX = 12 * 3600;
  function durSec(v) {
    var n = (typeof v === 'number') ? v : parseFloat(v);
    if (!isFinite(n) || n <= 0) return null;
    n = Math.round(n);
    if (n > DUR_SANE_MAX) return null;
    return n;
  }

  // ---------------- 封面签名（一次 fetch 拿全：字节哈希 + phash + 有效性）----------------
  var coverCache = {};          // url → {ch, ph, valid, ts}（会话内存缓存）
  function coverSignature(url) {
    if (!url) return Promise.resolve(null);
    var hit = coverCache[url];
    if (hit) return Promise.resolve(hit);
    return fetch(url, { mode: 'cors' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).catch(function () {
      // no-cors 兜底：body 仍可读（WebView2 实测部分图床可用）
      return fetch(url, { mode: 'no-cors' }).then(function (r2) { return r2.blob(); });
    }).then(function (b) {
      if (!b || !b.size) return null;
      return sha256Hex(b).then(function (ch) {
        if (!ch) return null;                       // 无 WebCrypto（非安全上下文）→ 宁可不可用
        var objUrl = URL.createObjectURL(b);
        return new Promise(function (resolve) {
          var img = new Image();
          img.onload = function () {
            var st = null;
            try { st = imageStats(img); } catch (e) { st = null; }
            try { URL.revokeObjectURL(objUrl); } catch (e) { /* noop */ }
            var rec = {
              ch: ch,
              ph: st ? st.ph : null,
              sd: st ? st.sd : null,
              range: st ? (st.max - st.min) : null,
              valid: !!(st && !st.uniform),
            };
            coverCache[url] = rec;
            resolve(rec);
          };
          img.onerror = function () {
            try { URL.revokeObjectURL(objUrl); } catch (e) { /* noop */ }
            // 解码失败仍可用字节哈希（只是没有纯色守卫）
            var rec2 = { ch: ch, ph: null, valid: false };
            coverCache[url] = rec2;
            resolve(rec2);
          };
          img.src = objUrl;
        });
      });
    }).catch(function () { return null; });
  }

  /** 条目 → 三信号签名（封面是唯一需要网络的信号） */
  function signatureOf(item, srcId) {
    var th = normalizeTitle(item && item.title);
    var dur = durSec(item && item.duration);
    var pic = (item && (item.pic || item.cover)) || '';
    var sig = {
      srcId: srcId || (item && item.sourceId) || null,
      id: item && item.id != null ? String(item.id) : null,
      th: th || null, dur: dur, ch: null, ph: null, coverUrl: pic || null,
    };
    if (!pic) return Promise.resolve(sig);
    return coverSignature(pic).then(function (cs) {
      if (cs) {
        sig.ch = cs.ch; sig.ph = cs.ph;
        sig.coverValid = !!cs.valid;
      }
      return sig;
    });
  }

  // ---------------- 索引 ----------------
  var idx = null;
  function load() {
    if (idx) return idx;
    var raw = null;
    try { raw = V.store.get(KEY); } catch (e) { raw = null; }
    if (raw && typeof raw === 'object' && raw.v === VER) idx = raw;
    else idx = { v: VER, cids: {}, byAlias: {}, byTh: {}, byCh: {} };
    if (!idx.cids) idx.cids = {};
    if (!idx.byAlias) idx.byAlias = {};
    if (!idx.byTh) idx.byTh = {};
    if (!idx.byCh) idx.byCh = {};
    return idx;
  }
  var saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      try { V.store.set(KEY, load()); } catch (e) { /* quota */ }
    }, 400);
  }
  function aliasKey(srcId, id) { return (srcId || '?') + ':' + String(id); }

  /* ---- v0.6.224：本地副本 × 在线视频的「标题唯一合并」----
   * 用户报「下载过的视频在角色页显示两张卡」。实测成因：本地文件名 = 站点标题
   * （下载器按标题命名），而 91n 详情**不带时长**（videoTable 的 duration 为 0）、
   * 本地封面又是本地截帧（≠ 源站封面）⇒ compare() 只剩 title 一个信号 ⇒ 按
   * 「≥2 信号」的铁律永不归并 ⇒ 同一个视频分裂成两个 cid、两个派生组：
   *   cid:传媒推特反差御姐娜娜（2 个本地副本, dur 47722）
   *   cid:c3366f7059（91n:51619 + 17c:253309, dur 2547）
   * ⇒ 角色页同标题两张卡。规则：只要**一侧是本地条目**（源为 local /
   * local-private / local:<...>）且规范化标题完全相同（≥ MIN_LOCAL_TITLE 字），
   * 就认同一内容（hits=1 也合并）；纯在线对仍要求 ≥2 信号。 */
  var LOCAL_SRC_RE = /^local(?:$|[-_:])/;
  var MIN_LOCAL_TITLE = 6;   // 规范化标题最短长度（防「第1集」这类短名误并）
  function isLocalSrc(src) { return !!src && LOCAL_SRC_RE.test(String(src)); }
  function aliasIsLocal(ak) { return isLocalSrc(String(ak || '').split(':')[0]); }
  function cidHasLocal(cid) {
    var g = idx && idx.cids && idx.cids[cid];
    return !!(g && (g.aliases || []).some(aliasIsLocal));
  }

  function pushMap(map, k, cid) {
    if (!k) return;
    var a = map[k] || (map[k] = []);
    if (a.indexOf(cid) < 0) a.push(cid);
  }
  function trimIndex() {
    var keys = Object.keys(idx.cids);
    if (keys.length <= MAX_CIDS) return 0;
    keys.sort(function (a, b) { return (idx.cids[a].updatedAt || 0) - (idx.cids[b].updatedAt || 0); });
    var drop = keys.slice(0, keys.length - MAX_CIDS), n = 0;
    drop.forEach(function (cid) {
      var g = idx.cids[cid];
      (g.aliases || []).forEach(function (ak) { if (idx.byAlias[ak] === cid) delete idx.byAlias[ak]; });
      Object.keys(idx.byTh).forEach(function (k) {
        var i = (idx.byTh[k] || []).indexOf(cid);
        if (i >= 0) idx.byTh[k].splice(i, 1);
        if (!idx.byTh[k].length) delete idx.byTh[k];
      });
      Object.keys(idx.byCh).forEach(function (k) {
        var i = (idx.byCh[k] || []).indexOf(cid);
        if (i >= 0) idx.byCh[k].splice(i, 1);
        if (!idx.byCh[k].length) delete idx.byCh[k];
      });
      delete idx.cids[cid];
      n++;
    });
    return n;
  }

  /** 组内不同标题数（用于封面复用度守卫） */
  function distinctTitlesOfCover(ch) {
    var l = idx.byCh[ch] || [], m = {};
    l.forEach(function (cid) { var g = idx.cids[cid]; if (g && g.th) m[g.th] = 1; });
    return Object.keys(m).length;
  }

  /** 两两判定：返回命中的有效信号数 + 命中了哪些 */
  function compare(a, b) {
    var hits = [];
    if (a.dur != null && b.dur != null && Math.abs(a.dur - b.dur) <= DUR_TOL) hits.push('dur');
    if (a.th && b.th && a.th === b.th) hits.push('title');
    if (a.ch && b.ch && a.ch === b.ch) hits.push('cover');
    return hits;
  }

  /** 把一个条目绑定到内容身份（返回 Promise<{cid, created, via}>）
   *  同一别名的并发 bind 合并成一次（扫描管线与调用方可能同时登记同一条目） */
  var inflight = {};
  function bind(item, srcId) {
    var sid = srcId || (item && item.sourceId) || null;
    var id = item && item.id != null ? String(item.id) : null;
    if (!sid || !id) return Promise.resolve({ cid: null, reason: 'no src/id' });
    var ak = aliasKey(sid, id);
    if (inflight[ak]) return inflight[ak];
    var p = doBind(item, sid, id, ak);
    inflight[ak] = p;
    var clear = function () { delete inflight[ak]; };
    p.then(clear, clear);
    p.then(scheduleLocalUnify, function () { /* noop */ });
    return p;
  }

  function doBind(item, sid, id, ak) {
    var ix = load();

    // 快路径：别名表已登记 → 补全缺失信号。
    // 已有封面哈希就**不再取字节**（coverCache 是会话内存，跨会话重启会空，
    // 不设这个闸门会对每个已登记条目重复拉一次封面）
    var known = ix.byAlias[ak];
    if (known && ix.cids[known]) {
      var g0 = ix.cids[known];
      var sigP = g0.ch
        ? Promise.resolve({
            th: normalizeTitle(item && item.title) || null,
            dur: durSec(item && item.duration),
            ch: null, ph: null, coverValid: undefined,
          })
        : signatureOf(item, sid);
      return sigP.then(function (sig) {
        var g = ix.cids[known];
        if (!g.th && sig.th) g.th = sig.th;
        if (g.dur == null && sig.dur != null) g.dur = sig.dur;
        if (!g.ch && sig.ch) g.ch = sig.ch;
        if (!g.ph && sig.ph) g.ph = sig.ph;
        if (g.chValid === undefined) g.chValid = !!(sig.coverValid);
        g.updatedAt = Date.now();
        pushMap(ix.byTh, g.th, known);
        pushMap(ix.byCh, g.ch, known);
        save();
        return { cid: known, created: false, via: ['alias'], sig: sig };
      });
    }

    return signatureOf(item, sid).then(function (sig) {
      // 它自己要有效：至少要有一个有效信号才值得进索引
      var selfValid = (sig.dur != null) || !!sig.th || (sig.ch && sig.coverValid);
      if (!selfValid) return { cid: null, reason: 'no valid signal', sig: sig };

      // 候选：标题哈希命中 ∪ 封面哈希命中（时长只是比较项，不做索引键——桶会爆）
      var cands = {};
      (ix.byTh[sig.th] || []).forEach(function (c) { cands[c] = 1; });
      if (sig.ch) {
        // 封面复用度守卫：同一封面字节被 ≥COVER_MAX_TITLES 个不同标题共用 → 不作为证据
        if (distinctTitlesOfCover(sig.ch) >= COVER_MAX_TITLES) sig.ch = null;
        else (ix.byCh[sig.ch] || []).forEach(function (c) { cands[c] = 1; });
      }

      var best = null, bestHits = [];
      var me = { dur: sig.dur, th: sig.th, ch: sig.coverValid ? sig.ch : null };
      Object.keys(cands).forEach(function (cid) {
        var g = ix.cids[cid];
        if (!g) return;
        // 有效信号才参与比较：组内封面若未证明有效（无 chValid 字段则回退看 phash）→ 该信号不算命中
        var gCh = (g.chValid === undefined)
          ? ((g.ph && phashInfoValid(g.ph)) ? g.ch : null)
          : (g.chValid ? g.ch : null);
        var hits = compare(me, { dur: g.dur, th: g.th, ch: gCh });
        // ★ v0.6.224：本地副本 ↔ 在线视频放宽到「标题唯一命中」（见上方注释）
        var need = 2;
        if (hits.indexOf('title') >= 0 && sig.th && String(sig.th).length >= MIN_LOCAL_TITLE
            && (isLocalSrc(sid) || cidHasLocal(cid))) need = 1;
        if (hits.length >= need && hits.length > bestHits.length) { best = cid; bestHits = hits; }
      });

      var cid;
      if (best) {
        cid = best;
        var g2 = ix.cids[cid];
        if (!g2.th && sig.th) g2.th = sig.th;
        if (g2.dur == null && sig.dur != null) g2.dur = sig.dur;
        if (!g2.ch && sig.ch) g2.ch = sig.ch;
        if (!g2.ph && sig.ph) g2.ph = sig.ph;
        if (g2.chValid === undefined) g2.chValid = !!(sig.coverValid);
        if (sig.title && !g2.title) g2.title = String(item.title || '').slice(0, 60);
        if (g2.aliases.indexOf(ak) < 0) {
          g2.aliases.push(ak);
          if (g2.aliases.length > MAX_ALIAS) g2.aliases.shift();
        }
        g2.updatedAt = Date.now();
      } else {
        cid = 'cid:' + (sig.ch ? sig.ch.slice(0, 10) : (sig.th ? sig.th.slice(0, 10) : String(Date.now())));
        if (ix.cids[cid]) cid += ':' + Math.random().toString(36).slice(2, 6);   // 哈希撞了就避让
        ix.cids[cid] = {
          th: sig.th, dur: sig.dur, ch: sig.ch, ph: sig.ph,
          chValid: !!(sig.coverValid),
          title: String((item && item.title) || '').slice(0, 60),
          aliases: [ak], updatedAt: Date.now(),
        };
      }
      ix.byAlias[ak] = cid;
      pushMap(ix.byTh, ix.cids[cid].th, cid);
      pushMap(ix.byCh, ix.cids[cid].ch, cid);
      trimIndex();
      save();
      return { cid: cid, created: !best, via: bestHits, sig: sig };
    });
  }

  /** 只读查询（不触发网络）：按 src:id 或按条目已知的 th/ch/dur 找 cid */
  function lookup(srcId, id) {
    var ix = load();
    var cid = ix.byAlias[aliasKey(srcId, id)];
    return cid && ix.cids[cid] ? { cid: cid, group: ix.cids[cid] } : null;
  }

  /** ★ v0.6.195 用户需求：**把一个别名强制挂到既有 cid**（不做信号比对）。
   *  用途 = 下载完成后的自动聚合：本地副本（local:<名>:<ts>）与原站条目
   *  （<源>:<id>）在身份层合流 → aggregations 的派生组自动出现两个成员
   *  （「这个视频的原数据源与本地视频」自动聚合），无需用户手动合并。
   *  与 doBind 的区别：doBind 要求「两个有效信号相同」才归并；下载场景下本地
   *  条目的时长/封面与源站不一定对得上（转码/截帧），比对可能失败，而调用方
   *  **已经知道**两者是同一视频（就是它下的），故走强制挂靠。
   *  返回 cid（失败返回 null：srcId/id/cid 缺失或 cid 不存在）。 */
  function linkAlias(srcId, id, cid) {
    if (!srcId || id == null || !cid) return null;
    var ix = load();
    if (!ix.cids[cid]) return null;
    var ak = aliasKey(srcId, id);
    var prev = ix.byAlias[ak];
    if (prev && prev !== cid) {
      // 该别名此前挂在别的 cid 上：先从旧组摘掉（同一别名不能两处引用）
      var pg = ix.cids[prev];
      if (pg) {
        var i = (pg.aliases || []).indexOf(ak);
        if (i >= 0) pg.aliases.splice(i, 1);
        pg.updatedAt = Date.now();
      }
    }
    ix.byAlias[ak] = cid;
    var g = ix.cids[cid];
    if (!g.aliases) g.aliases = [];
    if (g.aliases.indexOf(ak) < 0) g.aliases.push(ak);
    // 上限与 doBind 同（超出从头淘汰），顺手清掉被淘汰别名的反向表
    while (g.aliases.length > MAX_ALIAS) {
      var drop = g.aliases.shift();
      if (ix.byAlias[drop] === cid) delete ix.byAlias[drop];
    }
    g.updatedAt = Date.now();
    save();
    return cid;
  }

  /** 别名表 → byTh/byCh 重建（合并 cid 后必须重建：旧键还指向已删除的 cid） */
  function rebuildMaps(ix) {
    ix.byTh = {};
    ix.byCh = {};
    Object.keys(ix.cids).forEach(function (cid) {
      var g = ix.cids[cid];
      pushMap(ix.byTh, g.th, cid);
      pushMap(ix.byCh, g.ch, cid);
    });
  }

  /** v0.6.224：存量自愈——把「同一规范化标题」且至少一侧是本地副本的多个 cid
   *  并成一个。新条目在 doBind 里已按标题宽松合并，但**历史数据**里两个 cid
   *  已经各自存在（本地先建、在线后建或反之），必须主动扫一遍才能修好用户
   *  已经看到的「两张卡」。主 cid 选取：别名多者优先，并列取含在线别名者
   *  （于是组卡落在在线成员上，组详情里本地副本仍在第二排）。
   *  返回合并掉的 cid 个数（0 = 无变化）。 */
  function unifyLocalCids() {
    var ix = load();
    var merged = 0;
    lastUnify = [];
    Object.keys(ix.byTh || {}).forEach(function (th) {
      if (!th || String(th).length < MIN_LOCAL_TITLE) return;
      var cids = (ix.byTh[th] || []).filter(function (c) { return !!ix.cids[c]; });
      if (cids.length < 2) return;
      if (!cids.some(cidHasLocal)) return;
      cids.sort(function (a, b) {
        var ga = ix.cids[a], gb = ix.cids[b];
        var la = (ga.aliases || []).length, lb = (gb.aliases || []).length;
        if (la !== lb) return lb - la;
        var oa = (ga.aliases || []).some(function (k) { return !aliasIsLocal(k); }) ? 1 : 0;
        var ob = (gb.aliases || []).some(function (k) { return !aliasIsLocal(k); }) ? 1 : 0;
        return ob - oa;
      });
      var main = cids[0];
      cids.slice(1).forEach(function (loser) {
        var gl = ix.cids[loser];
        if (!gl) return;
        lastUnify.push({ main: main, loser: loser, mainAlias: (ix.cids[main].aliases || [])[0] || null });
        (gl.aliases || []).slice().forEach(function (ak) {
          var parts = String(ak).split(':');
          var sid = parts.shift();
          linkAlias(sid, parts.join(':'), main);
        });
        var gm = ix.cids[main];
        if (gm) {   // 只补空缺信号（主 cid 已有的不动）
          if (gm.dur == null && gl.dur != null) gm.dur = gl.dur;
          if (!gm.ch && gl.ch) { gm.ch = gl.ch; gm.chValid = gl.chValid; }
          if (!gm.ph && gl.ph) gm.ph = gl.ph;
          if (!gm.title && gl.title) gm.title = gl.title;
        }
        delete ix.cids[loser];
        Object.keys(ix.byAlias).forEach(function (k) { if (ix.byAlias[k] === loser) delete ix.byAlias[k]; });
        merged++;
      });
    });
    if (merged) { rebuildMaps(ix); save(); }
    return merged;
  }

  /** 绑定后节流自愈（60s 一次）：一有新别名就可能有「本地/在线各一个 cid」的
   *  分叉需要合并；扫全表 byTh（数千键）开销可忽略，但不必每次 bind 都扫。 */
  var unifyAt = 0;
  var unifyBusy = false;
  var lastUnify = [];   // 最近一次合并的 {main, loser, mainAlias} 对（迁移组引用用）
  function scheduleLocalUnify() {
    var now = Date.now();
    if (unifyBusy || now - unifyAt < 60000) return;
    unifyAt = now;
    unifyBusy = true;
    setTimeout(function () {
      unifyBusy = false;
      var n = 0;
      try { n = unifyLocalCids(); } catch (e) { /* noop */ }
      if (!n || !V.aggregations) return;
      // 组引用迁移：旧组 grp:<loserCid> 上的收藏/待看/黑名单/角色状态转到
      // 新组 grp:<mainCid>（否则用户对旧组卡的状态会变成指向不存在的组）。
      // 迁移前必须先让新派生组落地（groupOf → buildDerived 写 map.groups）。
      lastUnify.forEach(function (p) {
        var parts = String(p.mainAlias || '').split(':');
        var ms = parts.shift();
        try { if (ms) V.aggregations.groupOf(ms, parts.join(':')); } catch (e1) { /* noop */ }
        if (V.aggregations.migrateStates) {
          try { V.aggregations.migrateStates('grp:' + p.main, ['grp:' + p.loser]); } catch (e2) { /* noop */ }
        }
      });
      try { V.aggregations.notify(); } catch (e3) { /* noop */ }
    }, 0);
  }
  function group(cid) { var ix = load(); return ix.cids[cid] || null; }
  function aliasesOf(cid) { var g = group(cid); return g ? (g.aliases || []).slice() : []; }
  function stats() {
    var ix = load();
    var cids = Object.keys(ix.cids);
    var multi = 0, max = 0;
    cids.forEach(function (c) { var n = (ix.cids[c].aliases || []).length; if (n > 1) multi++; if (n > max) max = n; });
    return {
      cids: cids.length, aliases: Object.keys(ix.byAlias).length,
      multiAlias: multi, maxAlias: max,
      byTh: Object.keys(ix.byTh).length, byCh: Object.keys(ix.byCh).length,
      coverCached: Object.keys(coverCache).length,
    };
  }
  /** 清空索引（设置页/排障用） */
  function reset() {
    idx = { v: VER, cids: {}, byAlias: {}, byTh: {}, byCh: {} };
    coverCache = {};
    try { V.store.set(KEY, idx); } catch (e) { /* noop */ }
    return true;
  }

  V.contentId = {
    KEY: KEY,
    normalizeTitle: normalizeTitle,
    durSec: durSec,
    phashInfoValid: phashInfoValid,
    coverSignature: coverSignature,
    signatureOf: signatureOf,
    compare: compare,
    bind: bind,
    lookup: lookup,
    linkAlias: linkAlias,   // v0.6.195：强制挂别名（下载后自动聚合用）
    unifyLocalCids: unifyLocalCids,   // v0.6.224：本地↔在线 同标题分叉合并（存量自愈）
    isLocalSrc: isLocalSrc,
    group: group,
    aliasesOf: aliasesOf,
    stats: stats,
    reset: reset,
    /** 绑定但不抛错（供扫描管线 fire-and-forget 调） */
    bindQuiet: function (item, srcId) {
      return bind(item, srcId).catch(function (e) {
        try { console.warn('[vshell] contentId.bind 失败：', (e && e.message) || e); } catch (e2) {}
        return { cid: null, error: String((e && e.message) || e) };
      });
    },
  };
})();
