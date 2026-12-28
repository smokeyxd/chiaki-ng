/**
 * app.js — the website's start: who is signed in, which page is on screen, and the way into a session and back.
 * In place of the bridge page's own; the state pages, the parts and the session itself are the bridge page's.
 */

import { api, listen, loadMe, me, REFUSED } from './signaling.js';
import { findPad, padName } from './input.js';
import { isTouchDevice } from './virtual-gamepad.js';
import { dualsense } from './vibration.js';
import { enterFullscreen } from './menu.js';
import { startOwner } from './owner.js';
import { screenFor, showScreen } from './screens.js';
import { Session } from './session.js';
import { avatar, chime, drawLobby, offerClock, SEAT_OVER, setLine, withTimes } from './lobby.js';
import { drawSite } from './site.js';
import { endTurn, setTurn, startTurn } from './turn.js';
import { drawWatch } from './watch.js';
import { $, BRAND_NAME, SOURCE_URL, PRIVACY_NOTE, button, h, icon, loadIcons, toast } from './ui.js';

const NO_PAD_MS = 12_000;
const OFFLINE_MS = 5000;
const ASK_MS = 5000;

let state = null;
let view = '';
let session = null;
let cancelPad = null;
let offline = 0;
let cutOff = false;

const on = {
  signIn: () => location.assign('auth/login'),
  signOut,
  again: async () => {
    const { allowed } = await api('api/recheck', {}).catch((e) => toast(e.message, 'error') || {});
    if (allowed) await start();
    else if (allowed === false) toast("You're still not on the list.");
  },
  play,
  join: () => play(true),
  leave: () => setLine(false),
};

function draw(fresh = false) {
  if (view === 'own') return;
  for (const link of document.querySelectorAll('.topbar nav a')) {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (!me) fresh && showScreen('loggedOut', { on });
  else if (!me.allowed) fresh && showScreen('noRole', { values: { name: me.name }, on });
  else if (!state) return;
  else if (view === 'owner') drawSite(state, fresh);
  else return drawLobby(state, on, fresh);
  drawWatch(null);
}

function home() {
  if (session) return;
  if (cancelPad) cancelPad();
  if (cutOff) {
    view = 'offline';
    showScreen('offline');
    drawWatch(null);
    return;
  }
  view = me && me.owner && location.hash === '#owner' ? 'owner' : 'lobby';
  draw(true);
}

async function signOut() {
  await api('api/logout', {}).catch(() => {});
  location.replace('/');
}

function header() {
  for (const old of document.querySelectorAll('.topbar nav, .topbar .user')) old.remove();
  if (!me) return;
  // A message page has the address of the page it came from, so going back there changes no address.
  const nav = h('nav', { 'aria-label': 'Pages', onclick: (e) => e.target.hash === location.hash && home() },
    h('a', { href: '#lobby' }, 'Lobby'),
    me.owner && h('a', { href: '#owner' }, 'Owner'));
  const user = h('details', { class: 'user' },
    h('summary', { 'aria-label': 'Account: ' + me.name },
      avatar(me),
      h('span', { class: 'name' }, me.name), icon('chevron-down', 16)),
    h('div', { class: 'pop' }, button('Sign out', 'ghost', signOut, 'log-out')));
  document.querySelector('.topbar .brand').after(nav);
  document.querySelector('.topbar').append(user);
}
document.addEventListener('pointerdown', (e) => {
  const user = document.querySelector('.user[open]');
  if (user && !user.contains(e.target)) user.open = false;
});
document.addEventListener('keydown', (e) => {
  const user = document.querySelector('.user[open]');
  if (!user || e.key !== 'Escape') return;
  user.open = false;
  user.firstChild.focus();
});

let lock = null;
let asking = false; // one at a time: a second lock that nobody knows of would keep the screen on for good

const waits = () => !session && !!(state?.place || (state?.mine && !state.mine.play));

/** A phone that goes dark drops out of the line. During a game the session keeps the screen on. */
async function keepAwake() {
  if (asking) return;
  if (!waits()) {
    lock?.release();
    lock = null;
  } else if ((!lock || lock.released) && document.visibilityState === 'visible') {
    asking = true;
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
    asking = false;
    if (!waits()) keepAwake();
  }
}
document.addEventListener('visibilitychange', keepAwake);

function onState(next) {
  const { mine: had, place: waited } = state || {};
  const fresh = !state || view === 'offline';
  online();
  state = withTimes(next);
  setTurn(state);
  keepAwake();
  if (waited && state.mine) {
    chime();
    if (view !== 'lobby') toast("It's your turn. Go to the lobby to play.");
  }
  if (cancelPad && had && !state.mine && state.playing) { // with nobody next, the console is still free to take
    home();
    toast('Your turn went to the next person.');
  }
  if (fresh) home();
  else draw();
}

function online() {
  clearTimeout(offline);
  offline = 0;
  cutOff = false;
}

function onTrouble(refused) {
  offline ||= setTimeout(() => {
    cutOff = true;
    if (view !== 'own') home();
  }, OFFLINE_MS);
  if (refused) setTimeout(start, 2000);
}

let ownerOn = false;

async function start() {
  try {
    await loadMe();
  } catch {
    onTrouble(true);
    return;
  }
  header();
  if (!me || !me.allowed) {
    online();
    state = null;
    keepAwake();
    if (view !== 'own') home();
    return;
  }
  if (me.owner && !ownerOn) startOwner();
  ownerOn = me.owner;
  listen(onState, onTrouble);
  if (!view) home();
}

setInterval(async () => {
  if (!me || me.allowed) return;
  await loadMe().catch(() => {});
  if (!me || me.allowed) start();
}, ASK_MS);

async function play(join = false) {
  if (session || cancelPad) return;
  enterFullscreen().catch(() => {}); // first, while this still is a click; not waited for, it may never be answered
  view = 'own';
  drawWatch(null);
  if (!await waitForPad()) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (view === 'own') home();
    return;
  }
  let idle = false;
  session = new Session({ host: '', name: 'Console' }, 0, ({ reason, played, kind }) => {
    session = null;
    endTurn();
    if (reason.startsWith(REFUSED)) {
      home();
      toast(reason.slice(REFUSED.length), 'error');
    } else if (kind === 'left') {
      // Cancelled before the picture, with somebody waiting: the turn stays for a minute.
      if (!join && (played || !state?.waiting)) setLine(false);
      if (idle) showScreen('idle', { values: { over: join ? 'you left the game' : 'your turn ended' }, on: { lobby: home } });
      else home();
      if (played && !idle) toast('You left the session.');
    } else {
      const name = kind || (join && SEAT_OVER[reason]) || screenFor(reason, played);
      const fine = ['ended', 'stopped', 'noGame', 'gameOver', 'noHours', 'leftGame'].includes(name);
      showScreen(name, { raw: fine ? undefined : reason, on: { retry: () => play(join), lobby: home } });
    }
  });
  session.signaling.join = join;
  $('play').classList.toggle('along', join); // owner.js asks about PS then: only player 1's page hears of it by itself
  session.leaving = () => (join ? 'Leave? The others play on.' : state?.seats?.length ? 'Leave? The game ends for everybody.' : 'Leave? Your turn ends.');
  startTurn(session, () => {
    idle = true;
    session.leave();
  });
  session.start();
}

/** Browsers show a controller only after a press on it, so ask for one. @returns {Promise<boolean>} false: cancelled */
function waitForPad() {
  if (findPad()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (go) => {
      clearInterval(poll);
      clearTimeout(slow);
      document.removeEventListener('keydown', onKey);
      cancelPad = null;
      resolve(go);
    };
    const onKey = (e) => e.key === 'Escape' && end(false);
    const show = (name) => {
      showScreen(name, {
        values: { other: isTouchDevice() ? 'touch controls' : 'keyboard' },
        on: { other: () => end(true), cancel: () => end(false) },
      });
      offerClock(state);
    };
    const poll = setInterval(() => {
      const pad = findPad();
      if (!pad) return;
      clearInterval(poll);
      clearTimeout(slow);
      showScreen('found', { values: { controller: padName(pad) } });
      setTimeout(() => end(true), 600);
    }, 50);
    const slow = setTimeout(() => show('noController'), NO_PAD_MS);
    document.addEventListener('keydown', onKey);
    cancelPad = () => end(false);
    show('waiting');
  });
}

// What the bridge page says is about the bridge. The site and the home agent (it keeps the bridge's log) add their part.
PRIVACY_NOTE.unshift(
  'This site keeps a log of sign-ins, guests, direct connections, turns, playing along, watching and refused requests for 30 days: the time, your Discord name and ID, '
    + 'and your internet address in a scrambled form.',
  "While you're signed in, the owner sees your Discord name and picture. While it's your turn or you play along, the others on the list see them too. "
    + 'If the owner lets you in as a guest, this site keeps your name and ID until your time is over or the owner removes you.',
  'This site and the stream go through Cloudflare, which sees your internet address. '
    + 'The picture, the sound and your button presses pass through it encrypted, whether you play alone or along with others.',
  "If the owner sets you to a direct connection, the stream goes straight between you and the owner's computer, "
    + 'and this site keeps your name and ID until the owner turns that off.',
  'Friends can watch a running game. Its picture and sound then also go to Cloudflare, which passes them on to whoever watches. '
    + 'Cloudflare has to open this copy to pass it on, so it could see it. Your button presses are not in it.',
  'If you watch, Cloudflare sees your internet address, and the others on this site only see how many are watching. '
    + 'The log above says who watched, when and for how long.',
);
PRIVACY_NOTE.splice(-1, 0, 'That log is deleted after 30 days too, the next time that computer hosts.');
loadIcons().catch(() => {});
for (const node of document.querySelectorAll('.brand-name')) node.textContent = BRAND_NAME;
$('link-source').href = SOURCE_URL;
$('privacy-note').append(...PRIVACY_NOTE.map((text) => h('p', {}, text)));
$('btn-privacy').addEventListener('click', (e) => {
  const note = $('privacy-note');
  note.hidden = !note.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!note.hidden));
  e.currentTarget.scrollIntoView({ block: 'nearest' });
});

// Reopen a DualSense this site may already use for vibration (no prompt), and leave nothing on when the page goes
// away mid-game: no motors, no trigger effects, no session.
dualsense.reconnect().catch(() => {});
window.addEventListener('pagehide', () => {
  dualsense.set(0, 0);
  dualsense.clearTriggers();
  if (session) session.signaling.stop();
});
window.addEventListener('hashchange', home);

const SIGN_IN = {
  failed: "That didn't work. Try to sign in again.",
  cancelled: 'You stopped the sign-in at Discord.',
  unavailable: "Discord doesn't answer right now. Try again in a minute.",
  blocked: 'Too many tries. Wait half an hour, then try again.',
};
const problem = new URLSearchParams(location.search).get('signin');
if (problem) history.replaceState(null, '', '/');

start().then(() => {
  if (me || !Object.hasOwn(SIGN_IN, problem)) return;
  $('page-state').querySelector('[role="status"]')?.after(
    h('div', { class: 'banner warn', role: 'alert' }, icon('warning'), h('span', { class: 'text' }, SIGN_IN[problem])));
});
