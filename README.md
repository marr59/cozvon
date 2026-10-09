# Rap Battle Platform

A freestyle rap battle platform MVP with real-time **audio + video** via WebRTC (mediasoup SFU) so opponents hear and see each other, synchronized beat playback, and server-authoritative round timers.

## Architecture

- **Frontend**: React + TypeScript + Vite + mediasoup-client (camera+mic produce/consume) + Web Audio API + Zustand
- **Backend**: Node.js + NestJS + WebSocket (native ws) + mediasoup SFU
- **Matchmaking**: Redis Sorted Set + Lua atomic pop for race-free pairing
- **DB**: PostgreSQL via Prisma
- **Beat sync**: Client pre-fetches beat, plays via AudioContext. Server sends `{beatUrl, startAtServerTs}` at the *start* of the countdown so the client has lookahead to schedule playback. An RTT-corrected `ping`/`pong` clock handshake aligns the two clocks.

## Battle Flow

1. Player opens app → connects via WebSocket → receives `peerId`
2. Player clicks **Find an Opponent** → joins Redis queue
3. Server atomically pops 2 players → sends `matched` with beat info
4. Clock sync: client sends several `ping`s; server replies `pong`; client keeps the lowest-RTT offset sample
5. Server sends `round_start` (with future `startAtServerTs`) at the start of each 3-second countdown; both clients schedule beat playback for the aligned start time and flip countdown → round locally
6. 2 rounds × 60 seconds
7. Round timer counts down on-screen; `round_end` → `battle_end`

## Repo Structure

```
rap-battle-platform/
  packages/
    server/      # NestJS + mediasoup SFU
    client/      # React + Vite
  docker-compose.yml
  README.md
```

## Quick Start (Docker)

```bash
# Clone
git clone https://github.com/marr59/rap-battle-platform
cd rap-battle-platform

# Start postgres + redis + server
docker-compose up --build

# In another terminal, run the client dev server
cd packages/client
pnpm install
pnpm dev
```

The client runs at http://localhost:5173 and connects to the server at ws://localhost:3001/ws.

## Local Development (without Docker)

### Prerequisites
- Node.js 20+
- pnpm 9+
- PostgreSQL 16
- Redis 7

### Server

```bash
cd packages/server
pnpm install
cp .env.example .env   # edit DB/Redis URLs
pnpm prisma:migrate
pnpm prisma:seed       # seeds 5 placeholder beats
pnpm dev
```

### Client

```bash
cd packages/client
pnpm install
pnpm dev
```

## Environment Variables (server)

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL connection string |
| `REDIS_HOST` | `localhost` | Redis host |
| `REDIS_PORT` | `6379` | Redis port |
| `PORT` | `3001` | HTTP/WS server port |
| `MEDIASOUP_LISTEN_IP` | `0.0.0.0` | mediasoup RTC listen IP |
| `MEDIASOUP_ANNOUNCED_IP` | `127.0.0.1` | mediasoup public IP (set to server's public IP in production) |

## WebSocket Message Protocol

| Message | Direction | Description |
|---|---|---|
| `connected` | S→C | Assigns `peerId` |
| `queue_join` | C→S | Join matchmaking queue |
| `queue_joined` | S→C | Confirmed in queue |
| `queue_leave` | C→S | Leave queue |
| `matched` | S→C | Opponent found; includes beat info |
| `ping` / `pong` | C→S / S→C | RTT-corrected clock offset sampling |
| `clock_sync` | S→C | One-shot fallback offset hint (used until ping samples land) |
| `round_start` | S→C | Sent at countdown start; `startAtServerTs` (future) for beat alignment |
| `new_producer` | S→C | Opponent started a track (`kind`: audio/video); consume it |
| `round_end` | S→C | Round over |
| `battle_end` | S→C | All rounds done |
| `get_router_rtp_capabilities` | C→S | mediasoup handshake |
| `create_send_transport` / `create_recv_transport` | C→S | WebRTC transport |
| `connect_transport` | C→S | DTLS connect |
| `produce` | C→S | Start sending a track (`kind`: audio/video) |
| `consume` | C→S | Start receiving an opponent track (`kind`: audio/video) |

## Production Notes

- Set `MEDIASOUP_ANNOUNCED_IP` to your server's public IP for WebRTC to work through NAT
- Scale with multiple workers if needed (mediasoup is single-threaded per router)
- Add TURN server for clients behind strict NAT
