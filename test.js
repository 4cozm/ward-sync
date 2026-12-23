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
/* 짧은 코드: 상대가 꼭 알아야 하는 값만 담고, 받는 쪽이 SDP를 다시 조립한다.
   W1 | o(제안)·a(응답) | setup | ufrag | pwd | 지문(base64) | 주소 포트;주소 포트 */
const UUID_LOCAL = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/;
const packAddr = a => { const m = a.match(UUID_LOCAL); return m ? '~' + b64(Uint8Array.from(m.slice(1).join('').match(/../g), h => parseInt(h, 16))) : a; };
function unpackAddr(a) {
  if (a[0] !== '~') return a;
  const h = [...unb64(a.slice(1))].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
}
function shortCode(desc) {
  const get = re => desc.sdp.match(re)?.[1];
  const ufrag = get(/^a=ice-ufrag:(\S+)/m), pwd = get(/^a=ice-pwd:(\S+)/m), setup = get(/^a=setup:(\S+)/m);
  const fp = get(/^a=fingerprint:sha-256 (\S+)/m), mid = get(/^a=mid:(\S+)/m);
  const cands = [...desc.sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gim)].map(m => `${packAddr(m[1])} ${m[2]}`);
  if (!ufrag || !pwd || !setup || !fp || mid !== '0' || !cands.length) return null;   // 형식이 예상과 다르면 긴 코드로
  return ['W1', desc.type[0], setup, ufrag, pwd, b64(Uint8Array.from(fp.split(':'), h => parseInt(h, 16))), cands.join(';')].join('|');
}
function fromShort(code) {
  const [, t, setup, ufrag, pwd, fp, cands] = code.split('|');
  const sdp = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    ...cands.split(';').map((c, i) => { const [addr, port] = c.split(' '); return `a=candidate:${i + 1} 1 udp ${2113937151 - i} ${unpackAddr(addr)} ${port} typ host`; }),
    `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`,
    `a=fingerprint:sha-256 ${[...unb64(fp)].map(x => x.toString(16).padStart(2, '0').toUpperCase()).join(':')}`,
    `a=setup:${setup}`, 'a=mid:0', 'a=sctp-port:5000', ''].join('\r\n');
  return { type: t === 'o' ? 'offer' : 'answer', sdp };
}
async function encode(desc) {
  const short = !$('long').checked && shortCode(desc);
  let code = short;
  if (!code) {
    const bytes = new TextEncoder().encode(JSON.stringify({ type: desc.type, sdp: desc.sdp }));
    code = window.CompressionStream ? 'Z' + b64(await pipe(bytes, new CompressionStream('deflate-raw'))) : 'P' + b64(bytes);
  }
  log(`${short ? '짧은' : '긴'} 코드 생성: ${code.length}자`);
  return code;
}
async function decode(code) {
  const c = code.trim();
  if (c.startsWith('W1|')) return fromShort(c);
  const t = c.replace(/\s/g, '');
  if (t[0] !== 'Z' && t[0] !== 'P') throw new Error('연결 코드가 아닙니다');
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
  pc.onconnectionstatechange = () => { log(`상대 ${p.n}: ${pc.connectionState}`); if (pc.connectionState === 'connected') onConnected(p); if (pc.connectionState === 'failed') diagnose(p).catch(fail); draw(p); };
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
  log(`내 주소 후보 ${lines.length}개 (임시 이름 .local ${mdns}개, IP 직접 ${lines.length - mdns}개)\n  ${candidatesOf(pc.localDescription.sdp).join('\n  ')}`);
  if (!lines.length) throw new Error('주소 후보가 없습니다. 와이파이 연결을 확인하세요');
  return pc.localDescription;
}

/* ---------- 진단: 어디서 끊기는지 로그에 남긴다 ---------- */
const candidatesOf = sdp => [...sdp.matchAll(/^a=candidate:\S+ \d (\w+) \d+ (\S+) (\d+) typ (\w+)/gim)].map(m => `${m[2]}:${m[3]} ${m[1]} ${m[4]}`);
async function diagnose(p) {
  const stats = await p.pc.getStats(), pairs = [];
  stats.forEach(r => { if (r.type === 'candidate-pair') pairs.push(r); });
  let sent = 0, answered = 0, received = 0;
  const lines = pairs.map(r => {
    const a = stats.get(r.localCandidateId), b = stats.get(r.remoteCandidateId);
    const where = c => `${c?.address || c?.ip || '(숨김)'}:${c?.port ?? '?'} ${c?.candidateType || '?'}`;
    sent += r.requestsSent || 0; answered += r.responsesReceived || 0; received += r.requestsReceived || 0;
    return `  ${where(a)} → ${where(b)} · ${r.state} · 보냄 ${r.requestsSent ?? '?'} 응답 ${r.responsesReceived ?? '?'} 받음 ${r.requestsReceived ?? '?'}`;
  });
  let verdict;
  if (p.pc.connectionState === 'connected') verdict = '연결돼 있음';
  else if (!p.pc.remoteDescription) verdict = '상대 코드를 아직 적용하지 않음';
  else if (!pairs.length) verdict = '시도할 주소 조합이 없음 (상대의 .local 이름을 못 찾았을 수 있음)';
  else if (answered) verdict = '주소는 통함. 그 뒤 암호화 단계에서 멈춤';
  else if (received) verdict = '상대 신호는 오는데 내 신호의 응답이 없음';
  else if (sent) verdict = '보냈지만 아무 응답 없음 (기기 간 통신 차단 가능성)';
  else verdict = '판단할 통계가 부족함';
  log([`진단 상대 ${p.n}: ${verdict}`, `  연결 ${p.pc.connectionState} / ICE ${p.pc.iceConnectionState}`, ...lines].join('\n'));
}
$('report').onclick = async () => {
  for (const p of peers) await diagnose(p).catch(fail);
  const text = `${navigator.userAgent}\n역할 ${role || '미선택'}\n${$('log').textContent}`;
  $('reportText').value = text; $('reportText').hidden = false;
  navigator.clipboard.writeText(text).then(() => { $('report').textContent = '복사했습니다'; }, () => $('reportText').select());
};

/* ---------- 화면 ---------- */
function showCode(code, text) {
  $('step').textContent = text;
  $('out').hidden = false; $('outText').value = code;
  drawQr($('qr'), code);
}
function drawQr(c, text) {
  const q = qrcode(0, 'L'); q.addData(text); q.make();
  const n = q.getModuleCount(), cell = 8, quiet = 4;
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
  log(`상대 코드 읽음 (${code.trim().startsWith('W1|') ? '짧은' : '긴'} 코드)\n  ${candidatesOf(desc.sdp).join('\n  ')}`);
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
    const p = pending;
    setTimeout(() => {
      if (p.pc.connectionState === 'connected') return;
      $('step').textContent = '연결이 안 됩니다. 아래 "진단 기록 복사"를 눌러 주세요. (호스트 쪽도)';
      diagnose(p).catch(fail);
    }, 15000);
  }
  $('inText').value = '';
}

/* 처음으로: 새로고침이 카메라·연결·화면 상태를 가장 확실하게 비운다 */
$('back').onclick = () => {
  if (peers.some(p => p.ch?.readyState === 'open') && !confirm('연결이 모두 끊깁니다. 처음으로 돌아갈까요?')) return;
  location.reload();
};
$('beHost').onclick = () => {
  $('back').hidden = false;
  role = 'host'; $('roles').hidden = true; $('access').hidden = true; $('chat').hidden = false;
  showInput('클라이언트 폰에 뜬 QR을 스캔하세요.');
};
$('beClient').onclick = async () => {
  try {
    $('back').hidden = false; role = 'client'; $('roles').hidden = true; $('access').hidden = true; $('signal').hidden = false; $('step').textContent = '코드 만드는 중…';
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

/* 다른 폰이 기본 카메라로 찍어 이 페이지를 여는 QR */
const pageUrl = location.origin + location.pathname;
drawQr($('accessQr'), pageUrl);
$('accessUrl').textContent = pageUrl;
