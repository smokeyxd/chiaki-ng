/**
 * virtual-gamepad.js — touch controls over the picture.
 *
 * Two thumbsticks, D-pad, face buttons, shoulders, stick clicks and the small
 * system buttons. Multi-touch correct via Pointer Events (each finger has its
 * own pointerId; every control captures its pointer). Writes its state into
 * InputManager.overlayState — the merger in input.js does the rest, including
 * the hint for a button that is off. Sizes and places are in app.css.
 */

import { BTN } from './input.js';
import { h, icon } from './ui.js';

const STICK_MAX = 32767;
const EXPO = 1.25; // >1 gently softens small movements, keeps full range at edge

/** Phones and tablets. A laptop with a touch screen keeps the computer's layout. */
export const isTouchDevice = () => matchMedia('(pointer: coarse)').matches;

export class VirtualGamepad {
  constructor(parent, input) {
    this.input = input;
    this.pressed = new Set();
    this.buttons = [];
    this.sticks = [];

    const left = this._stick('left');
    const right = this._stick('right');
    this.root = h('div', { class: 'vpad', 'aria-hidden': 'true', hidden: true },
      h('div', { class: 'v-top left' }, this._button(BTN.L2, 'L2'), this._button(BTN.L1, 'L1')),
      h('div', { class: 'v-top right' }, this._button(BTN.R1, 'R1'), this._button(BTN.R2, 'R2')),
      left,
      right,
      h('div', { class: 'v-dpad' },
        this._button(BTN.DPAD_UP, icon('dpad-up', 24), 'at-up'),
        this._button(BTN.DPAD_LEFT, icon('dpad-left', 24), 'at-left'),
        this._button(BTN.DPAD_RIGHT, icon('dpad-right', 24), 'at-right'),
        this._button(BTN.DPAD_DOWN, icon('dpad-down', 24), 'at-down')),
      h('div', { class: 'v-face' },
        this._button(BTN.PYRAMID, icon('ps-triangle', 24), 'at-up'),
        this._button(BTN.BOX, icon('ps-square', 24), 'at-left'),
        this._button(BTN.MOON, icon('ps-circle', 24), 'at-right'),
        this._button(BTN.CROSS, icon('ps-cross', 24), 'at-down')),
      this._button(BTN.L3, 'L3', 'v-l3'),
      this._button(BTN.R3, 'R3', 'v-r3'),
      h('div', { class: 'v-system' },
        h('div', { class: 'pair' }, this._button(BTN.SHARE, 'SHARE'), this._button(BTN.TOUCHPAD, 'PAD')),
        h('div', { class: 'pair' }, this._button(BTN.PS, 'PS'), this._button(BTN.OPTIONS, 'OPT'))),
      h('div', { class: 'no-room' },
        h('p', { class: 'larger' }, 'Make the window larger or turn your phone sideways.'),
        h('p', { class: 'turn' }, 'Turn your phone sideways.')));
    this.setAllowed(~BTN.PS);
    parent.append(this.root);
  }

  show(on) {
    if (!on) {
      for (const { node } of this.buttons) node.classList.remove('down');
      for (const s of this.sticks) this._release(s);
      this.pressed.clear();
      this._publish();
    }
    this.root.hidden = !on;
  }

  destroy() {
    this.show(false);
    this.root.remove();
  }

  setAllowed(mask) {
    for (const { node, flag } of this.buttons) {
      const off = !(mask & flag);
      if (flag === BTN.PS) node.hidden = off;
      else node.classList.toggle('off', off);
      if (!off || !this.pressed.delete(flag)) continue;
      node.classList.remove('down');
      this._publish();
    }
  }

  _publish() {
    let b = 0;
    for (const flag of this.pressed) b |= flag;
    const [l, r] = this.sticks;
    this.input.overlayState = {
      b: b & 0xffff,
      l2: b & BTN.L2 ? 255 : 0,
      r2: b & BTN.R2 ? 255 : 0,
      lx: Math.round(l.x * STICK_MAX),
      ly: Math.round(l.y * STICK_MAX), // positive = down
      rx: Math.round(r.x * STICK_MAX),
      ry: Math.round(r.y * STICK_MAX), // positive = down
    };
  }

  _button(flag, glyph, place = '') {
    const lock = icon('lock', 14);
    lock.classList.add('lock');
    const node = h('div', { class: 'vbtn ' + place }, h('span', { class: 'glyph' }, glyph), lock);
    this.buttons.push({ node, flag });
    node.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { node.setPointerCapture(e.pointerId); } catch { /* synthetic or stale pointer */ }
      node.classList.add('down');
      this.input.onUserGesture();
      this.pressed.add(flag);
      this._publish();
    });
    const end = (e) => {
      e.preventDefault();
      node.classList.remove('down');
      this.pressed.delete(flag);
      this._publish();
    };
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
    return node;
  }

  _stick(side) {
    const nub = h('div', { class: 'v-nub' });
    const base = h('div', { class: 'v-base' });
    const zone = h('div', { class: 'v-zone ' + side }, base, nub);
    const s = { zone, nub, x: 0, y: 0, pointer: -1 };
    this.sticks.push(s);

    const track = (e) => {
      const rect = base.getBoundingClientRect();
      const radius = (rect.width / 2.7) * 1.3;
      const dx = e.clientX - (rect.left + rect.width / 2);
      const dy = e.clientY - (rect.top + rect.height / 2);
      const mag = Math.hypot(dx, dy) || 1;
      const deflection = Math.min(1, mag / radius);
      nub.style.transform = `translate(${(dx / mag) * deflection * radius}px, ${(dy / mag) * deflection * radius}px)`;
      // A mild expo curve makes the stick a touch less twitchy; the nub itself follows the finger linearly.
      const out = Math.pow(deflection, EXPO);
      s.x = (dx / mag) * out;
      s.y = (dy / mag) * out;
      this._publish();
    };

    zone.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (s.pointer !== -1) return;
      s.pointer = e.pointerId;
      try { zone.setPointerCapture(e.pointerId); } catch { /* synthetic or stale pointer */ }
      zone.classList.add('down');
      this.input.onUserGesture();
      track(e);
    });
    zone.addEventListener('pointermove', (e) => {
      if (e.pointerId !== s.pointer) return;
      e.preventDefault();
      track(e);
    });
    const release = (e) => {
      if (e.pointerId !== s.pointer) return;
      e.preventDefault();
      this._release(s);
      this._publish();
    };
    zone.addEventListener('pointerup', release);
    zone.addEventListener('pointercancel', release);
    return zone;
  }

  _release(s) {
    s.pointer = -1;
    s.x = 0;
    s.y = 0;
    s.nub.style.transform = '';
    s.zone.classList.remove('down');
  }
}
