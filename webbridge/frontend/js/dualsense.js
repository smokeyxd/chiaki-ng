const FILTERS = [
  { vendorId: 0x054c, productId: 0x0ce6 },
  { vendorId: 0x054c, productId: 0x0df2 },
];

const isDualSense = (d) => FILTERS.some((f) => f.vendorId === d.vendorId && f.productId === d.productId);

const TRIGGERS_OFF = { leftMode: 0x05, left: new Array(10).fill(0), rightMode: 0x05, right: new Array(10).fill(0), intensity: 0 };

function crc32(bytes) {
  let c = -1;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

export class DualSenseRumble {
  constructor(opts = {}) {
    this.onChange = opts.onChange || (() => {});
    this.onError = opts.onError || (() => {});
    this.writes = 0;
    this.device = null;
    this.bluetooth = false;
    this._seq = 0;
    this._want = null;
    this._wantTriggers = null;
    this._triggersSet = false;
    this._busy = false;
    if (DualSenseRumble.supported) {
      navigator.hid.addEventListener('connect', (e) => {
        if (!this.device && isDualSense(e.device)) this._use(e.device).catch(() => {});
      });
      navigator.hid.addEventListener('disconnect', (e) => {
        if (e.device === this.device) this._drop();
      });
    }
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.hid;
  }

  get connected() {
    return !!(this.device && this.device.opened);
  }

  async reconnect() {
    if (!DualSenseRumble.supported || this.connected) return this.connected;
    const dev = (await navigator.hid.getDevices()).find(isDualSense);
    if (dev) await this._use(dev);
    return this.connected;
  }

  async connect() {
    const [dev] = await navigator.hid.requestDevice({ filters: FILTERS });
    if (dev) await this._use(dev);
    return this.connected;
  }

  async forget() {
    const dev = this.device;
    if (!dev) return;
    await this._write([0, 0], this._triggersSet ? TRIGGERS_OFF : null).catch(() => {});
    this._drop();
    await dev.forget();
  }

  set(strong, weak) {
    if (!this.connected) return;
    this._want = [strong, weak];
    if (!this._busy) this._flush();
  }

  setTriggers(leftMode, left, rightMode, right, intensity = 0) {
    if (!this.connected) return;
    this._wantTriggers = { leftMode, left, rightMode, right, intensity };
    this._triggersSet = true;
    if (!this._busy) this._flush();
  }

  clearTriggers() {
    if (!this.connected || !this._triggersSet) return;
    this._wantTriggers = TRIGGERS_OFF;
    this._triggersSet = false;
    if (!this._busy) this._flush();
  }

  async _use(dev) {
    if (!dev.opened) await dev.open();
    const ids = dev.collections.flatMap((c) => c.outputReports.map((r) => r.reportId));
    if (!ids.includes(0x31) && !ids.includes(0x02)) {
      await dev.close();
      throw new Error('unexpected controller reports');
    }
    this.device = dev;
    this.bluetooth = ids.includes(0x31);
    this.onChange();
  }

  _drop() {
    this.device = null;
    this._want = null;
    this._wantTriggers = null;
    this._triggersSet = false;
    this.onChange();
  }

  async _flush() {
    this._busy = true;
    try {
      while ((this._want || this._wantTriggers) && this.connected) {
        const rumble = this._want;
        const triggers = this._wantTriggers;
        this._want = null;
        this._wantTriggers = null;
        await this._write(rumble, triggers);
        this.writes++;
      }
    } catch (e) {
      this.onError(e);
    } finally {
      this._busy = false;
    }
  }

  _write(rumble, triggers) {
    const bt = this.bluetooth;
    const len = bt ? 77 : 47;
    const c = bt ? 2 : 0;
    const d = new Uint8Array(len);
    if (rumble && (rumble[0] || rumble[1])) {
      d[c] |= 0x02;
      d[c + 2] = rumble[1];
      d[c + 3] = rumble[0];
      d[c + 38] = 0x04;
    }
    if (triggers) {
      d[c] |= 0x04 | 0x08;
      d[c + 1] |= 0x40;
      d[c + 10] = triggers.rightMode;
      d.set(triggers.right, c + 11);
      d[c + 21] = triggers.leftMode;
      d.set(triggers.left, c + 22);
      d[c + 36] = triggers.intensity;
    }
    if (bt) {
      d[0] = (this._seq++ & 15) << 4;
      d[1] = 0x10;
      new DataView(d.buffer).setUint32(len - 4, crc32([0xa2, 0x31, ...d.subarray(0, len - 4)]), true);
    }
    return this.device.sendReport(bt ? 0x31 : 0x02, d);
  }
}
