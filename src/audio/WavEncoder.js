import { RECORDING_CONFIG } from '../shared/constants.js';
import { saveChunk } from '../storage/RecordingStore.js';

export class WavEncoder {
  constructor() {
    this.processor = null;
    this.isRecording = false;
    this.isPaused = false;
    
    this.buffer = [];
    this.bufferLength = 0;
    this.sampleRate = 44100;
    
    // ~5 seconds flush target
    this.flushThresholdBytes = 44100 * 2 * 2 * 5; 
  }

  start(audioContext, sourceNode, onSaveChunk, onError) {
    if (this.processor) {
      throw new Error("WAV Recording already in progress");
    }

    this._saveChunk = onSaveChunk || saveChunk;
    this.sampleRate = audioContext.sampleRate;
    this.isRecording = true;
    this.isPaused = false;

    this.buffer = [];
    this.bufferLength = 0;

    // Use ScriptProcessorNode. Deprecated but highly reliable in extension offscreen docs.
    // 4096 frames per buffer, 2 input channels, 2 output channels
    this.processor = audioContext.createScriptProcessor(4096, 2, 2);
    
    this.processor.onaudioprocess = (e) => {
      if (!this.isRecording || this.isPaused) return;

      const inputL = e.inputBuffer.getChannelData(0);
      const inputR = e.inputBuffer.getChannelData(1);
      
      const length = inputL.length;
      const interleaved = new Int16Array(length * 2);

      for (let i = 0; i < length; i++) {
        // Clamp and convert left channel to 16-bit PCM
        let sampleL = Math.max(-1, Math.min(1, inputL[i]));
        interleaved[i * 2] = sampleL < 0 ? sampleL * 0x8000 : sampleL * 0x7FFF;

        // Clamp and convert right channel to 16-bit PCM
        let sampleR = Math.max(-1, Math.min(1, inputR[i]));
        interleaved[i * 2 + 1] = sampleR < 0 ? sampleR * 0x8000 : sampleR * 0x7FFF;
      }

      const view = new DataView(interleaved.buffer);
      this.buffer.push(view);
      this.bufferLength += view.byteLength;

      if (this.bufferLength >= this.flushThresholdBytes) {
        this.flushBuffer();
      }
    };

    sourceNode.connect(this.processor);
    this.processor.connect(audioContext.destination);
    
    console.log('[WavEncoder] Started Native PCM Chunking. State: recording');
  }

  pause() {
    if (this.isRecording && !this.isPaused) {
      this.isPaused = true;
    }
  }

  resume() {
    if (this.isRecording && this.isPaused) {
      this.isPaused = false;
    }
  }

  async flushBuffer() {
    if (this.buffer.length === 0) return;
    
    // Stitch the current chunks and push to IndexedDB
    const blob = new Blob(this.buffer, { type: 'audio/raw' });
    this.buffer = [];
    this.bufferLength = 0;
    
    await this._saveChunk(blob);
  }

  stop() {
    return new Promise(async (resolve) => {
      if (!this.processor) {
        resolve();
        return;
      }
      this.isRecording = false;
      this.processor.disconnect();
      this.processor = null;
      
      // Flush anything remaining
      await this.flushBuffer();
      resolve();
    });
  }

  isActive() {
    return this.isRecording;
  }
}

// Helper function to build a standard 44-byte WAV header
export function createWavHeader(dataSize, sampleRate, numChannels = 2, bitDepth = 16) {
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true); // chunk size
  writeString(view, 8, 'WAVE');

  // FMT sub-chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // Subchunk1Size
  view.setUint16(20, 1, true); // AudioFormat (1 = PCM)
  view.setUint16(22, numChannels, true); // NumChannels
  view.setUint32(24, sampleRate, true); // SampleRate
  view.setUint32(28, sampleRate * numChannels * (bitDepth / 8), true); // ByteRate
  view.setUint16(32, numChannels * (bitDepth / 8), true); // BlockAlign
  view.setUint16(34, bitDepth, true); // BitsPerSample

  // data sub-chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true); // Subchunk2Size

  return new Blob([view], { type: 'audio/wav' });
}

function writeString(view, offset, string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}
