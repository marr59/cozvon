/**
 * Minimal WS signaling for the plain-call app: the same flat `{ type, ... }`
 * protocol the battle uses, minus the clock sync and the beat audio, pointed
 * at the call gateway's own path.
 *
 * Two things beyond plumbing: it answers the server's heartbeat so an idle
 * call keeps real frames on the wire, and it reports an unexpected close so the
 * app can re-join instead of leaving the user on a frozen picture.
 */
type Waiter = { predicate: (m: any) => boolean; resolve: (m: any) => void };

const waiters = new Map<string, Waiter[]>();
const listeners = new Set<(m: any) => void>();
let ws: WebSocket | null = null;
let closedOnPurpose = false;
let closeCb: (() => void) | null = null;

export function waitFor(type: string, predicate: (m: any) => boolean = () => true): Promise<any> {
  return new Promise((resolve) => {
    const list = waiters.get(type) ?? [];
    list.push({ predicate, resolve });
    waiters.set(type, list);
  });
}

function resolveWaiter(msg: any): boolean {
  const list = waiters.get(msg.type);
  if (!list) return false;
  const idx = list.findIndex((w) => w.predicate(msg));
  if (idx === -1) return false;
  const [w] = list.splice(idx, 1);
  if (list.length === 0) waiters.delete(msg.type);
  w.resolve(msg);
  return true;
}

export function send(data: object): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

export function onMessage(cb: (m: any) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Called when the socket dies on its own (not via disconnect()). */
export function onUnexpectedClose(cb: () => void): void {
  closeCb = cb;
}

function wsUrl(): string {
  return (
    (import.meta as any).env?.VITE_CALL_WS_URL ||
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      ? 'ws://localhost:3001/callws'
      : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/callws`)
  );
}

export function connect(): WebSocket {
  closedOnPurpose = false;
  // Waiters belong to the previous socket's request/response pairs; carrying
  // them across a reconnect would resolve new requests with stale promises.
  waiters.clear();

  ws = new WebSocket(wsUrl());
  const socket = ws;

  socket.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    // Heartbeat is transport-level bookkeeping: answer it and keep it out of
    // the app's message flow.
    if (msg.type === 'ping') {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    // Request/response first (transport setup), then broadcast to the UI.
    resolveWaiter(msg);
    listeners.forEach((cb) => cb(msg));
  });

  socket.addEventListener('close', () => {
    if (socket !== ws || closedOnPurpose) return;
    closeCb?.();
  });

  return socket;
}

export function disconnect(): void {
  closedOnPurpose = true;
  ws?.close();
  ws = null;
  waiters.clear();
}
