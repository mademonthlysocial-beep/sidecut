// Sidecut panel: reads the active sequence's name and playhead timecode for the phone.
function sidecutEsc(s) { return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
function sidecutInfo() {
  try {
    var s = app.project.activeSequence;
    if (!s) return '{"seq":"","tc":""}';
    var st = s.getSettings();
    var tc = s.getPlayerPosition().getFormatted(st.videoFrameRate, st.videoDisplayFormat);
    return '{"seq":"' + sidecutEsc(s.name) + '","tc":"' + sidecutEsc(tc) + '"}';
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
