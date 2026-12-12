/**
 * site.js — the owner's page: open or closed, who plays, which machine hosts. The cards for the buttons and PS are
 * the bridge page's own (owner.js).
 */

import { api } from './signaling.js';
import { clock, secondsSince, waitingText } from './lobby.js';
import { playCards } from './owner.js';
import { showPage } from './screens.js';
import { $, button, choice, h, mmss, openDialog, setOn, statusDot, switchRow, toast, whileBusy } from './ui.js';

let state = null;
let draws = [];

const change = (body) => api('api/site', body).catch((e) => toast("Couldn't change it. " + e.message, 'error'));
const running = () => state.playing && state.playing.seconds !== null;

/** Replaces the content only when it says something else, so nothing flickers and the focus stays. */
function fill(node, key, make) {
  if (node.dataset.key === key) return;
  node.dataset.key = key;
  node.replaceChildren(...make());
}

function sessionCard() {
  const open = switchRow({ text: 'Open for friends', on: state.owner.open, change: (on) => change({ open: on }) });
  const openHelp = h('p', { class: 'help', role: 'status' });
  const who = h('p', { class: 'line' });
  const waiting = h('p', { class: 'help' });
  const stop = button('Stop session now', 'danger', () => whileBusy(stop, async () => {
    try {
      await api('api/stop', {});
      toast('Session stopped.', 'success');
    } catch (e) {
      toast("Couldn't stop the session. " + e.message, 'error');
    }
  }));
  const none = h('p', { class: 'help' }, 'No session running');
  draws.push(() => {
    const { owner, playing, waiting: people } = state;
    const host = owner.hosts.find((x) => x.id === owner.active);
    setOn(open, owner.open);
    const help = !owner.open ? 'Closed is the default. Friends see the closed page.'
      : !host.online ? `The ${host.id} isn't connected, so friends still see the closed page.`
        : host.bridge !== 'ready' ? 'Getting the stream ready. Friends see the closed page until then.'
          : 'Friends can play now.';
    if (openHelp.textContent !== help) openHelp.textContent = help;
    fill(who, JSON.stringify([playing && playing.name, running()]), () => {
      if (!playing) return ['Nobody is playing'];
      if (!running()) return [statusDot('standby', 'Not started'), h('span', { class: 'who' }, `It's ${playing.name}'s turn`)];
      return [statusDot('inuse', 'In use'), h('span', { class: 'who' }, playing.name),
        clock(h('span', { class: 'mono' }), () => mmss(secondsSince(state.startedAt)))];
    });
    waiting.hidden = !people;
    waiting.textContent = waitingText(people);
    stop.setAttribute('aria-disabled', String(!running()));
    none.hidden = running();
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Session'), open, openHelp, who, waiting, h('div', {}, stop), none);
}

function hostCard() {
  const { hosts } = state.owner;
  const pick = hosts.length > 1 && choice({
    label: 'Which computer',
    options: hosts.map(({ id, label }) => [id, label]),
    value: state.owner.active,
    pick: async (id) => {
      if (running()) confirmSwitch(id);
      else await change({ host: id });
      return false;
    },
  });
  const lines = h('div', { class: 'hosts' });
  draws.push(() => {
    if (pick) pick.set(state.owner.active);
    fill(lines, JSON.stringify(state.owner.hosts), () => state.owner.hosts.map(({ label, online, until }) => h('p', { class: 'line' },
      statusDot(online ? 'ready' : 'closed', `${label}: ${online ? 'connected' : 'not connected'}`),
      online && until && h('span', { class: 'help' }, 'until ' + new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })))));
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Stream host'), pick, lines,
    pick && h('p', { class: 'help' }, 'Switching ends a running session.'));
}

function confirmSwitch(id) {
  const cancel = button('Cancel', 'ghost', () => dialog.busy || dialog.close());
  const go = button('Switch and end session', 'danger', () => whileBusy(go, async () => {
    dialog.busy = true;
    await change({ host: id });
    dialog.close();
  }));
  const dialog = openDialog({
    title: `Switch to the ${id}?`,
    content: [h('p', {}, `This ends ${state.playing.name}'s session now.`), h('div', { class: 'dialog-actions' }, cancel, go)],
    first: cancel,
  });
}

export function drawSite(now, fresh) {
  state = now;
  if (fresh) {
    draws = [];
    $('owner-content').replaceChildren(h('div', { class: 'columns' },
      h('div', { class: 'column' }, sessionCard(), hostCard()),
      h('div', { class: 'column' }, ...playCards())));
  }
  for (const draw of draws) draw();
  if (fresh) showPage('owner', 'Owner');
}
