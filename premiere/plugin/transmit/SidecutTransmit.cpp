// Sidecut Mercury Transmit plug-in for Premiere Pro (Windows).
//
// Premiere hands a transmit plug-in every playback frame and the timeline audio, the same way it
// feeds a video output card. This plug-in passes them to sidecut_link, which serves them to the
// Sidecut panel on 127.0.0.1:47900. Enable it in Edit > Preferences > Playback > Mercury Transmit.
//
// Written against the public Premiere Pro C++ SDK headers (PrSDKTransmit.h etc.), which are not
// in this repository: point SidecutSdk.props at your SDK folder.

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

// One instance per playback target (Premiere may create several, for example program and source).
class Instance {
 public:
  Instance(const tmInstance* inst, const Suites& s) : mSuites(s) {
    mTicksPerSecond = 254016000000LL;
    if (mSuites.time) mSuites.time->GetTicksPerSecond(&mTicksPerSecond);
    mFrameRate = inst->inVideoFrameRate;
    for (unsigned c = 0; c < kChannels; ++c) mPlanar[c].assign(kMaxChunk, 0.0f);
    mInterleaved.assign(kMaxChunk * kChannels, 0.0f);
  }

  ~Instance() { StopClock(); }

  tmResult QueryAudioMode(const tmInstance* inst, csSDK_int32 index, tmAudioMode* out) {
    out->outNumChannels = kChannels;
    out->outAudioSampleRate = kSampleRate;
    out->outMaxBufferSize = kMaxChunk;
    out->outChannelLabels[0] = kPrAudioChannelLabel_FrontLeft;
    out->outChannelLabels[1] = kPrAudioChannelLabel_FrontRight;
    out->outLatency = inst->inVideoFrameRate * kLatencyFrames;
    return tmResult_Success;
  }

  tmResult QueryVideoMode(const tmInstance* inst, csSDK_int32 index, tmVideoMode* out) {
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
    mAudioActive = audioActive != kPrFalse;
    mVideoActive = videoActive != kPrFalse;
    if (!mAudioActive && !mVideoActive) StopClock();
    return tmResult_Success;
  }

  tmResult StartPlaybackClock(const tmInstance* inst, const tmPlaybackClock* clock) {
    // Called again without a Stop when the speed changes: keep the running clock, update the callback.
    {
      std::lock_guard<std::mutex> lk(mClockMx);
      mClockCallback = clock->inClockCallback;
      mClockContext = clock->inCallbackContext;
      mSpeed = clock->inSpeed;
    }
    mPlayID = inst->inPlayID;
    if (clock->inPlayMode == playmode_Playing && !mClockRunning.exchange(true)) {
      if (mClockThread.joinable()) mClockThread.join();
      mClockThread = std::thread(&Instance::ClockLoop, this);
    }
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
    if (push->inPlayMode == playmode_Scrubbing || (push->inPlayMode == playmode_Playing && !mClockRunning)) {
      unsigned n = (unsigned)std::min<double>(kMaxChunk, (double)kSampleRate * mFrameRate / mTicksPerSecond);
      PullAudio(inst->inPlayID, n);
    }

    for (csSDK_size_t i = 0; i < push->inFrameCount; ++i) mSuites.ppix->Dispose(push->inFrames[i].inFrame);
    return tmResult_Success;
  }

  // "Audio Stream" column in Preferences > Playback: Premiere mirrors the primary device's sound
  // (for example Adobe Desktop Audio) to us. The PC keeps playing it too.
  tmResult StartPushAudio(const tmInstance* inst, csSDK_uint32* outSamplesPerFrame) {
    mPushRate = inst->inAudioSampleRate > 0 ? inst->inAudioSampleRate : kSampleRate;
    *outSamplesPerFrame = 1024;  // about 21 ms per buffer at 48 kHz
    mPushInterleaved.assign(kMaxChunk * kChannels, 0.0f);
    mPushing = true;
    return tmResult_Success;
  }

  tmResult PushAudio(const tmPushAudio* a) {
    // High-priority host thread: copy and return; sidecut_link sends on its own thread.
    if (!a || !a->inBuffers || a->inNumChannels == 0 || a->inNumSamples == 0 || !sidecut::HasClient()) return tmResult_Success;
    const float* l = a->inBuffers[0];
    const float* r = a->inNumChannels > 1 ? a->inBuffers[1] : a->inBuffers[0];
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
    mPushing = false;
    return tmResult_Success;
  }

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
    if (w <= 0 || h <= 0) return;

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

  void PullAudio(PrPlayID playID, unsigned frames) {
    if (!mSuites.audio || !playID || frames == 0) return;
    frames = std::min(frames, kMaxChunk);
    float* bufs[kChannels];
    for (unsigned c = 0; c < kChannels; ++c) bufs[c] = mPlanar[c].data();
    if (mSuites.audio->GetNextAudioBuffer(playID, nullptr, bufs, frames) != 0) return;
    if (!mAudioActive || mPushing || !sidecut::HasClient()) return;  // pushed audio already covers it
    float* out = mInterleaved.data();
    for (unsigned i = 0; i < frames; ++i)
      for (unsigned c = 0; c < kChannels; ++c) *out++ = bufs[c][i];
    sidecut::PushAudio(mInterleaved.data(), frames, (uint16_t)kChannels, (uint32_t)kSampleRate);
  }

  // Drives Premiere's playback clock (we have no hardware clock) and pulls the matching audio.
  void ClockLoop() {
    using clk = std::chrono::steady_clock;
    auto last = clk::now();
    double samplesOwed = 0;
    const double frameSec = mFrameRate > 0 ? (double)mFrameRate / mTicksPerSecond : 1.0 / 30;
    timeBeginPeriod(1);
    while (mClockRunning) {
      auto now = clk::now();
      double elapsed = std::chrono::duration<double>(now - last).count();
      last = now;

      samplesOwed += elapsed * kSampleRate;
      unsigned n = (unsigned)std::min<double>(samplesOwed, kMaxChunk);
      if (n > 0) { PullAudio(mPlayID, n); samplesOwed -= n; }
      if (samplesOwed > kMaxChunk) samplesOwed = 0;  // fell far behind (debugger, hitch): resync

      // Copy under the lock, call without it: the host may call StopPlaybackClock from inside the callback.
      tmClockCallback cb; void* ctx;
      { std::lock_guard<std::mutex> lk(mClockMx); cb = mClockCallback; ctx = mClockContext; }
      if (cb && ctx && mClockRunning) cb(ctx, (PrTime)(elapsed * mTicksPerSecond));
      std::this_thread::sleep_for(std::chrono::duration<double>(frameSec / 2));
    }
    timeEndPeriod(1);
  }

  void StopClock() {
    {
      std::lock_guard<std::mutex> lk(mClockMx);
      mClockCallback = nullptr;
      mClockContext = nullptr;
    }
    mClockRunning = false;
    if (mClockThread.joinable() && mClockThread.get_id() != std::this_thread::get_id()) mClockThread.join();
  }

  Suites mSuites;
  PrTime mTicksPerSecond = 0;
  PrTime mFrameRate = 0;
  std::atomic<PrPlayID> mPlayID{0};
  std::atomic<bool> mAudioActive{false}, mVideoActive{false}, mClockRunning{false}, mPushing{false};
  float mPushRate = 48000.0f;
  std::vector<float> mPushInterleaved;
  std::mutex mClockMx;
  tmClockCallback mClockCallback = nullptr;
  void* mClockContext = nullptr;
  float mSpeed = 1.0f;
  std::thread mClockThread;
  std::vector<float> mPlanar[kChannels];
  std::vector<float> mInterleaved;
};

struct Plugin {
  Suites suites;
};

Instance* Inst(const tmInstance* i) { return static_cast<Instance*>(i->ioPrivateInstanceData); }
Plugin* Plug(const tmStdParms* p) { return static_cast<Plugin*>(p->ioPrivatePluginData); }

tmResult Startup(tmStdParms* std, tmPluginInfo* info) {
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
}

tmResult Shutdown(tmStdParms* std) {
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
}

tmResult SetupDialog(tmStdParms*, prParentWnd) { return tmResult_Success; }
tmResult NeedsReset(const tmStdParms*, prBool* reset) { *reset = kPrFalse; return tmResult_Success; }

tmResult CreateInstance(const tmStdParms* std, tmInstance* inst) {
  Plugin* p = Plug(std);
  if (!p || !p->suites.ppix) return tmResult_ErrorUnknown;
  inst->ioPrivateInstanceData = new Instance(inst, p->suites);
  return tmResult_Success;
}

tmResult DisposeInstance(const tmStdParms*, tmInstance* inst) {
  delete Inst(inst);
  inst->ioPrivateInstanceData = nullptr;
  return tmResult_Success;
}

tmResult QueryAudioMode(const tmStdParms*, const tmInstance* i, csSDK_int32 idx, tmAudioMode* o) { return Inst(i)->QueryAudioMode(i, idx, o); }
tmResult QueryVideoMode(const tmStdParms*, const tmInstance* i, csSDK_int32 idx, tmVideoMode* o) { return Inst(i)->QueryVideoMode(i, idx, o); }
tmResult ActivateDeactivate(const tmStdParms*, const tmInstance* i, PrActivationEvent e, prBool a, prBool v) { return Inst(i)->ActivateDeactivate(i, e, a, v); }
tmResult StartPlaybackClock(const tmStdParms*, const tmInstance* i, const tmPlaybackClock* c) { return Inst(i)->StartPlaybackClock(i, c); }
tmResult StopPlaybackClock(const tmStdParms*, const tmInstance* i) { return Inst(i)->StopPlaybackClock(); }
tmResult PushVideo(const tmStdParms*, const tmInstance* i, const tmPushVideo* v) { return Inst(i)->PushVideo(i, v); }
tmResult StartPushAudio(const tmStdParms*, const tmInstance* i, PrTime, float, PrTime, PrTime, prBool, prBool, csSDK_uint32* spf) { return Inst(i)->StartPushAudio(i, spf); }
tmResult PushAudio(const tmStdParms*, const tmInstance* i, const tmPushAudio* a) { return Inst(i)->PushAudio(a); }
tmResult StopPushAudio(const tmStdParms*, const tmInstance* i) { return Inst(i)->StopPushAudio(); }

}  // namespace

extern "C" __declspec(dllexport) tmResult xTransmitEntry(csSDK_int32, prBool load, piSuitesPtr, tmModule* m) {
  if (load) {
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
