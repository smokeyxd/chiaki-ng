/**
 * site.js — the owner's page: open or closed, who plays, how many at once, which machine hosts, where the PS5 is and as whom, in what
 * quality, who is let in. The cards for the buttons and PS are the bridge page's own (owner.js).
 */

import { api } from './signaling.js';
import { avatar, clock, fill, person, playerText, secondsSince, waitingText } from './lobby.js';
import { playCards } from './owner.js';
import { showPage } from './screens.js';
import { $, button, choice, h, icon, mmss, openDialog, setOn, statusDot, switchRow, toast, whileBusy } from './ui.js';
import { watchingText } from './watch.js';

let state = null;
let draws = [];

const change = (body) => api('api/site', body).catch((e) => toast("Couldn't change it. " + e.message, 'error'));
const running = () => state.playing && state.playing.seconds !== null;
const endsFor = (people) => `This ends the game for ${new Intl.ListFormat('en').format(people.map(({ name }) => name))} now.`;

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
      watchHelp.textContent = !on ? `Only ${state.players > 1 ? 'the people who play see' : 'the person who plays sees'} the game.`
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

function asked(path, press, textOf) {
  let checks = 0;
  let last = '';
  const says = h('p', { role: 'status' });
  const say = (text) => says.textContent !== text && (says.textContent = text);
  const check = async () => {
    const mine = ++checks;
    const answer = await api(path).catch((e) => e);
    if (mine === checks) say(answer instanceof Error ? "Couldn't check. " + answer.message : textOf(answer));
  };
  const again = button(press, '', () => whileBusy(again, check), 'refresh');
  const tell = (text) => {
    checks++; // an answer that is still on its way is about what was before
    say(text);
  };
  return {
    line: h('div', { class: 'line' }, says, again),
    check,
    tell,
    follow: (about, wanted) => {
      if (about === last) return;
      last = about;
      tell('Asking the PS5…');
      if (wanted) check();
    },
  };
}

function errorLine(id) {
  const error = h('p', { class: 'error', role: 'alert', id, hidden: true });
  const refuse = (text) => {
    error.hidden = !text;
    error.replaceChildren(...(text ? [icon('warning', 16), text] : []));
  };
  return { error, refuse };
}

function textField(id, label, attrs) {
  const line = errorLine(id);
  const input = h('input', { type: 'text', autocomplete: 'off', class: 'mono', 'aria-describedby': id, ...attrs });
  const refuse = (text) => {
    input.setAttribute('aria-invalid', String(!!text));
    line.refuse(text);
  };
  return { input, error: line.error, refuse, field: h('label', { class: 'field' }, h('span', { class: 'label' }, label), input) };
}

/** What the PS5 still needs for that many players, from what api/pads said. */
function padsText({ free, reason }) {
  const { players, seats, owner } = state;
  if (owner.watch?.hoursLeft === 0) return 'The free hours of this month are used up. Friends can join again next month.';
  if (reason === 'no controller') return "PS5 Upload's helper gives no controllers. Make sure that it runs on the PS5, then check again.";
  if (reason === 'not yet') return "The PS5 isn't ready for more controllers yet. It needs about a minute after it wakes up: check again then.";
  if (reason === 'no console') return `The ${owner.active} isn't in the PS5's network, so nobody can join. Use a computer that is.`;
  if (reason) return owner.open ? `The ${owner.active} isn't ready yet, so it can't ask the PS5. Check again in a moment.` : 'Open the site first: then this says if the PS5 is ready.';
  const ready = 1 + seats.length + free;
  const more = players - ready;
  return more <= 0 ? `The PS5 is ready for ${players} players.`
    : `Sign in ${more} more ${more === 1 ? 'user' : 'users'} on the PS5: it's ready for ${ready} ${ready === 1 ? 'player' : 'players'} so far.`;
}

function playersCard() {
  let movedAt = 0;
  const pick = choice({
    label: 'How many can play at once',
    options: ['1', '2', '3', '4'].map((n) => [n, n]),
    value: '',
    pick: async (v) => {
      const out = state.seats.filter(({ seat }) => seat > v);
      const body = { players: Number(v) };
      if (out.length) confirmEnd(`Let only ${v} play at once?`, endsFor(out), 'Change and end their game', body);
      else await change(body);
      return false;
    },
  });
  const ready = asked('api/pads', 'Check again', padsText);
  const help = h('p', { class: 'help' });
  const rows = h('div', { class: 'guests' });
  const remove = ({ seat, name }) => {
    const press = button('Remove', '', () => {
      if (performance.now() - movedAt < SETTLE_MS) return;
      whileBusy(press, async () => {
        try {
          await api('api/stop', { seat, name });
          toast(`${name} is out of the game.`, 'success');
        } catch (e) {
          toast(`Couldn't remove ${name}. ${e.message}`, 'error');
        }
      });
    });
    press.setAttribute('aria-label', 'Remove ' + name);
    return press;
  };
  const more = h('div', { class: 'stack' }, ready.line, rows);
  const card = h('section', { class: 'card', tabindex: '-1' }, h('h2', {}, 'Players'), pick, more, help);
  draws.push(() => {
    const { players, seats, owner } = state;
    pick.set(String(players));
    more.hidden = players === 1;
    help.textContent = players === 1 ? 'With more than one, friends can join the running game, and a turn has no time limit.'
      : 'Extra users have to be signed in on the PS5 before the game starts. Many games want Options to join: turn it on under Buttons friends can use. '
        + 'A turn has no time limit now, and a lower number ends the game for whoever is above it.'
        + (owner.watch ? ' Playing along uses up the same free hours as watching.' : '');
    ready.follow(JSON.stringify([players, owner.active, owner.hosts.find((x) => x.id === owner.active).bridge, owner.watch?.hoursLeft === 0, owner.paired]), players > 1);
    const focused = rows.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
    if (!fill(rows, JSON.stringify(seats), () => seats.map((one) => h('div', { class: 'line' }, person(one, playerText(one)), remove(one))))) return;
    movedAt = performance.now();
    if (focused) ([...rows.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === focused) || card).focus({ preventScroll: true });
  });
  return card;
}

function hostCard() {
  const { hosts } = state.owner;
  const pick = hosts.length > 1 && choice({
    label: 'Which computer',
    options: hosts.map(({ id, label }) => [id, label]),
    value: state.owner.active,
    pick: async (id) => {
      const { playing, seats } = state;
      if (running()) confirmEnd(`Switch to the ${id}?`, seats.length ? endsFor([playing, ...seats]) : `This ends ${playing.name}'s session now.`, 'Switch and end session', { host: id });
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

const PS5_NEEDS = {
  playing: () => 'Somebody is playing. Stop the session first.',
  busy: () => 'The PS5 is still busy with the last game. Wait half a minute, then try again.',
  refused: () => 'The PS5 said no. Wait a minute, then try again.',
  changed: () => 'Somebody else is in front on the PS5 now. Look at the name on the button, then press it again.',
  asleep: () => 'It is in rest mode. Turn it on, then look again.',
  off: () => 'Remote Play is off on the PS5: turn it on under Settings, System, Remote Play.',
  'not allowed': (next) => `The PS5 doesn't let ${next || 'its user'} use Remote Play yet: turn it on for them under Settings, System, Remote Play.`,
  'no account': () => 'Nobody who is signed in on the PS5 has a PSN account, and Remote Play needs one.',
  'no controller': () => "PS5 Upload's helper doesn't answer. Send it to the PS5 again (in PS5 Upload under Connection), then look again.",
};
const ADDRESS = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

function ps5Card() {
  const chosen = () => state.owner.hosts.find((x) => x.id === state.owner.active);
  let shown = '';
  let next = '';
  const show = (node, on) => {
    if (!on && node.contains(document.activeElement)) card.focus({ preventScroll: true });
    node.hidden = !on;
  };
  const failed = errorLine('pair-error');
  // No toasts here: they come up where this card is. It says its news itself.
  const pair = button('', '', () => whileBusy(pair, async () => {
    const { id } = chosen();
    failed.refuse('');
    now.tell('Pairing. This can take a minute.');
    try {
      await api('api/pair', { as: next }); // the site counts it, and the card asks again
    } catch (e) {
      failed.refuse(`Couldn't pair the ${id}. ` + (PS5_NEEDS[e.code]?.() || e.message));
      await now.check();
    }
  }), 'gamepad');
  const pairHelp = h('p', { class: 'help' }, 'To play as somebody else, switch to them on the PS5, then look again. The TV shows a code for a moment: you can ignore it.');
  const who = h('div', { class: 'stack', hidden: true }, h('div', {}, pair), failed.error, pairHelp);
  const now = asked('api/ps5', 'Look again', ({ finds, found, ours, now: runsAs, next: inFront = '', same, reason }) => {
    const { id, address } = chosen();
    next = inFront;
    pair.lastChild.data = same ? 'Pair again' : `Play as ${next || 'the user in front'}`;
    show(who, found && !reason);
    if (reason) failed.refuse(''); // or it would be back, and old, once that is solved
    if (reason === 'offline') return `The ${id} doesn't answer.`;
    if (!finds) return `The ${id} goes to the address ${address ? 'you typed' : 'from its settings'}.`;
    if (reason === 'closed') {
      return state.owner.open ? `The ${id} is getting ready. This updates by itself.`
        : `Open the site first: then this says if the ${id} finds the PS5, and whom games run as.`;
    }
    if (!found) {
      return address ? `The ${id} doesn't see the PS5: it's off, or behind another router. Games go to the address you typed.`
        : `The ${id} doesn't find the PS5. Is it on? If it's behind another router, type that router's address.`;
    }
    const sees = ours ? `The ${id} finds the PS5 by itself.` : `The ${id} finds a PS5 that it isn't paired with${address ? ', so games go to the address you typed' : ''}.`;
    const runs = runsAs ? `Games run as ${runsAs}.` : 'Nobody who is signed in there is paired yet.';
    return [sees, ours && runsAs !== undefined && runs, PS5_NEEDS[reason]?.(next)].filter(Boolean).join(' ');
  });
  const { input, error, refuse, field } = textField('address-error', 'Address', {
    autocapitalize: 'none', spellcheck: 'false', inputmode: 'url', 'aria-describedby': 'address-error address-help',
  });
  const save = button('Save', '', () => whileBusy(save, async () => {
    const { id } = chosen();
    const address = input.value.trim();
    if (!ADDRESS.test(address)) return refuse('Type an address like 203.0.113.7, or a name like home.example.com.');
    const failure = await api('api/address', { host: id, address }).then(() => '', (e) => e.message);
    if (id !== shown) return; // the field is another computer's by now
    refuse(failure);
    if (!failure) input.value = '';
  }));
  const form = h('form', { class: 'address', onsubmit: (e) => { e.preventDefault(); save.click(); } }, field, save);
  const help = h('p', { class: 'help', role: 'status', id: 'address-help' });
  draws.push(() => {
    const { id, online, bridge, address } = chosen();
    if (id !== shown) input.value = '';
    if (id !== shown || !online) {
      shown = id;
      show(who, false);
      refuse('');
      failed.refuse('');
    }
    show(now.line, online);
    show(form, online);
    const text = !online ? `The ${id} isn't connected.`
      : address ? "An address is saved for the next game. It isn't shown, in case somebody sees your screen."
        : 'Only for a PS5 in another network: the address of its router.';
    if (help.textContent !== text) help.textContent = text;
    now.follow(JSON.stringify([id, online, bridge === 'ready', address, state.owner.open, state.owner.paired]), online);
  });
  const card = h('section', { class: 'card', tabindex: '-1' }, h('h2', {}, 'PS5'), now.line, who, form, error, help);
  return card;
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
  const codecHelp = h('p', { class: 'help' });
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
  const { input, error, refuse, field } = textField('bitrate-error', 'Your own, from 2 to 30', {
    inputmode: 'decimal',
    onchange: () => {
      const mbit = Number(input.value.replace(',', '.'));
      const good = mbit >= 2 && mbit <= 30;
      refuse(good ? '' : 'Type a number from 2 to 30.');
      if (good) set({ bitrate: Math.round(mbit * 1000) });
    },
  });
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
      refuse('');
    }
    if (!custom) error.hidden = true;
    if (quality) {
      fps.set(String(quality.fps));
      resolution.set(quality.resolution);
      codec.set(quality.codec);
      bitrate.set(custom ? 'custom' : mbit);
    }
    codecHelp.textContent = 'H.265 usually looks better at the same bitrate, but not every browser can show it. '
      + (state.players > 1 ? "If player 1's can't, the game runs in H.264. Anybody else whose browser can't show it can't join or watch."
        : 'Players get H.264 then, people who watch get no picture.');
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

function confirmEnd(title, text, press, body) {
  const cancel = button('Cancel', 'ghost', () => dialog.busy || dialog.close());
  const go = button(press, 'danger', () => whileBusy(go, async () => {
    dialog.busy = true;
    await change(body);
    dialog.close();
  }));
  const dialog = openDialog({ title, content: [h('p', {}, text), h('div', { class: 'dialog-actions' }, cancel, go)], first: cancel });
}

export function drawSite(now, fresh) {
  state = now;
  if (fresh) {
    draws = [];
    $('owner-content').replaceChildren(h('div', { class: 'columns' },
      h('div', { class: 'column' }, sessionCard(), guestCard(), directCard(), hostCard()),
      // Players on this side: its rows come and go, and must not move the ones that let a guest in.
      h('div', { class: 'column' }, ...playCards(), playersCard(), qualityCard(), ps5Card())));
  }
  for (const draw of draws) draw();
  if (fresh) showPage('owner', 'Owner');
}
