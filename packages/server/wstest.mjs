import WebSocket from 'ws';
const URL = 'ws://localhost:3001/ws';
const log = (...a) => console.log(new Date().toISOString().slice(11,19), ...a);

function peer(name) {
  const ws = new WebSocket(URL);
  const p = { name, ws, id: null, got: {} };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'connected') p.id = m.peerId;
    if (!['pong','clock_sync'].includes(m.type)) {
      p.got[m.type] = (p.got[m.type]||0)+1;
      if (['matched','battle_countdown','turn_start','turn_end','battle_end','opponent_wants_rematch','rematch_start','opponent_left','room_created'].includes(m.type))
        log(`${name} <- ${m.type}`, m.role||m.activeRole||m.code||'');
    }
    p.onmsg && p.onmsg(m);
  });
  return p;
}
const send = (p,o)=>p.ws.send(JSON.stringify(o));
const waitType = (p,t)=>new Promise(res=>{const prev=p.onmsg;p.onmsg=(m)=>{if(m.type===t){p.onmsg=prev;res(m);}else prev&&prev(m);};});
const sleep = ms=>new Promise(r=>setTimeout(r,ms));

const A = peer('A'), B = peer('B');
await sleep(800);
log('A id', A.id?.slice(0,8), 'B id', B.id?.slice(0,8));

send(A,{type:'create_room'});
const rc = await waitType(A,'room_created');
log('room code', rc.code);
send(B,{type:'join_room', code: rc.code});
await Promise.all([waitType(A,'matched'), waitType(B,'matched')]);
log('MATCHED ok');

send(A,{type:'ready'}); send(B,{type:'ready'});
await Promise.all([waitType(A,'battle_countdown'), waitType(B,'battle_countdown')]);
log('battle started, waiting for battle_end (~4.3 min)...');

await Promise.all([waitType(A,'battle_end'), waitType(B,'battle_end')]);
log('BATTLE_END on both ok. Sending rematch from both...');

send(A,{type:'rematch'});
await waitType(B,'opponent_wants_rematch');
log('B saw opponent_wants_rematch ok');
send(B,{type:'rematch'});

const [ra, rb] = await Promise.all([waitType(A,'rematch_start'), waitType(B,'rematch_start')]);
log('REMATCH_START ok — A role', ra.role, 'B role', rb.role);
await Promise.all([waitType(A,'battle_countdown'), waitType(B,'battle_countdown')]);
log('rematch battle_countdown on both ok');

// Now test next_opponent during the rematch's... no: verify next_opponent path separately is covered by code.
log('RESULT: PASS');
log('counts A', JSON.stringify(A.got));
log('counts B', JSON.stringify(B.got));
process.exit(0);
