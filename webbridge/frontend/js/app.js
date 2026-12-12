import { api } from './signaling.js';
import { findPad, padName } from './input.js';
import { isTouchDevice } from './virtual-gamepad.js';
import { dualsense } from './vibration.js';
import { enterFullscreen } from './menu.js';
import { showOwner, startOwner } from './owner.js';
import { SCREENS, screenFor, showScreen } from './screens.js';
import { Session } from './session.js';
import { $, BRAND_NAME, SOURCE_URL, PRIVACY_NOTE, h, loadIcons, toast } from './ui.js';

const NO_PAD_MS = 12000;

let wsPort = 9081;
let busy = false;

const home = () => showOwner(play);

async function play(target) {
  if (busy) return;
  busy = true;
  enterFullscreen().catch(() => {}); // first, while this still is a click; not waited for, it may never be answered
  if (!await waitForPad()) {
    busy = false;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    home();
    return;
  }
  new Session(target, wsPort, ({ reason, played, kind }) => {
    busy = false;
    if (kind === 'left') {
      home();
      if (played) toast('You left the session.');
      return;
    }
    const name = kind || screenFor(reason, played);
    showScreen(name, {
      raw: ['ended', 'stopped'].includes(name) ? undefined : reason,
      on: { retry: () => play(target), lobby: home },
    });
  }).start();
}

function waitForPad() {
  if (findPad()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (go) => {
      clearInterval(poll);
      clearTimeout(slow);
      document.removeEventListener('keydown', onKey);
      resolve(go);
    };
    const onKey = (e) => e.key === 'Escape' && end(false);
    const texts = {
      values: { other: isTouchDevice() ? 'touch controls' : 'keyboard' },
      on: { other: () => end(true), cancel: () => end(false) },
    };
    const poll = setInterval(() => {
      const pad = findPad();
      if (!pad) return;
      clearInterval(poll);
      clearTimeout(slow);
      showScreen('found', { values: { controller: padName(pad) } });
      setTimeout(() => end(true), 600);
    }, 50);
    const slow = setTimeout(() => showScreen('noController', texts), NO_PAD_MS);
    document.addEventListener('keydown', onKey);
    showScreen('waiting', texts);
  });
}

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

dualsense.reconnect().catch(() => {});
window.addEventListener('pagehide', () => {
  dualsense.set(0, 0);
  dualsense.clearTriggers();
});

startOwner();
const preview = new URLSearchParams(location.search).get('screen');
if (Object.hasOwn(SCREENS, preview)) {
  // ?screen=<name> shows one message page with sample values. loggedOut, noRole, closed, inUse and ready are for a
  // site in front of the bridge: this page never opens them.
  showScreen(preview, {
    values: { name: 'Ana', time: '03:12', minutes: 30, controller: 'DualSense Wireless Controller', other: 'keyboard' },
    raw: SCREENS[preview].retry && 'the reason as the bridge gave it',
  });
} else {
  api('api/info').then((info) => (wsPort = info.wsPort), () => {}).then(home);
}
