/**
 * signaling.js — in place of the bridge page's own: the same names, so session.js, owner.js and menu.js work
 * unchanged. Here a session's messages go through the website: out with POSTs, in on the page's one event stream.
 */

export const TAB = crypto.randomUUID(); // tells this page from another one of the same person
const SILENT_MS = 25_000; // the site says something every 10 s
const LOG_MS = 1000;
const BATCH = 20;

/** How a reason starts when the site did not let a session begin; the rest is a sentence to show. */
export const REFUSED = 'refused: ';

export let me = null;

export async function api(path, body, keepalive = false) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body && { 'Content-Type': 'application/json', 'X-CSRF-Token': me ? me.csrf : '' },
    body: body && JSON.stringify(body),
    keepalive,
  }).catch(() => {
    throw new Error("The site doesn't answer. Check your internet.");
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error((data && data.error) || 'HTTP ' + res.status), { status: res.status, code: data?.code });
  return data;
}

export async function loadMe() {
  try {
    me = await api('api/me');
  } catch (e) {
    if (e.status !== 401) throw e;
    me = null;
  }
}

let hevc = false;
globalThis.VideoDecoder?.isConfigSupported({ codec: 'hev1.1.6.L153.B0', codedWidth: 1920, codedHeight: 1080 })
  .then((answer) => { hevc = answer.supported; }, () => {});

/** The bridge page asks "is this the owner?" with it. There is no token here: the site knows who is signed in. */
export const getToken = () => (me && me.owner ? 'owner' : '');
export const setToken = () => {};

let stream = null;
let watch = 0;
let heard = 0;
let running = null;

export function listen(onState, onTrouble) {
  if (stream) stream.close();
  clearInterval(watch);
  const es = stream = new EventSource('api/events?tab=' + TAB);
  heard = Date.now();
  let first = true;
  es.onopen = () => {
    first = true;
  };
  es.onmessage = ({ data }) => {
    heard = Date.now();
    const msg = JSON.parse(data);
    if (msg.t === 'signal' && running && msg.play === running.id) running.receive(msg.msg);
    if (msg.t !== 'state') return;
    // While the stream was away the end of the session may have been said.
    if (first && running && running.on && ![msg.mine?.play, msg.seat?.play].includes(running.id)) running.receive({ type: 'quit', reason: 'Connection to bridge lost' });
    first = false;
    onState(msg);
  };
  es.onerror = () => {
    const refused = es.readyState === EventSource.CLOSED;
    if (refused) clearInterval(watch); // or a signed-out page would go on asking
    onTrouble(refused);
  };
  // A network that changed or a computer that slept leaves a stream that looks open and says nothing.
  watch = setInterval(() => Date.now() - heard > SILENT_MS && listen(onState, onTrouble), 5000);
}

export class Signaling {
  constructor() {
    this.id = crypto.randomUUID();
    this.onmessage = () => {};
    this.onclose = () => {};
    this.onbinary = () => {};
    this.join = false;
    this.on = false;
    this.closed = false;
    this.queue = [];
  }

  async connect() {}

  async start() {
    running = this;
    let reason = '';
    try {
      await api('api/play', { tab: TAB, play: this.id, hevc, join: this.join });
      this.on = true;
    } catch (e) {
      this.on = !(e.status < 500); // without a clear no it may have begun all the same
      reason = e.status ? REFUSED + e.message : 'Bridge signaling unreachable';
    }
    if (this.closed) this.tellStop();
    else if (reason) this.receive({ type: 'quit', reason });
    else this.flush();
  }

  receive(msg) {
    if (!this.closed) this.onmessage(msg);
  }

  tellStop() {
    if (this.on) this.say([...this.queue.splice(0, BATCH), { type: 'stop' }], true).catch(() => {});
  }

  say(messages, keepalive) {
    return api('api/signal', { play: this.id, messages }, keepalive);
  }

  async flush() {
    if (!this.on || this.sending) return;
    this.sending = true;
    while (this.queue.length && !this.closed) {
      const messages = this.queue.splice(0, BATCH);
      try {
        await this.say(messages);
      } catch (e) {
        if (e.status === 409 || messages.some((m) => m.type !== 'clientlog')) this.receive({ type: 'quit', reason: 'Connection to bridge lost' });
      }
    }
    this.sending = false;
  }

  answer(sdp) {
    this.queue.push({ type: 'answer', sdp });
    this.flush();
  }

  candidate(candidate, mid) {
    this.queue.push({ type: 'candidate', candidate, mid });
    this.flush();
  }

  log(line) {
    const text = String(line);
    console.log('[couch] ' + text);
    const second = Math.floor(Date.now() / 1000);
    if (second !== this.logSecond) Object.assign(this, { logSecond: second, logCount: 0 });
    if (++this.logCount > 20) return;
    this.queue.push({ type: 'clientlog', msg: text.slice(0, 600) });
    setTimeout(() => this.flush(), LOG_MS);
  }

  /** The bridge's second way for the picture is a socket to the bridge itself, which a website visitor does not have. */
  switchTransport() {
    this.receive({ type: 'quit', reason: 'ws transport disabled' });
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    if (running === this) running = null;
    this.tellStop();
  }
}
