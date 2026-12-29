import { Signaling, getToken } from './signaling.js';
import { RtcSession } from './webrtc.js';
import { WsSession } from './ws-transport.js';
import { VideoPipeline } from './video.js';
import { InputManager, BTN } from './input.js';
import { VirtualGamepad, isTouchDevice } from './virtual-gamepad.js';
import { Vibration, dualsense } from './vibration.js';
import { loadQuality } from './settings.js';
import { openMenu, openHelp } from './menu.js';
import { showPlay } from './screens.js';
import { $, BRAND_NAME, h, icon, toast, navigate, closeLayers } from './ui.js';

// Step 1 ends with the first sign of the console itself: the bridge sends its stream details before it has reached it.
const STEPS = ['Reaching the console', 'Opening the stream', 'Waiting for the picture'];
const SLOW_MS = 12000;
// How long WebRTC gets to become ready before the WebSocket takes over. TURN
// allocation + ICE on a hostile network is slow, but past this it's
// essentially never going to connect.
const WEBRTC_FALLBACK_TIMEOUT_MS = 15000;
const BAR_ZONE = 56;
const BAR_MS = 2500;
const POINTER_MS = 2000;
const HINT_MS = 3000;
const HINT_EVERY_MS = 10000;
const SILENT_S = 15;

export class Session {
  constructor(target, wsPort, onEnd) {
    this.target = target;
    this.onEnd = onEnd;
    this.closed = false;
    this.played = false;
    this.allowed = ~BTN.PS;
    this.leaving = () => 'Leave? Your turn ends.';
    this.menu = null;
    this.help = null;
    this._attached = false;
    this._step = -1;
    this._hinted = {};
    this._psHinted = false;
    this._listeners = new AbortController();

    this.canvas = h('canvas', { width: 1280, height: 720 });
    $('picture').replaceChildren(this.canvas);
    /** @type {VideoPipeline|null} */
    this.pipeline = null;
    this.codec = 'h264';
    this.pad = false;

    this.signaling = new Signaling(wsPort);
    /** @type {RtcSession|WsSession|null} — one common surface (see ws-transport.js) */
    this.rtc = null;
    this.useWs = typeof RTCPeerConnection === 'undefined';
    /** @type {RTCIceServer[]} minted by the bridge (Cloudflare TURN) */
    this.iceServers = [];
    this._rtcDeadline = 0;

    this.input = new InputManager({
      send: (msg) => !!this.rtc && this.rtc.sendInput(msg),
      onGamepadActive: (active) => this._padChanged(active),
      onToggleHelp: () => this.toggleHelp(),
      onMenu: (pad) => this.toggleMenu(pad),
      onNav: (move) => navigate(move, true),
      onBlocked: (label) => this._hintBlocked(label),
      onPsTap: () => {
        if (!this._psHinted) toast('The PS button is off. Hold it to open the menu.');
        this._psHinted = true;
      },
      onUserGesture: () => {
        this._unlockAudio();
        $('lost-banner').hidden = true;
      },
      hidRumble: dualsense,
    });
    this.vibration = new Vibration(this.input, (line) => this.signaling.log(line), () => this.menu && this.menu.refresh());
    this.vpad = new VirtualGamepad($('play'), this.input);

    this.stats = {
      get shown() { return !$('stats').hidden; },
      show: (on) => {
        $('stats').hidden = !on;
        this._drawStats();
      },
    };
    this._stats = null;
    this._rate = { bytes: 0, at: performance.now(), mbps: 0, silent: 0 };
  }

  async start() {
    this._prepareScreen();
    showPlay();
    this._keepAwake();

    try {
      await this.signaling.connect();
    } catch {
      this.end('Bridge signaling unreachable');
      return;
    }
    if (this.closed) return;

    this.signaling.onclose = (byUs) => byUs || this.end('Connection to bridge lost');
    this.signaling.onmessage = (msg) => this._onSignal(msg);

    // Remote diagnostics: surface client-side errors in the bridge log.
    this.signaling.log('[client] ' + navigator.userAgent + ' | WebCodecs=' + !!window.VideoDecoder);
    this.vibration.logStart();
    const report = (e) => {
      this.signaling.log('[client] error: ' + (e.message || (e.reason && (e.reason.stack || e.reason.message)) || 'unknown'));
    };
    this._on(window, 'error', report);
    this._on(window, 'unhandledrejection', report);

    // The WebRTC transport is created at the bridge's offer, so the minted
    // TURN servers (an "iceServers" message before it) can be in the
    // RTCPeerConnection configuration from the start.
    if (this.useWs) this._createTransport('ws');
    const { resolution, fps, codec, bitrate } = loadQuality();
    this.signaling.start({
      host: this.target.host,
      resolution,
      fps,
      codec,
      transport: this.useWs ? 'ws' : 'webrtc',
      ...(bitrate > 0 && { bitrate }),
    });
  }

  _on(target, type, fn) {
    target.addEventListener(type, fn, { signal: this._listeners.signal });
  }

  _prepareScreen() {
    $('play-name').textContent = this.target.name;
    $('btn-ps-off-play').hidden = true;
    $('lost-banner').hidden = true;
    $('hint').classList.remove('show');
    $('stats').hidden = true;

    $('connecting').classList.remove('done');
    $('slow-note').textContent = '';
    $('steps').replaceChildren(...STEPS.map((text) => h('li', {},
      h('span', { class: 'mark', 'aria-hidden': 'true' },
        h('span', { class: 'ring' }), h('span', { class: 'spinner' }), icon('check', 16)),
      text)));
    this._stepsDone(0);
    this._slowTimer = setTimeout(() => {
      $('slow-note').textContent = 'Taking longer than usual. The console may still be waking up.';
    }, SLOW_MS);
    this._on($('btn-cancel'), 'click', () => this.leave());
    this._on(document, 'keydown', (e) => {
      if (this.played || e.key !== 'Escape') return;
      e.preventDefault();
      this.leave();
    });

    this._on($('btn-menu'), 'click', () => this.toggleMenu());
    this._on($('btn-menu-touch'), 'click', () => this.toggleMenu());
    // A tap gets no click while another finger is on a stick.
    this._on($('btn-menu-touch'), 'touchend', (e) => {
      e.preventDefault(); // nor a second one when it would
      this.toggleMenu();
    });
    this._on($('play'), 'pointerdown', () => this._unlockAudio());
    this._on(window, 'pointermove', (e) => this._pointerMoved(e));
    this._on(document.documentElement, 'pointerleave', () => (this._overBar = false));
    this._on(document, 'fullscreenchange', () => {
      if (this.played && !document.fullscreenElement) this._showBar(3000);
      if (this.menu) this.menu.refresh();
    });
    this._on(document, 'visibilitychange', () => this._keepAwake());
    this._statsTimer = setInterval(() => this._measureRate(), 1000);
  }

  _stepsDone(done) {
    if (done <= this._step) return;
    this._step = done;
    [...$('steps').children].forEach((li, i) => {
      li.classList.toggle('done', i < done);
      if (i === done) li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
    $('step-now').textContent = STEPS[done] || '';
  }

  _firstPicture() {
    if (this.closed || this.played) return;
    this.played = true;
    this.signaling.log('[video] first frame rendered');
    clearTimeout(this._slowTimer);
    this._stepsDone(STEPS.length);
    $('connecting').classList.add('done');
    document.title = `${BRAND_NAME} · Playing`;
    $('picture').focus();
    this.input.attach();
    this._attached = true;
    this._showTouch();
    this._showBar(3000);
    this._hidePointer();
  }

  _hidePointer() {
    clearTimeout(this._stillTimer);
    this._stillTimer = setTimeout(() => $('play').classList.add('still'), POINTER_MS);
  }

  _pointerMoved(e) {
    if (e.pointerType !== 'mouse' || !this.played) return;
    $('play').classList.remove('still');
    this._hidePointer();
    this._overBar = e.clientY < $('play-bar').offsetHeight; // :hover knows it late when the bar appears under a still pointer
    if (e.clientY < BAR_ZONE) this._showBar(BAR_MS);
  }

  _showBar(ms) {
    const bar = $('play-bar');
    bar.classList.add('on');
    clearTimeout(this._barTimer);
    this._barTimer = setTimeout(() => {
      if (this.menu || this.help || this._overBar) this._showBar(500);
      else bar.classList.remove('on');
    }, ms);
  }

  _showTouch() {
    this.vpad.show(this._attached && !this.input.paused && !this.input.gamepadSeen && isTouchDevice());
  }

  _padChanged(active) {
    const banner = $('lost-banner');
    banner.hidden = active;
    if (active && this._attached) this._padToast = toast('Controller connected', 'success');
    else if (!active) {
      if (this._padToast) this._padToast();
      const text = 'Controller disconnected. Press any button to reconnect.' + (isTouchDevice() ? ' Touch controls are on.' : '');
      banner.replaceChildren(icon('gamepad'), h('span', { class: 'text' }, text));
      if (this.menu || this.help) toast(text); // a screen reader cannot get to the banner then
    }
    this._showTouch();
  }

  _hintBlocked(label) {
    const now = Date.now();
    if (now - (this._hinted[label] || 0) < HINT_EVERY_MS) return;
    this._hinted[label] = now;
    const hint = $('hint');
    hint.replaceChildren(`${label} is off for this game.`);
    hint.classList.add('show');
    clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => hint.classList.remove('show'), HINT_MS);
  }

  async _keepAwake() {
    if (this.closed || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (this.closed) lock.release();
      else this._wakeLock = lock;
    } catch { /* not supported, or denied (battery saver) */ }
  }

  _unlockAudio() {
    if (this.rtc) this.rtc.resumeAudio();
  }

  toggleMenu(pad = false) {
    if (this.menu) {
      closeLayers();
      return;
    }
    if (!this.played) return;
    this.menu = openMenu(this, pad, () => {
      this.menu = null;
      this._syncPause();
    });
    this._syncPause();
  }

  toggleHelp() {
    if (this.help) {
      this.help.close();
      return;
    }
    this.help = openHelp(this, () => {
      this.help = null;
      this._syncPause();
    });
    this._syncPause();
  }

  _syncPause() {
    const pause = !!(this.menu || this.help);
    if (this.closed || pause === this.input.paused) return;
    if (pause) {
      this.input.pause();
      this.vibration.pause();
      this._showBar(BAR_MS);
    } else {
      this.input.resume();
      this.vibration.resume();
    }
    this._showTouch();
  }

  async _measureRate() {
    if (!this.rtc) return;
    const { bytes, ping, direct } = await this.rtc.getNumbers();
    if (this.pipeline) this.pipeline.setHoldback(!direct);
    const now = performance.now();
    // The count starts again at 0 when the WebSocket takes over.
    const mbps = (Math.max(0, bytes - this._rate.bytes) * 8) / (now - this._rate.at) / 1000;
    // A console that hangs says nothing, and the link to the bridge stays up. 0: this browser does not count them.
    const silent = this.played && bytes && bytes === this._rate.bytes ? this._rate.silent + 1 : 0;
    this._rate = { bytes, at: now, mbps, silent, ping };
    if (silent === SILENT_S) this.end('Connection to bridge lost');
  }

  _drawStats() {
    const s = this._stats;
    if (!s || !this.stats.shown) return;
    $('stats').textContent = [
      `fps      ${s.fps.toFixed(1)}`,
      `bitrate  ${this._rate.mbps.toFixed(1)} Mbps`,
      `ping     ${this._rate.ping || '-'}`,
      `decodeQ  ${s.decodeQueue}  renderQ ${s.renderQueue}`,
      `holdback ${s.holdbackMs} ms`,
      `decoder  ${s.decodeMs.toFixed(1)} ms, drawn after ${s.drawnMs.toFixed(1)} ms`,
      `frames   ${s.rendered} drawn / ${s.dropped} dropped`,
      this.vibration.statsLine(),
    ].join('\n');
  }

  _createTransport(kind) {
    const t = kind === 'ws'
      ? new WsSession(this.signaling)
      : new RtcSession(this.signaling, this.iceServers, this.pad);
    this.rtc = t;
    t.onVideoData = (buf) => {
      this._stepsDone(2);
      if (this.pipeline) this.pipeline.pushFragment(buf);
    };
    t.onInputMessage = (msg) => this._onConsoleEvent(msg);
    t.onConnectionState = (st) => {
      this.signaling.log('[' + kind + '] connection state: ' + st);
      if (st === 'failed' && kind === 'webrtc') this._webrtcFailed('WebRTC connection failed');
    };
    t.onReady = () => clearTimeout(this._rtcDeadline);
    if (kind === 'webrtc') {
      // Belt for the cases ICE never reaches "failed" (silent UDP blackhole).
      this._rtcDeadline = setTimeout(() => this._webrtcFailed('WebRTC timed out'), WEBRTC_FALLBACK_TIMEOUT_MS);
    }
  }

  _webrtcFailed(reason) {
    if (this.closed || this.useWs) return;
    this.useWs = true;
    clearTimeout(this._rtcDeadline);
    this.signaling.log('[transport] ' + reason);
    this.signaling.log('[transport] switching to WebSocket: WebRTC failed');
    if (this.rtc) this.rtc.close();
    this._createTransport('ws');
    if (this.pipeline) this.pipeline.resetStream(); // frameIds restart at 0
    this.signaling.switchTransport('ws');
  }

  _onSignal(msg) {
    if (msg.type === undefined && msg.t !== undefined) {
      this._onConsoleEvent(msg);
      return;
    }
    switch (msg.type) {
      case 'streamInfo':
        this.codec = msg.codec === 'hevc' ? 'hevc' : 'h264';
        this.pad = msg.pad === true;
        this._createPipeline();
        break;
      case 'buttons':
        this._allow(msg.allowed);
        break;
      case 'iceServers':
        // Arrives before the offer; used when the RtcSession is constructed.
        this.iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : [];
        break;
      case 'offer':
        this._createPipeline();
        if (!this.rtc) this._createTransport('webrtc');
        if (this.rtc.isWs) break; // stale offer after fallback
        this.rtc.acceptOffer(msg.sdp).catch((e) => {
          this._webrtcFailed('SDP negotiation failed: ' + e.message);
        });
        break;
      case 'candidate':
        if (this.rtc && !this.rtc.isWs) this.rtc.addRemoteCandidate(msg.candidate, msg.mid);
        break;
      case 'audioInfo':
        this._stepsDone(1);
        if (this.rtc && this.rtc.isWs) this.rtc.handleSignal(msg);
        break;
      case 'status':
        if (msg.state === 'connected' && this.rtc && this.rtc.isWs) this.rtc.handleSignal(msg);
        break;
      case 'quit':
        this.end(msg.reason || 'session ended');
        break;
      default:
        break; // unknown types: tolerate
    }
  }

  _onConsoleEvent(msg) {
    this._stepsDone(1);
    switch (msg.t) {
      case 'rumble':
        this.vibration.rumble(msg);
        break;
      case 'trigger':
        this.vibration.trigger(msg);
        break;
      case 'haptics':
        this.vibration.playHaptics(msg);
        break;
      case 'nickname':
        if (msg.name) $('play-name').textContent = msg.name;
        break;
      default:
        break; // forward-compatible: ignore unknown types
    }
  }

  _allow(allowed) {
    const ps = !!(allowed & BTN.PS);
    if (ps !== !!(this.allowed & BTN.PS)) toast(`The PS button is ${ps ? 'on' : 'off'}.`);
    this.allowed = allowed;
    this.input.allowed = allowed;
    this.vpad.setAllowed(allowed);
    if (!this.signaling.join) $('btn-ps-off-play').hidden = !ps || !getToken();
    if (this.menu) this.menu.refresh();
  }

  _createPipeline() {
    if (this.pipeline) return;
    this.pipeline = new VideoPipeline(this.canvas, this.codec, {
      requestIdr: () => this.rtc && this.rtc.sendInput({ t: 'idr' }),
      onStats: (s) => {
        this._stats = s;
        this._drawStats();
      },
      onFirstFrame: () => this._firstPicture(),
      onFatal: (msg) => {
        this.signaling.log('[video] FATAL: ' + msg);
        this.end(msg, this.played ? undefined : 'noPicture');
      },
      onLog: (msg) => this.signaling.log(msg),
    });
  }

  leave() {
    this.end('', 'left');
  }

  end(reason, kind) {
    if (this.closed) return;
    this.closed = true;
    this._listeners.abort();
    for (const timer of [this._slowTimer, this._barTimer, this._stillTimer, this._hintTimer, this._rtcDeadline]) clearTimeout(timer);
    clearInterval(this._statsTimer);
    closeLayers();

    this.vibration.end();
    this.input.detach();
    this.vpad.destroy();
    if (this.pipeline) this.pipeline.destroy();
    if (this.rtc) this.rtc.close();
    this.signaling.stop();

    $('play-bar').classList.remove('on');
    $('play').classList.remove('still');
    if (this._wakeLock) this._wakeLock.release().catch(() => {});
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    try {
      screen.orientation.unlock();
    } catch { /* not supported */ }
    this.onEnd({ reason, played: this.played, kind });
  }
}
