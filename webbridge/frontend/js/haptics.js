const RATE = 48000;
const UP = RATE / 3000;
const LEAD = 0.03;
const MOST_QUEUED = 0.06;

export class DualSenseHaptics {
  constructor() {
    this.ctx = null;
    this.label = '';
    this.frames = 0;
    this.late = 0;
    this.dropped = 0;
    this._next = 0;
    this._last = [0, 0];
  }

  static get supported() {
    return typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId === 'function'
      && typeof navigator !== 'undefined' && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  get active() {
    return !!this.ctx;
  }

  async start() {
    if (this.ctx) return;
    let mic = null;
    let ctx = null;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      const pad = outs.find((d) => !['default', 'communications'].includes(d.deviceId)
        && /wireless controller|dualsense/i.test(d.label));
      if (!pad) throw new Error('no controller sound output (is it on USB?)');
      ctx = new AudioContext({ sampleRate: RATE });
      await ctx.setSinkId(pad.deviceId);
      const max = ctx.destination.maxChannelCount;
      if (max < 4) throw new Error(`the controller output has ${max} channels; set it to Quadraphonic in the Windows sound settings`);
      ctx.destination.channelCount = 4;
      ctx.destination.channelInterpretation = 'discrete';
      ctx.resume().catch(() => {});
      this.ctx = ctx;
      this.label = pad.label;
      this._next = 0;
    } catch (e) {
      if (ctx) ctx.close().catch(() => {});
      throw e;
    } finally {
      if (mic) mic.getTracks().forEach((t) => t.stop());
    }
  }

  stop() {
    if (this.ctx) this.ctx.close().catch(() => {});
    this.ctx = null;
  }

  play(bytes) {
    const ctx = this.ctx;
    if (!ctx || !bytes.length || bytes.length % 4) return false;
    const now = ctx.currentTime;
    if (this._next <= now) {
      if (this._next && now - this._next < 0.1) this.late++;
      this._next = now + LEAD;
      this._last = [0, 0];
    } else if (this._next - now > MOST_QUEUED) {
      this.dropped++;
      return false;
    }
    const n = bytes.length / 4;
    const buf = ctx.createBuffer(4, n * UP, RATE);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let side = 0; side < 2; side++) {
      const out = buf.getChannelData(2 + side);
      let prev = this._last[side];
      for (let i = 0; i < n; i++) {
        const cur = view.getInt16(4 * i + 2 * side, true) / 32768;
        for (let j = 1; j <= UP; j++) out[i * UP + j - 1] = prev + ((cur - prev) * j) / UP;
        prev = cur;
      }
      this._last[side] = prev;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(this._next);
    this._next += (n * UP) / RATE;
    this.frames++;
    return true;
  }
}
