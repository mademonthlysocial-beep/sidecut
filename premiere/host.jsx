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
