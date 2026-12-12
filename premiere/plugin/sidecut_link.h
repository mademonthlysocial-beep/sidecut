// Sidecut link: sends Premiere playback frames and sound to the Sidecut panel over localhost TCP.
// Independent of the Adobe SDK. Windows only (Winsock + WIC).
#pragma once
#include <cstdint>
#include <string>

namespace sidecut {

// Starts the server on 127.0.0.1:47900 (first call only). Safe to call many times.
void Start();
// Stops the server and joins its threads (call from Shutdown).
void Stop();

// Queue a frame. Never blocks: if the encoder is busy the older queued frame is replaced.
// bgra points at the first byte of the top row as it should be shown; rowBytes may be negative
// (bottom-up buffers): pass the address of the top row and a negative stride.
void PushFrameBGRA(const uint8_t* topRow, int width, int height, int rowBytes);

// Interleaved float samples, normally 48000 Hz stereo.
void PushAudio(const float* interleaved, uint32_t frames, uint16_t channels, uint32_t sampleRate);

// Small JSON, for example {"seq":"Reel 12","tc":"00:00:10:04","playing":true}
void PushInfo(const std::string& json);

// True while at least one panel is connected (skip work when nobody is watching).
bool HasClient();

// Longest edge of the JPEG sent to the panel (default 1920). Quality 0..1 (default 0.85).
void SetLimits(int maxEdge, float jpegQuality);

} // namespace sidecut
