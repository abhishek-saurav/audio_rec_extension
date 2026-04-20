import * as lamejs from '@breezystack/lamejs';
import { saveChunk } from '../storage/RecordingStore.js';

export class Mp3Encoder {
  constructor() {
    this.processor = null;
    this.encoder = null;
    this.isRecording = false;
    this.isPaused = false;
    this.sampleRate = 44100;
    this.bitrate = 128; // Standard bitrate
    this.channels = 2; // Stereo
    
    this.mp3Chunks = [];
    this.chunksByteLength = 0;
    
    // Periodically flush every ~5 seconds.
    // 128kbps = 16kB/s. 5s = 80kB.
    this.flushThresholdBytes = 80 * 1024; 
  }

  start(audioContext, sourceNode, onSaveChunk, onError) {
    if (this.processor) {
      throw new Error("MP3 Recording already in progress");
    }

    this._saveChunk = onSaveChunk || saveChunk;
    this.sampleRate = audioContext.sampleRate;
    this.isRecording = true;
    this.isPaused = false;
    this.mp3Chunks = [];
    this.chunksByteLength = 0;

    // Initialize lamejs encoder
    // Mp3Encoder(channels, samplerate, bitrate)
    this.encoder = new lamejs.Mp3Encoder(this.channels, this.sampleRate, this.bitrate);

    // 4096 frames per buffer, 2 input channels, 2 output channels
    this.processor = audioContext.createScriptProcessor(4096, this.channels, this.channels);
    
    this.processor.onaudioprocess = (e) => {
      if (!this.isRecording || this.isPaused) return;

      const inputL = e.inputBuffer.getChannelData(0);
      const inputR = e.inputBuffer.getChannelData(1);
      
      const leftInt16 = this.float32ToInt16(inputL);
      const rightInt16 = this.float32ToInt16(inputR);

      // encodeBuffer takes left and right Int16Arrays
      const mp3Buf = this.encoder.encodeBuffer(leftInt16, rightInt16);
      
      if (mp3Buf.length > 0) {
        this.mp3Chunks.push(new Int8Array(mp3Buf));
        this.chunksByteLength += mp3Buf.length;
        
        if (this.chunksByteLength >= this.flushThresholdBytes) {
          this.flushChunks();
        }
      }
    };

    sourceNode.connect(this.processor);
    this.processor.connect(audioContext.destination);
    
    console.log('[Mp3Encoder] Started MP3 encoding. State: recording');
  }

  float32ToInt16(buffer) {
    let l = buffer.length;
    let buf = new Int16Array(l);
    while (l--) {
      let s = Math.max(-1, Math.min(1, buffer[l]));
      buf[l] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return buf;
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

  async flushChunks() {
    if (this.mp3Chunks.length === 0) return;
    
    const blob = new Blob(this.mp3Chunks, { type: 'audio/mp3' });
    this.mp3Chunks = [];
    this.chunksByteLength = 0;
    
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
      
      // Flush the internal lamejs buffer remaining
      const finalBuf = this.encoder.flush();
      if (finalBuf.length > 0) {
        this.mp3Chunks.push(new Int8Array(finalBuf));
      }

      // Flush all remaining chunks to store
      await this.flushChunks();
      
      this.encoder = null;
      resolve();
    });
  }

  isActive() {
    return this.isRecording;
  }
}
