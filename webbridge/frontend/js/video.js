/**
 * video.js — main-thread side of the video pipeline.
 *
 * Reassembles the 17-byte-header fragments from the "video" DataChannel into
 * complete Annex-B access units (PROTOCOL.md "Video fragment format"), detects
 * frameId gaps / stale incomplete frames, hands finished AUs to the decode
 * worker with a transferred buffer, and draws the pictures that come back.
 */

const HEADER_SIZE = 17;
const FLAG_KEYFRAME = 0x01;
const STALE_FRAME_WINDOW = 4;
const MAX_PENDING_FRAMES = 16;

function idDelta(a, b) {
  return (a - b) | 0;
}

export class FrameAssembler {
  constructor(onFrame, onLoss) {
    this.onFrame = onFrame;
    this.onLoss = onLoss;
    this.pending = new Map();
    this.lastDelivered = -1;
    this.newestSeen = -1;
    this.haveDelivered = false;
  }

  reset() {
    this.pending.clear();
    this.lastDelivered = -1;
    this.newestSeen = -1;
    this.haveDelivered = false;
  }

  push(buf) {
    if (buf.byteLength < HEADER_SIZE) return;
    const dv = new DataView(buf);
    const frameId = dv.getUint32(0);
    const chunkIndex = dv.getUint16(4);
    const totalChunks = dv.getUint16(6);
    const flags = dv.getUint8(8);
    const payloadSize = dv.getUint32(9);
    const backendTs = dv.getUint32(13);

    if (totalChunks === 0 || chunkIndex >= totalChunks) return;
    if (HEADER_SIZE + payloadSize > buf.byteLength) return;
    const payload = new Uint8Array(buf, HEADER_SIZE, payloadSize);

    if (this.haveDelivered && idDelta(frameId, this.lastDelivered) <= 0) return;

    if (this.newestSeen === -1 || idDelta(frameId, this.newestSeen) > 0) {
      this.newestSeen = frameId;
    }

    let entry = this.pending.get(frameId);
    if (!entry) {
      entry = {
        chunks: new Array(totalChunks),
        received: 0,
        total: totalChunks,
        bytes: 0,
        keyframe: (flags & FLAG_KEYFRAME) !== 0,
        backendTs,
      };
      this.pending.set(frameId, entry);
    }
    if (entry.chunks[chunkIndex] === undefined) {
      entry.chunks[chunkIndex] = payload.slice();
      entry.received++;
      entry.bytes += payloadSize;
      entry.keyframe = entry.keyframe || (flags & FLAG_KEYFRAME) !== 0;
    }

    if (entry.received === entry.total) {
      this.pending.delete(frameId);
      this._deliver(frameId, entry);
    }

    this._dropStale();
  }

  _deliver(frameId, entry) {
    const au = new Uint8Array(entry.bytes);
    let off = 0;
    for (const c of entry.chunks) {
      au.set(c, off);
      off += c.length;
    }
    if (this.haveDelivered) {
      const gap = idDelta(frameId, this.lastDelivered);
      if (gap > 1) this.onLoss();
    }
    this.lastDelivered = frameId;
    this.haveDelivered = true;
    this.onFrame(au, entry.keyframe, entry.backendTs);
  }

  _dropStale() {
    let lost = false;
    for (const [id] of this.pending) {
      if (idDelta(this.newestSeen, id) > STALE_FRAME_WINDOW) {
        this.pending.delete(id);
        lost = true;
      }
    }
    if (this.pending.size > MAX_PENDING_FRAMES) {
      const ids = [...this.pending.keys()].sort((a, b) => idDelta(a, b));
      while (ids.length > MAX_PENDING_FRAMES) {
        this.pending.delete(ids.shift());
        lost = true;
      }
    }
    if (lost) this.onLoss();
  }
}

export class VideoPipeline {
  constructor(canvas, codec, cbs) {
    this.cbs = cbs;
    this.stopped = false;
    this._lastIdrReq = 0;
    this._holdback = true;

    this.worker = new Worker(new URL('./video-worker.js', import.meta.url), {
      type: 'module',
    });
    this.worker.postMessage({ type: 'init', codec });
    // desynchronized: Chrome gives the canvas a way to the screen of its own, past the page's next refresh. Others ignore it.
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

    this.worker.onerror = (e) => {
      const msg = 'worker uncaught: ' + (e.message || 'unknown') + ' @' + (e.filename || '') + ':' + (e.lineno || 0);
      if (cbs.onLog) cbs.onLog('[video] ' + msg);
      if (cbs.onFatal) cbs.onFatal(msg);
    };

    this.worker.onmessage = (e) => {
      const m = e.data;
      switch (m.type) {
        case 'picture':
          this._draw(m.frame);
          break;
        case 'requestIdr':
          this._requestIdr();
          break;
        case 'stats':
          if (cbs.onStats) cbs.onStats(m);
          break;
        case 'firstFrame':
          if (cbs.onFirstFrame) cbs.onFirstFrame();
          break;
        case 'fatal':
          if (cbs.onFatal) cbs.onFatal(m.msg || 'video decoder failed');
          break;
        case 'log':
          if (cbs.onLog) cbs.onLog(m.msg);
          break;
        default:
          break;
      }
    };

    this.assembler = new FrameAssembler(
      (au, keyframe, backendTs) => {
        if (this.stopped) return;
        const arrived = performance.timeOrigin + performance.now();
        this.worker.postMessage(
          { type: 'frame', data: au.buffer, keyframe, backendTs, arrived },
          [au.buffer],
        );
      },
      () => {
        if (this.stopped) return;
        this.worker.postMessage({ type: 'frameLoss' });
        this._requestIdr();
      },
    );
  }

  _draw(frame) {
    let at = 0;
    if (!document.hidden && !this.stopped) {
      const { canvas } = this.ctx;
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      try {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        this.ctx.drawImage(frame, 0, 0, w, h);
        at = performance.timeOrigin + performance.now();
      } catch (e) {
        if (!this._notedDrawError && this.cbs.onLog) this.cbs.onLog('[video] drawImage failed: ' + e);
        this._notedDrawError = true;
      }
    }
    frame.close();
    this.worker.postMessage({ type: 'drawn', at });
  }

  _requestIdr() {
    const now = performance.now();
    if (now - this._lastIdrReq < 1000) return;
    this._lastIdrReq = now;
    this.cbs.requestIdr();
  }

  setHoldback(on) {
    if (on === this._holdback) return;
    this._holdback = on;
    this.worker.postMessage({ type: 'holdback', on });
  }

  pushFragment(buf) {
    if (!this.stopped) this.assembler.push(buf);
  }

  resetStream() {
    this.assembler.reset();
  }

  destroy() {
    this.stopped = true;
    try {
      this.worker.postMessage({ type: 'stop' });
    } catch (e) { }
    const w = this.worker;
    setTimeout(() => w.terminate(), 250);
  }
}
