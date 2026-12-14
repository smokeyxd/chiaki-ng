/**
 * watch.js — the running game for whoever does not play. The picture comes from Cloudflare, and nothing goes back.
 * Pressed once, it goes on by itself with every next game, until Stop or until the page closes.
 */

import { api, TAB } from './signaling.js';
import { $, button, h } from './ui.js';

const BEAT_MS = 3000; // the site drops a page that says nothing for 10 s
const PICTURE_MS = 15_000; // the longest wait for a picture, or with one that stands still
const HIDDEN_MS = 5 * 60_000;
const AGAIN_MS = 7000; // the site allows 10 tries a minute
const TRIES = 3;

const NO_PICTURE = { text: "The picture didn't come. Check your internet, then try again.", go: 'Try again' };
const ELSEWHERE = { text: 'You started to watch in another tab, so it stopped here.', go: 'Watch here' };
const NO_H265 = "This game is in H.265, which this browser can't show. Try another browser or device.";

let site = null;
let playing = false;
let wanted = false;
let stuck = null;
let tries = 0;
let triedAt = 0;
let again = 0;
let hiddenAt = 0;
let viewer = null;

const bye = ({ id }) => api('api/watch/stop', { watch: id }, true).catch(() => {});

function leave() {
  const v = viewer;
  if (!v) return;
  viewer = null;
  clearInterval(v.beat);
  v.pc.close();
  if (v.id) bye(v);
  video.srcObject = null;
  // In full screen nobody would see what the page says now, and nothing on the page can have the focus.
  if (document.fullscreenElement === video) document.exitFullscreen().then(focusPage, () => {});
  else video.webkitExitFullscreen?.(); // an iPhone's own player
}

/** @param {object|null} why null: just not now, it may be tried again as often as it takes */
function lost(v, why) {
  if (viewer !== v) return;
  leave();
  if (why && --tries <= 0) stuck = why;
  go();
  draw();
}

async function connect() {
  const pc = new RTCPeerConnection();
  const v = viewer = { id: '', pc, known: false, picture: false, frames: 0, aliveAt: 0, beat: 0 };
  triedAt = Date.now();
  try {
    const { watch, sdp } = await api('api/watch', { tab: TAB });
    v.id = watch;
    if (viewer !== v) return void bye(v);
    v.aliveAt = Date.now();
    v.beat = setInterval(() => look(v), BEAT_MS);
    const stream = video.srcObject = new MediaStream();
    pc.ontrack = ({ track }) => stream.addTrack(track);
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((resolve) => {
      pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve();
      pc.onicegatheringstatechange();
      setTimeout(resolve, 2000); // the ones found by then will do: Cloudflare sees where the page comes from
    });
    await api('api/watch/answer', { watch, sdp: pc.localDescription.sdp });
    v.aliveAt = Date.now();
    video.play().catch((e) => {
      if (e.name !== 'NotAllowedError') return;
      video.muted = true; // the browser allows no sound here; the player's own button turns it on
      video.play().catch(shown); // not even that, like an iPhone that saves power: the player has a button of its own
    });
  } catch (e) {
    lost(v, ['not_now', 'gone'].includes(e.code) ? null : e instanceof DOMException ? NO_PICTURE : { text: e.message, go: 'Try again' });
  }
}

async function look(v) {
  if (away()) {
    leave();
    draw();
    return;
  }
  const video = [...(await v.pc.getStats()).values()].find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
  if (v.picture && video && video.framesDecoded !== v.frames) {
    v.frames = video.framesDecoded;
    v.aliveAt = Date.now();
  }
  // When nobody has a picture any more, the site starts a new copy.
  api('api/watch/beat', { watch: v.id, picture: Date.now() - v.aliveAt < 2 * BEAT_MS }).catch(() => {});
  if (Date.now() - v.aliveAt > PICTURE_MS) lost(v, NO_PICTURE);
}

const away = () => hiddenAt && Date.now() - hiddenAt > HIDDEN_MS;

const blind = () => site.hevc && !globalThis.RTCRtpReceiver?.getCapabilities('video')?.codecs.some((c) => c.mimeType.toLowerCase() === 'video/h265');

function go() {
  clearTimeout(again);
  if (!wanted || stuck || viewer || !site?.on || blind() || away()) return;
  const wait = triedAt + AGAIN_MS - Date.now();
  if (wait > 0) again = setTimeout(go, wait);
  else connect();
}

document.addEventListener('visibilitychange', () => {
  hiddenAt = document.hidden ? Date.now() : 0;
  go();
});
window.addEventListener('pagehide', leave);

const video = h('video', { controls: true, playsinline: true, 'aria-label': 'Game picture', hidden: true });
video.addEventListener('playing', shown);
function shown() {
  if (!viewer || viewer.picture) return;
  viewer.picture = true;
  viewer.aliveAt = Date.now();
  tries = TRIES;
  draw();
}
const spinner = h('span', { class: 'spinner' });
const says = h('p', { role: 'status', id: 'watch-says' });
const retry = button('', '', press);
const count = h('span', { class: 'help' });
const stop = button('Stop watching', '', () => {
  wanted = false;
  leave();
  draw();
});
stop.setAttribute('aria-describedby', says.id);
const panel = h('section', { id: 'watch', 'aria-label': 'Watching', hidden: true },
  h('div', { class: 'frame' }, video, spinner, says, retry),
  h('div', { class: 'line' }, count, stop));
$('page-state').before(panel);

const rowCount = h('p');
const watchButton = button('Watch', '', press, 'eye');
export const watchRow = h('div', { class: 'queue' }, rowCount, watchButton);

function press() {
  wanted = true;
  stuck = null;
  tries = 1;
  triedAt = 0;
  go();
  draw();
  stop.focus({ preventScroll: true });
  panel.scrollIntoView({ block: 'nearest' });
}

export const watchingText = (n) => (n === 0 ? 'Nobody is watching.' : n === 1 ? '1 person is watching.' : `${n} people are watching.`);

function message() {
  if (stuck) return stuck.text;
  if (!site.allowed) return 'Watching is switched off for now.';
  if (blind()) return NO_H265;
  if (site.on || viewer) return 'Getting the picture…';
  return playing ? 'No picture right now. It comes back by itself.' : 'The picture comes back with the next game.';
}

function draw() {
  const at = document.activeElement;
  const mine = panel.contains(at);
  panel.hidden = !wanted || !site;
  watchRow.hidden = wanted || !site?.allowed || typeof RTCPeerConnection === 'undefined';
  if (site) {
    const picture = !!viewer?.picture;
    const text = picture ? '' : message();
    video.hidden = !picture;
    says.hidden = picture;
    if (says.textContent !== text) says.textContent = text; // only a change is read out
    spinner.hidden = picture || !!stuck || !site.allowed || blind() || !(site.on || viewer);
    retry.hidden = !stuck;
    retry.lastChild.data = stuck?.go || '';
    count.textContent = watchingText(site.viewers);
    rowCount.textContent = site.elsewhere ? "You're watching in another tab." : blind() ? NO_H265 : site.on ? watchingText(site.viewers) : 'Nothing to watch right now.';
    watchButton.setAttribute('aria-disabled', String(!site.on || blind()));
  }
  if (mine && !at.getClientRects().length) focusPage();
}

function focusPage() {
  const next = [stop, watchButton].find((b) => b.getClientRects().length) || document.querySelector('main > section[id^="page-"]:not([hidden]) h1');
  next.focus({ preventScroll: true });
}

export function drawWatch(state) {
  site = state && state.watch;
  playing = !!state?.playing && state.playing.seconds !== null;
  if (!site) leave();
  else if (viewer?.id && site.mine === viewer.id) viewer.known = true;
  else if (viewer?.known) leave();
  if (wanted && site?.elsewhere && !viewer) stuck = ELSEWHERE;
  go();
  draw();
}
