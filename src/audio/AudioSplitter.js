export class AudioSplitter {
  constructor() {
    this.audioContext = null;
    this.sourceNode = null;
    this.streamDestination = null;
    this.monitorGain = null;
    this._keepAliveOscillator = null;
    this._keepAliveGain = null;
    this._resumeInterval = null;
  }

  setup(stream, isDrmBypass) {
    this.audioContext = new AudioContext({ sampleRate: 44100 });

    // Some browsers (Edge Efficiency Mode, Chrome background throttling) auto-suspend
    // AudioContext in non-visible pages. Resume it immediately and whenever suspended.
    this.audioContext.resume().catch(() => {});
    this.audioContext.addEventListener('statechange', () => {
      if (this.audioContext && this.audioContext.state === 'suspended') {
        console.warn('[AudioSplitter] AudioContext suspended — forcing resume');
        this.audioContext.resume().catch(() => {});
      }
    });

    // ── Proactive resume every 10s ──
    // Edge can suspend the AudioContext without firing statechange reliably.
    // Periodically calling resume() is a belt-and-suspenders safeguard.
    this._resumeInterval = setInterval(() => {
      if (this.audioContext && this.audioContext.state === 'suspended') {
        console.warn('[AudioSplitter] Periodic check: AudioContext suspended — resuming');
        this.audioContext.resume().catch(() => {});
      }
    }, 10000);

    this.sourceNode = this.audioContext.createMediaStreamSource(stream);

    // Branch A: Passthrough to destination.
    // When using 'desktop' capture (drmBypass), the system already plays the audio. Playing it again causes echo.
    // When using 'tab' capture, Chrome mutes the tab and routes audio to this stream. We MUST play it back so the user can hear it.
    this.isDrmBypass = isDrmBypass;
    this.monitorGain = this.audioContext.createGain();
    this.monitorGain.gain.value = isDrmBypass ? 0 : 1;
    this.sourceNode.connect(this.monitorGain);
    this.monitorGain.connect(this.audioContext.destination);

    // ── Silent oscillator keep-alive ──
    // Edge Efficiency Mode considers an AudioContext "idle" if no audio processing
    // is actively happening. A 1 Hz oscillator (inaudible, near-DC) routed through
    // a zero-gain node generates continuous processing activity that prevents
    // Edge from suspending the context or killing the offscreen document.
    this._keepAliveGain = this.audioContext.createGain();
    this._keepAliveGain.gain.value = 0;
    this._keepAliveGain.connect(this.audioContext.destination);

    this._keepAliveOscillator = this.audioContext.createOscillator();
    this._keepAliveOscillator.frequency.value = 1; // 1 Hz — completely inaudible
    this._keepAliveOscillator.connect(this._keepAliveGain);
    this._keepAliveOscillator.start();

    // Branch B: To Recorder
    this.streamDestination = this.audioContext.createMediaStreamDestination();
    this.sourceNode.connect(this.streamDestination);

    return {
      recordStream: this.streamDestination.stream,
      audioContext: this.audioContext,
      sourceNode: this.sourceNode
    };
  }

  setSilentMode(silent) {
    if (this.monitorGain && !this.isDrmBypass) {
      this.monitorGain.gain.value = silent ? 0 : 1;
    }
  }

  close() {
    if (this._resumeInterval) {
      clearInterval(this._resumeInterval);
      this._resumeInterval = null;
    }
    if (this._keepAliveOscillator) {
      try { this._keepAliveOscillator.stop(); } catch (e) { /* already stopped */ }
      this._keepAliveOscillator = null;
    }
    this._keepAliveGain = null;
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
    this.sourceNode = null;
    this.streamDestination = null;
    this.monitorGain = null;
  }
}
