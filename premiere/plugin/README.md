# Sidecut playback plugin (Mercury Transmit)

A Premiere Pro transmitter plugin, like a video card output. In **Edit > Preferences > Playback** tick
**Enable Mercury Transmit**, then tick **Sidecut** for Video and Audio. Premiere then hands the plugin every
playback frame and the timeline sound. The plugin sends them to the Sidecut panel over `127.0.0.1:47900`
(`sidecut_link.cpp`), and the panel streams them to the phone with the existing WebRTC code (`native.js`).
Timecode and sequence name still come from the panel's ExtendScript (`host.jsx`).

## Build (Windows), ready-made project

`transmit/` holds the finished plug-in (`SidecutTransmit.cpp`, our own code) and `Sidecut.vcxproj`.
Extract Adobe's SDK next to this repo as `..\PremiereSDK\Premiere Pro 27.0 C++ SDK` (or set the
`PREMIERE_SDK` environment variable to the SDK folder), then from a Developer PowerShell:

    msbuild premiere\plugin\transmit\Sidecut.vcxproj /p:Configuration=Release /p:Platform=x64

The result is `premiere\plugin\transmit\build\x64\Release\Sidecut.prm`.

## Build (Windows), from the SDK sample (original plan)

Needs Visual Studio 2022 (or Build Tools) with "Desktop development with C++", and Adobe's Premiere Pro
C++ SDK (download from the Adobe developer console; its headers can't be redistributed, so they are not in
this repo).

1. Start from the SDK's `Examples/Transmitter` sample project.
2. Add `sidecut_link.h` and `sidecut_link.cpp` to it. Link `ws2_32`, `windowscodecs`, `ole32`, `oleaut32`.
3. Rename the plugin to **Sidecut** (display name and the PiPL / resource name) and give it its own ID.
4. In the module's startup call `sidecut::Start()`, and `sidecut::Stop()` on shutdown.
5. `QueryVideoMode`: accept full resolution and ask for 8-bit BGRA (`PrPixelFormat_BGRA_4444_8u`).
   Set `outLatency` low (1 or 2 frames).
6. `PushVideo`: for each frame, get the pixels (PPix suite `GetPixels`, `GetRowBytes`, bounds) and call
   `sidecut::PushFrameBGRA(topRow, width, height, rowBytes)`. Premiere's Windows buffers are usually
   bottom-up: pass the address of the top row and a negative stride if so. Dispose the frames as the sample does.
7. Audio: request 48000 Hz stereo float in `QueryAudioMode`. While audio is active, pull buffers the way the
   sample does (`GetNextAudioBuffer`) on the clock thread and call `sidecut::PushAudio` with interleaved
   floats (the SDK gives planar buffers: interleave them).
8. Build x64 Release, output `Sidecut.prm`, copy it to
   `C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore\` and restart Premiere.

The plugin only listens on localhost. Nothing leaves the PC until the panel streams it to the phone.
