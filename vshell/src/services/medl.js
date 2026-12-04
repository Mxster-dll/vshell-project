/* ============================================================
 * medl — 媒体直链下载引擎（Media Direct-Link Downloader）
 * v0.5.6 第二十八轮（用户需求：FetchV 式下载引擎）
 *
 * ⚠️ 设计约束（用户明确要求，勿改）：
 * **不使用网站提供的下载引擎/下载接口/解析接口**——如 B 站的
 * playurl/wbi 下载接口、各站的"获取下载地址"API 等一律不碰；
 * 引擎只做两件事：**直接对媒体 URL（video 元素的 src / 用户
 * 粘贴的网址）发起 HTTP 下载** + **m3u8 播放列表解析与分片
 * 合并转 MP4**。因此本引擎对任何直链视频网站通用，不受站点
 * 下载接口限制（下载不了 B 站的 MSE 流是特性不是缺陷）。
 *
 * 能力：
 *  - m3u8 → MP4：解析 m3u8（master/media 两级）→ 多线程并发
 *    下载分片 → TS 分片经 mux.js transmux 为 fMP4、fMP4 分片
 *    原样 → 按序喂 mp4box 合并 → 保存 .mp4（含音轨）
 *  - 直链 → 单文件：并发 Range 分块（多线程）流式写盘
 *
 * 多线程：m3u8 分片并发（默认 6 路）；直链 Range 分块并发
 * （默认 6 路，块 1MB）。AES-128 加密 m3u8 暂不支持（报错）。
 *
 * ⚠️ v0.6.160（用户反馈「kkav/17c 的下载功能有问题」的真因）：本引擎的媒体
 * 请求**不能带凭证**。这些 CDN 只回 `Access-Control-Allow-Origin: *`，而
 * `credentials:'include'` 遇到通配符 ACAO 会被浏览器直接判 CORS 失败——
 * 表现就是任务 0% 立刻 failed、错误 `Failed to fetch`（旧代码五处都写了
 * `credentials:'include'`）。媒体地址本身是预签名的（auth_key / token 在
 * URL 里），不需要 cookie，故一律用 `credentials:'same-origin'`（= 默认值）。
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  var CONCURRENCY = 6;          // 默认并发路数
  var CHUNK = 1024 * 1024;      // 直链分块大小（1MB）
  var HLS_RE = /\.m3u8(\?|#|$)/i;

  /* ---------- m3u8 解析 ---------- */
  /** 解析 m3u8 文本 → {type, variants, segments, map, key}
   *  segments: [{uri, duration, disc}]；variants: [{uri, bandwidth, resolution}]
   *  master（含 #EXT-X-STREAM-INF）→ variants；media → segments */
  function parseM3u8(text, baseUrl) {
    var out = { type: 'media', variants: [], segments: [], map: null, key: null, unsupportedKey: null, mediaSequence: 0 };
    if (!text) return out;
    var lines = String(text).split(/\r?\n/);
    var cur = null;               // 当前 EXTINF 片段的 duration
    var variant = null;
    var curKey = null;            // 当前生效的 #EXT-X-KEY（作用于其后的分片）
    var seq = 0;                  // 分片序号（AES-128 无显式 IV 时用它当 IV）
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
        variant = { uri: null, bandwidth: 0, resolution: '' };
        var m = line.match(/BANDWIDTH=(\d+)/i);
        if (m) variant.bandwidth = parseInt(m[1], 10) || 0;
        m = line.match(/RESOLUTION=([\dx]+)/i);
        if (m) variant.resolution = m[1];
        out.type = 'master';
        continue;
      }
      if (line.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) {
        m = line.match(/#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i);
        if (m) { out.mediaSequence = parseInt(m[1], 10) || 0; seq = out.mediaSequence; }
        continue;
      }
      if (line.indexOf('#EXT-X-MAP:') === 0) {
        m = line.match(/URI="([^"]+)"/i);
        // v0.6.160：map 也可能被 AES-128 加密 → 记下 uri + 当时的密钥
        if (m) out.map = { uri: resolveUrl(m[1], baseUrl), key: curKey, seq: seq };
        continue;
      }
      if (line.indexOf('#EXT-X-KEY:') === 0) {
        m = line.match(/METHOD=([^,]+)/i);
        var method = m ? m[1].trim().toUpperCase() : '';
        if (!method || method === 'NONE') {
          curKey = null;
        } else {
          var um = line.match(/URI="([^"]+)"/i);
          var im = line.match(/IV=0x([0-9A-Fa-f]+)/i);
          curKey = {
            method: method,
            uri: um ? resolveUrl(um[1], baseUrl) : null,
            iv: im ? im[1] : null,
            seq: seq,
          };
          // AES-128 之外的（SAMPLE-AES / SAMPLE-AES-CTR）仍不支持
          if (method !== 'AES-128' && !out.unsupportedKey) out.unsupportedKey = method;
        }
        out.key = curKey;
        continue;
      }
      if (line.indexOf('#EXTINF:') === 0) {
        m = line.match(/#EXTINF:\s*([\d.]+)/i);
        cur = m ? parseFloat(m[1]) : 0;
        continue;
      }
      if (line.charAt(0) === '#') continue;
      // 资源行
      if (variant) {
        variant.uri = resolveUrl(line, baseUrl);
        out.variants.push(variant);
        variant = null;
      } else {
        out.segments.push({ uri: resolveUrl(line, baseUrl), duration: cur || 0, key: curKey, seq: seq });
        cur = null;
        seq++;
      }
    }
    return out;
  }
  function resolveUrl(u, base) {
    if (!base) return u;
    if (/^(https?:|blob:|data:)/i.test(u)) return u;   // 绝对 URL 原样（含 blob:）
    if (u.charAt(0) === '/') {
      var m = base.match(/^https?:\/\/[^/]+/i);
      return (m ? m[0] : '') + u;
    }
    var slash = base.lastIndexOf('/');
    return (slash >= 0 ? base.slice(0, slash + 1) : base) + u;
  }

  /* ---------- 直链并发分块下载 ---------- */
  /** 多线程 Range 分块拉取整个资源 → 返回 {total, chunks:[{start,data}]}；
   *  供 _testFetchChunks 与下载复用（不写盘，仅网络层） */
  async function fetchChunks(url, opts) {
    var concurrency = (opts && opts.concurrency) || CONCURRENCY;
    var signal = opts && opts.signal;
    var probe = await fetch(url, { credentials: 'same-origin', signal: signal });
    if (!probe.ok) throw new Error('HTTP ' + probe.status + ' ' + probe.statusText);
    var total = Number(probe.headers.get('Content-Length'));
    if (!total) {
      // 无 Content-Length：整流下载（不分块）
      var whole = await probe.arrayBuffer();
      return { total: whole.byteLength, chunks: [{ start: 0, data: whole }] };
    }
    var chunks = [];
    var next = 0;
    var active = 0;
    var fail = null;
    await new Promise(function (resolve) {
      function pump() {
        while (active < concurrency && next < total) {
          var start = next;
          var end = Math.min(total - 1, start + CHUNK - 1);
          next = end + 1;
          active++;
          (function (st, en) {
            fetch(url, { credentials: 'same-origin', headers: { Range: 'bytes=' + st + '-' + en }, signal: signal })
              .then(function (r) {
                if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
                return r.arrayBuffer();
              })
              .then(function (buf) {
                chunks.push({ start: st, data: buf });
              })
              .catch(function (e) { fail = e; })
              .then(function () {
                active--;
                if (fail) { resolve(); return; }
                if (next < total || active === 0) pump();
                if (next >= total && active === 0) resolve();
              });
          })(start, end);
        }
      }
      pump();
    });
    if (fail) throw fail;
    chunks.sort(function (a, b) { return a.start - b.start; });
    return { total: total, chunks: chunks };
  }

  /* ---------- m3u8 下载：分片并发 → transmux → mp4box 合并 ---------- */
  /** 转 ArrayBuffer（mp4box.appendBuffer 内部用 DataView，拒收 Uint8Array——
   *  mux.js 的 segment.data 是 Uint8Array，真实 TS 流必须转换） */
  function toAB(x) {
    if (!x) return x;
    if (x instanceof ArrayBuffer) return x;
    if (x.buffer instanceof ArrayBuffer) {
      return x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength);
    }
    return x;
  }
  /** 把 fMP4 片段（initSegment + data）提交给 mp4box。
   *  坑1：mp4box.appendBuffer 的 buffer **必须带 fileStart 属性**（否则
   *  'Buffer must have a fileStart property'）；appendBuffer 返回值是
   *  下一个 buffer 应使用的 fileStart（官方 remux demo 用法）
   *  坑2：appendBuffer 拒收 Uint8Array（DataView 构造失败）——先 toAB */
  var fstart = 0;
  function appendFrag(box, initSeg, data) {
    if (initSeg) {
      initSeg = toAB(initSeg);
      initSeg.fileStart = fstart;
      var next = box.appendBuffer(initSeg);
      fstart = (typeof next === 'number' ? next : fstart + initSeg.byteLength);
    }
    if (data) {
      data = toAB(data);
      data.fileStart = fstart;
      var next2 = box.appendBuffer(data);
      fstart = (typeof next2 === 'number' ? next2 : fstart + data.byteLength);
    }
  }
  /** TS 分片 → mux.js transmux → {initSeg, data}（fMP4）。
   *  ⚠️ 只能用于**单分片**兜底：mux.js 是流式转码器，逐片调用时尾部不完整分片会产不出
   *  data（v0.6.190 前的「transmux 失败」根因）；正常路径见 m3u8ToMp4 的单实例流式。 */
  function tsToFrag(tsBuf) {
    var Transmuxer = (window.muxjs && window.muxjs.mp4 && window.muxjs.mp4.Transmuxer) || null;
    if (!Transmuxer) throw new Error('mux.js 未加载（TS 分片需要 transmuxer）');
    var out = null;
    var tx = new Transmuxer({ keepOriginalTimestamps: true });
    tx.on('data', function (seg) {
      out = seg;
    });
    tx.push(new Uint8Array(tsBuf));
    tx.flush();
    if (!out || !out.data) throw new Error('transmux 失败');
    return { initSeg: out.initSegment || null, data: out.data };
  }
  /** 下载单个 m3u8 分片（重试 2 次） */
  async function fetchSeg(uri, signal) {
    var lastErr = null;
    for (var tryN = 0; tryN < 3; tryN++) {
      try {
        var r = await fetch(uri, { credentials: 'same-origin', signal: signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.arrayBuffer();
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('分片下载失败：' + uri);
  }
  /** 取一个分片（v0.6.160：按 #EXT-X-KEY 需要时做 AES-128 解密） */
  async function segData(seg, signal, keyCache) {
    var buf = await fetchSeg(seg.uri, signal);
    if (seg && seg.key && seg.key.method === 'AES-128') {
      return await decryptAes128(buf, seg.key, signal, keyCache || {});
    }
    return buf;
  }
  function isTs(buf) {
    if (!buf || buf.byteLength < 188) return false;
    var u = new Uint8Array(buf);
    return u[0] === 0x47 && (u[188] === 0x47 || buf.byteLength <= 188);
  }

  /* ---------- AES-128 分片解密（v0.6.160） ----------
   * 站点给 HLS 分片做 AES-128 加密时，播放端（hls.js）会自己取
   * #EXT-X-KEY 的 URI 解密；下载引擎过去直接抛「AES-128 加密流暂不支持」
   * （17c 的下载就死在这里）。这里用 WebCrypto 补齐：AES-128-CBC +
   * PKCS7（WebCrypto 的 AES-CBC 自带去填充与校验）。IV 显式给出就用，
   * 否则按规范用分片序号（大端 128 位）。 */
  async function aesKeyBytes(keyInfo, signal, cache) {
    if (!keyInfo || !keyInfo.uri) throw new Error('AES-128 缺少密钥 URI');
    if (cache[keyInfo.uri]) return cache[keyInfo.uri];
    var r = await fetch(keyInfo.uri, { credentials: 'same-origin', signal: signal });
    if (!r.ok) throw new Error('密钥 HTTP ' + r.status);
    var raw = await r.arrayBuffer();
    if (raw.byteLength !== 16) throw new Error('密钥长度异常：' + raw.byteLength);
    cache[keyInfo.uri] = raw;
    return raw;
  }
  function ivFromKey(keyInfo, seqHint) {
    var iv = new Uint8Array(16);
    var hex = keyInfo && keyInfo.iv;
    if (hex && hex.length >= 32) {
      for (var i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
      return iv;
    }
    var n = (keyInfo && typeof keyInfo.seq === 'number') ? keyInfo.seq
      : (typeof seqHint === 'number' ? seqHint : 0);
    for (var j = 15; j >= 0 && n > 0; j--) { iv[j] = n & 0xff; n = Math.floor(n / 256); }
    return iv;
  }
  async function decryptAes128(buf, keyInfo, signal, cache) {
    if (!(window.crypto && window.crypto.subtle)) throw new Error('AES-128 解密需要 WebCrypto');
    var raw = await aesKeyBytes(keyInfo, signal, cache);
    var key = await window.crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
    return await window.crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFromKey(keyInfo) }, key, buf);
  }

  /** 下载 m3u8 并转 MP4（纯网络+合并，**不写盘**——写盘由 download 负责）。
   *  返回 {bytes, buffer, totalInput, segments} */
  async function m3u8ToMp4(playlistUrl, opts) {
    var onProgress = opts && opts.onProgress;
    var signal = opts && opts.signal;
    var resp = await fetch(playlistUrl, { credentials: 'same-origin', signal: signal });
    if (!resp.ok) throw new Error('m3u8 HTTP ' + resp.status);
    var text = await resp.text();
    var parsed = parseM3u8(text, playlistUrl);
    var keyCache = {};                 // v0.6.160：密钥 URI → 字节（多分片共用）
    if (parsed.unsupportedKey) throw new Error('不支持的加密方式：' + parsed.unsupportedKey);
    var segs = parsed.segments;
    var initInfo = parsed.map;
    var mpUrl = playlistUrl;
    if (parsed.type === 'master') {
      // 选最高带宽清晰度
      var best = null;
      for (var i = 0; i < parsed.variants.length; i++) {
        if (!best || parsed.variants[i].bandwidth > best.bandwidth) best = parsed.variants[i];
      }
      if (!best) throw new Error('master 无可用清晰度');
      mpUrl = best.uri;
      var r2 = await fetch(mpUrl, { credentials: 'same-origin', signal: signal });
      if (!r2.ok) throw new Error('媒体列表 HTTP ' + r2.status);
      var t2 = await r2.text();
      parsed = parseM3u8(t2, mpUrl);
      if (parsed.unsupportedKey) throw new Error('不支持的加密方式：' + parsed.unsupportedKey);
      segs = parsed.segments;
      initInfo = parsed.map;
    }
    if (!segs.length) throw new Error('播放列表没有分片');
    // 分片并发下载（多线程）
    var concurrency = (opts && opts.concurrency) || CONCURRENCY;
    var bufs = new Array(segs.length);
    var nextIdx = 0;
    var failErr = null;
    await new Promise(function (resolve) {
      var active = 0;
      function pump() {
        while (active < concurrency && nextIdx < segs.length) {
          var idx = nextIdx++;
          active++;
          // 闭包捕获 idx（var 提升竞态：并发回调共享最后值 → bufs 大量 undefined）
          (function (ix) {
            segData(segs[ix], signal, keyCache).then(function (b) {
              bufs[ix] = b;
              // ⚠️ 这里的回调契约是 (done, total, phase)——download() 会换算成百分比
              // （分片占 0-92%，合并占 92-100%），别「顺手」改成 (pct, bytes)：v0.6.190
              // 的开发中一度这么改，结果 done/total 变成 pct/bytes → 进度条恒 0%。
              if (onProgress) onProgress(bufs.filter(Boolean).length, segs.length, '分片');
            }).catch(function (e) { failErr = e; }).then(function () {
              active--;
              if (failErr) { resolve(); return; }
              if (nextIdx < segs.length || active === 0) pump();
              if (nextIdx >= segs.length && active === 0) resolve();
            });
          })(idx);
        }
      }
      pump();
    });
    if (failErr) throw failErr;
    var bytes = 0;
    for (var k = 0; k < bufs.length; k++) bytes += bufs[k].byteLength;
    // init 片段（#EXT-X-MAP，fMP4 流；v0.6.160：map 也可能被 AES-128 加密）
    var initBuf = null;
    if (initInfo && initInfo.uri) {
      initBuf = await fetchSeg(initInfo.uri, signal);
      if (initInfo.key && initInfo.key.method === 'AES-128') {
        initBuf = await decryptAes128(initBuf, initInfo.key, signal, keyCache);
      }
    }
    var pendingInit = initBuf;
    var segCount = bufs.length;      // 输出分片数会变（流式合并），保留输入段数供返回
    // 全部分片归一为 fMP4。
    // v0.6.190（用户报「transmux 失败」）：mux.js 的 Transmuxer 是**流式**转码器，
    // 不是「单分片转码器」——原实现给每个分片新建一个 Transmuxer，末尾那个不完整的
    // 分片（只有半个 PES/GOP，凑不出完整访问单元）就产不出 data → tsToFrag 抛
    // 「transmux 失败」→ **整条下载在 99% 处失败**。实测 91n 的 HLS 246 个分片里
    // #245 只有 47KB（正常 1~2MB），逐片转码必失败；顺序推进同一个 Transmuxer 则能
    // 接着上一段继续输出（实测 #240..#245 一起产出 3.1MB）。故**全 TS 流走单实例
    // 流式**；万一是混合流（TS + fMP4 混排，极罕见）保留逐片兜底并容忍尾部失败。
    var allTs = true;
    for (var t0 = 0; t0 < bufs.length; t0++) { if (!isTs(bufs[t0])) { allTs = false; break; } }
    if (allTs) {
      var TxCtor = (window.muxjs && window.muxjs.mp4 && window.muxjs.mp4.Transmuxer) || null;
      if (!TxCtor) throw new Error('mux.js 未加载（TS 分片需要 transmuxer）');
      var streamTx = new TxCtor({ keepOriginalTimestamps: true });
      var chunks = [];
      streamTx.on('data', function (seg) {
        if (!pendingInit && seg.initSegment) pendingInit = seg.initSegment;
        if (seg.data) chunks.push(seg.data);
      });
      for (var sj = 0; sj < bufs.length; sj++) {
        // 单个分片解析异常不再致命：流式已产出的 fragment 仍然有效
        try { streamTx.push(new Uint8Array(bufs[sj])); } catch (eTx) { /* noop */ }
      }
      try { streamTx.flush(); } catch (eFlush) { /* noop */ }
      if (!chunks.length) throw new Error('transmux 失败');
      bufs = chunks;
    } else {
      var converted = 0;
      for (var j = 0; j < bufs.length; j++) {
        if (!isTs(bufs[j])) continue;          // 已是 fMP4 分片 → 原样保留
        try {
          var frag = tsToFrag(bufs[j]);
          if (!pendingInit && frag.initSeg) pendingInit = frag.initSeg;
          bufs[j] = frag.data;
          converted++;
        } catch (eSeg) {
          // 尾部不完整分片：丢掉它（缺的只是末尾零点几秒）好过整条下载失败
          bufs[j] = new Uint8Array(0);
        }
      }
      if (!converted) throw new Error('transmux 失败');
    }
    // 合并输出：initSegment + 各媒体分片按序拼接（fMP4 序列即合法 MP4——
    // moof 内 trun.data_offset 相对自身 moof 起始，整体平移不破坏偏移）。
    // mp4box 0.5.x 的 save/write 只输出顶层盒子（ftyp+moov），分片 mdat 已
    // 被 processSamples 消费，无法重排——故不用它做合并。
    var parts = [];
    var outLen = 0;
    if (pendingInit) {
      var pi = toAB(pendingInit);
      parts.push(pi);
      outLen += pi.byteLength;
    }
    for (var p = 0; p < bufs.length; p++) {
      var part = toAB(bufs[p]);
      parts.push(part);
      outLen += part.byteLength;
    }
    if (!outLen) throw new Error('MP4 合并失败（输出为空） segments=' + bufs.length);
    var outBuf = new ArrayBuffer(outLen);
    var vu = new Uint8Array(outBuf);
    var off = 0;
    for (var q = 0; q < parts.length; q++) {
      vu.set(new Uint8Array(parts[q]), off);
      off += parts[q].byteLength;
    }
    if (onProgress) onProgress(1, 1, '合并');
    return { bytes: outLen, buffer: outBuf, totalInput: bytes, segments: segCount };
  }

  /* ---------- 直链「边下边写」（v0.6.160） ---------- */
  /** 单连接流式下载：按 4MB 粒度落盘并逐块上报进度。
   *  为什么不用 fetchChunks（多线程 Range 分块）：
   *   ① Content-Range 不是 CORS 安全响应头 → 跨域拿不到总长，分块无从下手；
   *   ② 旧实现把全部块先拉进内存、再一次性写盘 → 整个下载期间进度恒 0
   *      （用户看到的就是「卡在 0%」），大文件还会把内存吃满。
   *  Content-Length 是安全响应头（跨域可读）→ 用它算百分比。 */
  async function streamToWriter(url, writer, opts) {
    var signal = opts && opts.signal;
    var onProgress = opts && opts.onProgress;
    var FLUSH = 4 * 1024 * 1024;      // 每 4MB 落盘一次
    var resp = await fetch(url, { credentials: 'same-origin', signal: signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + resp.statusText);
    var total = Number(resp.headers.get('Content-Length'));
    if (!isFinite(total) || total <= 0) total = 0;
    var reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    if (!reader) {
      var whole = await resp.arrayBuffer();
      await writer.write(whole, 0);
      if (onProgress) onProgress(100, whole.byteLength, whole.byteLength);
      return { bytes: whole.byteLength };
    }
    var buf = new Uint8Array(FLUSH);
    var fill = 0, off = 0;
    async function flush() {
      if (!fill) return;
      await writer.write(buf.buffer.slice(0, fill), off);
      off += fill;
      fill = 0;
      if (onProgress) onProgress(total ? Math.min(99, Math.round(off / total * 100)) : 0, off, total || 0);
    }
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      var v = r.value;
      var i = 0;
      while (i < v.length) {
        var room = FLUSH - fill;
        var take = Math.min(room, v.length - i);
        buf.set(v.subarray(i, i + take), fill);
        fill += take; i += take;
        if (fill === FLUSH) await flush();
      }
    }
    await flush();
    if (onProgress) onProgress(100, off, total || off);
    return { bytes: off };
  }

  /* ---------- 对外下载入口 ---------- */
  /** 下载任意媒体 URL：
   *   m3u8 → 分片并发 → transmux/合并 → MP4
   *   直链 → 并发 Range 分块 → 流式写盘（保持原容器）
   *   onProgress(pct 0-100, bytes, total)——bytes/total 仅直链分支有
   *   （m3u8 分支传 null）；opts.signal 支持取消（AbortController）
   *   opts.dir（v0.6.135）：记忆的下载目录句柄 → 直接写进去、不弹保存框
   *   返回 {bytes, kind, handle} 或 null（用户取消）；handle = 写出的文件句柄
   *   （调用方据此把下载结果登记为本地视频，无需复制内容） */
  async function download(url, opts) {
    var onProgress = opts && opts.onProgress;
    var name = opts && opts.name;
    var signal = opts && opts.signal;
    var dir = opts && opts.dir;
    // v0.6.159：调用方（详情页下载按钮）可显式声明这是 HLS——acfun 的 HLS 地址
    // 不带 .m3u8 后缀（.../xxx-hls_720p），只靠后缀判定会把它当直链下载，
    // 结果把「播放列表文本」当视频存下来。
    var wantHls = !!(opts && opts.hls) || HLS_RE.test(url || '');
    if (wantHls) {
      var out = await m3u8ToMp4(url, {
        concurrency: opts && opts.concurrency,
        signal: signal,
        onProgress: function (done, total, phase) {
          if (onProgress && total) {
            var base = phase === '合并' ? 92 : 0;
            var span = phase === '合并' ? 8 : 92;
            onProgress(Math.round(base + (done / total) * span), null, null);
          }
        },
      });
      var fname = (name || 'video') + '.mp4';
      var writer = (dir && V.fswriter.createDirWriter)
        ? V.fswriter.createDirWriter(dir, fname)
        : await V.fswriter.pickSaveFile(fname);
      if (!writer) return null;
      try {
        await writer.write(out.buffer, 0);
        await writer.close();
        return { bytes: out.bytes, kind: 'm3u8', segments: out.segments, handle: await writer.fileHandle() };
      } catch (e) {
        try { await writer.abort(); } catch (e2) { /* noop */ }
        throw e;
      }
    }
    // 直链：边下边写（v0.6.160；旧实现先全量入内存再写盘 → 进度恒 0）
    var ext = (url.match(/\.([a-z0-9]{2,5})(\?|#|$)/i) || [])[1] || 'mp4';
    var wname = (name || 'video') + '.' + ext.toLowerCase();
    var w = (dir && V.fswriter.createDirWriter)
      ? V.fswriter.createDirWriter(dir, wname)
      : await V.fswriter.pickSaveFile(wname);
    if (!w) return null;
    try {
      var st = await streamToWriter(url, w, {
        concurrency: opts && opts.concurrency, signal: signal, onProgress: onProgress,
      });
      await w.close();
      return { bytes: st.bytes, kind: 'direct', handle: await w.fileHandle() };
    } catch (e) {
      try { await w.abort(); } catch (e2) { /* noop */ }
      throw e;
    }
  }

  /** URL 类型探测（opts.hls = 调用方显式声明，见 download 的说明） */
  function detect(url, opts) {
    if (opts && opts.hls) return 'm3u8';
    if (!url) return 'none';
    if (HLS_RE.test(url)) return 'm3u8';
    return 'media';
  }

  V.medl = {
    download: download,
    detect: detect,
    parseM3u8: parseM3u8,
    CONCURRENCY: CONCURRENCY,
    // 测试钩子：多线程 Range 拉取网络层（不写盘）
    _fetchChunks: fetchChunks,
    _m3u8ToMp4: m3u8ToMp4,
    _isTs: isTs,
    _tsToFrag: tsToFrag,
  };
})();
