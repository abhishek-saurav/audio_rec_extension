import * as lamejs from '@breezystack/lamejs';
import { saveChunk } from '../storage/RecordingStore.js';

function float32ToInt16(buf) {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const s = buf[i] < -1 ? -1 : buf[i] > 1 ? 1 : buf[i];
    out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return out;
}

export class Mp3Encoder {
  constructor() {
    this.workletNode      = null;
    this.encoder          = null;
    this.isRecording      = false;
    this.isPaused         = false;
    this.sampleRate       = 44100;
    this.bitrate          = 128;
    this.channels         = 2;
    this.mp3Chunks        = [];
    this.chunksByteLength = 0;
    // ~5 s at 128 kbps = 80 KB
    this.flushThresholdBytes = 80 * 1024;
  }

  async start(audioContext, sourceNode, onSaveChunk, onError) {
    if (this.workletNode) throw new Error('MP3 recording already in progress');

    this._saveChunk       = onSaveChunk || saveChunk;
    this.sampleRate       = audioContext.sampleRate;
    this.isRecording      = true;
    this.isPaused         = false;
    this.mp3Chunks        = [];
    this.chunksByteLength = 0;
    this.encoder          = new lamejs.Mp3Encoder(this.channels, this.sampleRate, this.bitrate);

    try {
      await audioContext.audioWorklet.addModule(
        chrome.runtime.getURL('audio/worklets/pcm-capture.js')
      );
    } catch (err) {
      this.isRecording = false;
      this.encoder     = null;
      onError?.(err);
      throw err;
    }

    this.workletNode = new AudioWorkletNode(audioContext, 'pcm-capture-processor', {
      channelCount: 2,
      channelCountMode: 'explicit',
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });

    this.workletNode.port.onmessage = ({ data: { left, right } }) => {
      if (!this.isRecording || this.isPaused) return;
      const mp3Buf = this.encoder.encodeBuffer(float32ToInt16(left), float32ToInt16(right));
      if (mp3Buf.length > 0) {
        this.mp3Chunks.push(new Int8Array(mp3Buf));
        this.chunksByteLength += mp3Buf.length;
        if (this.chunksByteLength >= this.flushThresholdBytes) this.flushChunks();
      }
    };

    sourceNode.connect(this.workletNode);
    this.workletNode.connect(audioContext.destination);
    console.log('[Mp3Encoder] Started via AudioWorkletNode');
  }

  pause()  { if (this.isRecording && !this.isPaused) this.isPaused = true; }
  resume() { if (this.isRecording && this.isPaused)  this.isPaused = false; }

  async flushChunks() {
    if (this.mp3Chunks.length === 0) return;
    const blob = new Blob(this.mp3Chunks, { type: 'audio/mp3' });
    this.mp3Chunks        = [];
    this.chunksByteLength = 0;
    await this._saveChunk(blob);
  }

  async stop() {
    this.isRecording = false;
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode.port.onmessage = null;
      this.workletNode = null;
    }
    if (this.encoder) {
      const finalBuf = this.encoder.flush();
      if (finalBuf.length > 0) this.mp3Chunks.push(new Int8Array(finalBuf));
      this.encoder = null;
    }
    await this.flushChunks();
  }

  isActive() { return this.isRecording; }
}
