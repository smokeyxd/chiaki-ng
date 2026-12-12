import { RUMBLE_FILTERS } from './input.js';
import { DualSenseRumble } from './dualsense.js';
import { DualSenseHaptics } from './haptics.js';
import { recall, remember } from './settings.js';

let current = null;

export const haptics = new DualSenseHaptics();
export const dualsense = new DualSenseRumble({
  onChange: () => {
    if (!dualsense.connected) haptics.stop();
    if (current) current._deviceChanged();
  },
  onError: (e) => current && current._writeFailed(e),
});

const FILTER_KEY = 'chiaki-web.rumbleFilter';
let filter = recall(FILTER_KEY);
if (!Object.hasOwn(RUMBLE_FILTERS, filter)) filter = 'medium';

const isByte = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
const isEffect = (a) => Array.isArray(a) && a.length === 10 && a.every(isByte);
const hex = (v) => '0x' + v.toString(16).padStart(2, '0');
const LEVEL_BUCKETS = [[0, '0'], [23, '1-23'], [47, '24-47'], [79, '48-79'], [127, '80-127'], [255, '128+']];
const levelBucket = (v) => LEVEL_BUCKETS.findIndex(([hi]) => v <= hi);

export class Vibration {
  constructor(input, log, onChange) {
    this.input = input;
    this.log = log;
    this.onChange = onChange;
    this.paused = false;
    this._trigger = null;
    haptics.frames = haptics.late = haptics.dropped = 0;
    this._totals = {
      n: 0, nonZero: 0, max: [0, 0], loggedAt: 0, errors: 0, writes0: dualsense.writes,
      hist: LEVEL_BUCKETS.map(() => 0), lvl: 0, since: 0, triggers: 0,
    };
    current = this;
    this._applyGate();
  }

  logStart() {
    this.log('[vibration] at start: ' + this.output()
      + (DualSenseRumble.supported && !dualsense.connected ? ' (WebHID available, no DualSense connected)' : '')
      + '; filter ' + filter + (haptics.active ? '; full haptics on' : ''));
  }

  end() {
    this._logTotals('session end');
    dualsense.clearTriggers();
    current = null;
  }

  pause() {
    this.paused = true;
    dualsense.clearTriggers();
  }

  resume() {
    this.paused = false;
    if (this._trigger) this._playTrigger();
  }

  output() {
    const out = this.input.rumbleOutput();
    return out === 'WebHID' ? out + (dualsense.bluetooth ? ' (Bluetooth)' : ' (USB)') : out;
  }

  statsLine() {
    const [l, r] = this.input.lastRumble;
    return `rumble   ${this.input.rumbleCount} msgs, last ${l}/${r} → ${this.output()}`;
  }

  rumble(msg) {
    this.input.rumble(msg);
    this._note();
  }

  _note() {
    const st = this._totals;
    const [l, r] = this.input.rawRumble;
    st.n++;
    if (l || r) st.nonZero++;
    st.max = [Math.max(st.max[0], l), Math.max(st.max[1], r)];
    const now = Date.now();
    if (st.since) st.hist[levelBucket(st.lvl)] += now - st.since;
    st.lvl = Math.max(l, r);
    st.since = now;
    if (st.n === 1) this.log(`[rumble] first event ${l}/${r} -> ${this.output()}`);
    else if (now - st.loggedAt >= 30000) this._logTotals('so far');
    else return;
    st.loggedAt = now;
  }

  _logTotals(when) {
    const st = this._totals;
    const hist = st.hist.slice();
    if (st.since) hist[levelBucket(st.lvl)] += Date.now() - st.since;
    const total = hist.reduce((a, b) => a + b, 0);
    const time = total
      ? '; time at raw level ' + LEVEL_BUCKETS.map(([, name], i) => `${name}:${Math.round((hist[i] * 100) / total)}%`).join(' ')
      : '';
    this.log(`[rumble] ${when}: ${st.n} events, ${st.nonZero} non-zero, max ${st.max[0]}/${st.max[1]}`
      + ` -> ${this.output()}; WebHID writes ${dualsense.writes - st.writes0}, failed ${st.errors}`
      + `; trigger effects ${st.triggers}; filter ${filter}${time}`
      + (haptics.active || haptics.frames ? `; haptics frames ${haptics.frames}, late ${haptics.late}, dropped ${haptics.dropped}` : ''));
  }

  playHaptics(msg) {
    if (!haptics.active || this.paused || typeof msg.d !== 'string' || msg.d.length > 1024) return;
    let bytes;
    try {
      bytes = Uint8Array.from(atob(msg.d), (c) => c.charCodeAt(0));
    } catch (e) {
      return; // not base64
    }
    if (haptics.play(bytes) && haptics.frames === 1) {
      this.log(`[haptics] first frame, ${bytes.length} bytes -> ${haptics.label}`);
    }
  }

  trigger(msg) {
    if (!isByte(msg.lt) || !isByte(msg.rt) || !isEffect(msg.l) || !isEffect(msg.r)
        || (msg.i !== undefined && !isByte(msg.i))) return;
    if (this._totals.triggers++ === 0) {
      this.log(`[trigger] first effect: left mode ${hex(msg.lt)}, right mode ${hex(msg.rt)}`
        + ` -> ${dualsense.connected ? this.output() : 'none'}`);
    }
    this._trigger = msg;
    if (!this.paused) this._playTrigger();
  }

  _playTrigger() {
    const { lt, l, rt, r, i } = this._trigger;
    dualsense.setTriggers(lt, l, rt, r, i || 0);
  }

  // Rumble made from haptics would only fight full haptics: all of it is cut (gate 255) while they play.
  _applyGate() {
    this.input.setRumbleGate(haptics.active ? 255 : RUMBLE_FILTERS[filter]);
  }

  _deviceChanged() {
    this._applyGate();
    this.log('[vibration] ' + (dualsense.connected
      ? 'DualSense connected over ' + (dualsense.bluetooth ? 'Bluetooth' : 'USB')
      : 'DualSense disconnected'));
    this.onChange();
  }

  _writeFailed(e) {
    if (this._totals.errors++ === 0) {
      this.log('[vibration] WebHID write failed: ' + (e ? `${e.name}: ${e.message}` : 'unknown'));
    }
  }

  get filter() {
    return filter;
  }

  setFilter(name) {
    filter = name;
    remember(FILTER_KEY, name);
    this._applyGate();
    const gate = RUMBLE_FILTERS[name];
    this.log(`[vibration] filter: ${name} (${gate ? 'cuts raw levels up to ' + gate : 'nothing cut'})`);
  }

  async connect() {
    try {
      const ok = await dualsense.connect();
      if (!ok) this.log('[vibration] picker closed without a controller');
      return ok;
    } catch (e) {
      this.log('[vibration] connect failed: ' + e.message);
      throw e;
    }
  }

  async setHaptics(on) {
    if (!on) {
      haptics.stop();
      this._applyGate();
      this.log('[haptics] off, back to rumble');
      return;
    }
    try {
      await haptics.start();
    } catch (e) {
      this.log(`[haptics] could not start: ${e.name}: ${e.message}`);
      throw e;
    }
    this._applyGate();
    this.log(`[haptics] on: ${haptics.label}, audio ${haptics.ctx.state}`);
  }

  test() {
    this.log('[vibration] test buzz');
    dualsense.set(160, 160);
    setTimeout(() => {
      const [l, r] = this.paused ? [0, 0] : this.input.lastRumble;
      dualsense.set(l, r);
    }, 400);
  }
}
