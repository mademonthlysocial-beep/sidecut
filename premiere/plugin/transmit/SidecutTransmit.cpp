// Sidecut Mercury Transmit plug-in for Premiere Pro (Windows).
//
// Premiere hands a transmit plug-in every playback frame and the timeline audio, the same way it
// feeds a video output card. This plug-in passes them to sidecut_link, which serves them to the
// Sidecut panel on 127.0.0.1:47900. Enable it in Edit > Preferences > Playback > Mercury Transmit.
//
// Written against the public Premiere Pro C++ SDK headers (PrSDKTransmit.h etc.), which are not
// in this repository: point SidecutSdk.props at your SDK folder.
//
// Threading rules (Premiere froze when these were broken):
//  - Nothing called by Premiere ever waits on the network: sidecut_link only copies and returns.
//  - Nothing called by Premiere ever waits for our clock thread. Stopping the clock only flips a
//    flag; the thread notices within half a frame and exits by itself (it owns its own state).
//  - No exception leaves a callback.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <timeapi.h>

#include <PrSDKTransmit.h>
#include <PrSDKPlayModuleAudioSuite.h>
#include <PrSDKPPixSuite.h>
#include <PrSDKImageProcessingSuite.h>
#include <PrSDKTimeSuite.h>
#include <PrSDKPlugUtilities.h>
#include <SPBasic.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

#include "../sidecut_link.h"

namespace {

const wchar_t kDisplayName[] = L"Sidecut";
const float kSampleRate = 48000.0f;
const unsigned kChannels = 2;
const unsigned kMaxChunk = 4800;  // 100 ms of audio per request at most
const int kLatencyFrames = 2;     // low latency: the phone view should follow the timeline closely

void Log(const char* msg) {
  OutputDebugStringA("[Sidecut] ");
  OutputDebugStringA(msg);
  OutputDebugStringA("\n");
}

struct Suites {
  SPBasicSuite* basic = nullptr;
  PrSDKPlayModuleAudioSuite* audio = nullptr;
  PrSDKPPixSuite* ppix = nullptr;
  PrSDKImageProcessingSuite* image = nullptr;
  PrSDKTimeSuite* time = nullptr;
};

template <typename T>
void Acquire(SPBasicSuite* b, const char* name, csSDK_int32 version, T*& out) {
  const void* p = nullptr;
  if (b && b->AcquireSuite(name, version, &p) == 0) out = (T*)p; else out = nullptr;
}

std::atomic<int> gLiveClocks{0};  // clock threads still running (Shutdown waits for them)

// Flags shared by an instance and any clock thread it started (the thread may outlive a Stop).
struct Shared {
  std::atomic<bool> audioActive{false};
  std::atomic<bool> pushing{false};
};

// Pull one block of Premiere's audio into planar buffers, and send it on unless pushed audio covers it.
void PullAudio(const Suites& s, const Shared& sh, PrPlayID playID, unsigned frames,
               std::vector<float>* planar, std::vector<float>& interleaved) {
  if (!s.audio || !playID || frames == 0) return;
  frames = std::min(frames, kMaxChunk);
  float* bufs[kChannels];
  for (unsigned c = 0; c < kChannels; ++c) bufs[c] = planar[c].data();
  if (s.audio->GetNextAudioBuffer(playID, nullptr, bufs, frames) != 0) return;
  if (!sh.audioActive || sh.pushing || !sidecut::HasClient()) return;
  float* out = interleaved.data();
  for (unsigned i = 0; i < frames; ++i)
    for (unsigned c = 0; c < kChannels; ++c) *out++ = bufs[c][i];
  sidecut::PushAudio(interleaved.data(), frames, (uint16_t)kChannels, (uint32_t)kSampleRate);
}

// One playback clock run. Owned jointly by the instance (until Stop) and its thread.
struct Clock {
  std::atomic<bool> running{true};
  std::mutex mx;
  tmClockCallback callback = nullptr;
  void* context = nullptr;
  PrPlayID playID = 0;
  PrTime ticksPerSecond = 0;
  PrTime frameRate = 0;
  Suites suites;
  std::shared_ptr<Shared> shared;
  std::vector<float> planar[kChannels];
  std::vector<float> interleaved;

  static void Run(std::shared_ptr<Clock> self) {
    try { self->Loop(); } catch (...) { Log("clock thread error"); }
    gLiveClocks--;
  }

  void Loop() {
    for (unsigned c = 0; c < kChannels; ++c) planar[c].assign(kMaxChunk, 0.0f);
    interleaved.assign(kMaxChunk * kChannels, 0.0f);
    using clk = std::chrono::steady_clock;
    auto last = clk::now();
    double samplesOwed = 0;
    const double frameSec = frameRate > 0 && ticksPerSecond > 0 ? (double)frameRate / ticksPerSecond : 1.0 / 30;
    timeBeginPeriod(1);
    while (running) {
      auto now = clk::now();
      double elapsed = std::chrono::duration<double>(now - last).count();
      last = now;

      samplesOwed += elapsed * kSampleRate;
      unsigned n = (unsigned)std::min<double>(samplesOwed, kMaxChunk);
      if (n > 0 && running) { PullAudio(suites, *shared, playID, n, planar, interleaved); samplesOwed -= n; }
      if (samplesOwed > kMaxChunk) samplesOwed = 0;  // fell far behind (debugger, hitch): resync

      // Copy under the lock, call without it: the host may call StopPlaybackClock from inside the
      // callback, and must never wait on us.
      tmClockCallback cb; void* ctx;
      { std::lock_guard<std::mutex> lk(mx); cb = callback; ctx = context; }
      if (cb && ctx && running) cb(ctx, (PrTime)(elapsed * ticksPerSecond));
      std::this_thread::sleep_for(std::chrono::duration<double>(frameSec / 2));
    }
    timeEndPeriod(1);
  }

  void Stop() {
    { std::lock_guard<std::mutex> lk(mx); callback = nullptr; context = nullptr; }
    running = false;
  }
};

// One instance per playback target (Premiere may create several, for example program and source).
class Instance {
 public:
  Instance(const tmInstance* inst, const Suites& s) : mSuites(s), mShared(std::make_shared<Shared>()) {
    mTicksPerSecond = 254016000000LL;
    if (mSuites.time) mSuites.time->GetTicksPerSecond(&mTicksPerSecond);
    mFrameRate = inst->inVideoFrameRate;
    for (unsigned c = 0; c < kChannels; ++c) mPlanar[c].assign(kMaxChunk, 0.0f);
    mInterleaved.assign(kMaxChunk * kChannels, 0.0f);
    mPushInterleaved.assign(kMaxChunk * kChannels, 0.0f);
  }

  ~Instance() { StopClock(); }

  tmResult QueryAudioMode(const tmInstance* inst, csSDK_int32, tmAudioMode* out) {
    out->outNumChannels = kChannels;
    out->outAudioSampleRate = kSampleRate;
    out->outMaxBufferSize = kMaxChunk;
    out->outChannelLabels[0] = kPrAudioChannelLabel_FrontLeft;
    out->outChannelLabels[1] = kPrAudioChannelLabel_FrontRight;
    out->outLatency = inst->inVideoFrameRate * kLatencyFrames;
    return tmResult_Success;
  }

  tmResult QueryVideoMode(const tmInstance* inst, csSDK_int32, tmVideoMode* out) {
    out->outWidth = 0;   // full sequence resolution; sidecut_link scales down for the phone
    out->outHeight = 0;
    out->outPARNum = 0;
    out->outPARDen = 0;
    out->outFieldType = prFieldsNone;
    out->outPixelFormat = PrPixelFormat_BGRA_4444_8u;
    out->outLatency = inst->inVideoFrameRate * kLatencyFrames;
    mFrameRate = inst->inVideoFrameRate;
    return tmResult_Success;
  }

  tmResult ActivateDeactivate(const tmInstance*, PrActivationEvent, prBool audioActive, prBool videoActive) {
    mShared->audioActive = audioActive != kPrFalse;
    mVideoActive = videoActive != kPrFalse;
    if (!audioActive && !videoActive) StopClock();
    return tmResult_Success;
  }

  tmResult StartPlaybackClock(const tmInstance* inst, const tmPlaybackClock* c) {
    // Called again without a Stop when the speed changes: keep the running clock, update the callback.
    if (mClock && mClock->running) {
      std::lock_guard<std::mutex> lk(mClock->mx);
      mClock->callback = c->inClockCallback;
      mClock->context = c->inCallbackContext;
      return tmResult_Success;
    }
    if (c->inPlayMode != playmode_Playing) return tmResult_Success;
    auto clock = std::make_shared<Clock>();
    clock->callback = c->inClockCallback;
    clock->context = c->inCallbackContext;
    clock->playID = inst->inPlayID;
    clock->ticksPerSecond = mTicksPerSecond;
    clock->frameRate = mFrameRate;
    clock->suites = mSuites;
    clock->shared = mShared;
    mClock = clock;
    gLiveClocks++;
    std::thread(&Clock::Run, clock).detach();  // never joined: see the threading rules above
    return tmResult_Success;
  }

  tmResult StopPlaybackClock() {
    StopClock();
    return tmResult_Success;
  }

  tmResult PushVideo(const tmInstance* inst, const tmPushVideo* push) {
    if (push->inFrameCount > 0 && mVideoActive && sidecut::HasClient()) SendFrame(push->inFrames[0].inFrame);

    // While scrubbing, or during preroll before the clock starts, the host expects audio to be
    // pulled here, one frame's worth per frame.
    bool clockRunning = mClock && mClock->running;
    if (push->inPlayMode == playmode_Scrubbing || (push->inPlayMode == playmode_Playing && !clockRunning)) {
      unsigned n = (unsigned)std::min<double>(kMaxChunk, (double)kSampleRate * mFrameRate / mTicksPerSecond);
      PullAudio(mSuites, *mShared, inst->inPlayID, n, mPlanar, mInterleaved);
    }
    return tmResult_Success;
  }

  // "Audio Stream" column in Preferences > Playback: Premiere mirrors the primary device's sound
  // (for example Adobe Desktop Audio) to us. The PC keeps playing it too.
  tmResult StartPushAudio(const tmInstance* inst, csSDK_uint32* outSamplesPerFrame) {
    mPushRate = inst->inAudioSampleRate > 0 ? inst->inAudioSampleRate : kSampleRate;
    *outSamplesPerFrame = 1024;  // about 21 ms per buffer at 48 kHz
    mShared->pushing = true;
    return tmResult_Success;
  }

  tmResult PushAudio(const tmPushAudio* a) {
    // High-priority host thread: copy and return; sidecut_link sends on its own thread.
    if (!a || !a->inBuffers || a->inNumChannels == 0 || a->inNumSamples == 0 || !sidecut::HasClient()) return tmResult_Success;
    const float* l = a->inBuffers[0];
    const float* r = a->inNumChannels > 1 ? a->inBuffers[1] : a->inBuffers[0];
    if (!l || !r) return tmResult_Success;
    for (csSDK_uint32 done = 0; done < a->inNumSamples;) {
      unsigned n = std::min<unsigned>(a->inNumSamples - done, kMaxChunk);
      float* out = mPushInterleaved.data();
      for (unsigned i = 0; i < n; ++i) { *out++ = l[done + i]; *out++ = r[done + i]; }
      sidecut::PushAudio(mPushInterleaved.data(), n, (uint16_t)kChannels, (uint32_t)mPushRate);
      done += n;
    }
    return tmResult_Success;
  }

  tmResult StopPushAudio() {
    mShared->pushing = false;
    return tmResult_Success;
  }

  PrSDKPPixSuite* PPix() const { return mSuites.ppix; }

 private:
  void SendFrame(PPixHand frame) {
    prRect r = {};
    char* pixels = nullptr;
    csSDK_int32 rowBytes = 0;
    PrPixelFormat fmt = PrPixelFormat_Invalid;
    if (mSuites.ppix->GetPixelFormat(frame, &fmt) != 0 || fmt != PrPixelFormat_BGRA_4444_8u) return;
    if (mSuites.ppix->GetBounds(frame, &r) != 0) return;
    if (mSuites.ppix->GetPixels(frame, PrPPixBufferAccess_ReadOnly, &pixels) != 0 || !pixels) return;
    if (mSuites.ppix->GetRowBytes(frame, &rowBytes) != 0 || rowBytes == 0) return;
    int w = std::abs(r.right - r.left), h = std::abs(r.bottom - r.top);
    if (w <= 0 || h <= 0 || w > 16384 || h > 16384 || std::abs(rowBytes) < w * 4) return;

    // Premiere stores 4444 formats with the origin at the bottom left: the first row in memory is the
    // bottom of the picture. Ask the host rather than assume, then hand sidecut_link the top row and a
    // stride that walks down the picture.
    prBool topLeft = kPrFalse;
    if (mSuites.image) mSuites.image->FormatIsOriginTopLeft(fmt, &topLeft);
    const uint8_t* top = (const uint8_t*)pixels;
    int stride = rowBytes;
    if (!topLeft) {
      if (rowBytes > 0) { top = (const uint8_t*)pixels + (ptrdiff_t)(h - 1) * rowBytes; stride = -rowBytes; }
      // rowBytes < 0 means the host already gave us the visual top row with a negative stride.
    }
    sidecut::PushFrameBGRA(top, w, h, stride);
  }

  void StopClock() {
    if (mClock) { mClock->Stop(); mClock.reset(); }
  }

  Suites mSuites;
  std::shared_ptr<Shared> mShared;
  std::shared_ptr<Clock> mClock;
  PrTime mTicksPerSecond = 0;
  PrTime mFrameRate = 0;
  std::atomic<bool> mVideoActive{false};
  float mPushRate = 48000.0f;
  std::vector<float> mPushInterleaved;
  std::vector<float> mPlanar[kChannels];
  std::vector<float> mInterleaved;
};

struct Plugin {
  Suites suites;
};

Instance* Inst(const tmInstance* i) { return i ? static_cast<Instance*>(i->ioPrivateInstanceData) : nullptr; }
Plugin* Plug(const tmStdParms* p) { return p ? static_cast<Plugin*>(p->ioPrivatePluginData) : nullptr; }

// Every entry point goes through here: no C++ exception may unwind into Premiere.
template <typename F>
tmResult Guard(const char* where, F&& f) {
  try { return f(); } catch (...) { Log(where); return tmResult_ErrorUnknown; }
}

tmResult Startup(tmStdParms* std, tmPluginInfo* info) {
  return Guard("Startup failed", [&] {
    info->outInterfaceVersion = tmInterfaceVersion;
    info->outAudioAvailable = kPrTrue;
    info->outAudioDefaultEnabled = kPrTrue;
    info->outClockAvailable = kPrTrue;
    info->outVideoAvailable = kPrTrue;
    info->outVideoDefaultEnabled = kPrTrue;
    info->outHasSetup = kPrFalse;
    info->outHideInUI = kPrFalse;
    info->outPushAudioAvailable = kPrTrue;  // shows the Audio Stream tick box in Preferences > Playback
    info->outHasStreaming = kPrFalse;
    size_t n = 0;
    for (; kDisplayName[n] && n < 255; ++n) info->outDisplayName[n] = (prUTF16Char)kDisplayName[n];
    info->outDisplayName[n] = 0;

    Plugin* p = new Plugin;
    SPBasicSuite* b = std->piSuites->utilFuncs->getSPBasicSuite();
    p->suites.basic = b;
    Acquire(b, kPrSDKPlayModuleAudioSuite, kPrSDKPlayModuleAudioSuiteVersion, p->suites.audio);
    Acquire(b, kPrSDKPPixSuite, kPrSDKPPixSuiteVersion, p->suites.ppix);
    Acquire(b, kPrSDKImageProcessingSuite, kPrSDKImageProcessingSuiteVersion, p->suites.image);
    Acquire(b, kPrSDKTimeSuite, kPrSDKTimeSuiteVersion, p->suites.time);
    std->ioPrivatePluginData = p;

    sidecut::Start();
    Log("started, serving 127.0.0.1:47900");
    return tmResult_Success;
  });
}

tmResult Shutdown(tmStdParms* std) {
  return Guard("Shutdown failed", [&] {
    // Clock threads use the suites and this DLL's code: let them finish before Premiere unloads us.
    for (int i = 0; i < 200 && gLiveClocks > 0; ++i) Sleep(10);
    sidecut::Stop();
    Plugin* p = Plug(std);
    if (p) {
      SPBasicSuite* b = p->suites.basic;
      if (b) {
        if (p->suites.audio) b->ReleaseSuite(kPrSDKPlayModuleAudioSuite, kPrSDKPlayModuleAudioSuiteVersion);
        if (p->suites.ppix) b->ReleaseSuite(kPrSDKPPixSuite, kPrSDKPPixSuiteVersion);
        if (p->suites.image) b->ReleaseSuite(kPrSDKImageProcessingSuite, kPrSDKImageProcessingSuiteVersion);
        if (p->suites.time) b->ReleaseSuite(kPrSDKTimeSuite, kPrSDKTimeSuiteVersion);
      }
      delete p;
    }
    std->ioPrivatePluginData = nullptr;
    return tmResult_Success;
  });
}

tmResult SetupDialog(tmStdParms*, prParentWnd) { return tmResult_Success; }
tmResult NeedsReset(const tmStdParms*, prBool* reset) { if (reset) *reset = kPrFalse; return tmResult_Success; }

tmResult CreateInstance(const tmStdParms* std, tmInstance* inst) {
  return Guard("CreateInstance failed", [&] {
    Plugin* p = Plug(std);
    if (!p || !p->suites.ppix) return tmResult_ErrorUnknown;
    inst->ioPrivateInstanceData = new Instance(inst, p->suites);
    return tmResult_Success;
  });
}

tmResult DisposeInstance(const tmStdParms*, tmInstance* inst) {
  return Guard("DisposeInstance failed", [&] {
    delete Inst(inst);
    inst->ioPrivateInstanceData = nullptr;
    return tmResult_Success;
  });
}

tmResult QueryAudioMode(const tmStdParms*, const tmInstance* i, csSDK_int32 idx, tmAudioMode* o) {
  return Guard("QueryAudioMode failed", [&] { return Inst(i) ? Inst(i)->QueryAudioMode(i, idx, o) : tmResult_ErrorUnknown; });
}
tmResult QueryVideoMode(const tmStdParms*, const tmInstance* i, csSDK_int32 idx, tmVideoMode* o) {
  return Guard("QueryVideoMode failed", [&] { return Inst(i) ? Inst(i)->QueryVideoMode(i, idx, o) : tmResult_ErrorUnknown; });
}
tmResult ActivateDeactivate(const tmStdParms*, const tmInstance* i, PrActivationEvent e, prBool a, prBool v) {
  return Guard("ActivateDeactivate failed", [&] { return Inst(i) ? Inst(i)->ActivateDeactivate(i, e, a, v) : tmResult_Success; });
}
tmResult StartPlaybackClock(const tmStdParms*, const tmInstance* i, const tmPlaybackClock* c) {
  return Guard("StartPlaybackClock failed", [&] { return Inst(i) && c ? Inst(i)->StartPlaybackClock(i, c) : tmResult_Success; });
}
tmResult StopPlaybackClock(const tmStdParms*, const tmInstance* i) {
  return Guard("StopPlaybackClock failed", [&] { return Inst(i) ? Inst(i)->StopPlaybackClock() : tmResult_Success; });
}
tmResult PushVideo(const tmStdParms*, const tmInstance* i, const tmPushVideo* v) {
  Instance* inst = Inst(i);
  tmResult r = Guard("PushVideo failed", [&] { return inst && v ? inst->PushVideo(i, v) : tmResult_Success; });
  // The frames are ours to dispose whatever happened above.
  if (inst && v && inst->PPix())
    for (csSDK_size_t k = 0; k < v->inFrameCount; ++k) inst->PPix()->Dispose(v->inFrames[k].inFrame);
  return r;
}
tmResult StartPushAudio(const tmStdParms*, const tmInstance* i, PrTime, float, PrTime, PrTime, prBool, prBool, csSDK_uint32* spf) {
  return Guard("StartPushAudio failed", [&] { return Inst(i) && spf ? Inst(i)->StartPushAudio(i, spf) : tmResult_Success; });
}
tmResult PushAudio(const tmStdParms*, const tmInstance* i, const tmPushAudio* a) {
  return Guard("PushAudio failed", [&] { return Inst(i) ? Inst(i)->PushAudio(a) : tmResult_Success; });
}
tmResult StopPushAudio(const tmStdParms*, const tmInstance* i) {
  return Guard("StopPushAudio failed", [&] { return Inst(i) ? Inst(i)->StopPushAudio() : tmResult_Success; });
}

}  // namespace

extern "C" __declspec(dllexport) tmResult xTransmitEntry(csSDK_int32, prBool load, piSuitesPtr, tmModule* m) {
  if (load && m) {
    m->Startup = Startup;
    m->Shutdown = Shutdown;
    m->SetupDialog = SetupDialog;
    m->NeedsReset = NeedsReset;
    m->CreateInstance = CreateInstance;
    m->DisposeInstance = DisposeInstance;
    m->QueryAudioMode = QueryAudioMode;
    m->QueryVideoMode = QueryVideoMode;
    m->ActivateDeactivate = ActivateDeactivate;
    m->StartPlaybackClock = StartPlaybackClock;
    m->StopPlaybackClock = StopPlaybackClock;
    m->PushVideo = PushVideo;
    m->StartPushAudio = StartPushAudio;
    m->PushAudio = PushAudio;
    m->StopPushAudio = StopPushAudio;
    // Streaming callbacks are left null: not used.
  }
  return tmResult_Success;
}
