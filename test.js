'use strict';
/* WebRTC 직접 연결 가능 여부 시험용. iceServers를 비워 외부(STUN/TURN) 경유 경로를 없앤다.
   협상 정보(SDP)는 QR 또는 복사·붙여넣기로만 옮긴다. */
const $ = id => document.getElementById(id);
const peers = [];
let role = null, pending = null, stream = null;

const log = s => { $('log').textContent = `${new Date().toLocaleTimeString('ko-KR', { hour12: false })}  ${s}\n` + $('log').textContent; };
const fail = e => { $('err').textContent = e ? String(e.message || e) : ''; if (e) log('오류: ' + (e.message || e)); };

/* ---------- SDP ↔ 짧은 문자열 (QR 크기를 줄이려고 압축) ---------- */
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
async function encode(desc) {
  const bytes = new TextEncoder().encode(JSON.stringify({ type: desc.type, sdp: desc.sdp }));
  return window.CompressionStream ? 'Z' + b64(await pipe(bytes, new CompressionStream('deflate-raw'))) : 'P' + b64(bytes);
}
async function decode(code) {
  const t = code.replace(/\s/g, '');
  let bytes = unb64(t.slice(1));
  if (t[0] === 'Z') bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/* ---------- 연결 ---------- */
function newPeer() {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const el = document.createElement('div'); el.className = 'peer';
  const p = { pc, el, ch: null, n: peers.length + 1, last: 0, rtt: null, path: '', gap: 0 };
  peers.push(p); $('peers').appendChild(el);
  pc.onconnectionstatechange = () => { log(`상대 ${p.n}: ${pc.connectionState}`); if (pc.connectionState === 'connected') onConnected(p); draw(p); };
  return p;
}
function wire(p, ch) {
  p.ch = ch;
  ch.onopen = () => { log(`상대 ${p.n}: 데이터 채널 열림`); p.last = Date.now(); onConnected(p); };
  ch.onclose = () => { log(`상대 ${p.n}: 데이터 채널 닫힘`); draw(p); };
  ch.onmessage = ev => {
    const m = JSON.parse(ev.data), now = Date.now();
    if (now - p.last > 6000) { p.gap = Math.round((now - p.last) / 1000); log(`상대 ${p.n}: ${p.gap}초 끊겼다가 다시 수신`); }
    p.last = now;
    if (m.t === 'ping') ch.send(JSON.stringify({ t: 'pong', at: m.at }));
    else if (m.t === 'pong') p.rtt = now - m.at;
    else {
      log(`상대 ${p.n} → ${m.text}`);
      if (role === 'host') broadcast(m, p);        // 호스트는 다른 클라이언트에게 중계
    }
    draw(p);
  };
}
function broadcast(m, except) { for (const p of peers) if (p !== except && p.ch?.readyState === 'open') p.ch.send(JSON.stringify(m)); }

async function onConnected(p) {
  $('chat').hidden = false;
  if (role === 'host') { showInput('연결됐습니다. 다른 폰을 더 붙이려면 그 폰의 QR을 스캔하세요.'); }
  else { $('signal').hidden = true; }
  const stats = await p.pc.getStats();
  stats.forEach(r => {
    if (r.type !== 'candidate-pair' || r.state !== 'succeeded' || !r.nominated) return;
    const a = stats.get(r.localCandidateId), b = stats.get(r.remoteCandidateId);
    p.path = `${a?.candidateType || '?'} ↔ ${b?.candidateType || '?'}`;
  });
  draw(p);
}
function draw(p) {
  const ago = p.last ? Math.round((Date.now() - p.last) / 1000) : null;
  const up = p.ch?.readyState === 'open' && ago !== null && ago <= 6;
  p.el.className = 'peer ' + (up ? 'ok' : 'bad');
  const rows = [['상태', p.pc.connectionState], ['왕복', p.rtt === null ? '-' : `${p.rtt}ms`], ['마지막 수신', ago === null ? '-' : `${ago}초 전`]];
  if (p.path) rows.push(['경로', p.path]);
  if (p.gap) rows.push(['최근 공백', `${p.gap}초`]);
  const h = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };
  const head = h('div', '', 'head'); head.append(h('span', `상대 ${p.n}`), h('span', up ? '통신 중' : '끊김', 'badge'));
  const dl = h('dl', '', 'stats'); for (const [k, v] of rows) dl.append(h('dt', k), h('dd', v));
  p.el.replaceChildren(head, dl);
}
setInterval(() => {
  for (const p of peers) {
    if (p.ch?.readyState === 'open') p.ch.send(JSON.stringify({ t: 'ping', at: Date.now() }));
    draw(p);
  }
}, 2000);

/* 후보 수집이 끝난 SDP를 한 번에 넘긴다 (QR 왕복을 1회로) */
async function gathered(pc) {
  if (pc.iceGatheringState !== 'complete') {
    await new Promise(res => {
      const done = () => pc.iceGatheringState === 'complete' && res();
      pc.addEventListener('icegatheringstatechange', done);
      setTimeout(res, 3000);
    });
  }
  const lines = pc.localDescription.sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate:'));
  const mdns = lines.filter(l => l.includes('.local ')).length;
  log(`내 주소 후보 ${lines.length}개 (임시 이름 .local ${mdns}개, IP 직접 ${lines.length - mdns}개)`);
  if (!lines.length) throw new Error('주소 후보가 없습니다. 와이파이 연결을 확인하세요');
  return pc.localDescription;
}

/* ---------- 화면 ---------- */
function showCode(code, text) {
  $('step').textContent = text;
  $('out').hidden = false; $('outText').value = code;
  const q = qrcode(0, 'L'); q.addData(code); q.make();
  const n = q.getModuleCount(), cell = 6, quiet = 4, c = $('qr');
  c.width = c.height = (n + quiet * 2) * cell;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect((x + quiet) * cell, (y + quiet) * cell, cell, cell);
}
function showInput(text) { $('signal').hidden = false; $('step').textContent = text; $('in').hidden = false; $('out').hidden = true; }

function stopScan() { stream?.getTracks().forEach(t => t.stop()); stream = null; $('video').hidden = true; }
async function scan() {
  fail();
  stopScan();
  stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: role === 'host' ? 'user' : 'environment', width: { ideal: 1280 } } });
  const v = $('video'); v.srcObject = stream; v.hidden = false; await v.play();
  const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (!stream) return;
    if (v.videoWidth) {
      c.width = v.videoWidth; c.height = v.videoHeight; g.drawImage(v, 0, 0);
      const r = jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
      if (r?.data) { stopScan(); accept(r.data).catch(fail); return; }
    }
    requestAnimationFrame(tick);
  };
  tick();
}

async function accept(code) {
  fail(); stopScan();
  const desc = await decode(code);
  if (role === 'host') {
    if (desc.type !== 'offer') throw new Error('클라이언트의 QR이 아닙니다');
    const p = newPeer();
    p.pc.ondatachannel = ev => wire(p, ev.channel);
    await p.pc.setRemoteDescription(desc);
    await p.pc.setLocalDescription(await p.pc.createAnswer());
    showCode(await encode(await gathered(p.pc)), '이 QR을 방금 그 폰으로 스캔하세요.');
  } else {
    if (desc.type !== 'answer') throw new Error('호스트의 응답 QR이 아닙니다');
    await pending.pc.setRemoteDescription(desc);
    $('step').textContent = '연결 중…';
  }
  $('inText').value = '';
}

$('beHost').onclick = () => {
  role = 'host'; $('roles').hidden = true; $('chat').hidden = false;
  showInput('클라이언트 폰에 뜬 QR을 스캔하세요.');
};
$('beClient').onclick = async () => {
  try {
    role = 'client'; $('roles').hidden = true; $('signal').hidden = false; $('step').textContent = '코드 만드는 중…';
    pending = newPeer();
    wire(pending, pending.pc.createDataChannel('t'));
    await pending.pc.setLocalDescription(await pending.pc.createOffer());
    const code = await encode(await gathered(pending.pc));
    showInput('');
    showCode(code, '1) 이 QR을 아이패드에 보여주고  2) 아이패드에 뜬 QR을 스캔하세요.');
  } catch (e) { fail(e); }
};
$('scan').onclick = () => scan().catch(fail);
$('apply').onclick = () => accept($('inText').value).catch(fail);
$('copy').onclick = () => navigator.clipboard.writeText($('outText').value).catch(() => { $('outText').select(); });
$('send').onclick = () => {
  const text = $('msg').value.trim(); if (!text) return;
  broadcast({ t: 'msg', text }); log('나 → ' + text); $('msg').value = '';
};
