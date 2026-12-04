/* ============================================================
 * fswriter — 文件写盘层（下载引擎的落盘抽象）
 * - FSA（Chromium）：showSaveFilePicker / showDirectoryPicker，
 *   FileSystemWritableFileStream 按 offset 写入（真并发写盘）
 * - 降级（非 Chromium / 被拒）：Blob 模式，内存攒块后触发浏览器下载
 * writer 接口：
 *   { kind:'fsa'|'blob', name, bytesWritten,
 *     write(data:ArrayBuffer, offset) → Promise,
 *     close() → Promise（fsa: 收流；blob: 触发下载）,
 *     abort() → Promise }
 * ============================================================ */
(function () {
  'use strict';
  var V = window.VShell = window.VShell || {};

  function fsaSupported() {
    return typeof window.showSaveFilePicker === 'function';
  }

  /* ---------- FSA 单文件 writer ---------- */
  function FsaFileWriter(handle, name) {
    this.kind = 'fsa';
    this.name = name;
    this.bytesWritten = 0;
    this._handle = handle;
    this._stream = null;
  }
  FsaFileWriter.prototype._open = async function () {
    if (!this._stream) {
      this._stream = await this._handle.createWritable();
    }
    return this._stream;
  };
  FsaFileWriter.prototype.write = async function (data, offset) {
    var s = await this._open();
    await s.write({ type: 'write', position: offset, data: data });
    var end = offset + data.byteLength;
    if (end > this.bytesWritten) this.bytesWritten = end;
  };
  FsaFileWriter.prototype.close = async function () {
    if (this._stream) { await this._stream.close(); this._stream = null; }
  };
  FsaFileWriter.prototype.abort = async function () {
    if (this._stream) { try { await this._stream.abort(); } catch (e) { /* noop */ } this._stream = null; }
  };
  /** v0.6.135：写出后的文件句柄（下载完成 → 登记为本地视频，不复制内容） */
  FsaFileWriter.prototype.fileHandle = async function () {
    return this._handle || null;
  };

  /* ---------- Blob 降级 writer ---------- */
  function BlobWriter(name) {
    this.kind = 'blob';
    this.name = name;
    this.bytesWritten = 0;
    this._parts = []; // {offset, data}
  }
  BlobWriter.prototype.write = async function (data, offset) {
    this._parts.push({ offset: offset, data: data });
    var end = offset + data.byteLength;
    if (end > this.bytesWritten) this.bytesWritten = end;
  };
  BlobWriter.prototype.close = async function () {
    var parts = this._parts.slice().sort(function (a, b) { return a.offset - b.offset; });
    var blobs = [];
    var expect = 0;
    for (var i = 0; i < parts.length; i++) {
      // 允许空洞（失败块已重试补齐；此处仅组装落盘内容）
      blobs.push(parts[i].data);
    }
    var blob = new Blob(blobs, { type: 'video/mp4' });
    V.utils.downloadBlob(blob, this.name);
  };
  BlobWriter.prototype.abort = async function () { this._parts = []; };
  /** Blob 降级路径没有磁盘句柄（浏览器下载落到默认目录，页面拿不到引用） */
  BlobWriter.prototype.fileHandle = async function () { return null; };

  /* ---------- 目录 writer（双文件流式，每轨一个） ---------- */
  function FsaDirWriter(dirHandle, name) {
    this.kind = 'fsa';
    this.name = name;
    this.bytesWritten = 0;
    this._dir = dirHandle;
    this._handle = null;
    this._stream = null;
  }
  FsaDirWriter.prototype._open = async function () {
    if (!this._stream) {
      this._handle = await this._dir.getFileHandle(this.name, { create: true });
      this._stream = await this._handle.createWritable();
    }
    return this._stream;
  };
  FsaDirWriter.prototype.write = FsaFileWriter.prototype.write;
  FsaDirWriter.prototype.close = FsaFileWriter.prototype.close;
  FsaDirWriter.prototype.abort = FsaFileWriter.prototype.abort;
  /** 续传：返回已落盘字节数（bitmap 可跳过已写块） */
  FsaDirWriter.prototype.existingSize = async function () {
    try {
      var h = await this._dir.getFileHandle(this.name);
      var f = await h.getFile();
      return f.size;
    } catch (e) { return 0; }
  };
  /** v0.6.135：取回刚写出的文件句柄（目录写 → 目录里按名取） */
  FsaDirWriter.prototype.fileHandle = async function () {
    try { return await this._dir.getFileHandle(this.name); } catch (e) { return null; }
  };

  /* ---------- 工厂（下载引擎用） ---------- */
  function createDirWriter(dir, name) { return new FsaDirWriter(dir, name); }
  function createBlobWriter(name) { return new BlobWriter(name); }

  /* ================= v0.6.135 下载位置（用户需求 1） =================
   * 口径（用户裁定 1A）：设置页用 showDirectoryPicker() 选一次目录 →
   * 目录句柄存 IndexedDB（结构化克隆，可跨会话）→ 之后所有下载直接写进去，
   * 不再弹保存框。权限失效时在**下一次用户手势**里自动重请；
   * 仍拿不到 → 返回 null，调用方回退到原来的「每次询问」行为。
   * 注：FSA 拿不到绝对路径，界面只能显示目录名。 */
  var HDB = 'vshell-fs', HSTORE = 'handles', HKEY = 'downloadDir';
  var _hdb = null, _dirHandle;

  function hdbOpen() {
    if (_hdb) return Promise.resolve(_hdb);
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var req = null;
      try { req = window.indexedDB.open(HDB, 1); } catch (e) { return resolve(null); }
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains(HSTORE)) d.createObjectStore(HSTORE);
      };
      req.onsuccess = function () { _hdb = req.result; resolve(_hdb); };
      req.onerror = function () { resolve(null); };
    });
  }
  function hput(key, val) {
    return hdbOpen().then(function (d) {
      if (!d) return false;
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction(HSTORE, 'readwrite');
          tx.objectStore(HSTORE).put(val, key);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }
  function hget(key) {
    return hdbOpen().then(function (d) {
      if (!d) return null;
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction(HSTORE, 'readonly');
          var rq = tx.objectStore(HSTORE).get(key);
          rq.onsuccess = function () { resolve(rq.result || null); };
          rq.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    });
  }
  function hdel(key) {
    return hdbOpen().then(function (d) {
      if (!d) return false;
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction(HSTORE, 'readwrite');
          tx.objectStore(HSTORE).delete(key);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }

  function dirPickerSupported() {
    return typeof window.showDirectoryPicker === 'function';
  }

  /** 查权限：'granted' | 'prompt' | 'denied' | 'unsupported'（不会弹窗） */
  function permOf(handle, mode) {
    if (!handle || typeof handle.queryPermission !== 'function') return Promise.resolve('unsupported');
    return Promise.resolve(handle.queryPermission({ mode: mode || 'readwrite' }))
      .catch(function () { return 'unsupported'; });
  }
  /** 请求权限：**必须在用户手势（或激活期内）调用**，否则抛 SecurityError */
  function requestPerm(handle, mode) {
    if (!handle || typeof handle.requestPermission !== 'function') return Promise.resolve('unsupported');
    return Promise.resolve(handle.requestPermission({ mode: mode || 'readwrite' }))
      .catch(function () { return 'denied'; });
  }

  /** 取记忆中的下载目录（undefined 缓存 → 首次读 IDB） */
  function downloadDir() {
    if (_dirHandle !== undefined) return Promise.resolve(_dirHandle);
    return hget(HKEY).then(function (h) { _dirHandle = h || null; return _dirHandle; });
  }
  function downloadDirName() { return (_dirHandle && _dirHandle.name) || ''; }
  function setDownloadDir(handle) {
    _dirHandle = handle || null;
    if (!handle) return hdel(HKEY);
    return hput(HKEY, handle);
  }
  function clearDownloadDir() { return setDownloadDir(null); }
  /** 选目录（必须在用户手势中调用）；返回 handle | null（取消/不支持） */
  function pickDownloadDir() {
    if (!dirPickerSupported()) return Promise.resolve(null);
    return Promise.resolve(window.showDirectoryPicker({ mode: 'readwrite', id: 'vshell-downloads' }))
      .then(function (h) { return setDownloadDir(h).then(function () { return h; }); })
      .catch(function () { return null; });
  }
  /** 下载前取可写目录：记忆目录 + 权限就绪 → 返回；否则尽力在本手势内重请；
   *  仍不行 → null（调用方回退到 pickSaveFile/pickSaveDir 的旧行为） */
  function acquireDownloadDir() {
    return downloadDir().then(function (h) {
      if (!h) return null;
      return permOf(h, 'readwrite').then(function (p) {
        if (p === 'granted' || p === 'unsupported') return h;
        if (p !== 'prompt') return null;
        // 激活期内才可能成功；失败就当没有记忆目录
        if (!(navigator.userActivation && navigator.userActivation.isActive)) return null;
        return requestPerm(h, 'readwrite').then(function (p2) {
          return p2 === 'granted' ? h : null;
        });
      });
    }).catch(function () { return null; });
  }

  /* ---------- 公开 API ---------- */
  V.fswriter = {
    supported: fsaSupported(),
    createDirWriter: createDirWriter,
    createBlobWriter: createBlobWriter,

    /* v0.6.135 下载位置（用户需求 1：可设置下载位置） */
    dirPickerSupported: dirPickerSupported,
    pickDownloadDir: pickDownloadDir,
    downloadDir: downloadDir,
    downloadDirName: downloadDirName,
    setDownloadDir: setDownloadDir,
    clearDownloadDir: clearDownloadDir,
    acquireDownloadDir: acquireDownloadDir,
    permOf: permOf,
    requestPerm: requestPerm,

    /** 单文件：合并 mp4 输出 / 单轨。取消→null；无 FSA→Blob 降级 writer */
    pickSaveFile: async function (defaultName) {
      if (fsaSupported()) {
        try {
          var h = await window.showSaveFilePicker({
            suggestedName: defaultName,
            types: [{
              description: '视频文件',
              accept: { 'video/mp4': ['.mp4', '.m4s', '.m4a'] },
            }],
          });
          return new FsaFileWriter(h, defaultName);
        } catch (e) {
          if (e && e.name === 'AbortError') return null; // 用户取消
          V.toast.error('文件系统权限被拒，改用浏览器下载模式');
          return new BlobWriter(defaultName);
        }
      }
      return new BlobWriter(defaultName);
    },

    /** 目录：双文件流式。非 Chromium → null（调用方走 Blob 双文件） */
    pickSaveDir: async function () {
      if (!fsaSupported()) return null;
      try {
        return await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (e) {
        if (e && e.name === 'AbortError') return null;
        return null;
      }
    },
  };
})();
