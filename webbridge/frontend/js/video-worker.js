/**
 * video-worker.js — VideoDecoder worker for chiaki-web.
 *
 * Receives complete Annex-B access units from the main thread (see video.js),
 * derives decoder configuration from the in-band parameter sets, decodes with
 * WebCodecs and hands the frames back when their time has come. The main thread
 * draws them: only there does a canvas reach the screen without waiting for the
 * browser's next refresh.
 *
 * Messages in:  {type:'init', codec}
 *               {type:'frame', data:ArrayBuffer, keyframe:boolean, backendTs:number, arrived:number}
 *               {type:'frameLoss'} — main saw a frameId gap
 *               {type:'holdback', on:boolean}
 *               {type:'drawn', at:number} — the main thread is done with the last picture; at 0 it was not drawn
 *               {type:'stop'}
 * Messages out: {type:'requestIdr'} {type:'stats',...} {type:'firstFrame'}
 *               {type:'picture', frame:VideoFrame} — one at a time, the next one after 'drawn'
 *               {type:'fatal', msg}
 */

const H264_NAL_SPS = 7;
const H264_NAL_PPS = 8;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_NAL_PPS = 34;

function splitNals(buf) {
  const out = [];
  const len = buf.length;
  let i = 0;
  let nalStart = -1;
  while (i + 2 < len) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let scLen = 0;
      if (buf[i + 2] === 1) scLen = 3;
      else if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) scLen = 4;
      if (scLen) {
        if (nalStart >= 0) out.push(buf.subarray(nalStart, i));
        nalStart = i + scLen;
        i += scLen;
        continue;
      }
    }
    i++;
  }
  if (nalStart >= 0 && nalStart < len) out.push(buf.subarray(nalStart, len));
  return out;
}

function deEmulate(nal) {
  const out = new Uint8Array(nal.length);
  let o = 0;
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out[o++] = nal[i];
  }
  return out.subarray(0, o);
}

function h264NalType(nal) {
  return nal.length ? nal[0] & 0x1f : -1;
}
function hevcNalType(nal) {
  return nal.length >= 2 ? (nal[0] >> 1) & 0x3f : -1;
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

class ParamSets {
  constructor(codec) {
    this.codec = codec;
    this.sps = null;
    this.pps = null;
    this.vps = null;
  }

  ready() {
    return this.codec === 'hevc' ? !!(this.vps && this.sps && this.pps) : !!(this.sps && this.pps);
  }

  absorb(nals) {
    let changed = false;
    for (const n of nals) {
      if (this.codec === 'hevc') {
        const t = hevcNalType(n);
        if (t === HEVC_NAL_VPS && !bytesEqual(this.vps, n)) {
          this.vps = n.slice();
          changed = true;
        } else if (t === HEVC_NAL_SPS && !bytesEqual(this.sps, n)) {
          this.sps = n.slice();
          changed = true;
        } else if (t === HEVC_NAL_PPS && !bytesEqual(this.pps, n)) {
          this.pps = n.slice();
          changed = true;
        }
      } else {
        const t = h264NalType(n);
        if (t === H264_NAL_SPS && !bytesEqual(this.sps, n)) {
          this.sps = n.slice();
          changed = true;
        } else if (t === H264_NAL_PPS && !bytesEqual(this.pps, n)) {
          this.pps = n.slice();
          changed = true;
        }
      }
    }
    return changed;
  }
}

function h264CodecString(sps) {
  if (!sps || sps.length < 4) return 'avc1.64002a';
  const hex = (b) => b.toString(16).padStart(2, '0');
  return 'avc1.' + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
}

function buildAvcC(sps, pps) {
  const out = new Uint8Array(11 + sps.length + pps.length);
  let o = 0;
  out[o++] = 1;
  out[o++] = sps[1];
  out[o++] = sps[2];
  out[o++] = sps[3];
  out[o++] = 0xff;
  out[o++] = 0xe1;
  out[o++] = sps.length >> 8;
  out[o++] = sps.length & 0xff;
  out.set(sps, o);
  o += sps.length;
  out[o++] = 1;
  out[o++] = pps.length >> 8;
  out[o++] = pps.length & 0xff;
  out.set(pps, o);
  return out;
}

class BitReader {
  constructor(bytes) {
    this.b = bytes;
    this.pos = 0;
  }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const idx = this.pos >> 3;
      if (idx >= this.b.length) throw new RangeError('bitstream overrun');
      v = (v << 1) | ((this.b[idx] >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
  ue() {
    let zeros = 0;
    while (this.u(1) === 0) if (++zeros > 31) throw new RangeError('ue too long');
    return zeros === 0 ? 0 : (1 << zeros) - 1 + this.u(zeros);
  }
}

function hevcSpsFormatInfo(spsClean) {
  const info = { chroma: 1, lumaMinus8: 0, chromaMinus8: 0 };
  try {
    const r = new BitReader(spsClean.subarray(2));
    r.u(4);
    const maxSub = r.u(3);
    r.u(1);
    r.u(8);
    r.u(32);
    r.u(32);
    r.u(16);
    r.u(8);
    const profPresent = [];
    const lvlPresent = [];
    for (let i = 0; i < maxSub; i++) {
      profPresent.push(r.u(1));
      lvlPresent.push(r.u(1));
    }
    if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.u(2);
    for (let i = 0; i < maxSub; i++) {
      if (profPresent[i]) {
        r.u(8);
        r.u(32);
        r.u(32);
        r.u(16);
      }
      if (lvlPresent[i]) r.u(8);
    }
    r.ue();
    info.chroma = r.ue();
    if (info.chroma === 3) r.u(1);
    r.ue();
    r.ue();
    if (r.u(1)) {
      r.ue();
      r.ue();
      r.ue();
      r.ue();
    }
    info.lumaMinus8 = r.ue();
    info.chromaMinus8 = r.ue();
  } catch (e) {
  }
  return info;
}

function hevcCodecString(sps) {
  if (!sps || sps.length < 6) return 'hvc1.1.6.L153.B0';
  const rbsp = deEmulate(sps.subarray(2));
  const profileIdc = rbsp.length > 1 ? rbsp[1] & 0x1f : 1;
  const tier = rbsp.length > 1 && rbsp[1] & 0x20 ? 'H' : 'L';
  let compat = 6;
  if (rbsp.length > 5) {
    const flags =
      ((rbsp[2] << 24) | (rbsp[3] << 16) | (rbsp[4] << 8) | rbsp[5]) >>> 0;
    let rev = 0;
    for (let i = 0; i < 32; i++) if (flags & (1 << i)) rev |= 1 << (31 - i);
    compat = (rev >>> 0).toString(16);
  }
  let level = rbsp.length > 12 ? rbsp[12] : 153;
  if (level < 30) level = 153;
  return `hvc1.${profileIdc}.${compat}.${tier}${level}.B0`;
}

function buildHvcC(vps, sps, pps) {
  const v = deEmulate(vps);
  const s = deEmulate(sps);
  const p = deEmulate(pps);
  if (s.length < 15) return null;
  const fmt = hevcSpsFormatInfo(s);

  const out = new Uint8Array(23 + 3 * 5 + v.length + s.length + p.length);
  let o = 0;
  out[o++] = 1;
  out.set(s.subarray(3, 15), o);
  o += 12;
  out[o++] = 0xf0;
  out[o++] = 0x00;
  out[o++] = 0xfc;
  out[o++] = 0xfc | (fmt.chroma & 3);
  out[o++] = 0xf8 | (fmt.lumaMinus8 & 7);
  out[o++] = 0xf8 | (fmt.chromaMinus8 & 7);
  out[o++] = 0;
  out[o++] = 0;
  out[o++] = 0x0f;
  out[o++] = 3;
  for (const [type, nal] of [
    [HEVC_NAL_VPS, v],
    [HEVC_NAL_SPS, s],
    [HEVC_NAL_PPS, p],
  ]) {
    out[o++] = type;
    out[o++] = 0;
    out[o++] = 1;
    out[o++] = nal.length >> 8;
    out[o++] = nal.length & 0xff;
    out.set(nal, o);
    o += nal.length;
  }
  return out;
}

const H264_CODEC_FALLBACKS = [
  'avc1.64002a',
  'avc1.640028',
  'avc1.64001f',
  'avc1.4d002a',
  'avc1.4d0028',
  'avc1.42e02a',
  'avc1.42e01e',
];

const HEVC_AVCC_FALLBACKS = [
  'hvc1.1.6.L153.B0',
  'hvc1.1.6.L150.B0',
  'hvc1.1.6.L123.B0',
  'hvc1.1.6.L120.B0',
  'hvc1.1.2.L153.B0',
  'hvc1.2.4.L153.B0',
];

const SDR_COLOR = {
  colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
};

function packageAu(au, codec, annexB) {
  const nals = splitNals(au);
  const keep = [];
  let total = 0;
  let sawIrap = false;
  for (const n of nals) {
    if (n.length === 0) continue;
    if (!annexB) {
      if (codec === 'hevc') {
        const t = hevcNalType(n);
        if (t === HEVC_NAL_VPS || t === HEVC_NAL_SPS || t === HEVC_NAL_PPS) continue;
        if (!sawIrap) {
          if (t >= 16 && t <= 21) sawIrap = true;
          else if (t >= 32) continue;
        }
      } else {
        const t = h264NalType(n);
        if (t === H264_NAL_SPS || t === H264_NAL_PPS) continue;
      }
    }
    keep.push(n);
    total += 4 + n.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const n of keep) {
    if (annexB) {
      out[o + 3] = 1;
    } else {
      out[o] = n.length >>> 24;
      out[o + 1] = (n.length >>> 16) & 0xff;
      out[o + 2] = (n.length >>> 8) & 0xff;
      out[o + 3] = n.length & 0xff;
    }
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}

class HoldbackPacer {
  constructor() {
    this.MAX = 25;
    this.WINDOW_MS = 2000;
    this.DEADBAND = 3;
    this.RESYNC = 500;
    this.reset();
  }

  reset() {
    this.primed = false;
    this.baseline = 0;
    this.target = 0;
    this.samples = [];
    this.lastControl = 0;
  }

  schedule(backendTs, now) {
    if (!(backendTs > 0)) return now;
    const delay = now - backendTs;
    if (!this.primed || Math.abs(delay - this.baseline) > this.RESYNC) {
      this.primed = true;
      this.baseline = delay;
      this.samples.length = 0;
      this.target = 0;
      return now;
    }
    this.baseline = Math.min(delay, this.baseline + 0.05);
    const excess = delay - this.baseline;
    this.samples.push({ t: now, ex: excess });
    const cutoff = now - this.WINDOW_MS;
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
    if (this.samples.length > 256) this.samples.splice(0, this.samples.length - 256);

    if (now - this.lastControl > 100) {
      this.lastControl = now;
      const sorted = this.samples.map((x) => x.ex).sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, (sorted.length * 0.95) | 0)] : 0;
      let t = Math.min(this.MAX, p95 * 1.15);
      if (t < this.DEADBAND) t = 0;
      this.target = t > this.target ? t : Math.max(t, this.target - 1);
    }
    const wait = this.target - excess;
    return wait > 2 ? now + wait : now;
  }
}

const W = {
  codec: 'h264',
  decoder: null,
  params: null,
  configured: false,
  configuring: false,
  annexBMode: false,

  pendingAus: [],
  renderQueue: [],
  pacer: new HoldbackPacer(),
  holdback: true,
  renderTimer: 0,
  handedOver: null,

  referenceValid: true,
  recoveryAttempts: 0,
  stopped: false,
  firstFrameSent: false,
  queueStallSince: 0,
  frameSeq: 0,
  lastChunkTs: 0,

  stats: { decoded: 0, rendered: 0, dropped: 0 },
  drawn: [],
  lastStatsPost: 0,

  DECODE_QUEUE_MAX: 8,
  MAX_RECOVERY: 8,
  MAX_PENDING: 120,
  MAX_RENDER_QUEUE: 6,
};

function note(msg) {
  post({ type: 'log', msg: '[video-worker] ' + msg });
}

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

let lastIdrPost = 0;
function askForIdr(reason) {
  const now = performance.now();
  if (now - lastIdrPost < 1000) return;
  lastIdrPost = now;
  post({ type: 'requestIdr', reason });
}

function newDecoder() {
  if (W.decoder) {
    try {
      W.decoder.close();
    } catch (e) { }
  }
  W.configured = false;
  W.configuring = false;
  W.decoder = new VideoDecoder({
    output: onDecodedFrame,
    error: (err) => {
      note('decoder error: ' + (err && (err.name + ' ' + err.message)));
      recoverDecoder();
    },
  });
}

function recoverDecoder() {
  if (W.stopped) return;
  if (++W.recoveryAttempts > W.MAX_RECOVERY) {
    post({ type: 'fatal', msg: 'video decoder failed repeatedly' });
    return;
  }
  note('recovering decoder (attempt ' + W.recoveryAttempts + ')');
  for (const item of W.renderQueue) closeQuietly(item.frame);
  W.renderQueue.length = 0;
  W.pendingAus.length = 0;
  W.referenceValid = false;
  W.pacer.reset();
  newDecoder();
  if (W.params && W.params.ready()) configureDecoder();
  askForIdr('decoder-error');
}

function closeQuietly(frame) {
  try {
    frame.close();
  } catch (e) { }
}

function buildConfigCandidates() {
  const dims = { codedWidth: 1920, codedHeight: 1080 };
  const lat = { optimizeForLatency: true };
  const cands = [];

  if (W.codec === 'hevc') {
    const primary = hevcCodecString(W.params.sps);
    const hev1 = primary.replace(/^hvc1/, 'hev1');
    const annexbStrings = [hev1];
    for (const fb of HEVC_AVCC_FALLBACKS) {
      const s = fb.replace(/^hvc1/, 'hev1');
      if (!annexbStrings.includes(s)) annexbStrings.push(s);
    }
    for (const codec of annexbStrings) {
      cands.push({ config: { codec, ...dims, ...lat, ...SDR_COLOR }, annexB: true });
      cands.push({ config: { codec, ...dims, ...lat }, annexB: true });
    }
    const desc = buildHvcC(W.params.vps, W.params.sps, W.params.pps);
    if (desc) {
      const strings = [primary];
      for (const fb of HEVC_AVCC_FALLBACKS) if (!strings.includes(fb)) strings.push(fb);
      for (const codec of strings) {
        cands.push({
          config: { codec, description: desc.buffer, ...dims, ...lat, ...SDR_COLOR },
          annexB: false,
        });
        cands.push({ config: { codec, description: desc.buffer, ...dims, ...lat }, annexB: false });
      }
      cands.push({ config: { codec: primary, description: desc.buffer }, annexB: false });
    }
    cands.push({ config: { codec: hev1, ...lat }, annexB: true });
    return cands;
  }

  const primary = h264CodecString(W.params.sps);
  const desc = buildAvcC(W.params.sps, W.params.pps);
  const strings = [primary];
  for (const fb of H264_CODEC_FALLBACKS) if (!strings.includes(fb)) strings.push(fb);
  for (const codec of strings) {
    cands.push({
      config: { codec, description: desc.buffer, ...dims, ...lat, ...SDR_COLOR },
      annexB: false,
    });
    cands.push({ config: { codec, description: desc.buffer, ...dims, ...lat }, annexB: false });
  }
  cands.push({ config: { codec: primary, description: desc.buffer, ...lat }, annexB: false });
  cands.push({ config: { codec: primary, description: desc.buffer } , annexB: false });
  cands.push({ config: { codec: primary, ...dims, ...lat }, annexB: true });
  cands.push({ config: { codec: primary }, annexB: true });
  return cands;
}

async function configureDecoder() {
  if (W.stopped || W.configured || W.configuring || !W.params.ready()) return;
  W.configuring = true;
  const candidates = buildConfigCandidates();
  const tried = [];
  for (const cand of candidates) {
    if (W.stopped) break;
    const tag = cand.config.codec + (cand.config.description ? '+desc' : '') + (cand.annexB ? '/annexb' : '/avcc');
    let supported = false;
    try {
      const res = await VideoDecoder.isConfigSupported(cand.config);
      supported = !!(res && res.supported);
    } catch (e) {
      tried.push(tag + '!throw:' + (e && e.name));
      continue;
    }
    if (!supported) {
      tried.push(tag + '!unsup');
      continue;
    }
    try {
      W.decoder.configure(cand.config);
      W.configured = true;
      W.annexBMode = cand.annexB;
      W.configuring = false;
      note('configured ' + tag);
      flushPendingAus();
      return;
    } catch (e) {
      tried.push(tag + '!cfg:' + (e && e.name));
    }
  }
  W.configuring = false;
  note('all configs failed: ' + tried.join(' '));
  post({ type: 'fatal', msg: 'no supported ' + W.codec + ' decoder configuration' });
}

function flushPendingAus() {
  while (W.pendingAus.length && !W.pendingAus[0].keyframe) {
    W.pendingAus.shift();
    W.stats.dropped++;
  }
  const backlog = W.pendingAus;
  W.pendingAus = [];
  for (const au of backlog) decodeAu(au.data, au.keyframe, au.backendTs, au.arrived);
}

function handleAu(data, keyframe, backendTs, arrived) {
  if (W.stopped) return;

  if (!W.sawFirstAu) {
    W.sawFirstAu = true;
    note('first AU: ' + data.length + 'B keyframe=' + keyframe);
  }

  const nals = splitNals(data);
  const changed = W.params.absorb(nals);
  if (!W.notedParams && W.params.ready()) {
    W.notedParams = true;
    note('parameter sets acquired');
  }
  if (!W.configured) {
    if (W.params.ready()) configureDecoder();
    else if (!keyframe) {
      if (W.pendingAus.length % 30 === 29) askForIdr('waiting-for-params');
    }
  } else if (changed && keyframe) {
    console.log('[video-worker] parameter sets changed — reconfiguring');
    for (const item of W.renderQueue) closeQuietly(item.frame);
    W.renderQueue.length = 0;
    W.pacer.reset();
    newDecoder();
    configureDecoder();
  }

  decodeAu(data, keyframe, backendTs, arrived);
}

function decodeAu(data, keyframe, backendTs, arrived) {
  if (!W.configured) {
    if (W.pendingAus.length < W.MAX_PENDING) W.pendingAus.push({ data, keyframe, backendTs, arrived });
    return;
  }
  if (!W.decoder || W.decoder.state === 'closed') {
    recoverDecoder();
    return;
  }
  if (!keyframe && !W.referenceValid) {
    W.stats.dropped++;
    askForIdr('reference-invalid');
    return;
  }

  if (!keyframe && W.decoder.decodeQueueSize >= W.DECODE_QUEUE_MAX) {
    const now = performance.now();
    if (W.queueStallSince === 0) W.queueStallSince = now;
    const stalled = now - W.queueStallSince;
    if (stalled > 1000) {
      W.queueStallSince = 0;
      recoverDecoder();
      return;
    }
    if (stalled > 200) {
      W.stats.dropped++;
      W.referenceValid = false;
      askForIdr('decode-queue-overflow');
      return;
    }
  } else {
    W.queueStallSince = 0;
  }

  let ts = backendTs > 0 ? backendTs * 1000 : W.frameSeq * 16667;
  if (ts <= W.lastChunkTs) ts = W.lastChunkTs + 1;
  W.lastChunkTs = ts;
  W.frameSeq++;

  const payload = packageAu(data, W.codec, W.annexBMode);
  if (payload.length === 0) return;
  try {
    const chunk = new EncodedVideoChunk({
      type: keyframe ? 'key' : 'delta',
      timestamp: ts,
      duration: 16667,
      data: payload,
    });
    submitTimes.set(ts, { perf: performance.now(), backendTs, arrived });
    if (submitTimes.size > 240) submitTimes.clear();
    W.decoder.decode(chunk);
    if (keyframe) W.referenceValid = true;
  } catch (e) {
    W.stats.dropped++;
    recoverDecoder();
  }
}

const submitTimes = new Map();

function onDecodedFrame(frame) {
  W.stats.decoded++;
  W.recoveryAttempts = 0;

  const now = performance.now();
  const { perf = now, backendTs = 0, arrived = performance.timeOrigin + now } = submitTimes.get(frame.timestamp) || {};
  submitTimes.delete(frame.timestamp);

  if (!W.firstFrameSent) {
    W.firstFrameSent = true;
    post({ type: 'firstFrame' });
  }

  const presentAt = W.holdback ? W.pacer.schedule(backendTs, now) : now;
  if (W.renderQueue.length >= W.MAX_RENDER_QUEUE) {
    closeQuietly(W.renderQueue.shift().frame);
    W.stats.dropped++;
  }
  W.renderQueue.push({ frame, presentAt, decodeMs: now - perf, arrived });
  handOver();
}

/**
 * Give the main thread the freshest picture that is due. Only one at a time: while it is busy the older ones are
 * dropped here, because a decoder stops when a few of its frames are not closed.
 */
function handOver() {
  if (W.stopped || W.handedOver) return;
  const now = performance.now();
  let due = null;
  while (W.renderQueue.length && W.renderQueue[0].presentAt <= now) {
    if (due) {
      closeQuietly(due.frame);
      W.stats.dropped++;
    }
    due = W.renderQueue.shift();
  }
  if (due) {
    W.handedOver = due;
    post({ type: 'picture', frame: due.frame }, [due.frame]);
  } else if (W.renderQueue.length) {
    clearTimeout(W.renderTimer);
    W.renderTimer = setTimeout(handOver, W.renderQueue[0].presentAt - now);
  }
  postStats(false);
}

function postStats(force) {
  const now = performance.now();
  if (!force && now - W.lastStatsPost < 500) return;
  W.lastStatsPost = now;
  const cutoff = now - 2000;
  while (W.drawn.length && W.drawn[0].at < cutoff) W.drawn.shift();
  const middle = (key) => W.drawn.map((d) => d[key]).sort((a, b) => a - b)[W.drawn.length >> 1] || 0;
  post({
    type: 'stats',
    fps: W.drawn.length / 2,
    decoded: W.stats.decoded,
    rendered: W.stats.rendered,
    dropped: W.stats.dropped,
    decodeQueue: W.decoder ? W.decoder.decodeQueueSize : 0,
    renderQueue: W.renderQueue.length,
    holdbackMs: Math.round(W.pacer.target * 10) / 10,
    decodeMs: middle('decodeMs'),
    drawnMs: middle('drawnMs'),
  });
}

self.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'init': {
      W.codec = m.codec === 'hevc' ? 'hevc' : 'h264';
      W.params = new ParamSets(W.codec);
      if (typeof VideoDecoder === 'undefined') {
        post({ type: 'fatal', msg: 'WebCodecs is not available in this browser' });
        return;
      }
      newDecoder();
      break;
    }
    case 'frame':
      handleAu(new Uint8Array(m.data), !!m.keyframe, m.backendTs || 0, m.arrived);
      break;
    case 'holdback':
      W.holdback = m.on;
      W.pacer.reset();
      break;
    case 'drawn':
      if (m.at) {
        const { decodeMs, arrived } = W.handedOver;
        W.stats.rendered++;
        W.drawn.push({ at: m.at - performance.timeOrigin, decodeMs, drawnMs: m.at - arrived });
      }
      W.handedOver = null;
      handOver();
      break;
    case 'frameLoss':
      W.referenceValid = false;
      break;
    case 'stop':
      W.stopped = true;
      if (W.decoder) {
        try {
          W.decoder.close();
        } catch (e2) { }
        W.decoder = null;
      }
      for (const item of W.renderQueue) closeQuietly(item.frame);
      W.renderQueue.length = 0;
      W.pendingAus.length = 0;
      break;
    default:
      break;
  }
};
