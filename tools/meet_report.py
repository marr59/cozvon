#!/usr/bin/env python3
"""Daily call report for meet.sharpwebsite.com, sent to the owner on Telegram.

Reads the JSON lines the server appends to /var/log/meet/calls.jsonl (one per
finished call), picks the calls that ended in the last 24 hours and sends one
message. Sends nothing on a day without calls -- silence means "nobody used
it", and a daily "0 calls" would train you to ignore the report.

Env (/etc/meet-report.env): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
optionally CALL_LOG_PATH and REPORT_HOURS (default 24).
Run with --dry-run to print instead of send; --all to ignore the time window.
"""
import json, os, sys, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

LOG = os.environ.get('CALL_LOG_PATH', '/var/log/meet/calls.jsonl')
HOURS = float(os.environ.get('REPORT_HOURS', '24'))
TZ = ZoneInfo('America/Los_Angeles')
DRY = '--dry-run' in sys.argv
ALL = '--all' in sys.argv


def load():
    if not os.path.exists(LOG):
        return []
    out = []
    with open(LOG, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out


def fmt_minutes(m):
    m = float(m)
    if m < 1:
        return '%d с' % round(m * 60)
    if m < 60:
        return '%d мин' % round(m)
    return '%d ч %02d мин' % (int(m // 60), round(m % 60))


def where(p):
    place = ', '.join(x for x in (p.get('city'), p.get('country')) if x)
    return place or 'место не определено'


def main():
    since = datetime.now(timezone.utc) - timedelta(hours=HOURS)
    calls = []
    for c in load():
        try:
            ended = datetime.fromisoformat(c['endedAt'].replace('Z', '+00:00'))
        except (KeyError, ValueError):
            continue
        if ALL or ended >= since:
            calls.append((ended, c))
    calls.sort(key=lambda t: t[0])

    real = [(e, c) for e, c in calls if c.get('peak', 0) >= 2]
    solo = [c for _, c in calls if c.get('peak', 0) < 2]
    if not real and not solo:
        if DRY:
            print('(нет звонков за период — отправки не будет)')
        return

    lines = ['📞 Звонилка за сутки']
    if real:
        total = sum(float(c.get('minutes', 0)) for _, c in real)
        lines.append('Звонков: %d, всего %s' % (len(real), fmt_minutes(total)))
        lines.append('')
        for ended, c in real:
            started = datetime.fromisoformat(c['startedAt'].replace('Z', '+00:00')).astimezone(TZ)
            lines.append('• %s — %s, участников: %d (пик %d), комната «%s»' % (
                started.strftime('%d.%m %H:%M'), fmt_minutes(c.get('minutes', 0)),
                c.get('participants', 0), c.get('peak', 0), c.get('room', '?')))
            for p in c.get('people', []):
                lines.append('   – %s · %s · %s' % (where(p), ', '.join(p.get('ips', [])[:2]), fmt_minutes(p.get('minutes', 0))))
    else:
        lines.append('Полноценных звонков не было.')
    if solo:
        places = {}
        for c in solo:
            for p in c.get('people', []):
                places[where(p)] = places.get(where(p), 0) + 1
        top = ', '.join('%s ×%d' % (k, v) for k, v in sorted(places.items(), key=lambda kv: -kv[1])[:5])
        lines.append('')
        lines.append('Заходили в одиночку (никто не присоединился): %d · %s' % (len(solo), top))

    text = '\n'.join(lines)
    if DRY:
        print(text)
        return
    token = os.environ.get('TELEGRAM_BOT_TOKEN')
    chat = os.environ.get('TELEGRAM_CHAT_ID')
    if not token or not chat:
        print('no TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID', file=sys.stderr)
        sys.exit(1)
    data = urllib.parse.urlencode({'chat_id': chat, 'text': text[:4000]}).encode()
    req = urllib.request.Request('https://api.telegram.org/bot%s/sendMessage' % token, data=data)
    with urllib.request.urlopen(req, timeout=20) as r:
        r.read()


if __name__ == '__main__':
    main()
