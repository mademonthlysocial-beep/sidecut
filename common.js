// Shared helpers for Sidecut Desk (PC) and Sidecut Viewer (phone).
const SC = {
  PREFIX: 'sidecut-v1-',
  ALPHABET: 'ABCDEFGHJKMNPQRSTUVWXYZ23456789',
  newCode() {
    let s = '';
    const a = crypto.getRandomValues(new Uint8Array(4));
    for (const b of a) s += SC.ALPHABET[b % SC.ALPHABET.length];
    return s;
  },
  cleanCode(s) {
    return (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  },
  // ?ps=host:port lets you point at your own PeerJS server (used for local testing).
  peerOptions() {
    const ps = new URLSearchParams(location.search).get('ps') || localStorage.getItem('sc.peerServer');
    const opts = { debug: 1 };
    if (ps) {
      const [host, port] = ps.split(':');
      Object.assign(opts, { host, port: Number(port || 9000), path: '/', secure: location.protocol === 'https:' && host !== 'localhost' });
    }
    return opts;
  },
  icons: {
    heart: '<path d="M12 20s-7-4.4-9.2-8.6C1.3 8.4 3 5 6.4 5c2 0 3.2 1.1 3.9 2.3h.1C11.1 6.1 12.4 5 14.4 5 17.8 5 19.6 8.4 18 11.4 15.9 15.6 12 20 12 20z" transform="translate(1 0)"/>',
    comment: '<path d="M20 11.5a8 8 0 0 1-11.8 7L4 19.6l1.2-4A8 8 0 1 1 20 11.5z"/>',
    send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4 18-7z"/>',
    bookmark: '<path d="M6 3h12v18l-6-4.5L6 21z"/>',
    share: '<path d="M14 5l6 6-6 6M20 11H10a6 6 0 0 0-6 6v1"/>',
    more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    up: '<path d="M7 10v11H3V10zM7 10l4-8a3 3 0 0 1 3 3v4h5.5a2 2 0 0 1 2 2.4l-1.4 7A2 2 0 0 1 18.1 20H7"/>',
    down: '<path d="M17 14V3h4v11zM17 14l-4 8a3 3 0 0 1-3-3v-4H4.5a2 2 0 0 1-2-2.4l1.4-7A2 2 0 0 1 5.9 4H17"/>',
    camera: '<path d="M3 8h4l2-3h6l2 3h4v12H3z"/><circle cx="12" cy="13.5" r="3.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    home: '<path d="M3 11 12 4l9 7v9h-6v-6H9v6H3z"/>',
    remix: '<path d="M4 7h11l-3-3M20 17H9l3 3"/>',
    grid: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18M3 9h18M3 15h18"/>',
    safe: '<rect x="3" y="3" width="18" height="18" rx="2"/><rect x="7" y="7" width="10" height="10" rx="1" stroke-dasharray="2 2"/>',
    phone: '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10 18h4"/>',
    scope: '<path d="M3 20V4M3 20h18"/><path d="M6 16c2-6 3-9 5-9s3 6 5 6 2-4 4-4"/>',
    shot: '<rect x="3" y="6" width="18" height="14" rx="2"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2h5L16 6"/>',
    note: '<path d="M4 4h16v12l-4 4H4z"/><path d="M16 20v-4h4M8 9h8M8 13h5"/>',
    sound: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
    mute: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="m17 9 5 5M22 9l-5 5"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M3 15h18"/>'
  },
  icon(name, cls = 'i') {
    return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${SC.icons[name] || ''}</svg>`;
  },
  // Tailscale: PCs and phones on the same tailnet have 100.64.0.0/10 addresses.
  isTsIp(ip) { const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip || ''); return !!m && +m[1] >= 64 && +m[1] <= 127; },
  tsTarget: '',
  // When the PC's Tailscale address is known, every host candidate the PC offers is also tried at that
  // address. Browsers hide host addresses behind .local names, which don't resolve across Tailscale,
  // so this is what lets WebRTC take the direct Tailscale path.
  installTailscaleRoute() {
    if (!window.RTCPeerConnection || RTCPeerConnection.prototype.__scTs) return;
    const orig = RTCPeerConnection.prototype.addIceCandidate;
    RTCPeerConnection.prototype.__scTs = true;
    RTCPeerConnection.prototype.addIceCandidate = function (c, ...rest) {
      const result = orig.call(this, c, ...rest);
      try {
        const ip = SC.tsTarget, line = c && (typeof c === 'string' ? c : c.candidate);
        if (ip && line && / typ host/.test(line)) {
          const parts = line.split(' ');
          if (/^udp$/i.test(parts[2]) && parts[4] !== ip) {
            parts[0] += 't'; parts[4] = ip;
            const key = ip + ':' + parts[5];
            this.__scSeen = this.__scSeen || new Set();
            if (!this.__scSeen.has(key)) {
              this.__scSeen.add(key);
              orig.call(this, new RTCIceCandidate({ candidate: parts.join(' '), sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment })).catch(() => {});
            }
          }
        }
      } catch (e) { /* the normal path still works */ }
      return result;
    };
  },
  esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); },
  timeLabel(ts) {
    const d = new Date(ts);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
};
