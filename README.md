# cozvon

**Live: https://cozvon.com**

Video calls by link. Create a room, send the link, and whoever opens it in a
browser is in the call. No accounts, no app to install, no lobby and no host.

<p align="center">
  <img src="docs/call-desktop.png" alt="A two-person call on a desktop" width="70%">
  &nbsp;
  <img src="docs/call-phone.png" alt="A three-person call on a phone" width="20%">
</p>
<p align="center"><sub>A call on a desktop and on a phone-sized screen. Animated test pictures stand in for the cameras.</sub></p>

## How it works

- **A room is a URL path.** `cozvon.com/<name>` is a room. The start page makes
  up a random six-character name; any name you type works too and stays valid,
  because there is nothing to create or expire. Names may use Latin or Russian
  letters, digits, `-` and `_`, up to 64 characters.
- **Anyone with the link walks in.** Nobody knocks and nobody is admitted. The
  name is the only thing keeping a room private, so use a random one if that
  matters.
- **Seats are limited** (4 per room by default, see `CALL_MAX_PEERS`). One past
  the limit gets a "room is full" screen and can retry.

## Features

- Group video with mute and camera-off; a switched-off camera is labelled for the others
- Front/back camera switch mid-call, when the device has more than one camera
- Screen sharing, with tab audio where the browser offers it; faces move to a strip
- **Studio audio**: send a DAW's output from a virtual audio device (BlackHole,
  Loopback and the like) as a separate stereo 256 kbps stream with voice
  processing off. One person at a time holds the floor, and listeners have
  their own volume control for it
- Draggable self-view that snaps to a corner; tap it to swap places
- A bell when somebody new joins
- Automatic reconnect: a dropped connection rejoins by itself, and the other
  side holds the room for 90 seconds. Opening the link again in the same
  browser takes over the old seat instead of adding a second one

The interface follows the browser: Russian if Russian is among its languages,
English otherwise.

## Stack

| Part | Built with |
|---|---|
| Client | React 18, TypeScript, Vite, mediasoup-client |
| Server | Node.js, NestJS, native WebSocket (`ws`), mediasoup SFU |
| Media | WebRTC, Opus and VP8, over UDP with a TCP fallback |

There is no database. Rooms live in server memory for as long as someone is in
them.

```
browser ── WebSocket /callws ──> NestJS gateway   (join, leave, signaling)
browser ── WebRTC (UDP/TCP) ───> mediasoup SFU ──> the other browsers
```

Each browser sends its streams once and the server forwards them to the rest.
Media is encrypted in transit but is not end-to-end encrypted: the server is
one end of each connection.

## Engineering notes

Some problems that took real work, and where to find the answers:

- **Calls that freeze while looking connected.** Signaling is TCP and media is
  mostly UDP, so the picture can die while the socket stays healthy. The client
  watches ICE state and incoming bytes, and rebuilds the session when media
  really stops ([webrtc.ts](packages/client/src/webrtc.ts)).
- **Coming back without a ghost.** Every reconnect is a new socket, which the
  server may see before noticing the old one is dead. A per-browser id lets the
  new socket take over the old seat
  ([call.gateway.ts](packages/server/src/call/call.gateway.ts)).
- **Switching cameras on a phone.** Phones often cannot run two captures at
  once, so the old camera stops first, the new track replaces it without
  renegotiation, and the previous camera is restored if the new one fails
  ([webrtc.ts](packages/client/src/webrtc.ts)).
- **Testing calls without cameras.** The end-to-end tests paint each fake camera
  a different colour, so the far side can check which one it is actually
  receiving ([tests/lib.mjs](tests/lib.mjs)).

## Repository layout

```
packages/
  client/src/
    meet/App.tsx         the whole call UI
    meet/i18n.ts         every on-screen text, in Russian and English
    meet/signaling.ts    WebSocket client and heartbeat replies
    webrtc.ts            mediasoup-client wiring, camera switch, media watchdog
  server/src/
    call/call.gateway.ts rooms, seats, floor control, signaling
    call/call-log.ts     one JSON line per finished call
    mediasoup/           SFU worker, transports, producers, consumers
tests/                   Playwright end-to-end tests
tools/meet_report.py     daily call summary sent to Telegram
```

## Run it locally

You need Node.js 20+ and pnpm 9.

```bash
pnpm install --frozen-lockfile
VITE_CALL_WS_URL=ws://localhost:3002/callws pnpm build
```

Then start the two halves, each in its own terminal:

```bash
CALL_LOG_PATH=/tmp/calls.jsonl pnpm --dir packages/server start
pnpm --dir packages/client preview --port 5174
```

Open http://localhost:5174. `VITE_CALL_WS_URL` is needed because on localhost
the client looks for the server on port 3001 by default, while the server
listens on 3002.

Use the built client rather than `pnpm dev`: in Vite's dev mode React
StrictMode mounts the app twice, and the call screen stays on "connecting".

For deployment, build without `VITE_CALL_WS_URL`; the client then talks to the
host it was loaded from.

The client build is a static site in `packages/client/dist`. Serve it with every
unknown path falling back to `index.html`, proxy `/callws` to the server, and
use HTTPS: browsers only give out the camera on a secure origin. The server
runs with `node dist/main.js` from `packages/server`.

## Server configuration

Read from the process environment; the server does not load `.env` files.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3002` | HTTP and WebSocket port |
| `CALL_MAX_PEERS` | `4` | Seats per room |
| `MEDIASOUP_LISTEN_IP` | `0.0.0.0` | Address the media server binds to |
| `MEDIASOUP_ANNOUNCED_IP` | `127.0.0.1` | Address browsers send media to; the public IP in production |
| `MEDIASOUP_RTC_MIN_PORT` | `40000` | Start of the media port range |
| `MEDIASOUP_RTC_MAX_PORT` | `49999` | End of the media port range |
| `CALL_LOG_PATH` | `/var/log/meet/calls.jsonl` | Where finished calls are logged |

The call log records the room name, start and end times, and each participant's
IP address with an approximate city and country, which are looked up through
ip-api.com. No audio or video is recorded.

## Tests

Playwright scripts drive real browser pages through joining, reconnecting,
switching cameras and the two interface languages. See [tests/README.md](tests/README.md).

## Known limits

- No TURN server: a network that blocks both UDP and TCP on the media ports
  cannot connect.
- One mediasoup worker, so media for all rooms runs on a single CPU core.
