/**
 * site.js — the owner's page: open or closed, who plays, which machine hosts and in what quality, who is let in. The cards for the
 * buttons and PS are the bridge page's own (owner.js).
 */

import { api } from './signaling.js';
import { avatar, clock, secondsSince, waitingText } from './lobby.js';
import { playCards } from './owner.js';
import { showPage } from './screens.js';
import { $, button, choice, h, icon, mmss, openDialog, setOn, statusDot, switchRow, toast, whileBusy } from './ui.js';
import { watchingText } from './watch.js';

let state = null;
let draws = [];

const change = (body) => api('api/site', body).catch((e) => toast("Couldn't change it. " + e.message, 'error'));
const running = () => state.playing && state.playing.seconds !== null;

/** Replaces the content only when it says something else, so nothing flickers and the focus stays. @returns {boolean} replaced */
function fill(node, key, make) {
  if (node.dataset.key === key) return false;
  node.dataset.key = key;
  node.replaceChildren(...make());
  return true;
}

const person = (who, text, small) => h('span', { class: 'person' }, avatar(who),
  h('span', {}, h('span', { class: 'who' }, text), small && h('span', { class: 'help who' }, small)));

function sessionCard() {
  const open = switchRow({ text: 'Open for friends', on: state.owner.open, change: (on) => change({ open: on }) });
  const openHelp = h('p', { class: 'help', role: 'status' });
  const watch = state.owner.watch && switchRow({ text: 'Friends can watch', on: state.owner.watch.on, change: (on) => change({ watch: on }) });
  const watchHelp = watch && h('p', { class: 'help' });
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
    if (watch) {
      const { on, hoursLeft } = owner.watch;
      setOn(watch, on);
      watchHelp.textContent = !on ? 'Only the person who plays sees the game.'
        : !hoursLeft ? 'The free hours of this month are used up. Friends can watch again next month.'
          : watchingText(state.watch.viewers) + (hoursLeft < 20 ? ` Hours left this month: ${hoursLeft}.` : '');
    }
    fill(who, JSON.stringify([playing && [playing.name, playing.avatar], running()]), () => {
      if (!playing) return ['Nobody is playing'];
      if (!running()) return [statusDot('standby', 'Not started'), person(playing, `It's ${playing.name}'s turn`)];
      return [statusDot('inuse', 'In use'), person(playing, playing.name),
        clock(h('span', { class: 'mono' }), () => mmss(secondsSince(state.startedAt)))];
    });
    waiting.hidden = !people;
    waiting.textContent = waitingText(people);
    stop.setAttribute('aria-disabled', String(!running()));
    none.hidden = running();
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Session'), open, openHelp, watch, watchHelp, who, waiting, h('div', {}, stop), none);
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

const BITRATES = ['5', '8', '10', '15'];
const CODECS = { h264: 'H.264', hevc: 'H.265' };

function qualityCard() {
  let typing = '';
  let shown = '';
  const set = async (one) => {
    try {
      await api('api/quality', { host: state.owner.active, ...one });
    } catch (e) {
      toast("Couldn't change it. " + e.message, 'error');
    }
    return false;
  };
  const fps = choice({ label: 'Frame rate', options: [['30', '30'], ['60', '60']], value: '', pick: (v) => set({ fps: Number(v) }) });
  const resolution = choice({
    label: 'Resolution', options: ['360p', '540p', '720p', '1080p'].map((r) => [r, r]), value: '', pick: (v) => set({ resolution: v }),
  });
  const codec = choice({ label: 'Codec', options: Object.entries(CODECS), value: '', pick: (v) => set({ codec: v }) });
  const codecHelp = h('p', { class: 'help' },
    "H.265 usually looks better at the same bitrate, but not every browser can show it. Players get H.264 then, people who watch get no picture.");
  const bitrate = choice({
    label: 'Bitrate (Mbit/s)',
    options: [...BITRATES.map((n) => [n, n]), ['custom', 'Custom']],
    value: '',
    pick: (v) => {
      typing = v === 'custom' ? state.owner.active : '';
      if (!typing) return set({ bitrate: v * 1000 });
      shown = '';
      draw();
      input.select();
      return false;
    },
  });
  const error = h('p', { class: 'error', role: 'alert', id: 'bitrate-error' });
  const refuse = (wrong) => {
    input.setAttribute('aria-invalid', String(wrong));
    error.hidden = !wrong;
    error.replaceChildren(...(wrong ? [icon('warning', 16), 'Type a number from 2 to 30.'] : []));
  };
  const input = h('input', {
    type: 'text',
    inputmode: 'decimal',
    autocomplete: 'off',
    class: 'mono',
    'aria-describedby': 'bitrate-error',
    onchange: () => {
      const mbit = Number(input.value.replace(',', '.'));
      const good = mbit >= 2 && mbit <= 30;
      refuse(!good);
      if (good) set({ bitrate: Math.round(mbit * 1000) });
    },
  });
  const field = h('label', { class: 'field' }, h('span', { class: 'label' }, 'Your own, from 2 to 30'), input);
  const bitrateHelp = h('p', { class: 'help' });
  const settings = h('div', { class: 'pairs' }, fps, resolution,
    h('div', {}, codec, codecHelp), h('div', {}, bitrate, field, error, bitrateHelp));
  const saved = h('p', { class: 'help', role: 'status' });
  const draw = () => {
    const { id, quality } = state.owner.hosts.find((x) => x.id === state.owner.active);
    settings.hidden = !quality;
    const mbit = quality ? String(quality.bitrate / 1000) : '';
    const custom = !!quality && (typing === id || !BITRATES.includes(mbit));
    field.hidden = !custom;
    if (shown !== id + mbit) { // not every time: somebody may be typing
      shown = id + mbit;
      input.value = mbit;
      refuse(false);
    }
    if (!custom) error.hidden = true;
    if (quality) {
      fps.set(String(quality.fps));
      resolution.set(quality.resolution);
      codec.set(quality.codec);
      bitrate.set(custom ? 'custom' : mbit);
    }
    bitrateHelp.textContent = 'If the picture freezes for somebody, take a lower bitrate.'
      + (custom ? ' Above 15 the hours for watching run out faster.' : '');
    const text = !quality ? `Start Host Couch on the ${id} once, then you can change it here.`
      : `Saved for the next game on the ${id}: ${quality.resolution}, ${quality.fps} fps, ${CODECS[quality.codec]}, ${mbit} Mbit/s.`;
    fill(saved, text, () => [text]);
  };
  draws.push(draw);
  return h('section', { class: 'card' }, h('h2', {}, 'Stream quality'), saved, settings);
}

const TIMES = [[24, '24 hours', 'for 24 hours'], [168, '7 days', 'for 7 days'], [null, 'Always', 'until you remove them']];
const SETTLE_MS = 600;

function guestCard() {
  let movedAt = 0;
  const press = ({ id }, hours, text, label, said) => h('button', {
    type: 'button',
    class: 'btn',
    'aria-label': label,
    'data-press': `${id} ${hours}`,
    onclick: (e) => {
      if (performance.now() - movedAt < SETTLE_MS) return;
      whileBusy(e.currentTarget, async () => {
        try {
          await api('api/guests', { id, hours });
          toast(said, 'success');
        } catch (err) {
          toast("Couldn't change it. " + err.message, 'error');
        }
      });
    },
  }, text);
  const guest = (p, more) => person(p, p.name, [p.username && '@' + p.username, more].filter(Boolean).join(' · '));
  const until = (at) => (at ? 'until ' + new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'always');
  const askers = h('div', { class: 'guests' });
  const guests = h('div', { class: 'guests' });
  const card = h('section', { class: 'card', tabindex: '-1' }, h('h2', {}, 'Guests'),
    h('p', { class: 'help' }, 'Let people in without the role. Ask them to sign in, then they show up here. Check the @name: anyone can pretend to be your friend.'),
    askers, guests);
  draws.push(() => {
    const focused = card.contains(document.activeElement) && document.activeElement.dataset.press;
    const movedHere = fill(askers, JSON.stringify(state.owner.askers), () => state.owner.askers.map((p) => h('div', { class: 'asker' },
      guest(p, 'let in for:'),
      h('div', { class: 'line' }, ...TIMES.map(([hours, text, long]) =>
        press(p, hours, text, `Let ${p.name} in: ${text}`, `${p.name} can play ${long}.`))))));
    const movedThere = fill(guests, JSON.stringify(state.owner.guests), () => state.owner.guests.map((p) => h('div', { class: 'line' },
      guest(p, until(p.until)),
      press(p, 0, 'Remove', 'Remove ' + p.name, `${p.name} is no longer a guest.`))));
    if (movedHere || movedThere) movedAt = performance.now();
    if (focused && !card.contains(document.activeElement)) {
      (card.querySelector(`[data-press="${focused}"]`) || card).focus({ preventScroll: true });
    }
  });
  return card;
}

async function setDirect({ id, name, you }, on) {
  try {
    await api('api/direct', { id, on });
    toast(`${you ? 'You' : name}: ${on ? 'direct' : 'through the relay'} from the next game on.`, 'success');
  } catch (e) {
    toast("Couldn't change it. " + e.message, 'error');
  }
}

function confirmDirect(person, onClose) {
  const cancel = button('Cancel', 'ghost', () => dialog.busy || dialog.close());
  const allow = button('Allow direct', 'risky', () => whileBusy(allow, async () => {
    dialog.busy = true;
    await setDirect(person, true);
    dialog.close();
  }), 'shield-alert');
  const dialog = openDialog({
    title: `Let ${person.name} connect directly?`,
    content: [
      h('p', {}, "They will be able to see your home's internet address, and you can't take that back. Whoever has it can tell roughly where you live, and can knock your internet offline."),
      h('div', { class: 'dialog-actions' }, cancel, allow),
    ],
    first: cancel,
    onClose,
  });
}

function directCard() {
  let movedAt = 0;
  const rows = h('div', { class: 'direct', role: 'group', 'aria-label': 'Direct connection' });
  const card = h('section', { class: 'card', tabindex: '-1' }, h('h2', {}, 'Direct connection'),
    h('p', { class: 'help' }, "Past the relay there is a little less delay, but that person can see your home's internet address. Only for people you really trust. It counts from their next game."),
    rows);
  const focusRow = (id) => (rows.querySelector(`[data-id="${id}"]`) || card).focus({ preventScroll: true });
  draws.push(() => {
    const { people } = state.owner;
    const focused = rows.contains(document.activeElement) && document.activeElement.dataset.id;
    const moved = fill(rows, JSON.stringify(people.map(({ id, name, username, avatar: picture }) => [id, name, username, picture])), () => people.map((p) => {
      const row = switchRow({
        text: p.you ? 'You' : p.name,
        risky: true,
        change: (on) => {
          if (performance.now() - movedAt < SETTLE_MS) return null;
          return on && !p.you ? confirmDirect(p, () => focusRow(p.id)) : setDirect(p, on);
        },
      });
      row.dataset.id = p.id;
      row.prepend(avatar(p));
      const label = row.querySelector('.label');
      label.classList.add('who');
      if (!p.you && p.username) label.append(h('span', { class: 'sub' }, '@' + p.username));
      return row;
    }));
    people.forEach((p, i) => setOn(rows.children[i], p.direct));
    if (moved) movedAt = performance.now();
    if (moved && focused) focusRow(focused);
  });
  return card;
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
      h('div', { class: 'column' }, sessionCard(), guestCard(), directCard(), hostCard()),
      h('div', { class: 'column' }, ...playCards(), qualityCard())));
  }
  for (const draw of draws) draw();
  if (fresh) showPage('owner', 'Owner');
}
