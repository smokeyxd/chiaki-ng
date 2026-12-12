import { $, BRAND_NAME, h, icon, statusDot, button, whileBusy } from './ui.js';

export const SCREENS = {
  loggedOut: {
    title: 'Play together, one turn at a time',
    body: "A private console for friends. Sign in with Discord to see if it's open.",
    actions: [['signIn', 'Sign in with Discord', 'primary']],
    meta: "We use your Discord name and picture to know who's playing.",
  },
  noRole: {
    icon: 'lock',
    title: "You're signed in, but not on the list",
    body: 'This site is for friends in the Discord server. If you should be in, ask the owner for the role.',
    actions: [['again', 'Check again', ''], ['signOut', 'Sign out', 'ghost']],
    meta: 'Signed in as {name}',
  },
  closed: {
    dot: ['closed', 'Closed'],
    icon: 'power',
    title: 'Closed right now',
    body: 'The owner has switched it off. Come back later.',
    meta: 'This page updates by itself when it opens.',
  },
  inUse: {
    dot: ['inuse', 'In use'],
    icon: 'users',
    title: '{name} is playing',
    body: "One person plays at a time. This page updates by itself when it's free.",
    meta: 'Playing for {time}',
  },
  ready: {
    dot: ['ready', 'Open'],
    icon: 'gamepad',
    title: 'Ready when you are',
    body: 'One person plays at a time. Turns last {minutes} minutes.',
    actions: [['play', 'Play', 'primary']],
    meta: 'Works with a controller, a keyboard or touch controls.',
  },
  waiting: {
    icon: 'gamepad',
    title: 'Press any button on your controller',
    body: 'Your browser can only see a controller after a button press.',
    actions: [['other', 'Use {other}', ''], ['cancel', 'Cancel', 'ghost']],
  },
  found: { icon: 'gamepad', title: 'Controller found', body: '{controller}' },
  noController: {
    icon: 'warning',
    title: 'No controller found',
    body: 'Press any button on your controller. If nothing happens, plug it in or switch it on.',
    actions: [['other', 'Use {other}', ''], ['cancel', 'Cancel', 'ghost']],
  },
  busy: { icon: 'warning', title: 'The console is busy', body: 'Someone may be using it right now. Try again in a minute.', retry: true },
  unreachable: {
    icon: 'warning',
    title: "Can't reach the console",
    body: 'It may be off or asleep. Try again in a minute, or ask the owner to wake it.',
    retry: true,
  },
  notAllowed: {
    icon: 'warning',
    title: "You can't play right now",
    body: "Your sign-in isn't allowed to start a session. If that seems wrong, ask the owner.",
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  stopped: {
    icon: 'info',
    title: 'The owner ended this session',
    body: 'They stopped it on purpose. Nothing is wrong on your side.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  lost: {
    icon: 'wifi-off',
    title: 'Connection lost',
    body: 'We lost the link to the console. Check your internet, then try again.',
    retry: true,
  },
  noConnection: {
    icon: 'warning',
    title: "Couldn't connect",
    body: "We couldn't start the stream. Check your internet, then try again.",
    retry: true,
  },
  noPicture: {
    icon: 'warning',
    title: "The picture won't start",
    body: "Your browser couldn't show the video. Close other tabs and try again, or use Chrome or Edge.",
    retry: true,
  },
  ended: {
    icon: 'check',
    title: "That's your turn",
    body: 'Thanks for playing. The console is free for the next person.',
    actions: [['lobby', 'Back to lobby', 'primary']],
  },
  unknown: { icon: 'warning', title: 'Something went wrong', body: 'Try again. If it keeps happening, tell the owner.', retry: true },
};

const RETRY = [['retry', 'Try again', 'primary'], ['lobby', 'Back to lobby', '']];

const REASONS = {
  busy: ['busy', 'Remote Play on Console is already in use'],
  unreachable: [
    'Unknown Session Request Error', // what a console that is off or asleep gives
    'Connection Refused in Session Request',
    'Connection Refused in Ctrl',
    'Ctrl failed to connect',
    'Unknown Ctrl Error',
    'Remote Play on Console has crashed',
  ],
  notAllowed: ['unauthorized'],
  stopped: ['stopped by the owner', 'shutting down'],
  lost: [
    'Connection to bridge lost',
    'Bridge signaling unreachable',
    'ws transport disabled',
    'peer connection closed',
    'Remote has disconnected from Stream Connection',
    'Remote has disconnected from Stream Connection the because Server shut down',
    'Unknown Error in Stream Connection',
  ],
  ended: ['Stopped', 'stopped'],
};

export function screenFor(reason, played) {
  let name = Object.keys(REASONS).find((key) => REASONS[key].includes(reason))
    || (/^session (init|start) failed/.test(reason) ? 'unreachable' : 'unknown');
  if (played && name === 'unreachable') name = 'lost';
  if (!played && name === 'lost') name = 'noConnection';
  return name;
}

const fill = (text, values) => text.split(/(?<=\.) /)
  .filter((part) => [...part.matchAll(/\{(\w+)\}/g)].every(([, key]) => values[key] !== undefined))
  .join(' ')
  .replace(/\{(\w+)\}/g, (_, key) => values[key]);

function details(raw) {
  const copy = button('Copy', 'ghost', async () => {
    await navigator.clipboard.writeText(raw);
    copy.lastChild.textContent = 'Copied';
  }, 'copy');
  return h('details', { class: 'details' },
    h('summary', {}, 'Details', icon('chevron-down', 16)),
    h('div', { class: 'raw' }, h('code', {}, raw), navigator.clipboard && copy));
}

// Stays in the page between screens, so a change of its text is announced.
const status = h('div', { role: 'status' }, h('h1', { tabindex: '-1' }), h('p', { class: 'body' }));

export function showScreen(name, { values = {}, on = {}, raw } = {}) {
  const s = SCREENS[name];
  const page = $('page-state');
  const title = fill(s.title, values);
  const [h1, body] = status.children;
  h1.textContent = title;
  body.textContent = fill(s.body, values);
  const actions = (s.retry ? RETRY : s.actions || []).map(([action, text, kind]) => {
    const btn = button(fill(text, values), kind, () => whileBusy(btn, async () => on[action] && on[action]()));
    return btn;
  });
  const meta = s.meta && fill(s.meta, values);
  if (status.parentElement !== page) page.append(status);
  for (const node of [...page.children]) if (node !== status) node.remove();
  status.before(...[
    s.dot && statusDot(...s.dot),
    s.icon ? icon(s.icon, 24) : h('img', { src: 'assets/icon.svg', width: 40, height: 40, alt: '' }),
  ].filter(Boolean));
  status.after(...[
    actions.length && h('div', { class: 'actions' }, ...actions),
    meta && h('p', { class: 'help' }, meta),
    raw && details(raw),
  ].filter(Boolean));
  showPage('state', title);
}

// No zoom while playing, when the page is a gamepad; one left over from the website would stay stuck (app.css).
const viewport = document.querySelector('meta[name="viewport"]');
const ZOOMABLE = viewport.content;
let first = true;

export function showPage(name, title) {
  document.title = `${BRAND_NAME} · ${title}`;
  const isNew = $('page-' + name).hidden || $('shell').hidden;
  document.body.classList.remove('playing');
  viewport.content = ZOOMABLE;
  $('shell').hidden = false;
  $('play').hidden = true;
  for (const page of ['state', 'owner', 'token']) {
    const node = $('page-' + page);
    node.hidden = page !== name;
    if (page !== name) continue;
    node.classList.remove('fade-in');
    void node.offsetWidth;
    node.classList.add('fade-in');
  }
  // The control that had the focus is gone, or goes with its page: start at the title.
  if (!first && (isNew || document.activeElement === document.body)) {
    $('page-' + name).querySelector('h1').focus({ preventScroll: true });
  }
  first = false;
}

export function showPlay() {
  document.title = `${BRAND_NAME} · Connecting`;
  document.body.classList.add('playing');
  viewport.content = ZOOMABLE + ', maximum-scale=1';
  $('shell').hidden = true;
  $('play').hidden = false;
  $('picture').focus();
}
