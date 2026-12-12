// Sidecut panel: reads the active sequence's name and playhead timecode for the phone.
function sidecutEsc(s) { return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
function sidecutInfo() {
  try {
    var s = app.project.activeSequence;
    if (!s) return '{"seq":"","tc":""}';
    var st = s.getSettings();
    var p = s.getPlayerPosition();
    var tc = p.getFormatted(st.videoFrameRate, st.videoDisplayFormat);
    var end = 0; try { end = parseFloat(s.end); } catch (e2) { }
    return '{"seq":"' + sidecutEsc(s.name) + '","tc":"' + sidecutEsc(tc) + '","pos":' + parseFloat(p.ticks) + ',"end":' + (end || 0) + '}';
  } catch (e) {
    return '{"seq":"","tc":""}';
  }
}

// Play / stop / step from the phone. Uses Premiere's QE player, which ExtendScript exposes unofficially.
function sidecutTransport(action) {
  try {
    var s = app.project.activeSequence;
    if (!s) return 'noseq';
    app.enableQE();
    var player = qe.project.getActiveSequence().player;
    if (action === 'play') { player.play(1.0); return 'ok'; }
    if (action === 'stop') { player.stop(); return 'ok'; }
    if (action === 'back' || action === 'fwd') {
      player.stop();
      var frame = parseFloat(s.getSettings().videoFrameRate.ticks);
      var pos = parseFloat(s.getPlayerPosition().ticks) + (action === 'fwd' ? frame : -frame);
      s.setPlayerPosition(String(Math.max(0, pos)));
      return 'ok';
    }
    return 'unknown';
  } catch (e) {
    return 'err:' + e;
  }
}

// Move the playhead to a fraction (0..1) of the sequence, from the phone's scrub bar.
function sidecutSeek(frac) {
  try {
    var s = app.project.activeSequence;
    if (!s) return 'noseq';
    var end = parseFloat(s.end);
    var f = Math.min(1, Math.max(0, parseFloat(frac)));
    var frame = parseFloat(s.getSettings().videoFrameRate.ticks);
    var t = Math.round((end * f) / frame) * frame;   // snap to a whole frame
    s.setPlayerPosition(String(Math.min(t, Math.max(0, end - frame))));
    return 'ok';
  } catch (e) {
    return 'err:' + e;
  }
}
