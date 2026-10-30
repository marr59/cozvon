import { appendFile, mkdir } from 'fs/promises';
import { dirname } from 'path';
import { Logger } from '@nestjs/common';

/**
 * A record of every call, for the owner of the box. Nothing in the call app
 * persists, so until now the only way to learn that somebody used the server
 * was to read the service journal. This writes one JSON line per finished
 * call to CALL_LOG_PATH: when it ran, how long, how many people, and where
 * they were (country/city from the IP), so a daily report can be built from
 * a plain file.
 *
 * A "call" is a room's lifetime from the first seat taken to the last seat
 * freed. A participant is a browser (its identity), not a socket: the
 * reconnect fix means one person is several peerIds over an evening, and the
 * report should still say "2 participants".
 */

type Participant = {
  identity: string;
  ips: Set<string>;
  joinedAt: number;
  leftAt: number | null;
  seats: number; // live peerIds for this browser
};

type Session = {
  room: string;
  startedAt: number;
  participants: Map<string, Participant>;
  peak: number; // most seats occupied at once
};

export type Geo = { country: string | null; city: string | null };

const DEFAULT_PATH = '/var/log/meet/calls.jsonl';
const GEO_TIMEOUT_MS = 2500;

function isPrivate(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  return (
    v4 === '127.0.0.1' || ip === '::1' ||
    /^10\./.test(v4) || /^192\.168\./.test(v4) || /^172\.(1[6-9]|2\d|3[01])\./.test(v4) ||
    /^fc|^fd|^fe80/i.test(ip)
  );
}

export class CallLog {
  private readonly logger = new Logger(CallLog.name);
  private readonly path = process.env.CALL_LOG_PATH ?? DEFAULT_PATH;
  private sessions = new Map<string, Session>();
  /** peerId -> ip, taken from the upgrade request */
  private ips = new Map<string, string>();
  private geoCache = new Map<string, Geo>();

  /** Remember where a socket came from. Behind nginx the real address is in X-Real-IP. */
  connection(peerId: string, req: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } } | undefined) {
    const header = req?.headers?.['x-real-ip'] ?? req?.headers?.['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    const ip = (raw ? raw.split(',')[0].trim() : '') || req?.socket?.remoteAddress || 'unknown';
    this.ips.set(peerId, ip);
  }

  forget(peerId: string) {
    this.ips.delete(peerId);
  }

  /** A seat was taken. `members` is the room's seat count after the join. */
  join(room: string, peerId: string, identity: string | null, members: number) {
    const now = Date.now();
    let s = this.sessions.get(room);
    if (!s) {
      s = { room, startedAt: now, participants: new Map(), peak: 0 };
      this.sessions.set(room, s);
    }
    const key = identity ?? peerId;
    let p = s.participants.get(key);
    if (!p) {
      p = { identity: key, ips: new Set(), joinedAt: now, leftAt: null, seats: 0 };
      s.participants.set(key, p);
    }
    p.ips.add(this.ips.get(peerId) ?? 'unknown');
    p.leftAt = null;
    p.seats += 1;
    if (members > s.peak) s.peak = members;
  }

  /** A seat was freed. When the room is empty the call is over and gets written. */
  leave(room: string, peerId: string, identity: string | null, membersLeft: number) {
    const s = this.sessions.get(room);
    if (!s) return;
    const p = s.participants.get(identity ?? peerId);
    if (p) {
      p.seats = Math.max(0, p.seats - 1);
      if (p.seats === 0) p.leftAt = Date.now();
    }
    if (membersLeft === 0) {
      this.sessions.delete(room);
      void this.write(s);
    }
  }

  private async write(s: Session) {
    const endedAt = Date.now();
    const participants = await Promise.all(
      [...s.participants.values()].map(async (p) => {
        const ips = [...p.ips];
        const geo = await this.lookup(ips[0]);
        return {
          ips,
          country: geo.country,
          city: geo.city,
          joinedAt: new Date(p.joinedAt).toISOString(),
          leftAt: new Date(p.leftAt ?? endedAt).toISOString(),
          minutes: Math.round(((p.leftAt ?? endedAt) - p.joinedAt) / 6000) / 10,
        };
      }),
    );
    const line = JSON.stringify({
      room: s.room,
      startedAt: new Date(s.startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      minutes: Math.round((endedAt - s.startedAt) / 6000) / 10,
      participants: participants.length,
      peak: s.peak,
      people: participants,
    });
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, line + '\n');
    } catch (e) {
      this.logger.warn(`call log write failed: ${(e as Error).message}`);
    }
  }

  /**
   * Country and city for an IP, from ip-api.com (free, no key, 45 req/min --
   * far above what one box of calls produces). Cached per IP; failures are
   * silent, the record just has no place in it.
   */
  private async lookup(ip: string | undefined): Promise<Geo> {
    if (!ip || ip === 'unknown' || isPrivate(ip)) return { country: null, city: null };
    const cached = this.geoCache.get(ip);
    if (cached) return cached;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), GEO_TIMEOUT_MS);
      const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,city`, { signal: ctrl.signal });
      clearTimeout(timer);
      const body = (await res.json()) as { status?: string; country?: string; city?: string };
      const geo: Geo = body.status === 'success'
        ? { country: body.country ?? null, city: body.city ?? null }
        : { country: null, city: null };
      this.geoCache.set(ip, geo);
      return geo;
    } catch {
      return { country: null, city: null };
    }
  }
}
