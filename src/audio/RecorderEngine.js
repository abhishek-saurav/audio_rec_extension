import { RECORDING_CONFIG } from '../shared/constants.js';
import { saveChunk } from '../storage/RecordingStore.js';

export class RecorderEngine {
  constructor() {
    this.mediaRecorder = null;
    this._stoppingIntentionally = false;
  }

  start(stream, onSaveChunk, onError) {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      throw new Error("Recording already in progress");
    }

    this._stoppingIntentionally = false;
    this._saveChunk = onSaveChunk || saveChunk;

    this.mediaRecorder = new MediaRecorder(stream, {
      mimeType: RECORDING_CONFIG.MIME_TYPE
    });

    this.mediaRecorder.ondataavailable = async (event) => {
      if (event.data && event.data.size > 0) {
        await this._saveChunk(event.data);
      }
    };

    // ── Error handler ──
    // MediaRecorder can encounter errors (codec failure, stream issues, etc.)
    // Log them and forward to the caller for handling decisions.
    this.mediaRecorder.onerror = (event) => {
      const error = event.error || new Error('Unknown MediaRecorder error');
      console.error('[RecorderEngine] MediaRecorder error:', error.name, error.message);
      if (typeof onError === 'function') {
        onError(error);
      }
    };

    // ── Unexpected stop detection ──
    // If MediaRecorder stops without us calling stop(), log it for diagnostics.
    this.mediaRecorder.addEventListener('stop', () => {
      if (!this._stoppingIntentionally) {
        console.warn('[RecorderEngine] MediaRecorder stopped unexpectedly (not user-initiated)');
      }
    });

    // Use safety timeslice to periodically persist chunks to IndexedDB
    this.mediaRecorder.start(RECORDING_CONFIG.TIMESLICE_MS);
    console.log('[RecorderEngine] Started. State:', this.mediaRecorder.state);
  }

  pause() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.pause();
    }
  }

  resume() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
    }
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
        resolve();
        return;
      }
      this._stoppingIntentionally = true;
      this.mediaRecorder.onstop = () => {
        resolve();
      };
      // If paused, resume first so the final chunk is flushed
      if (this.mediaRecorder.state === 'paused') {
        this.mediaRecorder.resume();
      }
      this.mediaRecorder.stop();
    });
  }

  isPaused() {
    return this.mediaRecorder && this.mediaRecorder.state === 'paused';
  }

  isActive() {
    return this.mediaRecorder && this.mediaRecorder.state !== 'inactive';
  }
}

