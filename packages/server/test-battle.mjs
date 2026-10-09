import { WebSocket } from 'ws';

const URL = 'ws://127.0.0.1:3001/ws';
const results = [];
const ok = (n, c, d='') => results.push([c?'PASS':'FAIL', n, d]);

function mkClient(name) {
  const ws = new WebSocket(URL);
  const msgs = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].type === m.type) { waiters[i].resolve(m); waiters.splice(i,1); }
    }
  });
  const wait = (type, ms=6000) => new Promise((resolve,reject) => {
    const found = msgs.find(x=>x.type===type);
    if (found) return resolve(found);
    const w = {type, resolve};
    waiters.push(w);
    setTimeout(()=>reject(new Error(`${name}: timeout waiting ${type}`)), ms);
  });
  const send = (o)=>ws.send(JSON.stringify(o));
  const open = new Promise(r=>ws.on('open', r));
  return { ws, name, msgs, wait, send, open };
}

const p1 = mkClient('P1');
const p2 = mkClient('P2');

try {
  await Promise.all([p1.open, p2.open]);
  const c1 = await p1.wait('connected');
  const c2 = await p2.wait('connected');
  ok('both peers get peerId', !!c1.peerId && !!c2.peerId, `${c1.peerId?.slice(0,8)} / ${c2.peerId?.slice(0,8)}`);

  // clock sync ping/pong (RTT)
  const t0 = Date.now();
  p1.send({ type:'ping', clientTs:t0 });
  const pong = await p1.wait('pong');
  ok('ping/pong clock sync works', pong.clientTs===t0 && typeof pong.serverTs==='number', `rtt=${Date.now()-t0}ms`);

  // mediasoup signaling (previously-dead SFU path)
  p1.send({ type:'get_router_rtp_capabilities' });
  const caps = await p1.wait('router_rtp_capabilities');
  const hasOpus = JSON.stringify(caps.rtpCapabilities).includes('opus');
  ok('router RTP capabilities returned (opus)', !!caps.rtpCapabilities && hasOpus);

  p1.send({ type:'create_send_transport' });
  const st = await p1.wait('send_transport_created');
  ok('send transport created (ICE/DTLS params)', !!st.params?.id && !!st.params?.iceCandidates && !!st.params?.dtlsParameters, `transport ${st.params?.id?.slice(0,8)}`);

  // matchmaking
  p1.send({ type:'queue_join' });
  await p1.wait('queue_joined');
  p2.send({ type:'queue_join' });
  await p2.wait('queue_joined');

  const m1 = await p1.wait('matched');
  const m2 = await p2.wait('matched');
  ok('both players matched', !!m1.battleId && m1.battleId===m2.battleId, `battle ${m1.battleId?.slice(0,8)}`);
  ok('round length is 60s', m1.roundSecs===60, `roundSecs=${m1.roundSecs}`);
  ok('2 rounds', m1.totalRounds===2, `totalRounds=${m1.totalRounds}`);
  ok('beat assigned', !!m1.beat?.url, m1.beat?.name);
  ok('opponent ids cross-linked', m1.opponentId===c2.peerId && m2.opponentId===c1.peerId);

  // round_start lookahead (the key #2/#3 fix): sent at countdown start, ~3s in future
  const rs = await p1.wait('round_start');
  const lookahead = rs.startAtServerTs - rs.serverTs;
  ok('round_start carries real lookahead (~3s)', lookahead >= 2500 && lookahead <= 3500, `lookahead=${lookahead}ms`);
  ok('round_start has beatUrl + roundSecs', !!rs.beatUrl && rs.roundSecs===60, `round=${rs.round}`);

} catch (e) {
  ok('exception', false, e.message);
} finally {
  const fails = results.filter(r=>r[0]==='FAIL').length;
  console.log('\n===== BATTLE E2E TEST =====');
  for (const [s,n,d] of results) console.log(`${s==='PASS'?'✅':'❌'} ${n}${d?`  (${d})`:''}`);
  console.log(`\n${results.length-fails}/${results.length} passed`);
  p1.ws.close(); p2.ws.close();
  process.exit(fails?1:0);
}
