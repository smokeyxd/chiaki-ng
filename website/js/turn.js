/**
 * turn.js — on the play screen: how long the turn lasts, and whether somebody still holds the controls.
 */

import { secondsTo, shortLeft } from './lobby.js';
import { $, h, icon, mmss } from './ui.js';

const IDLE_MS = 5 * 60_000;
const IDLE_NOTE_MS = 4 * 60_000;
const STICK_MOVED = 4000; // of 32767: more than a worn stick does by itself

const time = h('span');
const timer = h('div', { id: 'turn', class: 'timer', hidden: true }, icon('clock', 16), time);
const note = h('div', { class: 'banner warn', role: 'status', hidden: true });
const say = h('p', { class: 'sr-only', role: 'status' });
$('play-bar').after(timer);
$('lost-banner').after(note);
$('play').append(say);

let clockOn = 0;
let endsAt = null;
let others = false; // somebody plays along: player 1 may put the controller down, as it would end their game too
let touchedAt = 0;
let last = null;

const setText = (node, text) => node.textContent !== text && (node.textContent = text);

/** Not just any input: the page sends the state of the controls all the time. */
function handsOn(msg) {
  if (msg.t !== 'cs') return;
  const moved = !last || msg.b !== last.b || ['lx', 'ly', 'rx', 'ry'].some((axis) => Math.abs(msg[axis] - last[axis]) > STICK_MOVED)
    || ['l2', 'r2'].some((axis) => Math.abs(msg[axis] - last[axis]) > 30);
  if (!moved) return;
  last = msg;
  touchedAt = Date.now();
}

export function setTurn(state) {
  endsAt = state.endsAt;
  others = state.seats.length > 0;
}

export function startTurn(session, onIdle) {
  const { send } = session.input;
  session.input.send = (msg) => {
    handsOn(msg);
    return send(msg);
  };
  last = null;
  touchedAt = Date.now();
  say.textContent = '';
  clearInterval(clockOn);
  clockOn = setInterval(() => {
    const left = endsAt && secondsTo(endsAt);
    timer.hidden = !endsAt;
    if (endsAt) {
      timer.classList.toggle('soon', left <= 60);
      timer.classList.toggle('last', left <= 10);
      setText(time, left <= 60 ? shortLeft(endsAt) : mmss(left));
      if (left <= 10) setText(say, '10 seconds left.');
    }
    if (!session.played || (others && !session.signaling.join)) touchedAt = Date.now();
    const still = Date.now() - touchedAt;
    const text = still > IDLE_NOTE_MS ? `Still there? Move a stick or press X, or ${session.signaling.join ? 'you leave the game' : 'your turn ends'} in a minute.`
      : endsAt && left <= 60 && left > 50 ? 'Your turn ends in 1 minute.' : '';
    if (note.hidden !== !text || note.textContent !== text) {
      note.hidden = !text;
      note.replaceChildren(...(text ? [icon('clock'), h('span', { class: 'text' }, text)] : []));
    }
    if (still > IDLE_MS) onIdle();
  }, 250);
}

export function endTurn() {
  clearInterval(clockOn);
  timer.hidden = true;
  note.hidden = true;
  endsAt = null;
}
