# chiaki-web bridge — wire protocol

Contract between the bridge backend (`webbridge/src`) and the web frontend
(`webbridge/frontend`). Architecture modeled on moonlight-web: video as
Annex-B access units over a partially-reliable DataChannel decoded with
WebCodecs, audio as a native RTP Opus track, input as JSON over a reliable
DataChannel.

## Ports

- HTTP (static frontend + REST): default `9080`
- Signaling WebSocket: default `9081` (any path accepted)

The frontend discovers the WS port via `GET /api/info`. When accessed through
a path-preserving reverse proxy (e.g. `https://<host>/lp/9080/`), the frontend
must build the WS URL by substituting the port segment in its own URL
(`/lp/9081/`) rather than using `location.port`.

## REST API (HTTP port)

- `GET /api/info` → `{ "name", "version", "wsPort": 9081 }`
- `GET /api/hosts` → `[ { "host", "nickname", "mac", "ps5": bool,
  "state": "ready"|"standby"|"unknown", "discovered": bool,
  "registered": bool, "appName": string|null } ]`
  (union of discovery results and registered consoles from config)
- `POST /api/wakeup` `{ "host" }` → `204` (console must be registered)
- `POST /api/register` `{ "host", "ps5": bool, "pin": number,
  "psnAccountId": base64 string }` → `200 { "nickname" }` on success,
  `4xx/5xx { "error" }` on failure. Blocking (runs chiaki_regist). A new
  pairing replaces the one with the same address or name; one that fails
  changes nothing, the account ID neither.
- `GET /api/config` → sanitized config (no keys), includes
  `{ "psnAccountIdSet": bool, "consoles": [...] }`, and with an account ID
  `"psnAccountTag"` (FNV-1a, 32 bit, of its 8 bytes, 8 hex digits): it tells
  which of the console's users player 1 is, without giving the ID away

## Signaling (WebSocket, JSON text messages)

Client connects, then:

1. client → `{ "type": "start", "host": "<ip>" }` or
   `{ "type": "start", "demo": true }`. `host` says where the console is now:
   the pairing is the one stored for that address, else the last one made.
   Without a `host` it goes where that pairing was made. Optional fields:
   `"resolution": "360p"|"540p"|"720p"|"1080p"`, `"fps": 30|60`,
   `"codec": "h264"|"hevc"`, `"bitrate": number (kbps, 0 = preset)`,
   `"transport": "webrtc"|"ws"` (default webrtc),
   `"iceServers": [RTCIceServer...]` (from a gateway that holds the TURN key:
   credentials made for this session, used instead of the bridge's own),
   `"direct": true` (this player may go past the relay although
   `CHIAKI_FORCE_RELAY=1`, and then learns this machine's address)
2. bridge → `{ "type": "iceServers", "iceServers": [RTCIceServer...] }`
   (webrtc only, only when there are any: those from `start`, else short-lived
   credentials minted from Cloudflare TURN via
   CHIAKI_TURN_KEY_ID/CHIAKI_TURN_API_TOKEN;
   sent before the offer so the browser can construct its pc with them)
3. bridge → `{ "type": "streamInfo", "codec": "h264"|"hevc",
   "width", "height", "fps", "pad": true }`; `pad`: the channel "pad" is there
4. bridge → `{ "type": "offer", "sdp" }` (webrtc only; bridge is always the
   offerer; all media/channels are in this offer)
5. client → `{ "type": "answer", "sdp" }` (webrtc only)
6. both → `{ "type": "candidate", "candidate", "mid" }` (trickle ICE, webrtc)
7. bridge → `{ "type": "status", "state": "connecting"|"connected" }`,
   `{ "type": "quit", "reason", "error": bool }`
8. client → `{ "type": "stop" }` ends the session.
9. client → `{ "type": "switchTransport", "transport": "ws" }` swaps the
   media path mid-session WITHOUT restarting the console session (used by
   the frontend's automatic WebRTC→WebSocket fallback; the console holds
   its Remote Play slot for ~25 s after a disconnect, so a full restart
   would be painful). The bridge answers with `audioInfo` +
   `status: connected` and internally requests an IDR (with SPS/PPS
   prepended) so the fresh decoder can sync. Transport-level frameIds
   restart at 0 — the client must reset its reassembler.

Only one streaming client at a time; a second `start` gets
`{ "type": "quit", "reason": "busy", "error": true }`.

## PeerConnection layout

Order in SDP (bridge side): audio track, then the DataChannels. There is one
offer per session: a media line added in the answer does not lead to another.

- **Audio**: RTP Opus track, sendonly, payload type 111,
  `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1`, SSRC declared in the
  description. 48 kHz stereo. Browser plays it via an `<audio>`/`AudioContext`
  attached to the received MediaStreamTrack — the browser's jitter buffer,
  FEC and PLC do the work.
- **DataChannel "video"**: `negotiated: true, id: 0, ordered: true,
  maxRetransmits: 3`. Binary. Carries fragmented video frames (below).
- **DataChannel "input"**: `negotiated: true, id: 2` (defaults: reliable,
  ordered). JSON text, bidirectional.
- **DataChannel "mic"** (browser → bridge): `negotiated: true, id: 4,
  ordered: false, maxRetransmits: 0`. Binary: raw 48 kHz mono s16le PCM,
  ideally 480-sample (960-byte) chunks; the bridge re-frames and feeds
  libchiaki's Opus encoder (which produces the exact 40-byte CBR frames the
  console requires). Enable/disable via `{"t":"micOn"}` / `{"t":"micOff"}`
  on the input DC — the bridge sends `connect_microphone` on first enable
  and mute/unmute toggles after.
- **DataChannel "pad"** (browser → bridge): `negotiated: true, id: 6,
  ordered: false, maxRetransmits: 0`. Text: `<n> <json>`, the JSON of a
  controller state (`cs`, below) and its number, 1 for the first of a connection
  and one more for each after it, repeats too. On "input" a lost packet holds
  up every state behind it for at least a round trip. Here nothing waits, and
  the bridge drops what is malformed or not newer than the newest so far, so
  the page has to repeat itself. It uses the channel when `streamInfo` says
  `pad: true` and it is open, else "input"; all else stays on "input".

The frontend must create the same negotiated channels with identical ids and
reliability settings.

## WebSocket transport (`"transport": "ws"`)

Fallback for UDP-hostile networks: no PeerConnection at all — media and input
are multiplexed over the signaling WebSocket (plain TCP, traverses whatever
proxy/tunnel served the page). Binary WS messages carry a 1-byte channel
prefix:

| chan | direction        | payload |
|------|------------------|---------|
| 0x01 | bridge → browser | video: 17-byte fragment header (identical format to the video DC, always `totalChunks=1`) + complete Annex-B AU |
| 0x02 | bridge → browser | audio: interleaved s16le PCM — the bridge decodes the console's Opus (no RTP jitter buffer to lean on; the browser plays it via an AudioWorklet with its own jitter buffer) |
| 0x03 | browser → bridge | mic: 48 kHz mono s16le PCM chunks (same payload as the mic DC) |

Audio format is announced via `{ "type": "audioInfo", "rate", "channels" }`.
Input/event JSON rides the same socket as text; `"t"`-keyed input messages
and `"type"`-keyed signaling share it without collision. The bridge applies
TCP backpressure policy: past ~1 MiB of send backlog delta frames are dropped
(an IDR is requested on drain), stale audio is dropped earlier, and only a
saturated socket (8 MiB) drops keyframes.

## Video fragment format (DC "video", binary, big-endian)

17-byte header per fragment, then payload:

| off | size | field |
|-----|------|-------|
| 0   | u32  | frameId (monotonic, wraps) |
| 4   | u16  | chunkIndex |
| 6   | u16  | totalChunks |
| 8   | u8   | flags: bit0 = keyframe (IDR or contains SPS/PPS/VPS) |
| 9   | u32  | payloadSize (bytes of payload in THIS fragment) |
| 13  | u32  | backendTs (ms, monotonic clock at send time; same for all chunks of a frame) |

Chunk payload cap: 16000 bytes. Reassembled payload = one complete Annex-B
access unit (start codes `00 00 00 01`/`00 00 01`). The first video frame(s)
carry codec parameter sets (SPS/PPS, +VPS for HEVC) — parameter sets may also
arrive as a standalone AU when the stream reconfigures; frontend feeds
everything to VideoDecoder in Annex-B form.

Slow lines: with more than 256 KB waiting in the bridge, frames are skipped
until that has drained and a new keyframe came. A skipped frame gets no
frameId, so there is no gap.

In one go: by itself SCTP sends 10 packets, waits for the answer, and halves its
window with every lost packet. A frame is 50 to 100 packets, so that is two or
three round trips, and many more on a line that loses some. The bridge takes the
limit of 10 away and never lets the window get below what the game sends in
100 ms (its bitrate, set before the connection is made). When more than 1 of 16
packets gets lost, this least window is halved, and grows back while that is
over: soon after a bad moment of the line, but slowly while packets wait on it
(a round trip 15 ms longer than the shortest one). Then the line itself is too
slow, and at once the same would happen again; frames are skipped instead of
lost on the way. After a timeout SCTP repeats one packet and waits; that packet
asks for its answer at once (RFC 7053) and comes every 400 ms at most, so the
picture is back that soon after a line that stood still. A dead line is given up
after 20 s, however often one message was repeated until then. All of it needs
`libdatachannel-window.patch` (README.md); without it the bridge runs with the
library's limits and its log says so.

Loss handling: if the frontend observes a frameId gap or a decode error, it
sends `{ "t": "idr" }` on the input DC; the bridge answers by failing the next
video sample callback once, which makes the console send a recovery keyframe.

## Input DC messages

Browser → bridge:

- Controller state (send at input-poll rate; bridge paces the wire):
  `{ "t": "cs", "b": u32, "l2": 0-255, "r2": 0-255,
     "lx": i16, "ly": i16, "rx": i16, "ry": i16,
     "tp": [[id, x, y], ...] }`
  `tp` optional, up to 2 touches on the 1920×942 touchpad plane.
  `b` is the chiaki button bitmask:
  CROSS 1<<0, MOON(circle) 1<<1, BOX(square) 1<<2, PYRAMID(triangle) 1<<3,
  DPAD_LEFT 1<<4, DPAD_RIGHT 1<<5, DPAD_UP 1<<6, DPAD_DOWN 1<<7,
  L1 1<<8, R1 1<<9, L3 1<<10, R3 1<<11, OPTIONS 1<<12, SHARE 1<<13,
  TOUCHPAD 1<<14, PS 1<<15. (L2/R2 are the analog fields.)
- Motion (optional): `{ "t": "mo", "gx","gy","gz","ax","ay","az",
  "ox","oy","oz","ow" }` (gyro rad/s, accel g, orientation quaternion)
- `{ "t": "idr" }` — request recovery keyframe; the console is asked with the
  next frame, as it cannot be before the first one
- `{ "t": "pin", "pin": "1234" }` — login PIN reply

Bridge → browser:

- `{ "t": "rumble", "l": 0-255, "r": 0-255 }`
- `{ "t": "led", "r", "g", "b" }`
- `{ "t": "pinRequest", "incorrect": bool }` — show PIN dialog
- `{ "t": "nickname", "name" }`
- `{ "t": "stats", ... }` (periodic, informational)

## Hardened fork (gta6): differences from the above

This fork fronts the bridge with a home agent and a gateway, and changes
the contract as follows:

- HTTP and signaling bind to loopback only (`--bind` must be 127.x.y.z or
  `::1`). Every HTTP route checks `Host` (loopback authority) and `Origin`
  (allowlist). POST/PUT/PATCH/DELETE require `Content-Type:
  application/json`. Signaling sockets need exactly one `Host` header and,
  when an `Origin` is sent, an allowlisted one; others are closed.
  libdatachannel does not expose the `Host` value on the signaling socket,
  so the `Origin` check is what stops browsers there. HTTP serves one
  request per connection (`Connection: close`).
- Switches (`CHIAKI_ALLOW_WS_TRANSPORT`, `CHIAKI_DEV_NO_TICKETS`,
  `CHIAKI_FORCE_RELAY`, `CHIAKI_REPORT_DS4`)
  accept only 1/true/yes/on or 0/false/no/off; any other value stops the
  bridge from starting.
- `CHIAKI_WEB_TOKEN` (at least 32 characters, only `A-Z a-z 0-9 - _`) is
  required. `start` (and `join`, below) must carry `"token"`, and also
  `"ticket"`, a one-time Ed25519 ticket from the gateway (next item). Tickets
  are off only when
  `CHIAKI_TICKET_PUBKEY` is unset or empty and `CHIAKI_DEV_NO_TICKETS` is
  on (LAN tests only); otherwise, with no key, the bridge does not start.
  A missing or wrong token or ticket gets the reply
  `{ "type": "quit", "reason": "unauthorized", "error": true }`.
- A ticket is `v1.<payload>.<signature>`, at most 1024 bytes, with both
  parts in base64url without padding. The payload is a JSON object with
  the strings `aud`, `sub` and `nonce` and the integers `iat` and `exp`
  (Unix seconds). The signature is the 64-byte Ed25519 signature over the
  ASCII text `chiaki-ticket-v1.` followed by the payload as sent (still in
  base64url), checked with `CHIAKI_TICKET_PUBKEY`: the raw 32-byte public
  key as 64 hex or 43 base64url characters (a JWK's `x`). The bridge
  accepts a ticket only if `aud` equals `CHIAKI_TICKET_AUD` (default
  `chiaki-webbridge`), `sub` is 1-32 digits, `nonce` is 22-64 base64url
  characters, `exp` is after `iat` by at most 60 s, `iat` is at most 10 s
  ahead of the bridge's clock and `exp` at most 10 s behind it, and the
  nonce was not used in the last 10 minutes (up to 4096 are kept; while
  that is full, tickets are refused). A ticket is used up even if the
  session then fails to start. Tickets whose `iat` is at most 11 s after
  the bridge (re)started are refused (no replay across restarts): the
  gateway must mint them at least 12 s after the bridge is listening,
  longer if its clock is behind the bridge's, and holding back an earlier
  ticket does not help.
- `"demo": true` only works in builds with `CHIAKI_WEBBRIDGE_DEMO=ON`
  (default OFF). `"transport": "ws"` and `switchTransport` only work with
  `CHIAKI_ALLOW_WS_TRANSPORT=1`. Without it, `switchTransport` ends the
  session with `quit "ws transport disabled"`.
- The owner decides which buttons reach the console and can end a session.
  Like every REST call but `GET /api/info`, these need the token, in the
  `X-Auth-Token` header. They are for the owner only: whatever relays a
  player's messages must never pass them on, and no message from a player
  changes the rules.
  - `GET /api/buttons` → `{ "buttons": [every name], "blocked": [names],
    "ps": bool, "session": number|null, "seconds": number|null }`. The names
    are `cross`, `circle`, `square`, `triangle`, `up`, `down`, `left`,
    `right`, `l1`, `r1`, `l2`, `r2`, `l3`, `r3`, `create`, `options` and
    `touchpad` (the click and the finger). `session` is the running one and
    `seconds` how long it has been running.
  - `POST /api/buttons` `{ "blocked": [names], "ps": bool, "session": number }`
    → `200` with the same object as `GET`. `blocked` replaces the list and
    lasts until the bridge stops; `[]` allows everything but PS. `ps` is a
    switch of its own, because PS opens the console's menu (store, settings,
    users): it starts off in every session and ends with it. `"ps": true`
    needs the `session` it is meant for, else `409`; `"ps": false` always
    works. `session` is only looked at for `"ps": true`: a list is for
    whoever plays. `blocked` or `ps` can be left out. Anything else that is
    unknown or malformed gets `400` and changes nothing.
  - Changes work at once, also mid-session: a button that is held while it
    gets blocked is let go.
  - The list starts as `CHIAKI_BLOCKED_BUTTONS` (default
    `create,options,touchpad`).
  - `POST /api/stop` `{}` → `204`, also when nothing runs. The player gets
    `{ "type": "quit", "reason": "stopped by the owner", "error": false }`.
- Watching: the bridge sends one copy of the running game to Cloudflare's SFU,
  which hands it on to everybody who watches. Needs the token as above. The
  offer names this machine's addresses: it is for Cloudflare only, never for a
  page.
  - `POST /api/watch` has exactly one of these bodies:
    - `{ "on": true }` → `200 { "sdp", "video", "audio" }`: a complete offer
      and the `mid` of each track. It replaces the one before, which is closed
      first. `409` when no game runs, `500` when no offer could be made.
    - `{ "answer": "<sdp>" }` → `204` once it is connected. `504` when it is
      not after 6 s, or ends meanwhile; it is closed then. `409` when nothing
      was offered, `400` when it is not an answer to the offer (or a second
      one), which changes nothing.
    - `{ "on": false }` → `204`, also when there was none.
    Anything else gets `400`, a body over 32 KiB `413`.
  - The PeerConnection has two sendonly tracks, both with their SSRC in the
    offer, no DataChannel and no ICE servers (Cloudflare can be reached from
    everywhere). `CHIAKI_FORCE_RELAY` is for players and changes nothing here.
    Video is in the codec of the game, as the console sends it, payload type
    96: H.264 (`42e01f`, packetization mode 1; the stream itself says what it
    really is) or H.265 (Main, level 5.0). Whoever watches needs a browser that
    can show it. It answers NACKs and is paced at 50 Mbit/s. Audio is Opus,
    payload type 111, the console's own frames.
  - Nothing is sent before it is connected and a keyframe came. A PLI or FIR
    leads to a request for a keyframe, at most one every 5 s for all who watch;
    one that comes too early is kept until then. Unlike a player's `idr` it
    discards no frames.
  - It ends with the game, after the console's goodbye. When the SFU is gone
    without a word, sending stops after about a minute.
  - The player comes first: frames are only copied on the console's thread, and
    dropped (up to the next keyframe) if they cannot be sent.
- Players 2 to 4: a signaling socket can take a seat in the running game with
  `join` instead of `start`:
  `{ "type": "join", "token", "ticket", "seat": 2|3|4, "iceServers": [...],
  "direct": bool }`. `token`, `ticket`, `iceServers` and `direct` are as in
  `start`; a ticket is used up here too, whatever comes of it.
  - Refused with `quit` and `"error": true`: `unauthorized`, `no such seat`,
    `no game`, `seat taken`, and `busy` for a socket that plays already, which
    goes on playing.
  - Then the messages are those of `start` (`iceServers`, `streamInfo` of the
    running game, `buttons`, `status`, `offer`, candidates), and the
    PeerConnection has the same layout: player 1's page works as it is. The
    picture starts with the next keyframe.
  - Nothing of a seat reaches the console. A `cs` on "input" or "pad" comes out of
    its signaling socket as `{ "type": "pad", "state": { "t": "cs", ... } }`,
    with the page's fields and values as they are: whoever reads it has to check
    them, lock buttons and let go when no more come. `idr` asks for a keyframe.
    Everything else is dropped, as are messages over 1 KiB, malformed ones and
    floods (each seat has the limit of player 1 for itself).
  - Keyframes for seats (an `idr`, or frames that were skipped) are asked for
    with the next frame, at most once a second for all seats together, and
    discard no frames.
  - `buttons` comes at the start and on every change, never with PS. Rumble,
    haptics, triggers, light bar and nickname are for player 1 only.
  - A seat ends by itself with `stop` (`quit "stopped"`), when its socket closes,
    or as soon as its PeerConnection has failed or closed (`quit "peer connection
    closed"`, without player 1's 8 s). It is always WebRTC, so `switchTransport`
    ends it too (`quit "ws transport disabled"`). Its number is free at once.
  - Player 1's game ends all seats, whatever the reason: `{ "type": "quit",
    "reason": "game over", "error": false }`, before the console's goodbye. Their
    connections close after it; `POST /api/stop` answers when that is done.
  - A slow seat holds nobody up: like player 1's, its frames wait in a queue of
    its own and are skipped when its line does not carry them.
- Up to 8 signaling sockets at a time.
- bridge → `{ "type": "buttons", "allowed": u32 }` on the signaling socket,
  after `streamInfo` and on every change: the buttons that work now, as the
  bits of `b` above plus L2 1<<16 and R2 1<<17, so the page can say which
  ones are off.
- Input and pad DC, enforced by the bridge: blocked buttons and unknown bits are
  dropped. Values are clamped. Messages over 1 KiB, malformed messages
  and floods (more than 400 msgs/s, burst 250: a line that stood still brings
  them all at once, the newest last) are dropped, and `idr` is limited to one
  every 500 ms. With no `cs` for `CHIAKI_DEADMAN_MS` (default 300 ms) the
  controller goes back to neutral, so clients must keep re-sending state: every
  50 ms while anything is held, as the stock client does (200 ms when idle).
- No microphone: `micOn`/`micOff` and mic PCM (DC "mic", ws channel 0x03)
  are discarded, and the page does not create that channel.
- No other DataChannels: the bridge closes any channel the browser opens,
  and discards what it sends on "video".
- No client login PIN: `pin` is discarded, and if the console asks for a
  login PIN the session ends with a `quit` instead of a `pinRequest`.
- In DualSense mode (the default; `CHIAKI_REPORT_DS4=1` reports a
  DualShock 4) the bridge turns the console's haptics into `rumble` with
  `"h": 1`, one level for both motors. A level is held until the next one,
  and 0 follows once no haptics arrive for 150 ms. The page cuts quiet levels
  of these (stream menu, Vibration filter) and plays plain `rumble` as sent.
- Each haptics frame also goes to the page raw, as
  `{ "t": "haptics", "d": "<base64>" }`: 10 ms of 3 kHz stereo s16le as the
  console sent it (none while the console has vibration off). With full
  haptics on (stream menu, DualSense on USB), the page plays these on the
  controller's haptics channels (3 and 4 of its sound output) and cuts the
  `"h": 1` rumble meanwhile.
- Also in DualSense mode, adaptive trigger effects reach the page as
  `{ "t": "trigger", "lt": 0-255, "l": [10 × 0-255], "rt": 0-255,
  "r": [10 × 0-255], "i": 0-255 }`: per trigger the mode and parameters
  the console sent, and in `i` the console's trigger and vibration
  intensity settings as the controller's power-reduction byte (values as
  in the desktop app). None are sent while the console has trigger effects
  off. The page writes them to a DualSense on WebHID and releases both
  triggers (mode 0x05) when the stream menu opens, the session ends or the
  page closes.
