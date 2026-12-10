# End-to-end tests

Playwright scripts that drive real browser pages through a call. Capture is
faked with canvases (a red "front" camera, a blue "back" one), so they run
headless and the far side can tell by colour which camera it is receiving.

Playwright is deliberately not a dependency of this repo: the production box
builds from its existing `node_modules` and must never run an install. Point
the tests at any directory whose `node_modules` already has it:

```
PLAYWRIGHT_DIR=/path/with/playwright node tests/join-without-lobby.mjs
```

`BASE` picks the target (default `http://localhost:5174`, a local build):

```
BASE=https://cozvon.com node tests/drop-and-return.mjs
```

| test | what it proves |
|---|---|
| `join-without-lobby.mjs` | whoever opens the link is in: two people, a third, the join bell, a full room refusing the next one without disturbing those inside |
| `drop-and-return.mjs` | a dropped connection (closed socket, silent death, reload, tab closed) brings the person back with nobody admitting anybody; hang-up still ends the call. `SKIP_LONG=1` skips the 90 s wait |
| `camera-switch.mjs` | front/back switch keeps the same remote track and sends no signaling; mirror only for the front camera; camera-off survives; a failed switch keeps the previous camera; works alongside screen share |

The interface is in Russian, so the Russian strings in these scripts are
selectors and expected screen text, not comments. They have to match the UI.

Local target: run the server with `PORT=3002 CALL_MAX_PEERS=3 node dist/main.js`
and serve a client built with `VITE_CALL_WS_URL=ws://localhost:3002/callws`
(`vite build --outDir /tmp/x && vite preview --outDir /tmp/x --port 5174`).
