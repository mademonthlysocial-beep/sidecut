/* Sidecut viewer (iPhone) */
const $ = s => document.querySelector(s);
const v = $('#v'), frame = $('#frame'), ov = $('#ov'), soc = $('#soc'), stage = $('#stage');

/* ---------- settings ---------- */
const DEF = { mode: 'none', grid: false, center: false, safe: false, lb: 'none', fit: 'fit', scope: 'off', handle: '@yourhandle', caption: 'New drop this week. Which colour are you picking? Tell us below.' };
const st = Object.assign({}, DEF, JSON.parse(localStorage.getItem('sc.view') || '{}'));
const save = () => localStorage.setItem('sc.view', JSON.stringify(st));

const MODES = [
  ['none', 'Off'], ['reels', 'Reels'], ['tiktok', 'TikTok'], ['shorts', 'Shorts'], ['story', 'Story'], ['feed', '4:5 Feed']
];
// Areas covered by app UI, as fractions of a 1080 x 1920 frame (approximate).
const ZONES = {
  reels: { t: 220 / 1920, b: 440 / 1920, l: 60 / 1080, r: 150 / 1080 },
  tiktok: { t: 160 / 1920, b: 500 / 1920, l: 60 / 1080, r: 150 / 1080 },
  shorts: { t: 180 / 1920, b: 420 / 1920, l: 60 / 1080, r: 190 / 1080 },
  story: { t: 250 / 1920, b: 260 / 1920, l: 60 / 1080, r: 60 / 1080 }
};

/* ---------- state ---------- */
let source = null;        // 'live' | 'file'
let peer = null, conn = null, call = null, code = '';
let retryTimer = null, retries = 0, stillWaiter = null, wakeLock = null, fileURL = null;

/* ---------- icons into buttons ---------- */
const tb = (id, icon, label) => { $(id).innerHTML = SC.icon(icon) + `<span>${label}</span>`; };
tb('#tView', 'grid', 'Guides'); tb('#tSocial', 'phone', 'Preview'); tb('#tScope', 'scope', 'Scopes'); tb('#tGrab', 'shot', 'Grab'); tb('#tNote', 'note', 'Note');
$('#closeBtn').innerHTML = SC.icon('close');
$('#notesBack').innerHTML = SC.icon('close');
const setPlayIcon = () => { $('#playBtn').innerHTML = v.paused ? '<svg class="i" viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>' : '<svg class="i" viewBox="0 0 24 24"><path d="M7 4h3v16H7zM14 4h3v16h-3z" fill="currentColor"/></svg>'; };
const setSoundIcon = () => { $('#soundBtn').innerHTML = SC.icon(v.muted ? 'mute' : 'sound'); };
setSoundIcon();

/* ---------- home ---------- */
$('#deskUrl').textContent = new URL('desk.html', location.href).href;
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
if (isIOS && !standalone) $('#installTip').hidden = false;
const codeIn = $('#codeIn');
codeIn.value = SC.cleanCode(location.hash.slice(1)) || localStorage.getItem('sc.lastCode') || '';
codeIn.addEventListener('input', () => { codeIn.value = SC.cleanCode(codeIn.value); $('#homeErr').textContent = ''; });
codeIn.addEventListener('keydown', e => { if (e.key === 'Enter') $('#connectBtn').click(); });
$('#connectBtn').onclick = () => {
  const c = SC.cleanCode(codeIn.value);
  if (c.length !== 4) { $('#homeErr').textContent = 'Enter the 4-character code from Sidecut Desk.'; return; }
  codeIn.blur();
  startLive(c);
};
$('#fileIn').onchange = e => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; };
if (location.hash.length > 1 && SC.cleanCode(location.hash.slice(1)).length === 4) {
  setTimeout(() => $('#connectBtn').click(), 50);
}

function show(id) { for (const s of ['#home', '#stage']) $(s).hidden = s !== id; }

/* ---------- live ---------- */
function startLive(c) {
  code = c; source = 'live';
  localStorage.setItem('sc.lastCode', c);
  history.replaceState(null, '', location.pathname + location.search + '#' + c);
  show('#stage'); enterStage();
  $('#transport').hidden = true;
  v.removeAttribute('src'); v.srcObject = null;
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
        status('err', 'Not found');
        scheduleRetry();
      } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error' || err.type === 'socket-closed') {
        setWaiting('No connection', 'Check your phone has internet, then try again.');
        status('err', 'Offline'); scheduleRetry();
      } else { status('err', err.type); }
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
    v.srcObject = stream;
    v.play().catch(() => {});
    $('#waiting').hidden = true;
    status('live', 'Live · ' + code);
  });
  c.on('close', () => { if (call === c && source === 'live') { v.srcObject = null; setWaiting('Paused on your PC', 'Share a window in Sidecut Desk to continue.'); } });
}
function onData(d) {
  if (!d || typeof d !== 'object') return;
  if (d.type === 'hello' && !d.live) { v.srcObject = null; setWaiting('Connected to your PC', 'Now share a window in Sidecut Desk.'); status('live', 'Connected'); }
  if (d.type === 'still' && stillWaiter) { stillWaiter(new Blob([d.data], { type: 'image/jpeg' }), d.w, d.h); stillWaiter = null; }
}
function setWaiting(t, s) { $('#waiting').hidden = false; $('#waitTitle').textContent = t; $('#waitText').textContent = s; }
function status(cls, text) { $('#stDot').className = 'dot ' + cls; $('#stText').textContent = text; }

/* ---------- file ---------- */
function startFile(f) {
  source = 'file';
  show('#stage'); enterStage();
  if (fileURL) URL.revokeObjectURL(fileURL);
  fileURL = URL.createObjectURL(f);
  v.srcObject = null; v.src = fileURL; v.loop = true; v.muted = false; setSoundIcon();
  v.play().catch(() => { v.muted = true; setSoundIcon(); v.play().catch(() => {}); });
  $('#waiting').hidden = true; $('#transport').hidden = false;
  status('', f.name.length > 22 ? f.name.slice(0, 20) + '…' : f.name);
}
$('#playBtn').onclick = e => { e.stopPropagation(); v.paused ? v.play() : v.pause(); };
v.addEventListener('play', setPlayIcon); v.addEventListener('pause', setPlayIcon);
let scrubbing = false;
$('#scrub').addEventListener('input', () => { scrubbing = true; if (v.duration) v.currentTime = $('#scrub').value / 1000 * v.duration; });
$('#scrub').addEventListener('change', () => { scrubbing = false; });
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * 30); return `${m}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`; };
v.addEventListener('timeupdate', () => {
  if (source !== 'file') return;
  if (!scrubbing && v.duration) $('#scrub').value = v.currentTime / v.duration * 1000;
  $('#tc').textContent = fmt(v.currentTime);
});

/* ---------- stage chrome ---------- */
function enterStage() { requestWake(); layout(); renderTools(); }
$('#closeBtn').onclick = e => {
  e.stopPropagation();
  source = null; clearTimeout(retryTimer);
  call?.close(); conn?.close(); peer?.destroy(); peer = conn = call = null;
  v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load();
  releaseWake();
  history.replaceState(null, '', location.pathname + location.search);
  show('#home'); refreshNotesCount();
};
$('#soundBtn').onclick = e => { e.stopPropagation(); v.muted = !v.muted; v.play().catch(() => {}); setSoundIcon(); };
stage.addEventListener('click', e => {
  if (e.target.closest('.hud') || e.target.closest('button')) return;
  stage.classList.toggle('clean');
});
$('#tView').onclick = () => openSheet('#viewSheet');
$('#tSocial').onclick = () => openSheet('#socialSheet');
$('#tScope').onclick = () => { st.scope = { off: 'histo', histo: 'wave', wave: 'off' }[st.scope]; save(); renderTools(); toast({ off: 'Scopes off', histo: 'Histogram', wave: 'Luma waveform' }[st.scope]); };
$('#tGrab').onclick = grabFrame;
$('#tNote').onclick = addNote;

function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 1400); }

/* ---------- sheets ---------- */
function openSheet(id) { $('#scrim').hidden = false; $(id).hidden = false; renderSheets(); }
function closeSheets() { $('#scrim').hidden = true; document.querySelectorAll('.sheet').forEach(s => s.hidden = true); }
$('#scrim').onclick = closeSheets;
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeSheets);
function chips(el, items, isOn, onTap) {
  el.innerHTML = '';
  for (const [val, label] of items) {
    const b = document.createElement('button');
    b.className = 'chip' + (isOn(val) ? ' on' : ''); b.textContent = label;
    b.onclick = () => { onTap(val); save(); renderSheets(); renderTools(); layout(); };
    el.appendChild(b);
  }
}
function renderSheets() {
  chips($('#guideChips'), [['grid', 'Thirds'], ['center', 'Centre'], ['safe', 'Safe zones']], k => st[k], k => { st[k] = !st[k]; });
  chips($('#lbChips'), [['none', 'None'], ['2.39', '2.39:1'], ['1.85', '1.85:1'], ['1.7778', '16:9'], ['1', '1:1'], ['0.8', '4:5'], ['0.5625', '9:16']], x => st.lb === x, x => { st.lb = x; });
  chips($('#fitChips'), [['fit', 'Fit to screen'], ['fill', 'Fill screen']], x => st.fit === x, x => { st.fit = x; });
  chips($('#modeChips'), MODES, x => st.mode === x, x => { st.mode = x; });
  $('#handleIn').value = st.handle; $('#captionIn').value = st.caption;
}
$('#handleIn').oninput = e => { st.handle = e.target.value || '@yourhandle'; save(); renderSocial(); };
$('#captionIn').oninput = e => { st.caption = e.target.value; save(); renderSocial(); };
function renderTools() {
  $('#tView').classList.toggle('on', st.grid || st.center || st.safe || st.lb !== 'none');
  $('#tSocial').classList.toggle('on', st.mode !== 'none');
  $('#tScope').classList.toggle('on', st.scope !== 'off');
  $('#scope').hidden = st.scope === 'off';
}

/* ---------- layout ---------- */
function layout() {
  const W = stage.clientWidth || innerWidth, H = stage.clientHeight || innerHeight;
  const va = (v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
  let fa, fw, fh, fx, fy;
  const vertical = ['reels', 'tiktok', 'shorts', 'story'].includes(st.mode);
  if (vertical) fa = 9 / 16; else if (st.mode === 'feed') fa = 4 / 5; else fa = va;
  if (st.mode === 'feed') {
    fw = Math.min(W, (H - 170) * fa); fh = fw / fa; fx = (W - fw) / 2; fy = Math.max(54, (H - fh - 54 - 104) / 2 + 54);
  } else if (st.fit === 'fill' && !vertical) {
    const s = Math.max(W / fa, H); fh = s; fw = s * fa; if (fw < W) { fw = W; fh = W / fa; } fx = (W - fw) / 2; fy = (H - fh) / 2;
  } else {
    fw = Math.min(W, H * fa); fh = fw / fa; fx = (W - fw) / 2; fy = (H - fh) / 2;
  }
  Object.assign(frame.style, { left: fx + 'px', top: fy + 'px', width: fw + 'px', height: fh + 'px' });
  // vertical platforms crop near-vertical video to fill, and letterbox wide video
  // apps fill the frame with video that is close to its shape, and letterbox the rest
  v.style.objectFit = st.mode === 'none' ? 'fill' : (Math.abs(va - fa) / fa < 0.15 ? 'cover' : 'contain');
  drawOverlay(fw, fh);
  renderSocial();
}
addEventListener('resize', layout);
addEventListener('orientationchange', () => setTimeout(layout, 300));
v.addEventListener('loadedmetadata', layout);
v.addEventListener('resize', layout);

function drawOverlay(w, h) {
  ov.setAttribute('viewBox', `0 0 ${w} ${h}`);
  let s = '';
  const line = 'stroke="rgba(255,255,255,.55)" stroke-width="1" fill="none"';
  if (st.lb !== 'none') {
    const r = Number(st.lb), fa = w / h;
    if (fa > r + 0.001) { const bw = (w - h * r) / 2; s += `<rect x="0" y="0" width="${bw}" height="${h}" fill="#000" fill-opacity=".9"/><rect x="${w - bw}" y="0" width="${bw}" height="${h}" fill="#000" fill-opacity=".9"/>`; }
    else if (fa < r - 0.001) { const bh = (h - w / r) / 2; s += `<rect x="0" y="0" width="${w}" height="${bh}" fill="#000" fill-opacity=".9"/><rect x="0" y="${h - bh}" width="${w}" height="${bh}" fill="#000" fill-opacity=".9"/>`; }
  }
  if (st.grid) for (const k of [1, 2]) s += `<line x1="${w * k / 3}" y1="0" x2="${w * k / 3}" y2="${h}" ${line}/><line x1="0" y1="${h * k / 3}" x2="${w}" y2="${h * k / 3}" ${line}/>`;
  if (st.center) { const c = Math.min(w, h) * 0.04; s += `<path d="M${w / 2 - c} ${h / 2}H${w / 2 + c}M${w / 2} ${h / 2 - c}V${h / 2 + c}" stroke="#c8f53c" stroke-width="1.5"/>`; }
  if (st.safe) {
    const z = ZONES[st.mode];
    if (z) {
      const x = z.l * w, y = z.t * h, x2 = w - z.r * w, y2 = h - z.b * h;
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
  ov.innerHTML = s;
}

/* ---------- social preview chrome ---------- */
function renderSocial() {
  const m = st.mode, I = SC.icon, H = SC.esc(st.handle.startsWith('@') ? st.handle : '@' + st.handle), C = SC.esc(st.caption), Hn = SC.esc(st.handle.replace(/^@/, ''));
  const it = (icon, n) => `<div class="s-item"><div class="s-ic">${I(icon)}</div>${n ? `<div class="s-n">${n}</div>` : ''}</div>`;
  let h = '';
  if (m === 'reels') {
    h = `<div class="s-top"><span>Reels</span><span class="s-ic">${I('camera')}</span></div>
      <div class="s-col" style="bottom:16cqh">${it('heart', '12.4K')}${it('comment', '318')}${it('send', '1,024')}${it('more')}<div class="s-disc"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:18cqw;bottom:6cqh;display:flex;flex-direction:column;gap:1.6cqw">
        <div class="s-small"><span class="s-av"></span><span class="s-handle">${Hn}</span><span class="s-btn">Follow</span></div>
        <div class="s-cap">${C}</div>
        <div class="s-small">${I('music')}<span>${Hn} · Original audio</span></div></div>`;
  } else if (m === 'tiktok') {
    h = `<div class="s-tabs"><span>Following</span><span class="on">For You</span></div>
      <div class="s-abs" style="right:4cqw;top:4cqh;width:6.6cqw;height:6.6cqw">${I('search')}</div>
      <div class="s-col" style="bottom:12cqh"><div class="s-item"><span class="s-av" style="width:10cqw;height:10cqw"></span></div>${it('heart', '48.2K')}${it('comment', '902')}${it('bookmark', '3,110')}${it('share', '2,045')}<div class="s-disc" style="border-radius:50%"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:20cqw;bottom:10cqh;display:flex;flex-direction:column;gap:1.4cqw">
        <div class="s-handle">${Hn}</div><div class="s-cap">${C}</div><div class="s-small">${I('music')}<span>original sound - ${Hn}</span></div></div>
      <div class="s-nav">${I('home')}${I('search')}<span class="s-plus">${I('plus')}</span>${I('comment')}<span class="s-av" style="width:6.6cqw;height:6.6cqw;border-width:.3cqw"></span></div>`;
  } else if (m === 'shorts') {
    h = `<div class="s-abs" style="right:4cqw;top:4cqh;display:flex;gap:5cqw"><span class="s-ic">${I('search')}</span><span class="s-ic">${I('more')}</span></div>
      <div class="s-col" style="bottom:12cqh">${it('up', '21K')}${it('down', 'Dislike')}${it('comment', '264')}${it('share', 'Share')}${it('remix', 'Remix')}<div class="s-disc"></div></div>
      <div class="s-abs" style="left:3.6cqw;right:20cqw;bottom:9cqh;display:flex;flex-direction:column;gap:1.8cqw">
        <div class="s-cap">${C}</div>
        <div class="s-small"><span class="s-av" style="width:7cqw;height:7cqw"></span><span class="s-handle">${H}</span><span class="s-btn fill">Subscribe</span></div></div>
      <div class="s-bar" style="bottom:6cqh"></div>`;
  } else if (m === 'story') {
    h = `<div class="s-prog"><i></i><i></i><i></i></div>
      <div class="s-abs" style="top:4.4cqh;left:3.6cqw;right:3.6cqw;display:flex;align-items:center;gap:2.4cqw">
        <span class="s-av"></span><span class="s-handle">${Hn}</span><span class="s-small" style="opacity:.7">2h</span>
        <span style="flex:1"></span><span class="s-ic" style="width:6.6cqw;height:6.6cqw">${I('more')}</span><span class="s-ic" style="width:6.6cqw;height:6.6cqw">${I('close')}</span></div>
      <div class="s-abs" style="left:3.6cqw;right:3.6cqw;bottom:3.6cqh;display:flex;align-items:center;gap:4cqw">
        <span class="s-msg">Send message</span><span class="s-ic">${I('heart')}</span><span class="s-ic">${I('send')}</span></div>`;
  } else if (m === 'feed') {
    h = `<div class="feed-head"><span class="s-av"></span><span>${Hn}</span><span style="flex:1"></span>${I('more')}</div>
      <div class="feed-foot"><div class="ic">${I('heart')}${I('comment')}${I('send')}<span style="flex:1"></span>${I('bookmark')}</div>
      <div style="font-size:13px"><b>2,481 likes</b></div><div style="font-size:13px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><b>${Hn}</b> ${C}</div></div>`;
  }
  soc.innerHTML = h;
}

/* ---------- scopes ---------- */
const scope = $('#scope'), sctx = scope.getContext('2d');
const sample = document.createElement('canvas'); sample.width = 128; sample.height = 72;
const smp = sample.getContext('2d', { willReadFrequently: true });
function scopeTick() {
  if (st.scope !== 'off' && !$('#stage').hidden && v.readyState >= 2 && v.videoWidth) {
    try {
      smp.drawImage(v, 0, 0, 128, 72);
      const px = smp.getImageData(0, 0, 128, 72).data;
      const W = scope.width, Hh = scope.height;
      sctx.clearRect(0, 0, W, Hh);
      if (st.scope === 'histo') drawHisto(px, W, Hh); else drawWave(px, W, Hh);
    } catch (e) { /* frame not ready */ }
  }
  setTimeout(() => requestAnimationFrame(scopeTick), 110);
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
const waveImg = sctx.createImageData(256, 144);
function drawWave(px, W, H) {
  const acc = new Uint16Array(W * H);
  for (let y = 0; y < 72; y++) for (let x = 0; x < 128; x++) {
    const i = (y * 128 + x) * 4, l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    const yy = Math.round((1 - l / 255) * (H - 9)) + 4, xx = x * 2;
    acc[yy * W + xx]++; acc[yy * W + xx + 1]++;
  }
  const d = waveImg.data;
  for (let i = 0; i < acc.length; i++) {
    const a = Math.min(255, acc[i] * 60);
    d[i * 4] = 200; d[i * 4 + 1] = 245; d[i * 4 + 2] = 60; d[i * 4 + 3] = a;
  }
  sctx.putImageData(waveImg, 0, 0);
  sctx.strokeStyle = 'rgba(255,255,255,.18)'; sctx.lineWidth = 1;
  for (const p of [0, .25, .5, .75, 1]) { const y = Math.round((1 - p) * (H - 9)) + 4.5; sctx.beginPath(); sctx.moveTo(0, y); sctx.lineTo(W, y); sctx.stroke(); }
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
let grabBlob = null;
async function grabFrame() {
  if (!v.videoWidth) { toast('Nothing playing yet'); return; }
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
  grabBlob = blob;
  const img = $('#grabImg'); if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(blob);
  $('#grabInfo').textContent = `${w} × ${h} · ${from === 'pc' ? 'straight from your PC' : 'from the phone stream'}`;
  openSheet('#grabSheet');
}
$('#grabSave').onclick = async () => {
  if (!grabBlob) return;
  const name = 'sidecut-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '.jpg';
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
  pendingNote = { ts: Date.now(), img: c ? c.toDataURL('image/jpeg', 0.7) : '', at: source === 'file' ? fmt(v.currentTime) : '', src: source === 'live' ? 'Live ' + code : ($('#stText').textContent || 'Video') };
  $('#noteImg').src = pendingNote.img || '';
  $('#noteImg').hidden = !pendingNote.img;
  $('#noteText').value = pendingNote.at ? pendingNote.at + ' ' : '';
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
  $('#notesList').innerHTML = n.length ? n.map((x, i) => `<div class="note">${x.img ? `<img src="${x.img}" alt="">` : '<div></div>'}<div><div class="t">${SC.esc(SC.timeLabel(x.ts))} · ${SC.esc(x.src || '')}</div><div>${SC.esc(x.text || '(no text)')}</div></div><button data-del="${i}" aria-label="Delete">${SC.icon('close')}</button></div>`).join('')
    : '<p class="muted">No notes yet. While watching, tap <b style="color:var(--text)">Note</b> to save the frame with a comment.</p>';
  $('#notesList').querySelectorAll('[data-del]').forEach(b => b.onclick = () => { const a = loadNotes(); a.splice(Number(b.dataset.del), 1); saveNotes(a); renderNotes(); });
}
$('#openNotes').onclick = () => { renderNotes(); $('#notesScreen').hidden = false; };
$('#notesBack').onclick = () => { $('#notesScreen').hidden = true; refreshNotesCount(); };
$('#clearNotes').onclick = () => { if (confirm('Delete all notes on this phone?')) { saveNotes([]); renderNotes(); } };
$('#shareNotes').onclick = async () => {
  const n = loadNotes().slice().reverse();
  const text = 'Sidecut review notes\n\n' + n.map(x => `- ${SC.timeLabel(x.ts)} (${x.src || ''}): ${x.text || ''}`).join('\n');
  if (navigator.share) { try { await navigator.share({ text }); } catch { } } else { await navigator.clipboard?.writeText(text); toast('Copied'); }
};
refreshNotesCount();

/* ---------- keep screen awake ---------- */
async function requestWake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { } }
function releaseWake() { wakeLock?.release?.(); wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && source) requestWake(); });

/* ---------- offline shell ---------- */
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
