/* Sidecut viewer (iPhone) */
const $ = s => document.querySelector(s);
const v = $('#v'), frame = $('#frame'), ov = $('#ov'), soc = $('#soc'), stage = $('#stage');

/* ---------- settings ---------- */
const DEF_ACCT = { name: 'Your Name', handle: '@yourhandle', avatar: '', likes: '12.4K', comments: '318', shares: '1,024', caption: 'New drop this week. Which colour are you picking? Tell us below.', music: 'Original audio' };
const DEF = { mode: 'none', grid: false, center: false, safe: false, lb: 'none', fit: 'fit', scope: 'off', meters: false, sync: 0, grabGuides: false,
  ro: { tc: false, fps: false, size: false, label: false }, roPos: {}, acct: DEF_ACCT };
const saved = JSON.parse(localStorage.getItem('sc.view') || '{}');
const st = Object.assign({}, DEF, saved);
st.ro = Object.assign({}, DEF.ro, saved.ro); st.roPos = Object.assign({}, saved.roPos);
st.acct = Object.assign({}, DEF_ACCT, saved.acct);
const save = () => { try { localStorage.setItem('sc.view', JSON.stringify(st)); } catch { toast('Phone storage is full'); } };

const MODES = [['none', 'Off'], ['reels', 'Reels'], ['tiktok', 'TikTok'], ['shorts', 'Shorts'], ['story', 'Story'], ['feed', '4:5 Feed']];
// Areas covered by app UI, as fractions of a 1080 x 1920 frame (approximate).
const ZONES = {
  reels: { t: 220 / 1920, b: 440 / 1920, l: 60 / 1080, r: 150 / 1080 },
  tiktok: { t: 160 / 1920, b: 500 / 1920, l: 60 / 1080, r: 150 / 1080 },
  shorts: { t: 180 / 1920, b: 420 / 1920, l: 60 / 1080, r: 190 / 1080 },
  story: { t: 250 / 1920, b: 260 / 1920, l: 60 / 1080, r: 60 / 1080 }
};
const RO = [['tc', 'Timecode'], ['fps', 'FPS'], ['size', 'Resolution'], ['label', 'Sequence name']];
const RO_DEF = { tc: [0.5, 0.16], fps: [0.18, 0.16], size: [0.82, 0.16], label: [0.5, 0.22] };

/* ---------- state ---------- */
let source = null;        // 'live' | 'file'
let peer = null, conn = null, call = null, code = '', label = '', fileName = '', hostTc = '';
let retryTimer = null, retries = 0, stillWaiter = null, wakeLock = null, fileURL = null, liveStart = 0;
let fw = 0, fh = 0;       // current frame size in CSS px

/* ---------- icons into buttons ---------- */
const tb = (id, icon, text) => { $(id).innerHTML = SC.icon(icon) + `<span>${text}</span>`; };
tb('#tView', 'grid', 'Guides'); tb('#tSocial', 'phone', 'Preview'); tb('#tScope', 'scope', 'Scopes'); tb('#tGrab', 'shot', 'Grab'); tb('#tNote', 'note', 'Note');
$('#closeBtn').innerHTML = SC.icon('close');
$('#notesBack').innerHTML = SC.icon('close');
const setPlayIcon = () => { $('#playBtn').innerHTML = v.paused ? '<svg class="i" viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>' : '<svg class="i" viewBox="0 0 24 24"><path d="M7 4h3v16H7zM14 4h3v16h-3z" fill="currentColor"/></svg>'; };

/* ---------- home ---------- */
$('#deskUrl').textContent = new URL('desk.html', location.href).href;
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
if (isIOS && !standalone) $('#installTip').hidden = false;
const codeIn = $('#codeIn');
codeIn.value = SC.cleanCode(location.hash.slice(1)) || localStorage.getItem('sc.lastCode') || '';
// PC's Tailscale address: from the QR link (#CODE@100.x.y.z) or typed on the home screen
SC.installTailscaleRoute();
const hashTs = (location.hash.split('@')[1] || '').trim();
if (SC.isTsIp(hashTs)) localStorage.setItem('sc.tsIp', hashTs);
const tsIn = $('#tsIn');
tsIn.value = localStorage.getItem('sc.tsIp') || '';
tsIn.addEventListener('change', () => {
  const v2 = tsIn.value.trim();
  if (v2 && !SC.isTsIp(v2)) { $('#homeErr').textContent = 'Tailscale addresses start with 100. Check the address in Sidecut on your PC.'; return; }
  localStorage.setItem('sc.tsIp', v2); $('#homeErr').textContent = '';
});
codeIn.addEventListener('input', () => { codeIn.value = SC.cleanCode(codeIn.value); $('#homeErr').textContent = ''; });
codeIn.addEventListener('keydown', e => { if (e.key === 'Enter') $('#connectBtn').click(); });
$('#connectBtn').onclick = () => {
  const c = SC.cleanCode(codeIn.value);
  if (c.length !== 4) { $('#homeErr').textContent = 'Enter the 4-character code from Sidecut Desk.'; return; }
  codeIn.blur();
  startLive(c);
};
$('#fileIn').onchange = e => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; };
if (location.hash.length > 1 && SC.cleanCode(location.hash.slice(1)).length === 4) setTimeout(() => $('#connectBtn').click(), 50);

function show(id) { for (const s of ['#home', '#stage']) $(s).hidden = s !== id; }

/* ---------- live ---------- */
function startLive(c) {
  code = c; source = 'live'; label = ''; hostTc = '';
  localStorage.setItem('sc.lastCode', c);
  SC.tsTarget = SC.isTsIp(tsIn.value.trim()) ? tsIn.value.trim() : '';
  history.replaceState(null, '', location.pathname + location.search + '#' + c + (SC.tsTarget ? '@' + SC.tsTarget : ''));
  show('#stage'); enterStage();
  $('#transport').hidden = true; $('#liveTransport').hidden = true; stage.classList.remove('has-lt');
  v.removeAttribute('src'); v.srcObject = null; v.muted = true;
  setWaiting('Looking for your PC…', 'Make sure Sidecut Desk is open on your PC and showing code ' + c + '.');
  status('', 'Connecting');
  connectPeer();
}
function connectPeer() {
  clearTimeout(retryTimer);
  if (!peer || peer.destroyed) {
    peer = new Peer(SC.peerOptions());
    peer.on('open', dial);
    peer.on('call', onCall);
    peer.on('error', err => {
      if (source !== 'live') return;
      if (err.type === 'peer-unavailable') {
        setWaiting('Can\'t find your PC', 'Check Sidecut Desk is open and the code is ' + code + '. Retrying…');
        status('err', 'Not found'); scheduleRetry();
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        setWaiting('No connection', 'Check your phone has internet, then try again.');
        status('err', 'Offline'); scheduleRetry();
      } else status('err', err.type);
    });
    peer.on('disconnected', () => { if (source === 'live' && peer && !peer.destroyed) setTimeout(() => peer.reconnect(), 1200); });
  } else if (peer.open) dial();
}
function dial() {
  if (source !== 'live') return;
  conn?.close();
  conn = peer.connect(SC.PREFIX + code, { reliable: true, metadata: { name: /iPhone/.test(navigator.userAgent) ? 'iPhone' : 'Phone' } });
  conn.on('open', () => { retries = 0; status('live', 'Connected'); setWaiting('Connected to your PC', 'Now share a window in Sidecut Desk.'); });
  conn.on('data', onData);
  conn.on('close', () => {
    if (source !== 'live') return;
    status('err', 'Disconnected'); setWaiting('Your PC disconnected', 'Reconnecting when Sidecut Desk is back…');
    v.srcObject = null; scheduleRetry();
  });
}
function scheduleRetry() {
  clearTimeout(retryTimer);
  retries++;
  $('#retryBtn').hidden = retries < 3;
  retryTimer = setTimeout(() => { if (source === 'live') connectPeer(); }, Math.min(2000 * retries, 10000));
}
$('#retryBtn').onclick = () => { retries = 0; connectPeer(); };
function onCall(c) {
  call?.close();
  call = c;
  c.answer();
  c.on('stream', stream => {
    v.srcObject = stream; v.muted = !audio.on;
    v.play().catch(() => {});
    liveStart = Date.now();
    $('#waiting').hidden = true;
    status('live', 'Live · ' + code);
    routeCheck(c.peerConnection);
    audio.attachStream(stream);
    applySync();
  });
  c.on('close', () => { if (call === c && source === 'live') { v.srcObject = null; setWaiting('Paused on your PC', 'Share a window in Sidecut Desk to continue.'); } });
}
// Show "via Tailscale" in the status pill when the connection runs over the tailnet
async function routeCheck(pc, tries = 0) {
  if (!pc || source !== 'live') return;
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r; });
    if (pair) {
      const remote = stats.get(pair.remoteCandidateId);
      const addr = remote && (remote.address || remote.ip);
      const via = SC.isTsIp(addr) ? ' · Tailscale' : (remote && remote.candidateType === 'relay' ? ' · relay' : '');
      status('live', 'Live · ' + code + via);
      return;
    }
  } catch (e) { }
  if (tries < 20) setTimeout(() => routeCheck(pc, tries + 1), 500);
}
function onData(d) {
  if (!d || typeof d !== 'object') return;
  if (d.type === 'hello') { $('#liveTransport').hidden = !d.transport; stage.classList.toggle('has-lt', !!d.transport); setLivePlay(false); }
  if (d.type === 'hello') { if ('label' in d) label = d.label || ''; if (!d.live) { v.srcObject = null; setWaiting('Connected to your PC', 'Now share a window in Sidecut Desk.'); status('live', 'Connected'); } }
  if (d.type === 'label') label = d.label || '';
  if (d.type === 'tc') {
    hostTc = d.tc || ''; if (d.seq && !label) label = d.seq; if ('playing' in d) setLivePlay(d.playing);
    if ('frac' in d && !ltScrubbing && Date.now() - ltSeekAt > 800) $('#ltScrub').value = Math.round(d.frac * 10000);
  }
  if (d.type === 'still' && stillWaiter) { stillWaiter(new Blob([d.data], { type: 'image/jpeg' }), d.w, d.h); stillWaiter = null; }
}
function setWaiting(t, s) { $('#waiting').hidden = false; $('#waitTitle').textContent = t; $('#waitText').textContent = s; }
function status(cls, text) { $('#stDot').className = 'dot ' + cls; $('#stText').textContent = text; }

/* ---------- play / stop Premiere from the phone (panel only) ---------- */
const PLAY_SVG = '<svg class="i" viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>';
const PAUSE_SVG = '<svg class="i" viewBox="0 0 24 24"><path d="M7 4h3v16H7zM14 4h3v16h-3z" fill="currentColor"/></svg>';
$('#ltBack').innerHTML = '<svg class="i" viewBox="0 0 24 24"><path d="M6 5v14M19 5l-10 7 10 7z" fill="currentColor" stroke="currentColor"/></svg>';
$('#ltFwd').innerHTML = '<svg class="i" viewBox="0 0 24 24"><path d="M18 5v14M5 5l10 7-10 7z" fill="currentColor" stroke="currentColor"/></svg>';
let livePlaying = false;
function setLivePlay(p) { livePlaying = !!p; $('#ltPlay').innerHTML = livePlaying ? PAUSE_SVG : PLAY_SVG; }
setLivePlay(false);
const sendTransport = action => e => { e.stopPropagation(); if (conn?.open) conn.send({ type: 'transport', action }); };
$('#ltPlay').onclick = sendTransport('toggle');
// timeline scrub bar: drags move Premiere's playhead
let ltScrubbing = false, ltSeekAt = 0, ltSeekTimer = null;
const ltScrub = $('#ltScrub');
const sendSeek = () => { ltSeekAt = Date.now(); if (conn?.open) conn.send({ type: 'seek', frac: ltScrub.value / 10000 }); };
ltScrub.addEventListener('pointerdown', e => { e.stopPropagation(); ltScrubbing = true; });
ltScrub.addEventListener('input', () => { ltScrubbing = true; if (!ltSeekTimer) ltSeekTimer = setTimeout(() => { ltSeekTimer = null; sendSeek(); }, 60); });
ltScrub.addEventListener('change', () => { clearTimeout(ltSeekTimer); ltSeekTimer = null; sendSeek(); ltScrubbing = false; });
$('#ltBack').onclick = sendTransport('back');
$('#ltFwd').onclick = sendTransport('fwd');

/* ---------- file ---------- */
function startFile(f) {
  source = 'file'; fileName = f.name.replace(/\.[^.]+$/, '');
  show('#stage'); enterStage();
  if (fileURL) URL.revokeObjectURL(fileURL);
  fileURL = URL.createObjectURL(f);
  v.srcObject = null; v.src = fileURL; v.loop = true;
  audio.attachFile();
  v.play().catch(() => { v.play().catch(() => {}); });
  $('#waiting').hidden = true; $('#transport').hidden = false; $('#liveTransport').hidden = true; stage.classList.remove('has-lt');
  status('', f.name.length > 22 ? f.name.slice(0, 20) + '…' : f.name);
}
$('#playBtn').onclick = e => { e.stopPropagation(); audio.ctx?.resume?.(); v.paused ? v.play() : v.pause(); };
v.addEventListener('play', setPlayIcon); v.addEventListener('pause', setPlayIcon);
let scrubbing = false;
$('#scrub').addEventListener('input', () => { scrubbing = true; if (v.duration) v.currentTime = $('#scrub').value / 1000 * v.duration; });
$('#scrub').addEventListener('change', () => { scrubbing = false; });
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * 30); return `${m}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`; };
const pad = n => String(n).padStart(2, '0');
function tcNow() {
  if (source === 'file') { const t = v.currentTime || 0; return [Math.floor(t / 3600), Math.floor(t / 60) % 60, Math.floor(t % 60), Math.floor((t % 1) * (fps.value || 30))].map(pad).join(':'); }
  if (hostTc) return hostTc;   // real playhead timecode from the Premiere panel
  const t = Math.floor((Date.now() - liveStart) / 1000);
  return 'LIVE ' + [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(pad).join(':');
}
v.addEventListener('timeupdate', () => {
  if (source !== 'file') return;
  if (!scrubbing && v.duration) $('#scrub').value = v.currentTime / v.duration * 1000;
  $('#tc').textContent = fmt(v.currentTime);
});

/* ---------- sound: Web Audio graph for meters and sync ---------- */
const audio = {
  ctx: null, on: false, streamSrc: null, elSrc: null, gain: null, delay: null, aL: null, aR: null,
  ensure() {
    if (this.ctx) return true;
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return false;
    this.ctx = new AC();
    this.gain = this.ctx.createGain(); this.gain.gain.value = 0;
    this.delay = this.ctx.createDelay(1.5);
    const split = this.ctx.createChannelSplitter(2);
    this.aL = this.ctx.createAnalyser(); this.aR = this.ctx.createAnalyser();
    this.aL.fftSize = this.aR.fftSize = 1024;
    this.gain.connect(this.delay); this.delay.connect(this.ctx.destination);
    this.meterIn = this.ctx.createGain();
    this.delay.connect(this.meterIn); this.meterIn.connect(split); split.connect(this.aL, 0); split.connect(this.aR, 1);
    return true;
  },
  attachStream(stream) {
    if (!stream.getAudioTracks().length || !this.ensure()) return;
    // meters only: the sound itself plays through the video element
    try { this.streamSrc?.disconnect(); this.streamSrc = this.ctx.createMediaStreamSource(stream); this.streamSrc.connect(this.meterIn); } catch (e) { console.warn('audio', e); }
    this.update();
  },
  attachFile() {
    if (!this.ensure()) return;
    try { if (!this.elSrc) { this.elSrc = this.ctx.createMediaElementSource(v); this.elSrc.connect(this.gain); } } catch (e) { console.warn('audio', e); }
    v.muted = false;
    this.update();
  },
  setOn(on) { this.on = on; if (this.ensure()) this.ctx.resume?.(); this.update(); setSoundIcon(); },
  update() {
    if (!this.ctx) return;
    // live: the video element plays the sound (reliable on iPhone); file: the element feeds the graph
    if (source === 'live') { v.muted = !this.on; if (this.on) v.play().catch(() => {}); }
    this.gain.gain.value = this.on ? 1 : 0;
    this.delay.delayTime.value = Math.max(0, st.sync) / 1000;
  },
  level(an) {
    if (!an) return -90;
    const buf = new Float32Array(an.fftSize); an.getFloatTimeDomainData(buf);
    let p = 0; for (const x of buf) p = Math.max(p, Math.abs(x));
    return p > 0 ? 20 * Math.log10(p) : -90;
  }
};
const setSoundIcon = () => { $('#soundBtn').innerHTML = SC.icon(audio.on ? 'sound' : 'mute'); };
setSoundIcon();
$('#soundBtn').onclick = e => { e.stopPropagation(); audio.setOn(!audio.on); toast(audio.on ? 'Sound on' : 'Sound off'); v.play().catch(() => {}); };
function applySync() {
  audio.update();
  // a negative offset holds the picture back through the receiver's jitter buffer, where the phone supports it
  const recv = call?.peerConnection?.getReceivers?.() || [];
  const hold = (r, ms) => { if (!r) return false; if ('jitterBufferTarget' in r) { r.jitterBufferTarget = ms; return true; } if ('playoutDelayHint' in r) { r.playoutDelayHint = ms / 1000; return true; } return false; };
  const okV = hold(recv.find(x => x.track?.kind === 'video'), Math.max(0, -st.sync));
  const okA = hold(recv.find(x => x.track?.kind === 'audio'), Math.max(0, st.sync));
  if (call && st.sync !== 0 && !(st.sync < 0 ? okV : okA)) toast('This phone can\'t shift the stream timing');
  $('#syncVal').textContent = (st.sync > 0 ? '+' : '') + st.sync + ' ms';
}
document.querySelectorAll('[data-sync]').forEach(b => b.onclick = () => {
  st.sync = Math.max(-1000, Math.min(1000, st.sync + Number(b.dataset.sync))); save(); applySync();
});
$('#syncVal').onclick = () => { st.sync = 0; save(); applySync(); };

/* ---------- stage chrome ---------- */
function enterStage() { requestWake(); resetZoom(); layout(); renderTools(); renderReads(); applySync(); }
$('#closeBtn').onclick = e => {
  e.stopPropagation();
  source = null; clearTimeout(retryTimer);
  call?.close(); conn?.close(); peer?.destroy(); peer = conn = call = null;
  v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load();
  releaseWake();
  history.replaceState(null, '', location.pathname + location.search);
  show('#home'); refreshNotesCount();
};
$('#tView').onclick = () => openSheet('#viewSheet');
$('#tSocial').onclick = () => openSheet('#socialSheet');
const SCOPES = { off: 'Scopes off', histo: 'Histogram', wave: 'Luma waveform', vector: 'Vectorscope' };
$('#tScope').onclick = () => { st.scope = { off: 'histo', histo: 'wave', wave: 'vector', vector: 'off' }[st.scope]; save(); renderTools(); toast(SCOPES[st.scope]); };
$('#tGrab').onclick = grabFrame;
$('#tNote').onclick = addNote;

function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 1400); }

/* ---------- zoom, pan and taps ---------- */
const z = { s: 1, x: 0, y: 0 };
const pointers = new Map();
let gesture = null, lastTap = 0, tapTimer = null;
function resetZoom() { z.s = 1; z.x = z.y = 0; applyZoom(); }
function applyZoom() {
  z.s = Math.min(8, Math.max(1, z.s));
  const mx = (fw * z.s - fw) / 2, my = (fh * z.s - fh) / 2;
  z.x = Math.min(mx, Math.max(-mx, z.x)); z.y = Math.min(my, Math.max(-my, z.y));
  v.style.transform = z.s === 1 ? '' : `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
  const tag = $('#zoomTag');
  tag.hidden = z.s === 1;
  tag.textContent = Math.abs(z.s - oneToOne()) < 0.02 ? '1:1 pixels' : z.s.toFixed(1) + '×';
}
function oneToOne() { return v.videoWidth && fw ? Math.min(8, Math.max(1, v.videoWidth / devicePixelRatio / fw)) : 2; }
function framePt(e) { const b = frame.getBoundingClientRect(); return { x: e.clientX - b.left - b.width / 2, y: e.clientY - b.top - b.height / 2 }; }
function zoomAt(p, ns) { ns = Math.min(8, Math.max(1, ns)); const k = ns / z.s; z.x = p.x - (p.x - z.x) * k; z.y = p.y - (p.y - z.y) * k; z.s = ns; applyZoom(); }
stage.addEventListener('pointerdown', e => {
  if (e.target.closest('.hud, button, .ro')) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) gesture = { type: 'tap', x0: e.clientX, y0: e.clientY, t0: Date.now(), zx: z.x, zy: z.y, moved: false };
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: z.s, moved: true };
  }
});
stage.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.type === 'pinch' && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    zoomAt(framePt({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }), gesture.s0 * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d0);
  } else if (gesture.type === 'tap') {
    const dx = e.clientX - gesture.x0, dy = e.clientY - gesture.y0;
    if (Math.hypot(dx, dy) > 8) gesture.moved = true;
    if (gesture.moved && z.s > 1) { z.x = gesture.zx + dx; z.y = gesture.zy + dy; applyZoom(); }
  }
});
const pointerEnd = e => {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size) return;
  const g = gesture; gesture = null;
  if (!g || g.type !== 'tap' || g.moved || Date.now() - g.t0 > 350) return;
  const now = Date.now();
  if (now - lastTap < 300) {         // double tap: 1:1 pixels <-> fit
    clearTimeout(tapTimer); lastTap = 0;
    if (z.s > 1.01) resetZoom(); else zoomAt(framePt(e), oneToOne() > 1.05 ? oneToOne() : 2);
  } else {
    lastTap = now;
    tapTimer = setTimeout(() => stage.classList.toggle('clean'), 300);
  }
};
stage.addEventListener('pointerup', pointerEnd);
stage.addEventListener('pointercancel', pointerEnd);
document.addEventListener('gesturestart', e => e.preventDefault());

/* ---------- readouts (draggable) ---------- */
const fps = { value: 0, n: 0, t: performance.now() };
function countFrames() {
  fps.n++;
  const now = performance.now();
  if (now - fps.t >= 1000) { fps.value = Math.round(fps.n * 1000 / (now - fps.t)); fps.n = 0; fps.t = now; }
  v.requestVideoFrameCallback(countFrames);
}
if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(countFrames);
function roText(k) {
  if (k === 'tc') return tcNow();
  if (k === 'fps') return (v.requestVideoFrameCallback ? fps.value : '–') + ' fps';
  if (k === 'size') return v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : '–';
  if (k === 'label') return source === 'file' ? fileName : (label || 'Name it in Sidecut Desk');
}
function renderReads() {
  const box = $('#reads'); box.innerHTML = '';
  for (const [k] of RO) {
    if (!st.ro[k]) continue;
    const el = document.createElement('div');
    el.className = 'ro'; el.dataset.k = k; el.textContent = roText(k);
    const [px, py] = st.roPos[k] || RO_DEF[k];
    el.style.left = px * 100 + '%'; el.style.top = py * 100 + '%';
    el.addEventListener('pointerdown', ev => {
      ev.stopPropagation(); el.setPointerCapture(ev.pointerId); el.classList.add('dragging');
      const move = m => {
        const x = Math.min(0.97, Math.max(0.03, m.clientX / stage.clientWidth)), y = Math.min(0.97, Math.max(0.03, m.clientY / stage.clientHeight));
        el.style.left = x * 100 + '%'; el.style.top = y * 100 + '%'; st.roPos[k] = [x, y];
      };
      const up = () => { el.classList.remove('dragging'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); save(); };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    });
    box.appendChild(el);
  }
}
setInterval(() => { if (!$('#stage').hidden) document.querySelectorAll('.ro').forEach(el => { el.textContent = roText(el.dataset.k); }); }, 100);
$('#resetRo').onclick = () => { st.roPos = {}; save(); renderReads(); toast('Positions reset'); };

/* ---------- sheets ---------- */
function openSheet(id) { $('#scrim').hidden = false; $(id).hidden = false; renderSheets(); }
function closeSheets() { $('#scrim').hidden = true; document.querySelectorAll('.sheet').forEach(s => s.hidden = true); }
$('#scrim').onclick = closeSheets;
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeSheets);
function chips(el, items, isOn, onTap) {
  el.innerHTML = '';
  for (const [val, text] of items) {
    const b = document.createElement('button');
    b.className = 'chip' + (isOn(val) ? ' on' : ''); b.textContent = text;
    b.onclick = () => { onTap(val); save(); renderSheets(); renderTools(); layout(); renderReads(); };
    el.appendChild(b);
  }
}
function renderSheets() {
  chips($('#guideChips'), [['grid', 'Thirds'], ['center', 'Centre'], ['safe', 'Safe zones']], k => st[k], k => { st[k] = !st[k]; });
  chips($('#lbChips'), [['none', 'None'], ['2.39', '2.39:1'], ['2', '2:1'], ['1.85', '1.85:1'], ['1.7778', '16:9'], ['1', '1:1'], ['0.8', '4:5'], ['0.5625', '9:16']], x => st.lb === x, x => { st.lb = x; });
  chips($('#fitChips'), [['fit', 'Fit to screen'], ['fill', 'Fill screen']], x => st.fit === x, x => { st.fit = x; });
  chips($('#scopeChips'), Object.entries({ off: 'Off', histo: 'Histogram', wave: 'Waveform', vector: 'Vectorscope' }), x => st.scope === x, x => { st.scope = x; });
  chips($('#roChips'), RO, k => st.ro[k], k => { st.ro[k] = !st.ro[k]; });
  chips($('#soundChips'), [['sound', 'Sound'], ['meters', 'Audio meters']], k => k === 'sound' ? audio.on : st.meters,
    k => { if (k === 'sound') audio.setOn(!audio.on); else { st.meters = !st.meters; if (audio.ensure()) audio.ctx.resume?.(); } });
  chips($('#modeChips'), MODES, x => st.mode === x, x => { st.mode = x; });
  chips($('#grabChips'), [['clean', 'Clean frame'], ['guides', 'With guides']], x => (x === 'guides') === st.grabGuides, x => { st.grabGuides = x === 'guides'; if (lastGrab) showGrab(); });
  document.querySelectorAll('[data-acct]').forEach(el => { if (document.activeElement !== el) el.value = st.acct[el.dataset.acct] || ''; });
  $('#avPick').style.backgroundImage = st.acct.avatar ? `url(${st.acct.avatar})` : '';
  $('#syncVal').textContent = (st.sync > 0 ? '+' : '') + st.sync + ' ms';
}
document.querySelectorAll('[data-acct]').forEach(el => el.addEventListener('input', () => { st.acct[el.dataset.acct] = el.value; save(); renderSocial(); }));
$('#avIn').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const img = new Image(); img.src = URL.createObjectURL(f); await img.decode();
  const c = document.createElement('canvas'); c.width = c.height = 160;
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 160, 160);
  st.acct.avatar = c.toDataURL('image/jpeg', 0.8); save(); renderSheets(); renderSocial();
  e.target.value = '';
};
$('#avClear').onclick = () => { st.acct.avatar = ''; save(); renderSheets(); renderSocial(); };
function renderTools() {
  $('#tView').classList.toggle('on', st.grid || st.center || st.safe || st.lb !== 'none');
  $('#tSocial').classList.toggle('on', st.mode !== 'none');
  $('#tScope').classList.toggle('on', st.scope !== 'off');
  const sc = $('#scope');
  sc.hidden = st.scope === 'off';
  sc.classList.toggle('square', st.scope === 'vector');
  const sz = st.scope === 'vector' ? [200, 200] : [256, 144];
  if (sc.width !== sz[0] || sc.height !== sz[1]) { sc.width = sz[0]; sc.height = sz[1]; }
  $('#meters').hidden = !st.meters;
}

/* ---------- layout ---------- */
function layout() {
  const W = stage.clientWidth || innerWidth, H = stage.clientHeight || innerHeight;
  const va = (v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
  let fa, fx, fy;
  const vertical = ['reels', 'tiktok', 'shorts', 'story'].includes(st.mode);
  if (vertical) fa = 9 / 16; else if (st.mode === 'feed') fa = 4 / 5; else fa = va;
  if (st.mode === 'feed') {
    fw = Math.min(W, (H - 170) * fa); fh = fw / fa; fx = (W - fw) / 2; fy = Math.max(54, (H - fh - 54 - 104) / 2 + 54);
  } else if (st.fit === 'fill' && !vertical) {
    fw = Math.max(W, H * fa); fh = fw / fa; fx = (W - fw) / 2; fy = (H - fh) / 2;
  } else {
    fw = Math.min(W, H * fa); fh = fw / fa; fx = (W - fw) / 2; fy = (H - fh) / 2;
  }
  Object.assign(frame.style, { left: fx + 'px', top: fy + 'px', width: fw + 'px', height: fh + 'px' });
  // apps fill the frame with video close to its shape, and letterbox the rest
  v.style.objectFit = st.mode === 'none' ? 'fill' : (Math.abs(va - fa) / fa < 0.15 ? 'cover' : 'contain');
  drawOverlay(fw, fh);
  renderSocial();
  applyZoom();
}
addEventListener('resize', layout);
addEventListener('orientationchange', () => setTimeout(layout, 300));
v.addEventListener('loadedmetadata', layout);
v.addEventListener('resize', layout);

function overlaySVG(w, h) {
  let s = '';
  const line = 'stroke="rgba(255,255,255,.55)" stroke-width="1" fill="none"';
  if (st.lb !== 'none') {
    const r = Number(st.lb), fa = w / h;
    if (fa > r + 0.001) { const bw = (w - h * r) / 2; s += `<rect x="0" y="0" width="${bw}" height="${h}" fill="#000" fill-opacity=".9"/><rect x="${w - bw}" y="0" width="${bw}" height="${h}" fill="#000" fill-opacity=".9"/>`; }
    else if (fa < r - 0.001) { const bh = (h - w / r) / 2; s += `<rect x="0" y="0" width="${w}" height="${bh}" fill="#000" fill-opacity=".9"/><rect x="0" y="${h - bh}" width="${w}" height="${bh}" fill="#000" fill-opacity=".9"/>`; }
  }
  if (st.grid) for (const k of [1, 2]) s += `<line x1="${w * k / 3}" y1="0" x2="${w * k / 3}" y2="${h}" ${line}/><line x1="0" y1="${h * k / 3}" x2="${w}" y2="${h * k / 3}" ${line}/>`;
  if (st.center) { const c = Math.min(w, h) * 0.04; s += `<path d="M${w / 2 - c} ${h / 2}H${w / 2 + c}M${w / 2} ${h / 2 - c}V${h / 2 + c}" stroke="#c8f53c" stroke-width="1.5" fill="none"/>`; }
  if (st.safe) {
    const zn = ZONES[st.mode];
    if (zn) {
      const x = zn.l * w, y = zn.t * h, x2 = w - zn.r * w, y2 = h - zn.b * h;
      s += `<path fill="#ff5a4f" fill-opacity=".28" fill-rule="evenodd" d="M0 0H${w}V${h}H0Z M${x} ${y}V${y2}H${x2}V${y}Z"/>`;
      s += `<rect x="${x}" y="${y}" width="${x2 - x}" height="${y2 - y}" fill="none" stroke="#c8f53c" stroke-width="1.5" stroke-dasharray="6 4"/>`;
    } else if (st.mode === 'feed') {
      const gh = h, gw = h * 3 / 4, gx = (w - gw) / 2; // profile grid shows a 3:4 centre crop
      s += `<path fill="#ff5a4f" fill-opacity=".28" d="M0 0H${gx}V${h}H0Z M${gx + gw} 0H${w}V${h}H${gx + gw}Z"/>`;
      s += `<rect x="${gx}" y="0.75" width="${gw}" height="${gh - 1.5}" fill="none" stroke="#c8f53c" stroke-width="1.5" stroke-dasharray="6 4"/>`;
      s += `<text x="${gx + 6}" y="16" fill="#c8f53c" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">PROFILE GRID 3:4</text>`;
    } else {
      s += `<rect x="${w * .05}" y="${h * .05}" width="${w * .9}" height="${h * .9}" ${line} stroke-dasharray="5 4"/>`;
      s += `<rect x="${w * .1}" y="${h * .1}" width="${w * .8}" height="${h * .8}" stroke="#c8f53c" stroke-opacity=".8" stroke-width="1" fill="none"/>`;
    }
  }
  return s;
}
function drawOverlay(w, h) { ov.setAttribute('viewBox', `0 0 ${w} ${h}`); ov.innerHTML = overlaySVG(w, h); }

/* ---------- social preview chrome (generic, no platform branding) ---------- */
function renderSocial() {
  const m = st.mode, I = SC.icon, A = st.acct, E = SC.esc;
  const Hn = E((A.handle || '@yourhandle').replace(/^@/, '')), H = '@' + Hn, C = E(A.caption || ''), Nm = E(A.name || Hn), Mu = E(A.music || 'Original audio');
  const L = E(A.likes || ''), Cm = E(A.comments || ''), Sh = E(A.shares || '');
  const avBg = A.avatar ? `background:url(${A.avatar}) center/cover;` : '';
  const av = (style = '') => `<span class="s-av" style="${avBg}${style}"></span>`;
  const it = (icon, n) => `<div class="s-item"><div class="s-ic">${I(icon)}</div>${n ? `<div class="s-n">${n}</div>` : ''}</div>`;
  let h = '';
  if (m === 'reels') {
    h = `<div class="s-top"><span>Reels</span><span class="s-ic">${I('camera')}</span></div>
      <div class="s-col" style="bottom:16cqh">${it('heart', L)}${it('comment', Cm)}${it('send', Sh)}${it('more')}<div class="s-disc" style="${avBg}"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:18cqw;bottom:6cqh;display:flex;flex-direction:column;gap:1.6cqw">
        <div class="s-small">${av()}<span class="s-handle">${Hn}</span><span class="s-btn">Follow</span></div>
        <div class="s-cap">${C}</div>
        <div class="s-small">${I('music')}<span>${Hn} · ${Mu}</span></div></div>`;
  } else if (m === 'tiktok') {
    h = `<div class="s-tabs"><span>Following</span><span class="on">For You</span></div>
      <div class="s-abs" style="right:4cqw;top:4cqh;width:6.6cqw;height:6.6cqw">${I('search')}</div>
      <div class="s-col" style="bottom:12cqh"><div class="s-item">${av('width:10cqw;height:10cqw')}</div>${it('heart', L)}${it('comment', Cm)}${it('bookmark', '')}${it('share', Sh)}<div class="s-disc" style="border-radius:50%;${avBg}"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:20cqw;bottom:10cqh;display:flex;flex-direction:column;gap:1.4cqw">
        <div class="s-handle">${Nm}</div><div class="s-cap">${C}</div><div class="s-small">${I('music')}<span>${Mu} - ${Hn}</span></div></div>
      <div class="s-nav">${I('home')}${I('search')}<span class="s-plus">${I('plus')}</span>${I('comment')}${av('width:6.6cqw;height:6.6cqw;border-width:.3cqw')}</div>`;
  } else if (m === 'shorts') {
    h = `<div class="s-abs" style="right:4cqw;top:4cqh;display:flex;gap:5cqw"><span class="s-ic">${I('search')}</span><span class="s-ic">${I('more')}</span></div>
      <div class="s-col" style="bottom:12cqh">${it('up', L)}${it('down', 'Dislike')}${it('comment', Cm)}${it('share', Sh || 'Share')}${it('remix', 'Remix')}<div class="s-disc" style="${avBg}"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:20cqw;bottom:9cqh;display:flex;flex-direction:column;gap:1.8cqw">
        <div class="s-cap">${C}</div>
        <div class="s-small">${av('width:7cqw;height:7cqw')}<span class="s-handle">${H}</span><span class="s-btn fill">Subscribe</span></div>
        <div class="s-small">${I('music')}<span>${Mu}</span></div></div>
      <div class="s-bar" style="bottom:6cqh"></div>`;
  } else if (m === 'story') {
    h = `<div class="s-prog"><i></i><i></i><i></i></div>
      <div class="s-abs" style="top:4.4cqh;left:3.6cqw;right:3.6cqw;display:flex;align-items:center;gap:2.4cqw">
        ${av()}<span class="s-handle">${Hn}</span><span class="s-small" style="opacity:.7">2h</span>
        <span style="flex:1"></span><span class="s-ic" style="width:6.6cqw;height:6.6cqw">${I('more')}</span><span class="s-ic" style="width:6.6cqw;height:6.6cqw">${I('close')}</span></div>
      <div class="s-abs" style="left:3.6cqw;right:3.6cqw;bottom:3.6cqh;display:flex;align-items:center;gap:4cqw">
        <span class="s-msg">Send message</span><span class="s-ic">${I('heart')}</span><span class="s-ic">${I('send')}</span></div>`;
  } else if (m === 'feed') {
    h = `<div class="feed-head">${av()}<span>${Hn}</span><span style="flex:1"></span>${I('more')}</div>
      <div class="feed-foot"><div class="ic">${I('heart')}${I('comment')}${I('send')}<span style="flex:1"></span>${I('bookmark')}</div>
      <div style="font-size:13px"><b>${L} likes</b></div><div style="font-size:13px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><b>${Hn}</b> ${C}</div></div>`;
  }
  soc.innerHTML = h;
}

/* ---------- scopes and meters ---------- */
const scope = $('#scope'), sctx = scope.getContext('2d');
const sample = document.createElement('canvas'); sample.width = 128; sample.height = 72;
const smp = sample.getContext('2d', { willReadFrequently: true });
function scopeTick() {
  if (!$('#stage').hidden) {
    if (st.scope !== 'off' && v.readyState >= 2 && v.videoWidth) {
      try {
        smp.drawImage(v, 0, 0, 128, 72);
        const px = smp.getImageData(0, 0, 128, 72).data;
        sctx.clearRect(0, 0, scope.width, scope.height);
        ({ histo: drawHisto, wave: drawWave, vector: drawVector })[st.scope](px, scope.width, scope.height);
      } catch (e) { /* frame not ready */ }
    }
    if (st.meters) drawMeters();
  }
  setTimeout(() => requestAnimationFrame(scopeTick), st.meters ? 60 : 110);
}
function drawHisto(px, W, H) {
  const bins = [new Uint32Array(64), new Uint32Array(64), new Uint32Array(64), new Uint32Array(64)];
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    bins[0][r >> 2]++; bins[1][g >> 2]++; bins[2][b >> 2]++; bins[3][(0.2126 * r + 0.7152 * g + 0.0722 * b) >> 2]++;
  }
  const max = Math.max(...bins.map(a => Math.max(...a)));
  const cols = ['rgba(255,80,80,.55)', 'rgba(80,230,110,.55)', 'rgba(90,140,255,.6)', 'rgba(255,255,255,.85)'];
  sctx.globalCompositeOperation = 'lighter';
  bins.forEach((arr, k) => {
    sctx.beginPath(); sctx.moveTo(0, H);
    for (let i = 0; i < 64; i++) sctx.lineTo(i / 63 * W, H - Math.sqrt(arr[i] / max) * (H - 6));
    sctx.lineTo(W, H); sctx.closePath();
    if (k === 3) { sctx.strokeStyle = cols[k]; sctx.lineWidth = 1.2; sctx.stroke(); } else { sctx.fillStyle = cols[k]; sctx.fill(); }
  });
  sctx.globalCompositeOperation = 'source-over';
}
function drawWave(px, W, H) {
  const acc = new Uint16Array(W * H), img = sctx.createImageData(W, H), d = img.data;
  for (let y = 0; y < 72; y++) for (let x = 0; x < 128; x++) {
    const i = (y * 128 + x) * 4, l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    const yy = Math.round((1 - l / 255) * (H - 9)) + 4, xx = Math.floor(x * W / 128);
    acc[yy * W + xx]++; acc[yy * W + xx + 1]++;
  }
  for (let i = 0; i < acc.length; i++) { d[i * 4] = 200; d[i * 4 + 1] = 245; d[i * 4 + 2] = 60; d[i * 4 + 3] = Math.min(255, acc[i] * 60); }
  sctx.putImageData(img, 0, 0);
  sctx.strokeStyle = 'rgba(255,255,255,.18)'; sctx.lineWidth = 1;
  for (const p of [0, .25, .5, .75, 1]) { const y = Math.round((1 - p) * (H - 9)) + 4.5; sctx.beginPath(); sctx.moveTo(0, y); sctx.lineTo(W, y); sctx.stroke(); }
}
// BT.709 chroma: Cb to the right, Cr up.
const cbcr = (r, g, b) => [-0.1146 * r - 0.3854 * g + 0.5 * b, 0.5 * r - 0.4542 * g - 0.0458 * b];
function drawVector(px, W, H) {
  const cx = W / 2, cy = H / 2, R = W / 2 - 8, k = R / 128;
  const img = sctx.createImageData(W, H), d = img.data, acc = new Uint16Array(W * H);
  for (let i = 0; i < px.length; i += 4) {
    const [cb, cr] = cbcr(px[i], px[i + 1], px[i + 2]);
    const x = Math.round(cx + cb * k), y = Math.round(cy - cr * k);
    if (x >= 0 && x < W && y >= 0 && y < H) acc[y * W + x]++;
  }
  for (let i = 0; i < acc.length; i++) { d[i * 4] = 200; d[i * 4 + 1] = 245; d[i * 4 + 2] = 60; d[i * 4 + 3] = Math.min(255, acc[i] * 50); }
  sctx.putImageData(img, 0, 0);
  sctx.strokeStyle = 'rgba(255,255,255,.2)'; sctx.lineWidth = 1;
  sctx.beginPath(); sctx.arc(cx, cy, R, 0, Math.PI * 2); sctx.stroke();
  sctx.beginPath(); sctx.moveTo(cx - R, cy); sctx.lineTo(cx + R, cy); sctx.moveTo(cx, cy - R); sctx.lineTo(cx, cy + R); sctx.stroke();
  // 75% colour targets
  sctx.font = '700 9px -apple-system, sans-serif'; sctx.textAlign = 'center'; sctx.textBaseline = 'middle';
  for (const [n, c] of [['R', [191, 0, 0]], ['Mg', [191, 0, 191]], ['B', [0, 0, 191]], ['Cy', [0, 191, 191]], ['G', [0, 191, 0]], ['Yl', [191, 191, 0]]]) {
    const [cb, cr] = cbcr(...c), x = cx + cb * k, y = cy - cr * k;
    sctx.strokeStyle = 'rgba(255,255,255,.45)'; sctx.strokeRect(x - 5, y - 5, 10, 10);
    sctx.fillStyle = 'rgba(255,255,255,.6)'; sctx.fillText(n, x + (x > cx ? 13 : -13), y);
  }
  // skin tone line, about 123 degrees
  const a = 123 * Math.PI / 180;
  sctx.strokeStyle = 'rgba(255,190,140,.85)'; sctx.setLineDash([4, 3]);
  sctx.beginPath(); sctx.moveTo(cx, cy); sctx.lineTo(cx + Math.cos(a) * R, cy - Math.sin(a) * R); sctx.stroke(); sctx.setLineDash([]);
}
const meters = $('#meters'), mctx = meters.getContext('2d');
const peakHold = [-90, -90];
function drawMeters() {
  const W = meters.width, H = meters.height;
  mctx.clearRect(0, 0, W, H);
  const lv = [audio.level(audio.aL), audio.level(audio.aR)];
  const y = db => (1 - (Math.max(-60, Math.min(0, db)) + 60) / 60) * (H - 8) + 4;
  const g = mctx.createLinearGradient(0, H, 0, 0);
  g.addColorStop(0, '#5fd35f'); g.addColorStop(0.7, '#c8f53c'); g.addColorStop(0.88, '#ffd54a'); g.addColorStop(1, '#ff5a4f');
  lv.forEach((db, i) => {
    peakHold[i] = Math.max(db, peakHold[i] - 0.6);
    const x = 8 + i * 24, top = y(db);
    mctx.fillStyle = 'rgba(255,255,255,.08)'; mctx.fillRect(x, 4, 18, H - 8);
    mctx.fillStyle = g; mctx.fillRect(x, top, 18, H - 4 - top);
    mctx.fillStyle = '#fff'; mctx.fillRect(x, y(peakHold[i]), 18, 2);
  });
  mctx.fillStyle = 'rgba(255,255,255,.35)';
  for (const db of [-6, -12, -24, -48]) mctx.fillRect(2, Math.round(y(db)), 4, 1);
  if (!audio.on) {
    mctx.fillStyle = 'rgba(255,255,255,.6)'; mctx.font = '700 10px -apple-system,sans-serif'; mctx.textAlign = 'center';
    mctx.save(); mctx.translate(W / 2, H / 2); mctx.rotate(-Math.PI / 2); mctx.fillText('SOUND OFF', 0, 4); mctx.restore();
  }
}
requestAnimationFrame(scopeTick);

/* ---------- frame grab ---------- */
function localStill(maxW) {
  const w = v.videoWidth, h = v.videoHeight; if (!w) return null;
  const s = maxW ? Math.min(1, maxW / w) : 1;
  const c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c;
}
let lastGrab = null, grabBlob = null;
async function grabFrame() {
  if (!v.videoWidth) { toast('Nothing playing yet'); return; }
  const tc = tcNow();
  let blob, w, h, from = 'phone';
  if (source === 'live' && conn?.open) {
    toast('Grabbing full-quality frame…');
    const got = await new Promise(res => { stillWaiter = (b, W, H) => res({ b, W, H }); conn.send({ type: 'grab' }); setTimeout(() => res(null), 4000); });
    stillWaiter = null;
    if (got) { blob = got.b; w = got.W; h = got.H; from = 'pc'; }
  }
  if (!blob) {
    const c = localStill(); if (!c) return;
    blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95)); w = c.width; h = c.height;
  }
  lastGrab = { blob, w, h, from, tc };
  await showGrab();
  openSheet('#grabSheet');
}
async function showGrab() {
  const g = lastGrab; if (!g) return;
  try { grabBlob = st.grabGuides ? await withGuides(g) : g.blob; } catch (e) { console.warn(e); grabBlob = g.blob; }
  const img = $('#grabImg'); if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(grabBlob);
  $('#grabInfo').textContent = `${g.w} × ${g.h} · ${g.from === 'pc' ? 'straight from your PC' : 'from the phone stream'} · ${g.tc}`;
}
async function withGuides(g) {
  // draw the frame the way it sits in the current view, then the guide layer on top
  const src = await createImageBitmap(g.blob);
  const scale = Math.max(1, Math.min(4, st.mode === 'none' ? g.w / fw : g.h / fh));
  const W = Math.round(fw * scale), H = Math.round(fh * scale);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, W, H);
  const fit = v.style.objectFit;
  if (fit === 'fill' || !fit) x.drawImage(src, 0, 0, W, H);
  else {
    const k = (fit === 'cover' ? Math.max : Math.min)(W / g.w, H / g.h);
    x.drawImage(src, (W - g.w * k) / 2, (H - g.h * k) / 2, g.w * k, g.h * k);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${fw} ${fh}">${overlaySVG(fw, fh)}</svg>`;
  const im = new Image(); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await im.decode(); x.drawImage(im, 0, 0, W, H);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
}
$('#grabSave').onclick = async () => {
  if (!grabBlob) return;
  const name = 'sidecut-' + (lastGrab?.tc || '').replace(/^LIVE /, 'live-').replace(/[:;]/g, '-') + (st.grabGuides ? '-guides' : '') + '.jpg';
  const file = new File([grabBlob], name, { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (e) { /* cancelled */ }
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(grabBlob); a.download = name; a.click();
  }
};

/* ---------- notes ---------- */
const loadNotes = () => JSON.parse(localStorage.getItem('sc.notes') || '[]');
const saveNotes = n => { try { localStorage.setItem('sc.notes', JSON.stringify(n)); return true; } catch { toast('Phone storage is full. Delete some notes.'); return false; } };
let pendingNote = null;
function addNote() {
  const c = localStill(480);
  pendingNote = { ts: Date.now(), img: c ? c.toDataURL('image/jpeg', 0.7) : '', at: tcNow(), src: source === 'live' ? (label || 'Live ' + code) : fileName };
  $('#noteImg').src = pendingNote.img || '';
  $('#noteImg').hidden = !pendingNote.img;
  $('#noteText').value = '';
  $('#noteText').placeholder = `${pendingNote.at}: what needs changing here?`;
  openSheet('#noteSheet');
  setTimeout(() => $('#noteText').focus(), 250);
}
$('#noteSave').onclick = () => {
  if (!pendingNote) return;
  pendingNote.text = $('#noteText').value.trim();
  const n = loadNotes(); n.unshift(pendingNote);
  if (saveNotes(n)) {
    if (source === 'live' && conn?.open) conn.send({ type: 'note', ...pendingNote });
    toast('Note saved');
  }
  pendingNote = null; closeSheets();
};
function refreshNotesCount() { const n = loadNotes().length; $('#notesCount').textContent = n ? `${n} note${n > 1 ? 's' : ''} saved on this phone.` : 'No notes yet. Tap Note while watching to add one.'; }
function renderNotes() {
  const n = loadNotes();
  $('#notesList').innerHTML = n.length ? n.map((x, i) => `<div class="note">${x.img ? `<img src="${x.img}" alt="">` : '<div></div>'}<div><div class="t">${SC.esc(SC.timeLabel(x.ts))} · ${SC.esc(x.src || '')}${x.at ? ' · ' + SC.esc(x.at) : ''}</div><div>${SC.esc(x.text || '(no text)')}</div></div><button data-del="${i}" aria-label="Delete">${SC.icon('close')}</button></div>`).join('')
    : '<p class="muted">No notes yet. While watching, tap <b style="color:var(--text)">Note</b> to save the frame with a comment.</p>';
  $('#notesList').querySelectorAll('[data-del]').forEach(b => b.onclick = () => { const a = loadNotes(); a.splice(Number(b.dataset.del), 1); saveNotes(a); renderNotes(); });
}
$('#openNotes').onclick = () => { renderNotes(); $('#notesScreen').hidden = false; };
$('#notesBack').onclick = () => { $('#notesScreen').hidden = true; refreshNotesCount(); };
$('#clearNotes').onclick = () => { if (confirm('Delete all notes on this phone?')) { saveNotes([]); renderNotes(); } };
$('#shareNotes').onclick = async () => {
  const n = loadNotes().slice().reverse();
  const text = 'Sidecut review notes\n\n' + n.map(x => `- ${SC.timeLabel(x.ts)} (${x.src || ''}${x.at ? ' @ ' + x.at : ''}): ${x.text || ''}`).join('\n');
  if (navigator.share) { try { await navigator.share({ text }); } catch { } } else { await navigator.clipboard?.writeText(text); toast('Copied'); }
};
refreshNotesCount();

/* ---------- keep screen awake ---------- */
async function requestWake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { } }
function releaseWake() { wakeLock?.release?.(); wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && source) requestWake(); });

/* ---------- offline shell ---------- */
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
