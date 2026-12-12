# Sidecut

Personal tool: stream Premiere Pro's Program Monitor (or any window) from a Windows PC to an iPhone, live, with social app previews (Reels, TikTok, Shorts, Story, 4:5 feed), safe zones, thirds/centre guides, letterbox masks, histogram and waveform scopes, full-quality frame grabs and review notes. The phone viewer also plays local videos with the same tools.

- `desk.html`: open in Chrome or Edge on the PC. Share the Premiere window, drag a box around the Program Monitor.
- `view.html`: the iPhone app. Add it to the Home Screen from Safari.

Video goes straight between the PC and phone over WebRTC. The free PeerJS cloud broker only introduces the two devices. Works best on the same Wi-Fi.

No build step. Plain HTML, CSS and JS. Bump `VERSION` in `sw.js` when you change files.

## Premiere Pro panel

`premiere/` turns Sidecut Desk into a panel inside Premiere Pro (Window > Extensions > Sidecut) with an On/Off switch. Inside Premiere it also sends the active sequence name and the playhead timecode to the phone.

Install on Windows: download this repo, then in PowerShell run `powershell -ExecutionPolicy Bypass -File .\premiere\install-windows.ps1` and restart Premiere. It copies the panel to `%APPDATA%\Adobe\CEP\extensions\com.sidecut.panel` and turns on `PlayerDebugMode` (needed for unsigned panels). `uninstall-windows.ps1` removes it.
