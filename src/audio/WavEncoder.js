import { RECORDING_CONFIG } from '../shared/constants.js';
import { saveChunk } from '../storage/RecordingStore.js';

function clamp(v) { return v < -1 ? -1 : v > 1 ? 1 : v; }

export class WavEncoder {
  constructor() {
    this.workletNode   = null;
    this.isRecording   = false;
    this.isPaused      = false;
    this.sampleRate    = 44100;
    this.buffer        = [];
    this.bufferLength  = 0;
    // Flush every ~5 seconds of stereo 16-bit PCM
    this.flushThresholdBytes = 44100 * 2 * 2 * 5;
  }

  async start(audioContext, sourceNode, onSaveChunk, onError) {
    if (this.workletNode) throw new Error('WAV recording already in progress');

    this._saveChunk  = onSaveChunk || saveChunk;
    this.sampleRate  = audioContext.sampleRate;
    this.isRecording = true;
    this.isPaused    = false;
    this.buffer      = [];
    this.bufferLength = 0;

    try {
      await audioContext.audioWorklet.addModule(
        chrome.runtime.getURL('audio/worklets/pcm-capture.js')
      );
    } catch (err) {
      this.isRecording = false;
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
      const len = left.length;
      const interleaved = new Int16Array(len * 2);
      for (let i = 0; i < len; i++) {
        const l = clamp(left[i]);
        const r = clamp(right[i]);
        interleaved[i * 2]     = l < 0 ? l * 0x8000 : l * 0x7FFF;
        interleaved[i * 2 + 1] = r < 0 ? r * 0x8000 : r * 0x7FFF;
      }
      const view = new DataView(interleaved.buffer);
      this.buffer.push(view);
      this.bufferLength += view.byteLength;
      if (this.bufferLength >= this.flushThresholdBytes) this.flushBuffer();
    };

    sourceNode.connect(this.workletNode);
    this.workletNode.connect(audioContext.destination);
    console.log('[WavEncoder] Started via AudioWorkletNode');
  }

  pause()  { if (this.isRecording && !this.isPaused) this.isPaused = true; }
  resume() { if (this.isRecording && this.isPaused)  this.isPaused = false; }

  async flushBuffer() {
    if (this.buffer.length === 0) return;
    const blob = new Blob(this.buffer, { type: 'audio/raw' });
    this.buffer = [];
    this.bufferLength = 0;
    await this._saveChunk(blob);
  }

  async stop() {
    this.isRecording = false;
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode.port.onmessage = null;
      this.workletNode = null;
    }
    await this.flushBuffer();
  }

  isActive() { return this.isRecording; }
}

export function createWavHeader(dataSize, sampleRate, numChannels = 2, bitDepth = 16) {
  const buffer = new ArrayBuffer(44);
  const view   = new DataView(buffer);
  writeStr(view, 0,  'RIFF');
  view.setUint32(4,  36 + dataSize, true);
  writeStr(view, 8,  'WAVE');
  writeStr(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1,  true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitDepth / 8), true);
  view.setUint16(32, numChannels * (bitDepth / 8), true);
  view.setUint16(34, bitDepth, true);
  writeStr(view, 36, 'data');
  view.setUint32(40, dataSize, true);
  return new Blob([view], { type: 'audio/wav' });
}

function writeStr(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}
