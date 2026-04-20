// AudioWorklet processor — runs in AudioWorkletGlobalScope (separate thread).
// Captures stereo float32 frames and forwards them to the main thread via port.
// No imports allowed here; encoding (int16/MP3) happens on the receiving side.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const left  = input[0] ? input[0].slice() : new Float32Array(128);
    const right = input[1] ? input[1].slice() : left.slice();
    // Transfer ownership of the buffers to avoid a copy on the receiving side
    this.port.postMessage({ left, right }, [left.buffer, right.buffer]);
    return true; // keep processor alive
  }
}
registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
