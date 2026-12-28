import { getToken } from './signaling.js';
import { BUTTONS, BTN, KEY_MAP, KEY_HELP_EXTRA, keyNames } from './input.js';
import { DualSenseRumble } from './dualsense.js';
import { DualSenseHaptics } from './haptics.js';
import { dualsense, haptics } from './vibration.js';
import { playCards } from './owner.js';
import { $, SOURCE_URL, h, icon, button, iconButton, switchRow, choice, setOn, toast, openLayer, openDialog, openPrivacy } from './ui.js';

const HAPTICS_NEEDS = 'Full haptics needs a DualSense over USB in Chrome or Edge. Normal vibration still works.';
const HAPTICS_MIC = 'Chrome may ask for the microphone. It is only used so the page can play on the controller; nothing is recorded.';

function menuRow({ icon: lead, text, value, end, danger, click }) {
  const node = h('button', { type: 'button', class: 'row' + (danger ? ' danger' : ''), onclick: click },
    lead && icon(lead),
    h('span', { class: 'label' }, text, h('span', { class: 'sub', hidden: true })),
    h('span', { class: 'value' }, value),
    end && icon(end));
  node.set = (now) => {
    if (now.value !== undefined) node.querySelector('.value').textContent = now.value;
    if (now.sub !== undefined) {
      node.querySelector('.sub').textContent = now.sub;
      node.querySelector('.sub').hidden = !now.sub;
    }
    if (now.disabled !== undefined) node.setAttribute('aria-disabled', String(now.disabled));
  };
  return node;
}

const group = (title, ...rows) => h('section', { class: 'menu-group' }, h('h3', {}, title), ...rows.filter(Boolean));

function sidePanel(name, title, ...content) {
  return h('div', { class: 'menu', role: 'dialog', 'aria-modal': 'true', 'aria-label': name },
    h('div', { class: 'menu-head' }, h('h2', {}, title)), ...content);
}

export function openMenu(session, pad, onClose) {
  const { vibration } = session;

  const vibrationRow = menuRow({
    icon: 'vibrate',
    text: 'Vibration',
    end: 'chevron-right',
    click: async () => {
      if (dualsense.connected) {
        if (!haptics.active) vibration.test();
        return;
      }
      try {
        if (!(await vibration.connect())) return;
        toast('DualSense connected for vibration', 'success');
        vibration.test();
      } catch (e) {
        toast("Couldn't connect the controller. " + e.message, 'error');
      }
    },
  });
  let modeNote = '';
  const modeHelp = h('p', { class: 'help', role: 'status' });
  const mode = choice({
    label: 'Vibration mode',
    options: [['rumble', 'Rumble'], ['haptics', 'Full haptics']],
    value: 'rumble',
    pick: async (value) => {
      modeNote = value === 'haptics' ? HAPTICS_MIC : '';
      refresh();
      try {
        await vibration.setHaptics(value === 'haptics');
        modeNote = '';
      } catch (e) {
        modeNote = `It didn't start: ${e.message}`;
        toast(HAPTICS_NEEDS, 'error');
      }
      refresh();
      return false;
    },
  });
  const test = menuRow({ text: 'Test vibration', click: () => vibration.test() });
  const filter = choice({
    label: 'Vibration filter',
    options: [['off', 'Off'], ['light', 'Light'], ['medium', 'Medium'], ['strong', 'Strong']],
    value: vibration.filter,
    pick: (value) => vibration.setFilter(value),
  });
  const forget = menuRow({
    text: 'Forget controller',
    click: async () => {
      try {
        await dualsense.forget();
        toast('Controller forgotten');
      } catch (e) {
        toast("Couldn't forget the controller. " + e.message, 'error');
      }
    },
  });
  const controls = menuRow({ icon: 'gamepad', text: 'Controls', value: 'Keyboard · F1', end: 'chevron-right', click: () => session.toggleHelp() });

  const stats = switchRow({
    text: 'Show stats',
    icon: 'activity',
    on: session.stats.shown,
    change: (on) => {
      session.stats.show(on);
      setOn(stats, on);
    },
  });
  const fullscreen = document.documentElement.requestFullscreen && switchRow({
    text: 'Fullscreen',
    icon: 'maximize',
    on: !!document.fullscreenElement,
    change: async (on) => {
      await (on ? enterFullscreen() : document.exitFullscreen())
        .catch(() => toast("The browser didn't change fullscreen. Use the mouse or a key for it.", 'error'));
      setOn(fullscreen, !!document.fullscreenElement);
    },
  });

  const owner = getToken() && menuRow({ icon: 'sliders', text: 'Allowed buttons', end: 'chevron-right', click: () => openOwnerPanel(session, owner) });
  const stay = button('Cancel', 'ghost', () => {
    confirm.hidden = true;
    leave.hidden = false;
    leave.focus();
  });
  const sure = h('span');
  const confirm = h('div', { class: 'confirm', role: 'group', hidden: true },
    sure,
    h('div', { class: 'dialog-actions' }, stay, button('Leave', 'danger', () => session.leave())));
  const leave = menuRow({
    icon: 'log-out',
    text: 'Leave session',
    danger: true,
    click: () => {
      sure.textContent = session.leaving(); // only now: somebody may have joined since the menu opened
      confirm.setAttribute('aria-label', sure.textContent);
      leave.hidden = true;
      confirm.hidden = false;
      stay.focus();
    },
  });

  const refresh = () => {
    const { connected, bluetooth } = dualsense;
    const focused = document.activeElement;
    vibrationRow.set(!DualSenseRumble.supported
      ? { value: 'Chrome or Edge only', sub: 'Vibration through the controller needs Chrome or Edge.', disabled: true }
      : { value: connected ? 'On' : 'Connect DualSense' });
    mode.hidden = !connected || bluetooth;
    mode.set(haptics.active ? 'haptics' : 'rumble');
    mode.querySelector('[data-value="haptics"]').setAttribute('aria-disabled', String(!DualSenseHaptics.supported));
    modeHelp.hidden = !connected;
    modeHelp.textContent = bluetooth ? 'Full haptics needs a USB cable.' : DualSenseHaptics.supported ? modeNote : HAPTICS_NEEDS;
    test.hidden = !connected || !bluetooth;
    filter.hidden = haptics.active;
    forget.hidden = !connected;
    const off = BUTTONS.filter((b) => !(session.allowed & b.flag)).length;
    controls.set({ sub: off ? `${off} button${off === 1 ? ' is' : 's are'} off` : '' });
    if (fullscreen) setOn(fullscreen, !!document.fullscreenElement);
    if (panel.contains(focused) && !focused.getClientRects().length) vibrationRow.focus();
  };

  const panel = sidePanel('Stream menu', 'Menu',
    h('p', { class: 'help' }, 'The game keeps running.'),
    group('Controller', vibrationRow, mode, test, modeHelp, filter, forget, controls),
    group('Picture', stats, fullscreen),
    group('Session', owner, leave, confirm),
    group('About', h('div', { class: 'links' },
      h('a', { class: 'row', href: SOURCE_URL, target: '_blank', rel: 'noopener' }, h('span', { class: 'label' }, 'Source code'), icon('external-link', 16)),
      menuRow({ text: 'Privacy', end: 'chevron-right', click: openPrivacy }))),
    h('p', { class: 'help hint-keys', 'aria-hidden': 'true' },
      h('span', { class: 'keys-board' }, '↑ ↓ move · Enter choose · Esc close'),
      h('span', { class: 'keys-pad' }, icon('ps-cross', 16), ' choose · ', icon('ps-circle', 16), ' back')));
  panel.classList.toggle('pad', pad);
  panel.querySelector('.menu-head').append(iconButton('x', 'Close', () => layer.close()));

  document.body.classList.add('menu-open');
  const layer = openLayer(panel, {
    first: vibrationRow,
    returnTo: $('picture'),
    outside: true,
    game: true,
    onKey: (e) => helpKey(e, session),
    onClose: () => {
      document.body.classList.remove('menu-open');
      onClose();
    },
  });
  refresh();
  return { close: layer.close, refresh };
}

function openOwnerPanel(session, opener) {
  const panel = sidePanel('Allowed buttons', 'Allowed buttons', ...playCards());
  panel.querySelector('.menu-head').prepend(iconButton('arrow-left', 'Back', () => layer.close()));
  const layer = openLayer(panel, { returnTo: opener, outside: true, game: true, onKey: (e) => helpKey(e, session) });
}

function helpKey(e, session) {
  if (e.code !== 'F1' && e.key !== '?') return false;
  if (!e.repeat) session.toggleHelp();
  return true;
}

export function openHelp(session, onClose) {
  const rows = [];
  for (const { keys, label, btn, trigger } of KEY_MAP) {
    const flag = btn || (trigger === 'l2' ? BTN.L2 : BTN.R2);
    const off = !(session.allowed & flag);
    if (off && flag === BTN.PS) continue;
    rows.push(h('tr', { class: off ? 'off' : '' }, keyCell(keyNames(keys)), h('td', {}, label, off && h('span', { class: 'badge' }, 'Off'))));
  }
  for (const { keys, text, label } of KEY_HELP_EXTRA) rows.push(h('tr', {}, keys ? keyCell(keys) : h('td', {}, text), h('td', {}, label)));
  return openDialog({
    title: 'Controls',
    closable: true,
    content: [h('table', { class: 'keys' }, h('tbody', {}, ...rows)), h('p', { class: 'help' }, 'Press F1 or ? to close.')],
    onKey: (e) => helpKey(e, session),
    onClose,
  });
}

const keyCell = (keys) => h('td', {}, ...keys.flatMap((key, i) => (i ? [' ', h('kbd', {}, key)] : [h('kbd', {}, key)])));

/**
 * The whole page goes fullscreen, so the menu, dialogs and toasts (outside the play screen) stay visible.
 * Chrome and Edge then pass a short Esc to the page and leave fullscreen on a long one.
 * Has to start inside a click or key press.
 */
export async function enterFullscreen() {
  if (!document.documentElement.requestFullscreen) return;
  await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  navigator.keyboard?.lock?.(['Escape']).catch(() => {});
  screen.orientation?.lock?.('landscape').catch(() => {});
}
