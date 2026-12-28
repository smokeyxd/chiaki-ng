/**
 * lobby.js — which page goes with what the site last said, and the line to wait in.
 */

import { api } from './signaling.js';
import { SCREENS, showScreen } from './screens.js';
import { $, BRAND_NAME, button, h, icon, mmss, toast, whileBusy } from './ui.js';
import { drawWatch, watchRow } from './watch.js';

const canPlay = typeof VideoDecoder !== 'undefined' && typeof RTCPeerConnection !== 'undefined';

// The bridge page wrote these for a site without a line.
SCREENS.loggedOut.meta = "We use your Discord name and picture to show who's playing, and your ID and role in our server to know who can play.";
SCREENS.ready.body = '{how}. When someone is waiting, a turn lasts {minutes} minutes.';
SCREENS.inUse.body = "{how}. This page updates by itself when it's free.";
SCREENS.closed.body = 'The owner has closed it, or the link to the console is away for a moment.';
SCREENS.noRole.body = 'The owner can see your name here and let you in. Keep this page open, it goes on by itself. '
  + 'If you just got the role, or were in a moment ago, press Check again.';
Object.assign(SCREENS, {
  turnOf: { ...SCREENS.inUse, title: "It's {name}'s turn" },
  yourTurn: {
    ...SCREENS.ready,
    title: "It's your turn",
    body: 'Press Play to start. If you wait too long, it goes to the next person.',
    actions: [['play', 'Play', 'primary'], ['leave', 'Give up my turn', 'ghost']],
    meta: '',
  },
  elsewhere: {
    icon: 'info',
    title: "You're playing in another tab",
    body: 'This page updates by itself when that session ends. Ending it there ends the game for {all}.',
    actions: [['leave', 'End it there', '']],
  },
  idle: {
    icon: 'clock',
    title: 'Are you still there?',
    body: 'Nobody touched the controls for 5 minutes, so {over}.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  offline: {
    icon: 'wifi-off',
    title: 'No connection',
    body: "We can't reach the site. Check your internet. This page tries again by itself.",
  },
  noUser: {
    icon: 'warning',
    title: 'The PS5 needs one more user',
    body: 'Everybody who plays needs a user of their own there. Ask the owner to sign one in before the next game starts.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  noHelper: {
    icon: 'warning',
    title: "The PS5 didn't let your controller in",
    body: "Ask the owner to check PS5 Upload's helper on the PS5, then try again.",
    retry: true,
  },
  notYet: {
    icon: 'clock',
    title: "The PS5 isn't ready for you yet",
    body: 'It needs about a minute after it wakes up. Wait a little, then try again.',
    retry: true,
  },
  farAway: {
    icon: 'warning',
    title: 'Only one can play right now',
    body: "The computer that runs the stream isn't in the PS5's network. Ask the owner to use one that is.",
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  padLost: {
    icon: 'warning',
    title: 'The PS5 lost your controller',
    body: 'The one in your hands is fine. Try again, and tell the owner if it keeps happening.',
    retry: true,
  },
  noGame: {
    icon: 'info',
    title: 'That game is over',
    body: 'It ended before you were in. Wait in the lobby for the next one.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  gameOver: {
    icon: 'check',
    title: 'The game is over',
    body: "Player 1's game ended, and with it everybody else's.",
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  noHours: {
    icon: 'clock',
    title: 'The free hours are used up',
    body: 'Playing together works again next month. Until then you can still take a turn.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  leftGame: {
    icon: 'check',
    title: 'You left the game',
    body: 'The others play on. You can join again from the lobby.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
});
/** Why the game ends for player 2, 3 or 4 only. The other reasons are the same as for player 1. */
export const SEAT_OVER = {
  'no user': 'noUser',
  'no controller': 'noHelper',
  'not yet': 'notYet',
  'no console': 'farAway',
  'controller lost': 'padLost',
  'no game': 'noGame',
  'game over': 'gameOver',
  'no hours left': 'noHours',
  stopped: 'leftGame',
};
if (!canPlay) {
  SCREENS.ready.actions = [];
  SCREENS.yourTurn.actions.shift();
}

export function avatar({ name, avatar: picture }) {
  const node = h('span', { class: 'avatar', 'aria-hidden': 'true' }, [...name][0].toUpperCase());
  const img = picture && h('img', { src: 'api/avatar?of=' + picture, alt: '', onload: () => node.replaceChildren(img) });
  return node;
}

export const person = (who, text, small) => h('span', { class: 'person' }, avatar(who),
  h('span', {}, h('span', { class: 'who' }, text), small && h('span', { class: 'help who' }, small)));

/** Replaces the content only when it says something else, so nothing flickers and the focus stays. @returns {boolean} replaced */
export function fill(node, key, make) {
  if (node.dataset.key === key) return false;
  node.dataset.key = key;
  node.replaceChildren(...make());
  return true;
}

const clocks = new Map();

export function clock(node, text) {
  node.textContent = text();
  clocks.set(node, text);
  return node;
}
setInterval(() => {
  for (const [node, text] of clocks) {
    if (!node.isConnected) clocks.delete(node);
    else if (node.textContent !== text()) node.textContent = text();
  }
}, 250);

export const secondsTo = (at) => Math.max(0, Math.ceil((at - Date.now()) / 1000));
export const secondsSince = (at) => Math.max(0, Math.floor((Date.now() - at) / 1000));
export const shortLeft = (at) => `${mmss(secondsTo(at)).replace(/^0/, '')} left`;

/** Seconds from the site become times on this computer's clock. */
export function withTimes(state) {
  const at = (seconds, sign) => (seconds == null ? null : Date.now() + sign * seconds * 1000);
  state.startedAt = at(state.playing?.seconds, -1);
  state.endsAt = at(state.mine?.left, 1);
  state.offerEndsAt = state.waiting ? at(state.mine?.offer, 1) : null;
  return state;
}

export function offerClock(state) {
  if (!state.offerEndsAt) return;
  const node = h('p', { class: 'help mono' });
  $('page-state').append(clock(node, () => shortLeft(state.offerEndsAt)));
}

const others = h('div', { class: 'others', role: 'status' });
const joinButton = button('', 'primary', null, 'gamepad');
const joinRow = h('div', { class: 'joining' }, others, joinButton);

export const playerText = ({ seat, name }) => `Player ${seat}: ${name}`;
const canJoin = (state) => canPlay && !!state.join;

function drawJoin(state) {
  const { seats, join } = state;
  fill(others, JSON.stringify(seats), () => seats.map((one) => person(one, playerText(one))));
  const focused = document.activeElement === joinButton;
  if (join) joinButton.lastChild.data = `Join as player ${join}`;
  joinButton.hidden = !canJoin(state);
  joinRow.hidden = joinButton.hidden && !seats.length;
  if (focused && joinButton.hidden) $('page-state').querySelector('h1').focus({ preventScroll: true });
}

const ORDINAL = { 2: '2nd', 3: '3rd' };
const placeText = (place) => (place === 1 ? "You're next in line" : `You're ${ORDINAL[place] || place + 'th'} in line`);
export const waitingText = (n) => (n === 1 ? '1 person is waiting.' : `${n} people are waiting.`);

let place = 0;
let audio = null;
const lineText = h('p', { role: 'status' });
const lineButton = button('', '', () => whileBusy(lineButton, async () => {
  audio ??= new AudioContext(); // browsers allow no sound before a click
  await setLine(!place);
}));
const line = h('div', { class: 'queue' }, lineText, lineButton);

function drawLine(state) {
  place = state.place;
  const text = place ? placeText(place) + '. Keep this page open.' : state.waiting ? waitingText(state.waiting) : 'Nobody else is waiting.';
  if (lineText.textContent !== text) lineText.textContent = text; // only a change is read out
  lineButton.lastChild.data = place ? 'Leave the line' : 'Join the line';
  lineButton.className = place || canJoin(state) ? 'btn' : 'btn primary';
  if (place) document.title = `${placeText(place)} · ${BRAND_NAME}`;
}

export const setLine = (inLine, keepalive) => api('api/line', { in: inLine }, keepalive).catch((e) => {
  if (!keepalive) toast(e.message, 'error');
});

export function chime() {
  if (!audio) return;
  audio.resume().catch(() => {});
  [660, 880].forEach((frequency, i) => {
    const tone = new OscillatorNode(audio, { frequency });
    tone.connect(new GainNode(audio, { gain: 0.15 })).connect(audio.destination);
    tone.start(audio.currentTime + i * 0.18);
    tone.stop(audio.currentTime + i * 0.18 + 0.15);
  });
}

function pageFor({ open, minutes, players, playing, mine, seat, seats }) {
  if (!open) return ['closed'];
  if ([mine, seat].some((my) => my?.play && !my.here)) return ['elsewhere', mine && seats.length ? { all: 'everybody' } : {}];
  if (mine && !mine.play) return ['yourTurn'];
  const together = players > 1;
  const how = together ? `Up to ${players} people play together` : 'One person plays at a time';
  if (mine || !playing) return ['ready', together ? { how: how + '. Whoever starts is player 1, then the others can join' } : { how, minutes }];
  return [playing.seconds === null ? 'turnOf' : 'inUse', { how, name: playing.name, avatar: playing.avatar }];
}

const oldBrowser = () => {
  const copy = button('Copy link', '', async () => {
    await navigator.clipboard.writeText(location.origin);
    toast('Link copied', 'success');
  }, 'copy');
  return h('div', { class: 'banner warn' }, icon('warning'),
    h('span', { class: 'text' }, h('strong', {}, "This browser can't play the stream"), h('br'), 'Use a recent Chrome or Edge.'),
    navigator.clipboard && copy);
};

let shown = '';

export function drawLobby(state, on, fresh) {
  const [name, values = {}] = pageFor(state);
  const now = JSON.stringify([name, values]);
  const hasLine = name === 'inUse' || name === 'turnOf';
  if (fresh || now !== shown) {
    shown = now;
    const focused = [line, watchRow, joinRow].some((row) => row.contains(document.activeElement)) && document.activeElement;
    showScreen(name, { values, on });
    const under = $('page-state').querySelector('[role="status"]');
    if (hasLine) {
      $('page-state').querySelector(':scope > .icon').replaceWith(avatar(values));
      joinButton.onclick = on.join;
      under.after(joinRow, watchRow, line);
    }
    if (hasLine && focused) focused.focus();
    if (!canPlay && (['ready', 'yourTurn'].includes(name) || (hasLine && state.players > 1))) under.after(oldBrowser());
    if (name === 'yourTurn') document.title = `It's your turn · ${BRAND_NAME}`;
  }
  for (const old of $('page-state').querySelectorAll(':scope > .mono')) old.remove();
  if (name === 'yourTurn') offerClock(state);
  if (name === 'inUse') {
    $('page-state').append(clock(h('p', { class: 'help mono' }), () => 'Playing for ' + mmss(secondsSince(state.startedAt))));
  }
  if (hasLine) {
    drawJoin(state);
    drawLine(state);
  }
  drawWatch(hasLine || name === 'ready' ? state : null);
}
