/* Sidecut native source (panel only).
   Reads frames and sound that the Sidecut playback plugin (premiere/plugin) sends over
   localhost TCP, and turns them into a MediaStream for the existing WebRTC code.

   Wire format, little endian. Every packet: 'SCF1' (4 bytes), type (u8), length (u32), payload.
     type 1 video: width u32, height u32, then JPEG bytes
     type 2 audio: sampleRate u32, channels u16, frames u32, then float32 samples, interleaved
     type 3 info:  UTF-8 JSON, for example {"seq":"Reel 12","tc":"00:00:10:04","playing":true}
*/
const NativeSource = (() => {
  const PORT = 47900;
  const MAGIC = 0x31464353; // 'SCF1'
  const req = window.cep_node?.require || window.require;
  const Buffer = req ? req('buffer').Buffer : null;
  let sock = null, buf = null, gen = null, writer = null, audioCtx = null, worklet = null, dest = null;
  let onInfo = () => {}, onState = () => {}, started = false, lastFrameAt = 0, ts = 0, busy = false, pending = null;

  const WORKLET = `
    class SidecutFeed extends AudioWorkletProcessor {
      constructor() { super(); this.q = []; this.off = 0; this.port.onmessage = e => { this.q.push(e.data); if (this.q.length > 40) this.q.splice(0, this.q.length - 20); }; }
      process(_, outputs) {
        const out = outputs[0], n = out[0].length, ch = out.length;
        for (let i = 0; i < n; i++) {
          while (this.q.length && this.off >= this.q[0].frames) { this.q.shift(); this.off = 0; }
          const b = this.q[0];
          for (let c = 0; c < ch; c++) out[c][i] = b ? b.data[this.off * b.channels + Math.min(c, b.channels - 1)] : 0;
          if (b) this.off++;
        }
        return true;
      }
    }
    registerProcessor('sidecut-feed', SidecutFeed);`;

  function available() { return !!req; }

  async function start(handlers = {}) {
    if (!req) throw new Error('Node is not enabled in this panel');
    onInfo = handlers.onInfo || onInfo; onState = handlers.onState || onState;
    gen = new MediaStreamTrackGenerator({ kind: 'video' });
    gen.contentHint = 'motion';
    writer = gen.writable.getWriter();
    audioCtx = new AudioContext({ sampleRate: 48000 });
    await audioCtx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
    worklet = new AudioWorkletNode(audioCtx, 'sidecut-feed', { outputChannelCount: [2] });
    dest = audioCtx.createMediaStreamDestination();
    worklet.connect(dest);
    started = true;
    connect();
    return new MediaStream([gen, ...dest.stream.getAudioTracks()]);
  }

  function connect() {
    if (!started) return;
    const net = req('net');
    buf = Buffer.alloc(0);
    sock = net.createConnection({ host: '127.0.0.1', port: PORT });
    sock.setNoDelay(true);
    sock.on('connect', () => onState('connected'));
    sock.on('data', chunk => { buf = buf.length ? Buffer.concat([buf, chunk]) : chunk; parse(); });
    const retry = () => { sock = null; if (started) { onState('waiting'); setTimeout(connect, 1000); } };
    sock.on('error', () => {});
    sock.on('close', retry);
  }

  function parse() {
    while (buf.length >= 9) {
      if (buf.readUInt32LE(0) !== MAGIC) { buf = Buffer.alloc(0); return; } // out of step: drop and wait for the next packet
      const type = buf.readUInt8(4), len = buf.readUInt32LE(5);
      if (buf.length < 9 + len) return;
      const p = buf.subarray(9, 9 + len);
      buf = buf.subarray(9 + len);
      if (type === 1) video(p);
      else if (type === 2) audio(p);
      else if (type === 3) { try { onInfo(JSON.parse(p.toString('utf8'))); } catch { } }
    }
  }

  let lastJpeg = null, lastW = 0, lastH = 0;
  function video(p) {
    lastW = p.readUInt32LE(0); lastH = p.readUInt32LE(4);
    lastJpeg = p.subarray(8);
    // keep only the newest frame while one is decoding, so the stream never falls behind
    pending = new Uint8Array(p.buffer.slice(p.byteOffset + 8, p.byteOffset + p.length));
    if (!busy) decodeNext();
  }
  async function decodeNext() {
    busy = true;
    while (pending) {
      const jpg = pending; pending = null;
      try {
        const bmp = await createImageBitmap(new Blob([jpg], { type: 'image/jpeg' }));
        ts += 33333;
        const vf = new VideoFrame(bmp, { timestamp: ts });
        bmp.close();
        await writer.write(vf);
        lastFrameAt = performance.now();
      } catch (e) { console.warn('native frame', e); }
    }
    busy = false;
  }

  function audio(p) {
    if (!worklet) return;
    const rate = p.readUInt32LE(0), channels = p.readUInt16LE(4), frames = p.readUInt32LE(6);
    const data = new Float32Array(p.buffer.slice(p.byteOffset + 10, p.byteOffset + 10 + frames * channels * 4));
    if (rate !== audioCtx.sampleRate) return; // plugin asks Premiere for 48 kHz
    worklet.port.postMessage({ channels, frames, data }, [data.buffer]);
  }

  function stop() {
    started = false;
    try { sock?.destroy(); } catch { }
    sock = null;
    try { gen?.stop(); } catch { }
    try { audioCtx?.close(); } catch { }
    gen = writer = audioCtx = worklet = dest = null;
  }

  // true if the plugin is answering on its port
  function probe(timeout = 700) {
    if (!req) return Promise.resolve(false);
    return new Promise(res => {
      const s = req('net').createConnection({ host: '127.0.0.1', port: PORT });
      const done = ok => { try { s.destroy(); } catch { } res(ok); };
      s.on('connect', () => done(true)); s.on('error', () => done(false));
      setTimeout(() => done(false), timeout);
    });
  }

  // newest full-quality frame, for frame grabs
  function still() { return lastJpeg ? { w: lastW, h: lastH, data: lastJpeg.buffer.slice(lastJpeg.byteOffset, lastJpeg.byteOffset + lastJpeg.length) } : null; }

  return { available, start, stop, probe, still, get lastFrameAt() { return lastFrameAt; } };
})();
