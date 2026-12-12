// See sidecut_link.h. Wire format (little endian), matching native.js:
//   'SCF1' u8 type u32 length, then payload
//   1 video: u32 width, u32 height, JPEG bytes
//   2 audio: u32 sampleRate, u16 channels, u32 frames, float32 interleaved
//   3 info : UTF-8 JSON
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include "sidecut_link.h"
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <wincodec.h>
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>
#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "ole32.lib")

namespace sidecut {
namespace {

const uint16_t kPort = 47900;
const uint32_t kMagic = 0x31464353; // 'SCF1'

std::atomic<bool> gRunning{false};
std::mutex gLifeMx;  // Start/Stop may run more than once (Premiere can reload the plug-in)
SOCKET gListen = INVALID_SOCKET;
std::thread gAcceptThread, gEncodeThread;
std::mutex gClientsMx;
std::vector<SOCKET> gClients;
std::atomic<int> gMaxEdge{1920};
std::atomic<float> gQuality{0.85f};

// latest-frame mailbox
std::mutex gFrameMx;
std::condition_variable gFrameCv;
std::vector<uint8_t> gFrame;     // tightly packed top-down BGRA
int gFrameW = 0, gFrameH = 0;
bool gFrameReady = false;

// audio queue: PushAudio may be called on Premiere's high-priority audio thread, so it only copies;
// a separate thread does the (possibly blocking) socket sends.
std::thread gAudioThread;
std::mutex gAudioMx;
std::condition_variable gAudioCv;
std::vector<float> gAudioQ;      // interleaved samples waiting to be sent
uint32_t gAudioRate = 48000;
uint16_t gAudioCh = 2;

// Number of connected panels, readable without any lock (Premiere's threads check it every frame).
std::atomic<int> gClientCount{0};
// Serialises the two sender threads (video, audio) so packets never interleave on a socket.
// Only those two threads ever take it: Premiere's threads never wait on the network.
std::mutex gSendMx;

void SendPacket(uint8_t type, const void* a, uint32_t aLen, const void* b = nullptr, uint32_t bLen = 0) {
  uint8_t head[9];
  uint32_t len = aLen + bLen;
  memcpy(head, &kMagic, 4); head[4] = type; memcpy(head + 5, &len, 4);
  std::lock_guard<std::mutex> send_lk(gSendMx);
  std::vector<SOCKET> clients;
  { std::lock_guard<std::mutex> lk(gClientsMx); clients = gClients; }
  for (SOCKET s : clients) {
    auto sendAll = [s](const void* p, uint32_t n) {
      const char* c = static_cast<const char*>(p);
      while (n) { int r = send(s, c, (int)n, 0); if (r <= 0) return false; c += r; n -= (uint32_t)r; }
      return true;
    };
    // A panel that stops reading for 2 s (SO_SNDTIMEO) is dropped; it reconnects by itself.
    bool ok = sendAll(head, 9) && (aLen == 0 || sendAll(a, aLen)) && (bLen == 0 || sendAll(b, bLen));
    if (!ok) {
      std::lock_guard<std::mutex> lk(gClientsMx);
      auto it = std::find(gClients.begin(), gClients.end(), s);
      if (it != gClients.end()) { gClients.erase(it); gClientCount = (int)gClients.size(); closesocket(s); }
    }
  }
}

void AcceptLoop() {
  while (gRunning) {
    SOCKET c = accept(gListen, nullptr, nullptr);
    if (c == INVALID_SOCKET) { if (!gRunning) break; Sleep(50); continue; }
    BOOL nodelay = TRUE; setsockopt(c, IPPROTO_TCP, TCP_NODELAY, (const char*)&nodelay, sizeof(nodelay));
    int sndbuf = 4 * 1024 * 1024; setsockopt(c, SOL_SOCKET, SO_SNDBUF, (const char*)&sndbuf, sizeof(sndbuf));
    DWORD timeoutMs = 2000; setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, (const char*)&timeoutMs, sizeof(timeoutMs));
    std::lock_guard<std::mutex> lk(gClientsMx);
    gClients.push_back(c);
    gClientCount = (int)gClients.size();
  }
}

bool EncodeJpeg(IWICImagingFactory* f, const uint8_t* bgra, int w, int h, std::vector<uint8_t>& out, int& outW, int& outH) {
  IWICBitmap* bmp = nullptr; IWICBitmapScaler* sc = nullptr; IStream* st = nullptr;
  IWICBitmapEncoder* enc = nullptr; IWICBitmapFrameEncode* fr = nullptr; IPropertyBag2* props = nullptr;
  bool ok = false;
  do {
    if (FAILED(f->CreateBitmapFromMemory(w, h, GUID_WICPixelFormat32bppBGRA, w * 4, w * h * 4, const_cast<BYTE*>(bgra), &bmp))) break;
    IWICBitmapSource* src = bmp;
    outW = w; outH = h;
    int maxEdge = gMaxEdge;
    if (w > maxEdge || h > maxEdge) {
      double k = (double)maxEdge / (w > h ? w : h);
      outW = (int)(w * k) & ~1; outH = (int)(h * k) & ~1;
      if (FAILED(f->CreateBitmapScaler(&sc)) || FAILED(sc->Initialize(bmp, outW, outH, WICBitmapInterpolationModeLinear))) break;
      src = sc;
    }
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &st))) break;
    if (FAILED(f->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &enc)) || FAILED(enc->Initialize(st, WICBitmapEncoderNoCache))) break;
    if (FAILED(enc->CreateNewFrame(&fr, &props))) break;
    PROPBAG2 opt = {}; opt.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
    VARIANT v; VariantInit(&v); v.vt = VT_R4; v.fltVal = gQuality;
    props->Write(1, &opt, &v);
    if (FAILED(fr->Initialize(props)) || FAILED(fr->SetSize(outW, outH))) break;
    WICPixelFormatGUID fmt = GUID_WICPixelFormat24bppBGR;
    if (FAILED(fr->SetPixelFormat(&fmt))) break;
    IWICFormatConverter* conv = nullptr;
    if (!IsEqualGUID(fmt, GUID_WICPixelFormat32bppBGRA)) {
      if (FAILED(f->CreateFormatConverter(&conv)) || FAILED(conv->Initialize(src, fmt, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) { if (conv) conv->Release(); break; }
      src = conv;
    }
    HRESULT hr = fr->WriteSource(src, nullptr);
    if (conv) conv->Release();
    if (FAILED(hr) || FAILED(fr->Commit()) || FAILED(enc->Commit())) break;
    HGLOBAL hg = nullptr; if (FAILED(GetHGlobalFromStream(st, &hg))) break;
    STATSTG stat = {}; st->Stat(&stat, STATFLAG_NONAME);
    size_t n = (size_t)stat.cbSize.QuadPart;
    void* p = GlobalLock(hg); out.assign((uint8_t*)p, (uint8_t*)p + n); GlobalUnlock(hg);
    ok = true;
  } while (false);
  if (props) props->Release();
  if (fr) fr->Release();
  if (enc) enc->Release();
  if (st) st->Release();
  if (sc) sc->Release();
  if (bmp) bmp->Release();
  return ok;
}

void EncodeLoop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  IWICImagingFactory* f = nullptr;
  CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&f));
  std::vector<uint8_t> local, jpeg;
  while (gRunning) {
    int w, h;
    {
      std::unique_lock<std::mutex> lk(gFrameMx);
      gFrameCv.wait(lk, [] { return gFrameReady || !gRunning; });
      if (!gRunning) break;
      local.swap(gFrame); w = gFrameW; h = gFrameH; gFrameReady = false;
    }
    int ow, oh;
    if (f && EncodeJpeg(f, local.data(), w, h, jpeg, ow, oh)) {
      uint32_t dims[2] = { (uint32_t)ow, (uint32_t)oh };
      SendPacket(1, dims, 8, jpeg.data(), (uint32_t)jpeg.size());
    }
  }
  if (f) f->Release();
  CoUninitialize();
}

void AudioLoop() {
  std::vector<float> local;
  while (gRunning) {
    uint32_t rate; uint16_t ch;
    {
      std::unique_lock<std::mutex> lk(gAudioMx);
      gAudioCv.wait(lk, [] { return !gAudioQ.empty() || !gRunning; });
      if (!gRunning) break;
      local.swap(gAudioQ); gAudioQ.clear(); rate = gAudioRate; ch = gAudioCh;
    }
    uint32_t frames = (uint32_t)(local.size() / ch);
    if (!frames) continue;
    uint8_t hdr[10];
    memcpy(hdr, &rate, 4); memcpy(hdr + 4, &ch, 2); memcpy(hdr + 6, &frames, 4);
    SendPacket(2, hdr, 10, local.data(), frames * ch * 4);
  }
}

} // namespace

void Start() {
  std::lock_guard<std::mutex> life(gLifeMx);
  if (gRunning) return;
  {
    WSADATA wsa; if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return;
    gListen = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (gListen == INVALID_SOCKET) { WSACleanup(); return; }
    sockaddr_in a = {}; a.sin_family = AF_INET; a.sin_port = htons(kPort);
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);  // localhost only: nothing leaves this PC from here
    BOOL excl = TRUE; setsockopt(gListen, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char*)&excl, sizeof(excl));
    if (bind(gListen, (sockaddr*)&a, sizeof(a)) != 0 || listen(gListen, 4) != 0) { closesocket(gListen); gListen = INVALID_SOCKET; WSACleanup(); return; }
    gRunning = true;
    gAcceptThread = std::thread(AcceptLoop);
    gEncodeThread = std::thread(EncodeLoop);
    gAudioThread = std::thread(AudioLoop);
  }
}

void Stop() {
  std::lock_guard<std::mutex> life(gLifeMx);
  if (!gRunning.exchange(false)) return;
  closesocket(gListen); gListen = INVALID_SOCKET;
  gFrameCv.notify_all();
  { std::lock_guard<std::mutex> al(gAudioMx); }
  gAudioCv.notify_all();
  if (gAcceptThread.joinable()) gAcceptThread.join();
  if (gEncodeThread.joinable()) gEncodeThread.join();
  if (gAudioThread.joinable()) gAudioThread.join();
  std::lock_guard<std::mutex> lk(gClientsMx);
  for (SOCKET s : gClients) closesocket(s);
  gClients.clear();
  gClientCount = 0;
  { std::lock_guard<std::mutex> fl(gFrameMx); gFrameReady = false; }
  WSACleanup();
}

bool HasClient() { return gClientCount > 0; }

void SetLimits(int maxEdge, float q) { if (maxEdge >= 320) gMaxEdge = maxEdge; if (q > 0 && q <= 1) gQuality = q; }

void PushFrameBGRA(const uint8_t* topRow, int w, int h, int rowBytes) {
  if (!gRunning || !topRow || w <= 0 || h <= 0 || !HasClient()) return;
  std::lock_guard<std::mutex> lk(gFrameMx);
  gFrame.resize((size_t)w * h * 4);
  for (int y = 0; y < h; ++y) memcpy(&gFrame[(size_t)y * w * 4], topRow + (ptrdiff_t)y * rowBytes, (size_t)w * 4);
  gFrameW = w; gFrameH = h; gFrameReady = true;
  gFrameCv.notify_one();
}

void PushAudio(const float* s, uint32_t frames, uint16_t ch, uint32_t rate) {
  if (!gRunning || !s || !frames || !ch || !HasClient()) return;
  {
    std::lock_guard<std::mutex> lk(gAudioMx);
    if (ch != gAudioCh || rate != gAudioRate) { gAudioQ.clear(); gAudioCh = ch; gAudioRate = rate; }
    if (gAudioQ.size() > (size_t)rate * ch) gAudioQ.clear();  // over 1 s backed up: drop rather than drift
    gAudioQ.insert(gAudioQ.end(), s, s + (size_t)frames * ch);
  }
  gAudioCv.notify_one();
}

void PushInfo(const std::string& json) {
  if (!gRunning || !HasClient()) return;
  SendPacket(3, json.data(), (uint32_t)json.size());
}

} // namespace sidecut
