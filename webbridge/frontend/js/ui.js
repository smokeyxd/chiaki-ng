/** The product's name. Also written in index.html (what shows before scripts run) and manifest.webmanifest. */
export const BRAND_NAME = 'Couch';
export const SOURCE_URL = 'https://github.com/smokeyxd/chiaki-ng/tree/gta6-bridge';
// Every sentence here has to stay true: check it again when something new is stored or logged.
export const PRIVACY_NOTE = [
  'The picture and your button presses are not recorded.',
  "The owner's computer keeps a technical log of each session: the time, your Discord ID if you signed in, your browser, "
    + 'controller and connection, and any errors, including button presses it refused.',
  `${BRAND_NAME} is not affiliated with Sony.`,
];

export const $ = (id) => document.getElementById(id);

export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

export async function loadIcons() {
  const res = await fetch('icons/icons.svg');
  if (!res.ok) return;
  const sheet = h('div', { hidden: true });
  sheet.innerHTML = await res.text();
  document.body.prepend(sheet);
}

export function icon(name, size = 20) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="icon" width="${size}" height="${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  return t.content.firstChild;
}

export function button(text, kind, onclick, lead) {
  return h('button', { type: 'button', class: 'btn ' + kind, onclick }, lead && icon(lead), text);
}

export function iconButton(name, label, onclick) {
  return h('button', { type: 'button', class: 'btn icon-btn', 'aria-label': label, onclick }, icon(name));
}

export function statusDot(state, word) {
  return h('span', { class: 'dot dot-' + state }, icon('dot-' + state, 12), word);
}

export const mmss = (seconds) => String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');

/* A control that is off or busy stays focusable, so it can be explained; its clicks stop here. */
document.addEventListener('click', (e) => {
  if (!e.target.closest('[aria-disabled="true"], [aria-busy="true"]')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

export async function whileBusy(btn, work) {
  const lead = btn.querySelector('.icon');
  const spinner = h('span', { class: 'spinner' });
  btn.style.width = btn.getBoundingClientRect().width + 'px';
  btn.setAttribute('aria-busy', 'true');
  if (lead) lead.replaceWith(spinner);
  else btn.prepend(spinner);
  try {
    return await work();
  } finally {
    if (lead) spinner.replaceWith(lead);
    else spinner.remove();
    btn.removeAttribute('aria-busy');
    btn.style.width = '';
  }
}

export const isOn = (node) => node.getAttribute('aria-checked') === 'true';
export const setOn = (node, on) => node.setAttribute('aria-checked', String(!!on));

export function switchRow({ text, icon: lead, risky, on, change }) {
  const node = h('button', { type: 'button', class: 'row switch' + (risky ? ' risky' : ''), role: 'switch' },
    lead && icon(lead),
    h('span', { class: 'label' }, text),
    h('span', { class: 'word word-on', 'aria-hidden': 'true' }, 'On'),
    h('span', { class: 'word word-off', 'aria-hidden': 'true' }, 'Off'),
    h('span', { class: 'track', 'aria-hidden': 'true' },
      h('span', { class: 'thumb' }, icon(risky ? 'shield-alert' : 'check', 12), h('span', { class: 'spinner' }))));
  node.addEventListener('click', async () => {
    const work = change(!isOn(node));
    if (!(work instanceof Promise)) return;
    node.setAttribute('aria-busy', 'true');
    await work.finally(() => node.removeAttribute('aria-busy'));
  });
  setOn(node, on);
  return node;
}

let ids = 0;

export function choice({ label, options, value, pick }) {
  const id = 'choice-' + ++ids;
  const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': id }, ...options.map(([v, text]) => h('button', {
    type: 'button',
    role: 'radio',
    'data-value': v,
    onclick: async (e) => {
      if (isOn(e.currentTarget)) return;
      seg.setAttribute('aria-busy', 'true');
      try {
        if (await pick(v) !== false) node.set(v);
      } finally {
        seg.removeAttribute('aria-busy');
      }
    },
  }, icon('check', 12), text)));
  const node = h('div', { class: 'choice' }, h('span', { class: 'label', id }, label), seg);
  node.set = (v) => {
    for (const b of seg.children) {
      setOn(b, b.dataset.value === v);
      b.tabIndex = b.dataset.value === v ? 0 : -1;
    }
  };
  node.set(value);
  return node;
}

function stepChoice(radio, by) {
  const open = [...radio.parentElement.children].filter((b) => b.getAttribute('aria-disabled') !== 'true');
  const next = open[(open.indexOf(radio) + by + open.length) % open.length];
  next.click();
  next.focus();
}

const TOAST_ICON = { info: 'info', success: 'check', error: 'warning' };
const canHover = matchMedia('(hover: hover)');

export function toast(text, kind = 'info') {
  const host = $('toasts');
  const isError = kind === 'error';
  const node = h('div', { class: 'toast ' + kind, role: isError ? 'alert' : 'status' });
  host.append(node);
  while (host.children.length > 2) host.firstChild.remove();
  let left = isError ? 8000 : 4000;
  const timer = setInterval(() => {
    const read = (canHover.matches && node.matches(':hover')) || node.contains(document.activeElement);
    if (!read && (left -= 200) <= 0) close();
  }, 200);
  const close = () => {
    clearInterval(timer);
    node.classList.remove('show');
    setTimeout(() => node.remove(), 200);
  };
  // Screen readers only announce text that arrives in a region they already know.
  setTimeout(() => {
    node.append(icon(TOAST_ICON[kind]), h('span', { class: 'text' }, text));
    if (isError) node.append(iconButton('x', 'Close', close));
    node.classList.add('show');
  }, 30);
  return close;
}
new ResizeObserver(([{ contentRect: { height } }]) => {
  document.body.style.setProperty('--toasts-h', (height ? height + 8 : 0) + 'px');
}).observe($('toasts'));

const FOCUSABLE = 'a[href], button, input, summary';
const focusables = (node) => [...node.querySelectorAll(FOCUSABLE)].filter((n) => n.tabIndex >= 0 && n.getClientRects().length);

const layers = [];

function refreshInert() {
  const top = layers.at(-1);
  for (const child of document.body.children) child.inert = !!top && child !== top.node && child.id !== 'toasts';
}

export function openLayer(node, { first, returnTo, outside, game, onKey, onClose } = {}) {
  const opener = returnTo || document.activeElement;
  const layer = {
    node,
    outside,
    game,
    onKey,
    busy: false,
    close() {
      const at = layers.indexOf(layer);
      if (at < 0) return;
      layers.splice(at, 1);
      node.inert = true;
      node.classList.add('closing');
      setTimeout(() => node.remove(), node.matches('.menu') ? 150 : 0);
      refreshInert();
      if (opener.isConnected) opener.focus({ preventScroll: true });
      if (onClose) onClose();
    },
  };
  layers.push(layer);
  document.body.append(node);
  refreshInert();
  (first || focusables(node)[0]).focus();
  return layer;
}

export function closeLayers() {
  while (layers.length) layers.at(-1).close();
}

export function openDialog({ title, content, closable, ...options }) {
  const id = 'dialog-' + ++ids;
  const game = document.body.classList.contains('playing');
  const node = h('div', { class: 'layer ' + (game ? 'over-video' : 'website') },
    h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': id },
      h('div', { class: 'dialog-head' }, h('h2', { id }, title), closable && iconButton('x', 'Close', () => layer.close())),
      ...content));
  const layer = openLayer(node, { game, ...options });
  return layer;
}

export function openPrivacy() {
  openDialog({ title: 'Privacy', closable: true, content: PRIVACY_NOTE.map((text) => h('p', {}, text)) });
}

function back(layer) {
  if (!layer.busy) layer.close();
}

export function navigate(move, pad = false) {
  const top = layers.at(-1);
  if (!top) return;
  top.node.classList.toggle('pad', pad);
  const here = top.node.contains(document.activeElement) ? document.activeElement : null;
  const role = here && here.getAttribute('role');
  const items = focusables(top.node);
  const go = (i) => items[(i + items.length) % items.length].focus();
  const dialog = items.length === 1 && top.node.querySelector('.dialog');
  const by = dialog && { up: -80, down: 80, first: -1e6, last: 1e6 }[move];
  if (by) {
    dialog.scrollBy({ top: by });
    return;
  }
  const at = items.findIndex((n) => n === here || (role === 'radio' && n.parentElement === here.parentElement));
  if (move === 'back') back(top);
  else if (move === 'press') (here || items[0]).click();
  else if (move === 'first') go(0);
  else if (move === 'last') go(-1);
  else if (move === 'down') go(at + 1);
  else if (move === 'up') go(at < 0 ? -1 : at - 1);
  else if (role === 'radio') stepChoice(here, move === 'right' ? 1 : -1);
  else if (role === 'switch') isOn(here) === (move === 'left') && here.click();
  else {
    const beside = items[at + (move === 'right' ? 1 : -1)];
    if (here && beside && beside.parentElement === here.parentElement) beside.focus();
  }
}

const MOVES = {
  ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Home: 'first', End: 'last', Backspace: 'back',
};

// Before everything else, so nothing typed in a panel reaches the game.
document.addEventListener('keydown', (e) => {
  const top = layers.at(-1);
  const arrow = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.code];
  if (top) e.stopPropagation();
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (top && top.onKey && top.onKey(e)) {
    e.preventDefault();
  } else if (top && e.key === 'Escape') {
    e.preventDefault();
    if (!e.repeat) back(top); // a held Esc leaves fullscreen and closes one panel, not all
  } else if (top && e.key === 'Tab') {
    e.preventDefault();
    navigate(e.shiftKey ? 'up' : 'down');
  } else if (top && top.game) {
    if (!MOVES[e.code]) return;
    e.preventDefault();
    if (!(e.repeat && MOVES[e.code] === 'back')) navigate(MOVES[e.code]);
  } else if (arrow && e.target.matches('[role="radio"]')) {
    e.preventDefault();
    stepChoice(e.target, arrow);
  }
}, true);

document.addEventListener('pointerdown', (e) => {
  const top = layers.at(-1);
  if (top && top.outside && !top.node.contains(e.target) && !$('toasts').contains(e.target)) back(top);
}, true);
