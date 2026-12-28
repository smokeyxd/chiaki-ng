import { api, getToken, setToken } from './signaling.js';
import { loadQuality, saveQuality, recall, remember } from './settings.js';
import { BUTTONS } from './input.js';
import {
  $, h, icon, button, iconButton, statusDot, switchRow, choice, setOn, isOn, whileBusy, toast, openDialog, mmss,
} from './ui.js';
import { showPage } from './screens.js';

let state = null;
let stateAt = 0;
let version = 0; // goes up with every change, so an answer from before one is not shown after it
let views = [];

function view(node, draw) {
  views.push({ node, draw });
  if (state) draw();
  return node;
}

const PS_KEY = 'chiaki-web.psSession';

async function ask(change) {
  const next = await api('api/buttons', change);
  if (!next || !Array.isArray(next.buttons) || !Array.isArray(next.blocked)) throw new Error('unexpected answer');
  return next;
}

function apply(next) {
  const focused = document.activeElement;
  state = next;
  stateAt = performance.now();
  const onFor = recall(PS_KEY);
  if (next.ps) remember(PS_KEY, String(next.session));
  else if (onFor) {
    remember(PS_KEY, null);
    if (String(next.session) !== onFor) toast('PS button turned off with the session.');
  }
  $('btn-ps-off').hidden = !next.ps;
  $('btn-ps-off-play').hidden = !next.ps;
  views = views.filter((v) => v.node.isConnected);
  for (const v of views) v.draw();
  if (focused !== document.body && !focused.getClientRects().length) {
    const left = [...document.querySelectorAll('.switch.risky, #shell section h1')].filter((n) => n.getClientRects().length && !n.closest('[inert]'));
    (left.findLast((n) => n.matches('.switch')) || left[0])?.focus();
  }
}

async function refresh() {
  const asked = version;
  const next = await ask();
  // No session while the game is on screen: the host is only away for a moment, and PS is as it was.
  if (asked === version && !(state?.ps && next.session === null && !$('play').hidden)) apply(next);
}

let queue = Promise.resolve();

/**
 * One change at a time, each made from what the bridge says just before it: another page may have
 * changed the list since this one was drawn.
 * @param {(now: object) => object} make the body to send
 */
function change(make) {
  const run = queue.then(async () => {
    version++;
    let body;
    try {
      body = make(await ask());
      apply(await ask(body));
    } catch (e) {
      // The change may have gone through with only its answer lost, so ask before calling it failed.
      const now = await ask().catch(() => null);
      if (now) apply(now);
      const done = now && body && (body.blocked
        ? body.blocked.length === now.blocked.length && body.blocked.every((name) => now.blocked.includes(name))
        : body.ps === now.ps);
      if (!done) {
        toast(e.status === 409 ? 'That session has ended, so the PS button stays off.'
          : "Couldn't change it. " + (now ? e.message : "The bridge doesn't answer."), 'error');
      }
    }
    version++;
  });
  queue = run;
  return run;
}

export const turnPsOff = () => change(() => ({ ps: false }));

function psCard() {
  const help = h('p', { class: 'help' });
  const on = h('div', { class: 'banner warn' },
    icon('shield-alert'),
    h('span', { class: 'text' }, "On. The player can leave the game and open the console's store and settings. It turns itself off when the session ends."),
    button('Turn off now', '', (e) => whileBusy(e.currentTarget, turnPsOff)));
  const toggle = switchRow({
    text: 'Allow the PS button',
    risky: true,
    change: (want) => {
      if (!want) return turnPsOff();
      confirmPs(state.session, toggle);
    },
  });
  const card = h('section', { class: 'card' }, h('h2', {}, icon('shield-alert'), 'PS button'), toggle, help, on);
  return view(card, () => {
    setOn(toggle, state.ps);
    toggle.setAttribute('aria-disabled', String(state.session === null));
    help.hidden = state.ps;
    help.textContent = "Off. Players can't leave a running game. With no game running they can open the console's settings and store, "
      + 'so start the game before you open the site. Turn it on only for a friend you trust.'
      + (state.session === null ? ' You can turn it on while someone is playing.' : '');
    on.hidden = !state.ps;
  });
}

/** @param {number} session the one the owner saw: the bridge refuses if another has started since */
function confirmPs(session, opener) {
  const cancel = button('Cancel', 'ghost', () => dialog.busy || dialog.close());
  const allow = button('Allow PS button', 'risky', () => whileBusy(allow, async () => {
    dialog.busy = true;
    await change(() => ({ ps: true, session }));
    dialog.close();
  }), 'shield-alert');
  const dialog = openDialog({
    title: 'Allow the PS button?',
    content: [
      h('p', {}, "The player will be able to leave the game and open the console's store and settings. It turns itself off when the session ends."),
      h('div', { class: 'dialog-actions' }, cancel, allow),
    ],
    first: cancel,
    returnTo: opener,
  });
}

function buttonsCard() {
  let choosing = false;
  const mode = choice({
    label: 'Which buttons work',
    options: [['all', 'Allow all'], ['choose', 'Choose buttons']],
    value: 'all',
    pick: async (value) => {
      choosing = value === 'choose';
      if (!choosing && state.blocked.length) await change(() => ({ blocked: [] }));
      draw();
      return false;
    },
  });
  const cells = BUTTONS.map(({ name, label, glyph }) => h('button', {
    type: 'button',
    class: 'cell',
    role: 'switch',
    'data-name': name,
    onclick: async (e) => {
      const cell = e.currentTarget;
      const block = isOn(cell);
      cell.setAttribute('aria-busy', 'true');
      await change(({ blocked }) => ({ blocked: [...blocked.filter((n) => n !== name), ...(block ? [name] : [])] }));
      cell.removeAttribute('aria-busy');
    },
  },
  glyph && icon(glyph, 16),
  h('span', { class: 'label' }, label),
  h('span', { class: 'word-on', 'aria-hidden': 'true' }, 'On'),
  h('span', { class: 'word-off', 'aria-hidden': 'true' }, icon('lock', 16), 'Off')));
  const groups = [...new Set(BUTTONS.map((b) => b.group))].map((group) => h('div', { class: 'choice', role: 'group', 'aria-label': group },
    h('span', { class: 'label' }, group),
    h('div', { class: 'grid' }, ...cells.filter((_, i) => BUTTONS[i].group === group))));
  const grid = h('div', { class: 'stack' }, ...groups);
  const draw = () => {
    if (state.blocked.length) choosing = true;
    mode.set(choosing ? 'choose' : 'all');
    grid.hidden = !choosing;
    for (const cell of cells) setOn(cell, !state.blocked.includes(cell.dataset.name));
  };
  const card = h('section', { class: 'card' },
    h('h2', {}, 'Buttons friends can use'),
    mode,
    grid,
    h('p', { class: 'help' }, 'Changes apply right away, also in a running session.'));
  return view(card, draw);
}

function sessionCard() {
  const line = h('p', { class: 'line' });
  const stop = button('Stop session now', 'danger', () => whileBusy(stop, async () => {
    try {
      await api('api/stop', {});
      toast('Session stopped.', 'success');
    } catch (e) {
      toast("Couldn't stop the session. " + e.message, 'error');
    }
    await refresh().catch(() => {});
  }));
  const none = h('p', { class: 'help' }, 'No session running');
  const draw = () => {
    const playing = state.session !== null;
    stop.setAttribute('aria-disabled', String(!playing));
    none.hidden = playing;
    if (!playing) line.textContent = 'Nobody is playing';
    else {
      const time = state.seconds + (performance.now() - stateAt) / 1000;
      line.replaceChildren(statusDot('inuse', 'In use'), h('span', { class: 'mono' }, mmss(time)));
    }
  };
  const card = h('section', { class: 'card' }, h('h2', {}, 'Session'), line, h('div', {}, stop), none);
  const clock = setInterval(() => (card.isConnected ? draw() : clearInterval(clock)), 1000);
  return view(card, draw);
}

function qualityCard() {
  const q = loadQuality();
  const bitrate = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', class: 'mono', 'aria-describedby': 'bitrate-help' });
  bitrate.value = String(q.bitrate || 0);
  bitrate.addEventListener('change', () => {
    const kbps = parseInt(bitrate.value, 10) || 0;
    bitrate.value = String(kbps);
    saveQuality({ bitrate: kbps });
  });
  const pickOne = (label, options, key, parse = String) => choice({
    label, options, value: String(q[key]), pick: (v) => saveQuality({ [key]: parse(v) }),
  });
  return h('section', { class: 'card' },
    h('h2', {}, 'Stream quality'),
    pickOne('Frame rate', [['30', '30'], ['60', '60']], 'fps', Number),
    pickOne('Resolution', ['360p', '540p', '720p', '1080p'].map((r) => [r, r]), 'resolution'),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Bitrate (kbps)'), bitrate,
      h('span', { class: 'help', id: 'bitrate-help' }, '0 means automatic.')),
    h('details', { class: 'details' }, h('summary', {}, 'Advanced', icon('chevron-down', 16)),
      pickOne('Codec', [['h264', 'H.264'], ['hevc', 'HEVC (H.265)']], 'codec')),
    h('p', { class: 'help' }, 'Changes apply to the next session.'));
}

const canPlay = typeof VideoDecoder !== 'undefined';
const STATE_WORD = { ready: 'Ready', standby: 'Standby', unknown: 'Unknown' };

function hostCard(host, page) {
  // Never the address here: it stays hidden until the owner asks for it.
  const name = host.nickname || (host.ps5 ? 'PS5' : 'PS4');
  const stateName = STATE_WORD[host.state] ? host.state : 'unknown';

  const address = h('span', { class: 'mono' }, '•••••••');
  let hide = 0;
  const show = iconButton('eye', 'Show the address', () => {
    const shown = address.textContent === host.host;
    clearTimeout(hide);
    address.textContent = shown ? '•••••••' : host.host;
    show.replaceChildren(icon(shown ? 'eye' : 'eye-off'));
    show.setAttribute('aria-label', shown ? 'Show the address' : 'Hide the address');
    if (!shown) hide = setTimeout(() => show.click(), 30000);
  });

  const connect = button('Connect', 'primary', () => page.play({ host: host.host, name }));
  const wake = button('Wake', '', () => whileBusy(wake, async () => {
    try {
      await api('api/wakeup', { host: host.host });
      toast('Wake signal sent to ' + name, 'success');
    } catch (e) {
      toast("Couldn't wake the console. " + e.message, 'error');
    }
  }));
  const register = button(host.registered ? 'Re-register' : 'Register', '', () => openRegister(page, host, name));
  connect.setAttribute('aria-disabled', String(!host.registered || !canPlay));
  wake.setAttribute('aria-disabled', String(!host.registered));
  const why = !host.registered ? 'Register this console first.' : !canPlay ? "This browser can't play the stream." : '';

  return h('article', { class: 'card' },
    h('div', { class: 'line' }, statusDot(stateName, STATE_WORD[stateName]), h('h3', { class: 'host-name' }, name),
      host.registered && h('span', { class: 'badge ok' }, 'Registered')),
    h('div', { class: 'line help' }, (host.ps5 ? 'PS5' : 'PS4') + ' · Address', address, show, host.appName && '· ' + host.appName),
    h('div', { class: 'line' }, connect, wake, register),
    why && h('p', { class: 'help' }, why));
}

function noBridge(error, again) {
  const retry = button('Try again', '', () => whileBusy(retry, again));
  return h('div', { class: 'banner bad', role: 'alert' }, icon('warning'),
    h('span', { class: 'text' }, "Can't reach the bridge.", h('code', {}, error.message)), retry);
}

function consolesSection(page) {
  const list = h('div', { class: 'stack' });
  const rescan = iconButton('refresh', 'Rescan', () => whileBusy(rescan, load));
  async function load() {
    if (!list.children.length) list.append(h('p', { class: 'line', role: 'status' }, h('span', { class: 'spinner' }), 'Looking for consoles…'));
    let found;
    try {
      const hosts = await api('api/hosts');
      found = hosts.length
        ? hosts.map((host) => hostCard(host, page))
        : [h('p', {}, 'No consoles found. Register one to begin.'), h('div', {}, button('Register a console', '', () => openRegister(page)))];
    } catch (e) {
      found = [noBridge(e, load)];
    }
    const focusGoes = list.contains(document.activeElement);
    list.replaceChildren(...found);
    if (focusGoes) rescan.focus();
  }
  page.reload = load;
  load();
  return h('section', { class: 'owner', 'aria-labelledby': 'consoles-title' },
    h('div', { class: 'section-head' }, h('h2', { id: 'consoles-title' }, 'Consoles'), rescan,
      button('Register a console', '', () => openRegister(page))),
    list);
}

function openRegister(page, host, name) {
  const field = (label, attrs, help) => {
    const input = h('input', { autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'register-error', ...attrs });
    return { input, node: h('label', { class: 'field' }, h('span', { class: 'label' }, label), input, help && h('span', { class: 'help' }, help)) };
  };
  const address = field('Console address', { type: 'text', placeholder: '192.168.1.42' });
  const ps5 = h('input', { type: 'checkbox' });
  ps5.checked = host ? !!host.ps5 : true;
  const pin = field('Remote Play PIN', { type: 'text', inputmode: 'numeric', class: 'mono' }, '8 digits, from the Remote Play settings on the console.');
  const account = field('PSN account ID', { type: 'text', class: 'mono' }, 'A base64 text ending in =.');
  const working = h('p', { class: 'help', role: 'status' });
  const error = h('p', { class: 'error', role: 'alert', id: 'register-error' });
  const submit = h('button', { type: 'submit', class: 'btn primary' }, 'Register');

  const form = h('form', {
    class: 'stack',
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      if (dialog.busy) return;
      const body = {
        host: host ? host.host : address.input.value.trim(),
        ps5: ps5.checked,
        pin: parseInt(pin.input.value.replace(/\D/g, ''), 10),
        psnAccountId: account.input.value.trim(),
      };
      address.input.setAttribute('aria-invalid', String(!body.host));
      pin.input.setAttribute('aria-invalid', String(Number.isNaN(body.pin)));
      account.input.setAttribute('aria-invalid', String(!body.psnAccountId));
      error.textContent = '';
      const missing = form.querySelector('[aria-invalid="true"]');
      if (missing) {
        error.append(icon('warning', 16), 'Address, PIN and account ID are all required.');
        missing.focus();
        return;
      }
      whileBusy(submit, async () => {
        dialog.busy = true;
        working.textContent = 'Registering… this can take a few seconds.';
        try {
          const data = await api('api/register', body);
          dialog.busy = false;
          dialog.close();
          toast('Registered ' + ((data && data.nickname) || name || 'the console'), 'success');
          page.reload();
        } catch (err) {
          error.append(icon('warning', 16), 'Registration failed: ' + err.message);
        }
        dialog.busy = false;
        working.textContent = '';
      });
    },
  },
  !host && address.node,
  h('label', { class: 'check' }, ps5, 'This is a PS5'),
  pin.node,
  account.node,
  working,
  error,
  h('div', { class: 'dialog-actions' }, button('Cancel', 'ghost', () => dialog.busy || dialog.close()), submit));
  const dialog = openDialog({ title: host ? 'Register ' + name : 'Register a console', content: [form], first: host ? pin.input : address.input });
}

const stale = h('div', { class: 'banner bad', role: 'alert', hidden: true }, icon('warning'),
  h('span', { class: 'text' }, "Can't reach the bridge. What you see here may be out of date."));

export async function showOwner(play) {
  if (!getToken()) return showToken(play);
  const page = { play, reload: () => {} };
  const node = $('owner-content');
  // Shown before the bridge answers, which can take seconds: what was on screen is over. The token page's button
  // has its own sign of waiting.
  if ($('page-token').hidden) {
    node.replaceChildren(h('p', { class: 'line', role: 'status' }, h('span', { class: 'spinner' }), 'Reaching the bridge…'));
    showPage('owner', 'Owner');
  }
  try {
    await refresh();
  } catch (e) {
    if (e.status === 401) return showToken(play, "That token isn't the bridge's.");
    node.replaceChildren(noBridge(e, () => showOwner(play)));
    return showPage('owner', 'Owner');
  }
  stale.hidden = true;
  const copy = button('Copy link', '', async () => {
    await navigator.clipboard.writeText(location.href);
    toast('Link copied', 'success');
  }, 'copy');
  node.replaceChildren(...[
    stale,
    !canPlay && h('div', { class: 'banner warn' }, icon('warning'),
      h('span', { class: 'text' }, h('strong', {}, "This browser can't play the stream"), h('br'), 'Use a recent Chrome or Edge.'),
      navigator.clipboard && copy),
    consolesSection(page),
    h('div', { class: 'columns' },
      h('div', { class: 'column' }, sessionCard(), qualityCard()),
      h('div', { class: 'column' }, psCard(), buttonsCard())),
  ].filter(Boolean));
  showPage('owner', 'Owner');
}

function showToken(play, problem) {
  const input = h('input', {
    type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-invalid': String(!!problem), 'aria-describedby': 'token-error',
  });
  const submit = h('button', { type: 'submit', class: 'btn primary' }, 'Continue');
  $('page-token').replaceChildren(
    icon('lock', 24),
    h('h1', { tabindex: '-1' }, 'Owner access'),
    h('form', {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        setToken(input.value.replace(/[^\w-]/g, '')); // a copy from a chat can bring characters nobody sees
        whileBusy(submit, () => showOwner(play));
      },
    },
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Access token'), input,
      h('span', { class: 'help' }, 'CHIAKI_WEB_TOKEN from the settings of the bridge.')),
    problem && h('p', { class: 'error', role: 'alert', id: 'token-error' }, icon('warning', 16), problem),
    h('div', { class: 'actions' }, submit)));
  showPage('token', 'Owner access');
  input.focus();
}

export function startOwner() {
  $('btn-ps-off').addEventListener('click', (e) => whileBusy(e.currentTarget, turnPsOff));
  $('btn-ps-off-play').addEventListener('click', (e) => whileBusy(e.currentTarget, turnPsOff));
  const poll = async () => {
    const shown = [$('btn-ps-off'), ...document.querySelectorAll('#play.along'), ...views.map((v) => v.node)].some((n) => n.getClientRects().length);
    if (document.visibilityState === 'visible' && shown) {
      await refresh().then(() => (stale.hidden = true), () => (stale.hidden = false));
    }
    setTimeout(poll, 2000); // not an interval: the bridge may take a while to answer when a session is starting
  };
  poll();
}

export function playCards() {
  refresh().catch(() => {});
  return [psCard(), buttonsCard()];
}
