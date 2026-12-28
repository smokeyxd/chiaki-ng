# chiaki-web

Play PlayStation Remote Play in any modern browser (desktop or mobile).

> **Hardened fork (gta6):** this branch binds HTTP and signaling to loopback
> only, checks Host and Origin, and requires `CHIAKI_WEB_TOKEN` plus a one-time
> gateway ticket. It is meant to sit behind a local agent, not to be exposed
> directly. The "Exposing publicly (Cloudflare Tunnel)" setup below no longer
> works by design. See the "Hardened fork" section at the end of `PROTOCOL.md`
> and `.env.example`.

A small headless bridge embeds libchiaki and runs the actual Remote Play
session; the browser is a thin client. Architecture modeled on
[moonlight-web](https://github.com/linckosz/moonlight-web):

- **Video**: complete Annex-B H.264/HEVC access units from libchiaki's video
  callback, fragmented over a partially-reliable WebRTC DataChannel
  (ordered, 3 retransmits), decoded in the browser with **WebCodecs** in a
  worker, drawn on the page's own thread as soon as it is there.
- **Audio**: the Opus frames from libchiaki's audio sink are sent as a native
  **RTP Opus track** on the same PeerConnection — the browser's jitter
  buffer, in-band FEC and packet-loss concealment handle the lossy path.
- **Input**: JSON over a reliable DataChannel; keyboard, Gamepad API (with
  rumble), and a multi-touch on-screen controller on mobile. The bridge
  feeds `ChiakiControllerState`; libchiaki paces the wire.
- **Everything else** (discovery, wakeup, pairing/registration) is REST.

See `PROTOCOL.md` for the exact wire contract.

## Build

Requires: system libdatachannel, opus, plus chiaki-ng's usual lib deps
(openssl, curl≥8.11 with WebSocket, json-c, miniupnpc, libevent, protoc +
python-protobuf for nanopb). Two header-only deps — nlohmann/json and
cpp-httplib — are fetched and pinned at configure time via CMake
`FetchContent` (network access needed on first configure), not vendored.

```
git submodule update --init third-party/nanopb third-party/jerasure \
    third-party/gf-complete third-party/curl
cmake -B build -G Ninja \
    -DCHIAKI_ENABLE_WEBBRIDGE=ON \
    -DCHIAKI_ENABLE_GUI=OFF -DCHIAKI_ENABLE_CLI=OFF -DCHIAKI_ENABLE_TESTS=OFF \
    -DCHIAKI_ENABLE_STEAMDECK_NATIVE=OFF -DCHIAKI_ENABLE_STEAM_SHORTCUT=OFF \
    -DCHIAKI_USE_SYSTEM_CURL=ON
ninja -C build chiaki-webbridge
```

## Run

```
./build/webbridge/chiaki-webbridge
```

Set `CHIAKI_WEB_TOKEN` in `.env` first (see `.env.example`). The page sends no
ticket, so without a gateway also set `CHIAKI_DEV_NO_TICKETS=1`.

Then open `http://localhost:9080/`. Options: `--http-port`, `--ws-port`,
`--bind`, `--frontend <dir>`, `--config <file>`, `--verbose`.

First-time setup, all from the web UI:

1. Put the console into pairing mode (Settings → Remote Play → Link Device).
2. "Register" on the console card, or "Register a console" if it is not
   listed: enter the PIN and your PSN Account ID (base64, same value the
   chiaki-ng GUI uses).
3. Connect.

Config (registration keys) is stored in `~/.config/chiaki-web/config.json`.

**Demo mode**: builds with `CHIAKI_WEBBRIDGE_DEMO=ON` answer a `start` message
with `"demo": true` with an ffmpeg test pattern + Opus test tone through the
full pipeline without a console — useful to validate a browser/network before
touching real hardware. The page has no button for it.

## Exposing publicly (Cloudflare Tunnel)

The bridge serves HTTP on one port and the signaling WebSocket on another;
for a single public hostname, route the `/ws` path to the WS port (the
frontend automatically uses same-origin `/ws` when served on standard
ports). Example cloudflared ingress:

```yaml
ingress:
  - hostname: playstation.example.com
    path: ^/ws.*
    service: http://localhost:9081
  - hostname: playstation.example.com
    service: http://localhost:9080
  - service: http_status:404
```

Copy `.env.example` to `.env` (in the bridge's working directory) to configure
the access token (required), your PSN account ID and Cloudflare TURN keys
(optional). `.env` is gitignored; keep real secrets out of the tree.

`CHIAKI_WEB_TOKEN=<secret>` in `.env` is the access token for everything that
touches the console
(`/api/hosts|wakeup|register|config|buttons|stop|watch` via `X-Auth-Token`, and the
`start` signaling message). The frontend asks for
it once and stores it in localStorage. This is defense in depth — put a real
auth gate (e.g. Cloudflare Access) in front for production use. Note that
WebRTC media does not traverse the tunnel: the browser connects to the
bridge host directly (LAN or STUN-friendly NAT), or through a TURN relay when
one is configured.

## ICE backend (advanced: TURN-relayed remote clients)

The ICE engine is compiled into `libdatachannel`, so the bridge uses whichever
`libdatachannel.so` the dynamic linker loads — no bridge-side option selects
it. The default system build uses **libjuice**, which is fine for LAN and
STUN-friendly NAT.

Relay-only clients (UDP-restricted networks, forced-TURN) need a
**libnice**-backed `libdatachannel`: the libjuice build mishandles
TURN-relayed connectivity checks (rejects relayed binding requests with 400).
If you have such a build, select it with the standard loader mechanism — no
wrapper script required:

```
LD_LIBRARY_PATH=/path/to/libnice-datachannel/lib ./chiaki-webbridge
```

The libnice build needs two patches, in this order (made for libdatachannel
v0.25.0 with its submodules, and libnice 0.1.24):

```
git -C libdatachannel apply /path/to/webbridge/libdatachannel-libnice.patch
git -C libdatachannel apply /path/to/webbridge/libdatachannel-window.patch
cmake -S libdatachannel -B build -DUSE_NICE=ON
```

With MSYS2 also `-DCMAKE_C_FLAGS=-UNOMINMAX -DENABLE_WARNINGS_AS_ERRORS=OFF
-DNO_EXAMPLES=ON -DNO_TESTS=ON`.

The first fixes two things:

- `CHIAKI_FORCE_RELAY=1` also hides this machine's address from the player.
  Without the patch the library leaves the address out of its messages but still
  sends packets from it, to any address the player names. The bridge does not
  start with the switch on and a library without the patch.
- With libnice 0.1.24, a packet that arrives while a session ends crashes the
  bridge.

The second brings a picture to the browser in one go instead of two or three
round trips, also when packets get lost (why: PROTOCOL.md, "In one go"). The
bridge runs without it too, with a warning in its log. It adds:

- A least send window, which the bridge sets with `rtcSetLeastSctpWindow(bytes)`.
- Send buffers of 1 MB. Windows refuses packets when its 64 KB are full, and a
  big picture is more than that.
- The packet repeated after a timeout asks for its answer at once. Chrome
  otherwise takes 200 ms to answer a single one.
- No limit of 30 repeats for one message. With a repeat every 400 ms it would end
  the connection after 12 s, and only the 20 s of a dead line are meant to.
- On Windows, SCTP's timers keep the real time. They counted a sleep as 10 ms
  that takes 16, so every wait was half as long again.

## Status / limitations

- LAN-focused: ICE uses host candidates + public STUN, and a TURN relay when one
  is configured. No built-in remote access — front it with your own reverse
  proxy/VPN for now.
- PSN remote connection (holepunch) path not wired up yet.
- One streaming client at a time.
- Motion is not passed to the browser. Adaptive trigger effects reach a
  DualSense connected over WebHID (see below), as the console sends them.
  PS5 haptics are turned into plain rumble, as the desktop app does for
  controllers without haptics. That rumble moves the motors on almost every
  frame, so the page cuts its quiet levels (stream menu, Vibration filter:
  off, light, medium or strong; medium by default).
  Rumble maps to Gamepad `dual-rumble` where supported; Chrome offers none
  for a DualSense, so in Chrome and Edge the stream menu's Vibration entry
  connects it over WebHID instead. With the DualSense on USB, Vibration mode
  there switches to full haptics: the page plays the console's haptics audio on
  the controller's own haptics channels (3 and 4 of its sound output), as
  the desktop app does, and cuts the rumble made from it. Chrome may ask for
  the microphone first, since it names sound outputs and lets a page choose
  one only with that permission; the page closes the microphone at once and
  records nothing. If Windows opens the controller with fewer than 4
  channels, set it to Quadraphonic in the sound settings. The page reports
  its vibration state and rumble totals in the bridge log
  (`webbridge[client]: [vibration]`, `[rumble]` and `[haptics]` lines).
- HTTPS/WSS not terminated by the bridge; use a reverse proxy if you need
  secure origins (required for gamepad on some browsers when not localhost).
