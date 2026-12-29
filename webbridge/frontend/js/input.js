/**
 * input.js — merges keyboard, Gamepad API and the virtual touch overlay into
 * one controller state, sent to the bridge as
 * `{"t":"cs", b, l2, r2, lx, ly, rx, ry}` (PROTOCOL.md "Input DC").
 *
 * Send policy: look every 4 ms and at every key of the keyboard, transmit on
 * change, and re-send at least every 50 ms while any input is held (every
 * 200 ms when idle) as a keepalive for the bridge's dead-man. While the stream
 * menu is open the console gets a neutral state instead, and the controller
 * moves in the menu.
 */

/** Chiaki button bitmask (PROTOCOL.md). */
export const BTN = {
  CROSS: 1 << 0,
  MOON: 1 << 1,
  BOX: 1 << 2,
  PYRAMID: 1 << 3,
  DPAD_LEFT: 1 << 4,
  DPAD_RIGHT: 1 << 5,
  DPAD_UP: 1 << 6,
  DPAD_DOWN: 1 << 7,
  L1: 1 << 8,
  R1: 1 << 9,
  L3: 1 << 10,
  R3: 1 << 11,
  OPTIONS: 1 << 12,
  SHARE: 1 << 13,
  TOUCHPAD: 1 << 14,
  PS: 1 << 15,
  // Only in the bridge's "buttons" message: a press travels as l2/r2.
  L2: 1 << 16,
  R2: 1 << 17,
};

export const BUTTONS = [
  { name: 'cross', flag: BTN.CROSS, label: 'Cross', glyph: 'ps-cross', group: 'Face' },
  { name: 'circle', flag: BTN.MOON, label: 'Circle', glyph: 'ps-circle', group: 'Face' },
  { name: 'square', flag: BTN.BOX, label: 'Square', glyph: 'ps-square', group: 'Face' },
  { name: 'triangle', flag: BTN.PYRAMID, label: 'Triangle', glyph: 'ps-triangle', group: 'Face' },
  { name: 'up', flag: BTN.DPAD_UP, label: 'Up', glyph: 'dpad-up', group: 'D-pad' },
  { name: 'down', flag: BTN.DPAD_DOWN, label: 'Down', glyph: 'dpad-down', group: 'D-pad' },
  { name: 'left', flag: BTN.DPAD_LEFT, label: 'Left', glyph: 'dpad-left', group: 'D-pad' },
  { name: 'right', flag: BTN.DPAD_RIGHT, label: 'Right', glyph: 'dpad-right', group: 'D-pad' },
  { name: 'l1', flag: BTN.L1, label: 'L1', group: 'Shoulders and triggers' },
  { name: 'r1', flag: BTN.R1, label: 'R1', group: 'Shoulders and triggers' },
  { name: 'l2', flag: BTN.L2, label: 'L2', group: 'Shoulders and triggers' },
  { name: 'r2', flag: BTN.R2, label: 'R2', group: 'Shoulders and triggers' },
  { name: 'l3', flag: BTN.L3, label: 'L3', group: 'Sticks' },
  { name: 'r3', flag: BTN.R3, label: 'R3', group: 'Sticks' },
  { name: 'create', flag: BTN.SHARE, label: 'Share', group: 'System' },
  { name: 'options', flag: BTN.OPTIONS, label: 'Options', group: 'System' },
  { name: 'touchpad', flag: BTN.TOUCHPAD, label: 'Touchpad', group: 'System' },
];
const PS_BUTTON = { name: 'ps', flag: BTN.PS, label: 'PS' };

/** W3C standard-mapping gamepad button index → chiaki flag (6/7 are analog). */
const GAMEPAD_MAP = {
  0: BTN.CROSS,
  1: BTN.MOON,
  2: BTN.BOX,
  3: BTN.PYRAMID,
  4: BTN.L1,
  5: BTN.R1,
  8: BTN.SHARE,
  9: BTN.OPTIONS,
  10: BTN.L3,
  11: BTN.R3,
  12: BTN.DPAD_UP,
  13: BTN.DPAD_DOWN,
  14: BTN.DPAD_LEFT,
  15: BTN.DPAD_RIGHT,
  16: BTN.PS,
};
// Chrome adds the touchpad click of Sony pads as button 17; other makers have other buttons there.
const SONY_PAD = /054c|dualsense|dualshock/i;

const STICK_MAX = 32767;
const LOOK_MS = 4;
// When a change that can get lost goes out again: about 12 and 30 ms after it, and a little less, so that it is not the look after that.
const AGAIN_MS = [11, 29];
const PS_HOLD_MS = 500;
const PS_TAP_MS = 100;
const NAV_DELAY_MS = 400;
const NAV_REPEAT_MS = 125;
const NEUTRAL = { t: 'cs', b: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };

/** The controller in use; browsers show one only after a button press on it. @returns {Gamepad|null} */
export function findPad() {
  if (!navigator.getGamepads) return null;
  for (const gp of navigator.getGamepads()) {
    if (gp && gp.connected && gp.mapping === 'standard') return gp;
  }
  return null;
}

/** "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)" → the part before the brackets. */
export const padName = (gp) => gp.id.replace(/\s*\(.*$/, '');

/**
 * Keyboard map, also rendered by the help dialog. code → action.
 *
 * Layout follows FPS keyboard conventions (WASD = movement, Shift = aim,
 * R = fire, Space = jump) with mnemonics where they don't conflict
 * (C = Circle, T = Triangle, O = Options, P = PS). Ctrl is deliberately
 * unused: holding it as a button while pressing W/R/T would trigger
 * close-tab / reload / new-tab in the browser.
 */
export const KEY_MAP = [
  { keys: ['Space', 'Enter'], label: 'Cross (jump, confirm)', btn: BTN.CROSS },
  { keys: ['KeyC', 'Backspace'], label: 'Circle (dodge, back)', btn: BTN.MOON },
  { keys: ['KeyF'], label: 'Square (interact, reload)', btn: BTN.BOX },
  { keys: ['KeyT'], label: 'Triangle (swap, special)', btn: BTN.PYRAMID },
  { keys: ['ArrowUp'], label: 'D-pad up', btn: BTN.DPAD_UP },
  { keys: ['ArrowDown'], label: 'D-pad down', btn: BTN.DPAD_DOWN },
  { keys: ['ArrowLeft'], label: 'D-pad left', btn: BTN.DPAD_LEFT },
  { keys: ['ArrowRight'], label: 'D-pad right', btn: BTN.DPAD_RIGHT },
  { keys: ['KeyQ'], label: 'L1', btn: BTN.L1 },
  { keys: ['KeyE'], label: 'R1', btn: BTN.R1 },
  { keys: ['ShiftLeft', 'ShiftRight'], label: 'L2 (aim)', trigger: 'l2' },
  { keys: ['KeyR'], label: 'R2 (fire)', trigger: 'r2' },
  { keys: ['KeyX'], label: 'L3 (left stick click)', btn: BTN.L3 },
  { keys: ['KeyM'], label: 'R3 (right stick click)', btn: BTN.R3 },
  { keys: ['KeyO'], label: 'Options', btn: BTN.OPTIONS },
  { keys: ['Tab'], label: 'Share / Create', btn: BTN.SHARE },
  { keys: ['KeyG'], label: 'Touchpad click', btn: BTN.TOUCHPAD },
  { keys: ['KeyP'], label: 'PS home', btn: BTN.PS },
];

export const KEY_HELP_EXTRA = [
  { keys: ['W', 'A', 'S', 'D'], label: 'Left stick (movement), or D-pad after F2' },
  { keys: ['I', 'J', 'K', 'L'], label: 'Right stick (camera)' },
  { keys: ['F2'], label: 'Switch WASD between left stick and D-pad' },
  { keys: ['F1', '?'], label: 'This help' },
  { keys: ['Esc'], label: 'Stream menu' },
  { text: 'Hold PS on a controller', label: 'Stream menu' },
];

export const keyNames = (codes) => codes.map((code) => code
  .replace(/^Key/, '')
  .replace(/^Arrow/, '')
  .replace(/^(Shift)(Left|Right)$/, '$2 $1'));

/** @param {number} v -1..1 → i16 (linear passthrough — no deadzone, no
 *  anti-deadzone; the console applies its own deadzone). */
function axisToI16(v) {
  const s = Math.round(v * STICK_MAX);
  return Math.max(-STICK_MAX, Math.min(STICK_MAX, s));
}

const held = (st) => st.b | (st.l2 > 30 ? BTN.L2 : 0) | (st.r2 > 30 ? BTN.R2 : 0);

/** Larger-magnitude wins when two sources drive the same stick axis. */
function domAxis(a, b) {
  return Math.abs(b) > Math.abs(a) ? b : a;
}

export const RUMBLE_FILTERS = { off: 0, light: 24, medium: 48, strong: 80 };
const filterLevel = (v, gate) => (v <= gate ? 0 : Math.round(((v - gate) * 255) / (255 - gate)));

export class InputManager {
  constructor(opts) {
    this.send = opts.send;
    this.onGamepadActive = opts.onGamepadActive || (() => {});
    this.onToggleHelp = opts.onToggleHelp || (() => {});
    this.onMenu = opts.onMenu || (() => {});
    this.onNav = opts.onNav || (() => {});
    this.onBlocked = opts.onBlocked || (() => {});
    this.onPsTap = opts.onPsTap || (() => {});
    this.onUserGesture = opts.onUserGesture || (() => {});

    this.hidRumble = opts.hidRumble || null;
    this.rumbleCount = 0;
    this.lastRumble = [0, 0];
    this.rawRumble = [0, 0];
    this.rumbleGate = 0;
    this._lastHaptic = false;

    /** @type {Set<string>} pressed KeyboardEvent.code values */
    this.keys = new Set();
    this.wasdMode = /** @type {'dpad'|'stick'} */ ('stick');

    // Virtual gamepad overlay contribution (set by VirtualGamepad).
    this.overlayState = { b: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };

    this.allowed = ~0;
    this.paused = false;
    this._blocked = 0;
    this._ignored = 0; // held when the menu closed or the controller came back: nothing until they are let go
    this._ps = null;
    this._psTapUntil = 0;
    this._nav = null;

    this.gamepadSeen = false;
    this._lastSentJson = '';
    this._lastSentAt = 0;
    this._changedAt = 0;
    this._again = AGAIN_MS.length;
    this._timer = 0;

    this._onKeyDown = (e) => this._keyDown(e);
    this._onKeyUp = (e) => this._keyUp(e);
    this._onBlur = () => this.keys.clear(); // no keyup comes for a key let go in another window
  }

  attach() {
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    this._refreshGamepadActive();
    this._timer = setInterval(() => this._tick(), LOOK_MS);
  }

  detach() {
    clearInterval(this._timer);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    this.keys.clear();
    if (this.lastRumble[0] || this.lastRumble[1]) this._playRumble(0, 0);
    this.lastRumble = [0, 0];
    this.rawRumble = [0, 0];
    this._lastHaptic = false;
  }

  pause() {
    if (this.paused) return;
    this._holdBack();
    this.keys.clear();
    this._playRumble(0, 0);
    this.paused = true;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this._holdBack();
    const [l, r] = this.lastRumble;
    if (l || r) this._playRumble(l, r);
  }

  _holdBack() {
    const pad = this._gamepadState();
    this._nav = { dir: this._navDir(pad, null), next: Infinity, press: pad.b & BTN.CROSS, back: pad.b & BTN.MOON };
    this._ignored = held(pad);
    this._ps = pad.b & BTN.PS ? { at: 0, used: true } : null;
  }

  /* ── keyboard ── */

  _keyDown(e) {
    this.onUserGesture();
    if (e.code === 'Escape') {
      e.preventDefault();
      if (!e.repeat) this.onMenu(false);
      return;
    }
    if (e.code === 'F1' || e.key === '?') {
      e.preventDefault();
      if (!e.repeat) this.onToggleHelp();
      return;
    }
    if (e.code === 'F2') {
      e.preventDefault();
      if (!e.repeat) this.wasdMode = this.wasdMode === 'dpad' ? 'stick' : 'dpad';
      return;
    }
    if (this._isMapped(e.code)) {
      e.preventDefault();
      if (e.repeat) return; // a key that was already down in the menu
      this.keys.add(e.code);
      this._tick();
    }
  }

  _keyUp(e) {
    if (this.paused) return; // Space presses a button of the menu when it is let go
    if (this._isMapped(e.code)) {
      e.preventDefault();
      this.keys.delete(e.code);
      this._tick();
    }
  }

  _isMapped(code) {
    if (/^(Arrow(Up|Down|Left|Right)|Key[WASDIJKL]|Space|Enter|Backspace|Tab)$/.test(code)) {
      return true;
    }
    return KEY_MAP.some((m) => m.keys.includes(code));
  }

  _keyboardState() {
    const st = { b: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
    for (const m of KEY_MAP) {
      if (!m.keys.some((k) => this.keys.has(k))) continue;
      if (m.btn) st.b |= m.btn;
      else if (m.trigger) st[m.trigger] = 255;
    }
    // WASD: left stick by default, d-pad after F2.
    const w = this.keys.has('KeyW');
    const a = this.keys.has('KeyA');
    const s = this.keys.has('KeyS');
    const d = this.keys.has('KeyD');
    if (this.wasdMode === 'stick') {
      if (a !== d) st.lx = d ? STICK_MAX : -STICK_MAX;
      if (w !== s) st.ly = s ? STICK_MAX : -STICK_MAX; // positive = down
    } else {
      if (w) st.b |= BTN.DPAD_UP;
      if (s) st.b |= BTN.DPAD_DOWN;
      if (a) st.b |= BTN.DPAD_LEFT;
      if (d) st.b |= BTN.DPAD_RIGHT;
    }
    // IJKL: right stick.
    const i = this.keys.has('KeyI');
    const j = this.keys.has('KeyJ');
    const k = this.keys.has('KeyK');
    const l = this.keys.has('KeyL');
    if (j !== l) st.rx = l ? STICK_MAX : -STICK_MAX;
    if (i !== k) st.ry = k ? STICK_MAX : -STICK_MAX;
    return st;
  }

  /* ── gamepad ── */

  _refreshGamepadActive() {
    const active = findPad() !== null;
    if (active !== this.gamepadSeen) {
      this.gamepadSeen = active;
      this._holdBack(); // the press that brought it back is for the page, and one it took along is no tap
      this.onGamepadActive(active);
    }
  }

  _gamepadState() {
    const st = { b: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
    const gp = findPad();
    if (!gp) return st;
    for (const idx in GAMEPAD_MAP) {
      const btn = gp.buttons[idx];
      if (btn && btn.pressed) st.b |= GAMEPAD_MAP[idx];
    }
    if (gp.buttons[17] && gp.buttons[17].pressed && SONY_PAD.test(gp.id)) st.b |= BTN.TOUCHPAD;
    st.l2 = gp.buttons[6] ? Math.round(gp.buttons[6].value * 255) : 0;
    st.r2 = gp.buttons[7] ? Math.round(gp.buttons[7].value * 255) : 0;
    st.lx = axisToI16(gp.axes[0] || 0);
    st.ly = axisToI16(gp.axes[1] || 0); // positive = down (chiaki convention)
    st.rx = axisToI16(gp.axes[2] || 0);
    st.ry = axisToI16(gp.axes[3] || 0);
    return st;
  }

  /**
   * PS on a controller is the page's own button: held, it opens the menu. Only a short tap can go to
   * the console, as a press that starts when the button is let go.
   */
  _psButton(pad, now) {
    const down = pad.b & BTN.PS;
    pad.b &= ~BTN.PS;
    if (down) {
      this._ps ??= { at: now, used: false };
      if (!this._ps.used && now - this._ps.at >= PS_HOLD_MS) {
        this._ps.used = true;
        this.onMenu(true);
      }
    } else if (this._ps) {
      const tapped = !this._ps.used && !this.paused;
      this._ps = null;
      if (tapped && this.allowed & BTN.PS) this._psTapUntil = now + PS_TAP_MS;
      else if (tapped) this.onPsTap();
    }
    if (now < this._psTapUntil) pad.b |= BTN.PS;
  }

  _navDir(pad, was) {
    const far = STICK_MAX * (was ? 0.35 : 0.55); // let go a little later than it starts, so it cannot flicker
    if (pad.b & BTN.DPAD_UP) return 'up';
    if (pad.b & BTN.DPAD_DOWN) return 'down';
    if (pad.b & BTN.DPAD_LEFT) return 'left';
    if (pad.b & BTN.DPAD_RIGHT) return 'right';
    if (Math.max(Math.abs(pad.lx), Math.abs(pad.ly)) < far) return null;
    if (Math.abs(pad.ly) >= Math.abs(pad.lx)) return pad.ly < 0 ? 'up' : 'down';
    return pad.lx < 0 ? 'left' : 'right';
  }

  _navigate(pad, now) {
    const was = this._nav;
    const dir = this._navDir(pad, was.dir);
    const changed = dir !== was.dir;
    const repeat = dir && now >= was.next;
    this._nav = {
      dir,
      next: changed ? now + NAV_DELAY_MS : repeat ? now + NAV_REPEAT_MS : was.next,
      press: pad.b & BTN.CROSS,
      back: pad.b & BTN.MOON,
    };
    if (dir && (changed || repeat)) this.onNav(dir);
    if (this._nav.press && !was.press) this.onNav('press');
    if (this._nav.back && !was.back) this.onNav('back');
  }

  /* ── merge + send ── */

  _tick() {
    const now = performance.now();
    this._refreshGamepadActive();
    const gp = this._gamepadState();
    this._psButton(gp, now);
    if (this.paused) {
      this._navigate(gp, now);
      this._send(NEUTRAL, now);
      return;
    }

    this._ignored &= held(gp);
    gp.b &= ~this._ignored;
    if (this._ignored & BTN.L2) gp.l2 = 0;
    if (this._ignored & BTN.R2) gp.r2 = 0;

    const kb = this._keyboardState();
    const ov = this.overlayState;
    const state = {
      t: 'cs',
      b: (kb.b | gp.b | ov.b) >>> 0,
      l2: Math.max(kb.l2, gp.l2, ov.l2 | 0),
      r2: Math.max(kb.r2, gp.r2, ov.r2 | 0),
      lx: domAxis(domAxis(kb.lx, gp.lx), ov.lx | 0),
      ly: domAxis(domAxis(kb.ly, gp.ly), ov.ly | 0),
      rx: domAxis(domAxis(kb.rx, gp.rx), ov.rx | 0),
      ry: domAxis(domAxis(kb.ry, gp.ry), ov.ry | 0),
    };

    // The bridge drops blocked buttons whatever the page does; here they only get explained.
    const blocked = held(state) & ~this.allowed;
    for (const { flag, label } of [...BUTTONS, PS_BUTTON]) {
      if (blocked & ~this._blocked & flag) this.onBlocked(label);
    }
    this._blocked = blocked;
    state.b &= this.allowed;
    if (!(this.allowed & BTN.L2)) state.l2 = 0;
    if (!(this.allowed & BTN.R2)) state.r2 = 0;
    this._send(state, now);
  }

  _send(state, now) {
    const json = JSON.stringify(state);
    const active = state.b !== 0 || state.l2 !== 0 || state.r2 !== 0 || state.lx !== 0
      || state.ly !== 0 || state.rx !== 0 || state.ry !== 0;
    const changed = json !== this._lastSentJson;
    const again = now - this._changedAt >= AGAIN_MS[this._again];
    if (changed || again || now - this._lastSentAt >= (active ? 50 : 200)) {
      this._lastSentJson = json;
      this._lastSentAt = now;
      const canGetLost = this.send(state);
      if (changed) {
        this._changedAt = now;
        this._again = canGetLost ? 0 : AGAIN_MS.length;
      } else if (again) this._again++;
    }
  }

  rumble(msg) {
    const l = Math.max(0, Math.min(255, msg.l | 0));
    const r = Math.max(0, Math.min(255, msg.r | 0));
    this.rumbleCount++;
    this.rawRumble = [l, r];
    this._lastHaptic = !!msg.h;
    if (this._lastHaptic) {
      this._applyGate();
      return;
    }
    this.lastRumble = [l, r];
    this._playRumble(l, r);
  }

  setRumbleGate(gate) {
    this.rumbleGate = gate;
    if (this._lastHaptic) this._applyGate();
  }

  _applyGate() {
    const [l, r] = this.rawRumble.map((v) => filterLevel(v, this.rumbleGate));
    if (l === this.lastRumble[0] && r === this.lastRumble[1]) return;
    this.lastRumble = [l, r];
    this._playRumble(l, r);
  }

  rumbleOutput() {
    if (this.hidRumble && this.hidRumble.connected) return 'WebHID';
    const gp = findPad();
    return gp && gp.vibrationActuator ? 'Gamepad API' : 'none';
  }

  _playRumble(l, r) {
    if (this.paused) return;
    if (this.hidRumble && this.hidRumble.connected) {
      this.hidRumble.set(l, r);
      return;
    }
    const gp = findPad();
    if (!gp || !gp.vibrationActuator) return;
    const act = gp.vibrationActuator;
    try {
      const p = !l && !r && act.reset
        ? act.reset()
        : act.playEffect('dual-rumble', {
          duration: 5000,
          strongMagnitude: l / 255,
          weakMagnitude: r / 255,
        });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      /* actuator type unsupported */
    }
  }
}
