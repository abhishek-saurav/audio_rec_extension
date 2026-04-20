import { MESSAGES } from '../messaging/messages.js';
import { getMediaStream } from '../audio/StreamManager.js';
import { AudioSplitter } from '../audio/AudioSplitter.js';
import { RecorderEngine } from '../audio/RecorderEngine.js';
import { WavEncoder, createWavHeader } from '../audio/WavEncoder.js';
import { Mp3Encoder } from '../audio/Mp3Encoder.js';
import { clearChunks, getAllChunks, setMetadata, getMetadata, clearMetadata } from '../storage/RecordingStore.js';

let stream = null;
const splitter = new AudioSplitter();
const recorder = new RecorderEngine();
const wavEncoder = new WavEncoder();
const mp3Encoder = new Mp3Encoder();
let currentFormat = 'wav';

let keepAlivePort = null;
let heartbeatInterval = null;
let webLockResolver = null; // Resolver to release the Web Lock

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Only handle messages targeted at the offscreen document
  if (request.target !== 'offscreen') {
    return; // Don't return false — that tells Chrome to close the message channel
  }

  if (request.type === MESSAGES.START_RECORDING) {
    startRecording(request.streamId, request.drmBypass, request.audioFormat)
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error('Error starting offscreen recording:', error);
        sendResponse({ success: false, error: error.message });
      });
    return true; 
  }

  if (request.type === MESSAGES.STOP_RECORDING) {
    stopRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.type === MESSAGES.PAUSE_RECORDING) {
    try {
      if (currentFormat === 'wav') {
        wavEncoder.pause();
      } else if (currentFormat === 'mp3') {
        mp3Encoder.pause();
      } else {
        recorder.pause();
      }
      sendResponse({ success: true });
    } catch (err) {
      console.error('[Offscreen] Pause error:', err);
      sendResponse({ success: false, error: err.message });
    }
    return false; // Synchronous response
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    try {
      if (currentFormat === 'wav') {
        wavEncoder.resume();
      } else if (currentFormat === 'mp3') {
        mp3Encoder.resume();
      } else {
        recorder.resume();
      }
      sendResponse({ success: true });
    } catch (err) {
      console.error('[Offscreen] Resume error:', err);
      sendResponse({ success: false, error: err.message });
    }
    return false; // Synchronous response
  }

  if (request.type === MESSAGES.RECOVER_RECORDING) {
    recoverRecording()
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.CLEAR_RECOVERY) {
    Promise.all([clearChunks(), clearMetadata()])
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

function setupKeepAlive() {
  keepAlivePort = chrome.runtime.connect({ name: 'offscreen-keep-alive' });
  keepAlivePort.onDisconnect.addListener(() => {
    // If the service worker crashes or updates, port disconnects
    console.warn("Service worker disconnected. Auto-stopping recording.");
    stopHeartbeat();
    if (recorder.isActive() || wavEncoder.isActive() || mp3Encoder.isActive()) {
      stopRecording();
    }
  });

  // Periodic heartbeat keeps the offscreen document's event loop active.
  // Edge's Efficiency Mode can kill "idle" offscreen documents after ~60s.
  // Sending a message every 15s counts as activity and prevents that.
  heartbeatInterval = setInterval(() => {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT', target: 'background' })
      .catch(() => {});
  }, 15000);
}

function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

// ── Web Lock ──
// Acquiring a Web Lock tells the browser this page holds an important resource.
// Edge (and Chrome) won't discard/freeze a page that holds an active lock.
// We hold the lock for the entire duration of the recording session.
async function acquireWebLock() {
  if (webLockResolver) return; // Already holding a lock

  try {
    navigator.locks.request('audio-recorder-session', { mode: 'exclusive' }, (lock) => {
      console.log('[Offscreen] Web Lock acquired — page protected from discard');
      return new Promise((resolve) => {
        // Store the resolver so we can release the lock later
        webLockResolver = resolve;
      });
    });
  } catch (err) {
    // Web Locks API may not be available in all contexts — non-fatal
    console.warn('[Offscreen] Could not acquire Web Lock:', err.message);
  }
}

function releaseWebLock() {
  if (webLockResolver) {
    console.log('[Offscreen] Releasing Web Lock');
    webLockResolver();
    webLockResolver = null;
  }
}

async function startRecording(streamId, drmBypass, audioFormat = 'wav') {
  if (recorder.isActive() || wavEncoder.isActive() || mp3Encoder.isActive()) {
    throw new Error('Recording is already in progress.');
  }

  currentFormat = audioFormat;

  await clearChunks();
  await setMetadata({
    format: audioFormat,
    startTime: Date.now(),
    sampleRate: 44100 // Hardcoded for now as our splitter uses this
  });

  setupKeepAlive();
  await acquireWebLock();

  // 1. Get the source stream
  try {
    stream = await getMediaStream(streamId, drmBypass);
  } catch (err) {
    cleanupResources();
    throw err;
  }

  // If the captured tab's audio track ends unexpectedly (tab navigates, stream
  // interrupted), attempt recovery before stopping.
  stream.getTracks().forEach(track => {
    track.addEventListener('ended', () => {
      console.warn('[Offscreen] Source track ended — checking if recoverable...');
      handleTrackEnded();
    });
  });

  // 2. Set up AudioContext to prevent the "Mute" problem
  const { recordStream, audioContext, sourceNode } = splitter.setup(stream, drmBypass);

  // 3. Start MediaRecorder (with error callback for diagnostics)
  if (currentFormat === 'wav') {
    wavEncoder.start(audioContext, sourceNode, (error) => {
      console.error('[Offscreen] WavEncoder error:', error);
    });
  } else if (currentFormat === 'mp3') {
    mp3Encoder.start(audioContext, sourceNode, (error) => {
      console.error('[Offscreen] Mp3Encoder error:', error);
    });
  } else {
    recorder.start(recordStream, (error) => {
      console.error('[Offscreen] MediaRecorder error during recording:', error);
    });
  }
}

// ── Track-ended grace period ──
// When Edge suspends the AudioContext, tracks can fire 'ended' prematurely.
// We wait a short period and check if the AudioContext is actually dead
// before triggering a full stop-and-save.
async function handleTrackEnded() {
  if (!recorder.isActive() && !wavEncoder.isActive() && !mp3Encoder.isActive()) return;

  const audioCtx = splitter.audioContext;

  // If the AudioContext exists and is suspended, try to revive it
  if (audioCtx && audioCtx.state === 'suspended') {
    console.log('[Offscreen] AudioContext is suspended — attempting resume before giving up...');
    try {
      await audioCtx.resume();
      console.log('[Offscreen] AudioContext resumed successfully after track.ended');
    } catch (e) {
      console.warn('[Offscreen] AudioContext resume failed:', e.message);
    }
  }

  // Grace period: wait 2 seconds to see if the track/context recovers
  await new Promise((resolve) => setTimeout(resolve, 2000));

  // Re-check: if the stream tracks are all truly ended, stop for real
  const allTracksEnded = !stream || stream.getTracks().every(t => t.readyState === 'ended');

  if (allTracksEnded && (recorder.isActive() || wavEncoder.isActive() || mp3Encoder.isActive())) {
    console.warn('[Offscreen] All tracks confirmed ended after grace period — saving recording.');
    await stopRecording();
  } else {
    console.log('[Offscreen] Track recovered or recorder already stopped — no action needed.');
  }
}

async function stopRecording() {
  if (!recorder.isActive() && !wavEncoder.isActive() && !mp3Encoder.isActive()) {
    return;
  }
  
  if (currentFormat === 'wav') {
    await wavEncoder.stop();
  } else if (currentFormat === 'mp3') {
    await mp3Encoder.stop();
  } else {
    await recorder.stop();
  }
  await exportRecording();
  cleanupResources();
}

async function exportRecording() {
  const chunks = await getAllChunks();
  if (chunks.length === 0) return;

  let blob;
  let extension;

  if (currentFormat === 'wav') {
    const rawBlob = new Blob(chunks, { type: 'audio/raw' });
    const headerBlob = createWavHeader(rawBlob.size, 44100, 2, 16);
    blob = new Blob([headerBlob, rawBlob], { type: 'audio/wav' });
    extension = 'wav';
  } else if (currentFormat === 'mp3') {
    blob = new Blob(chunks, { type: 'audio/mpeg' });
    extension = 'mp3';
  } else {
    blob = new Blob(chunks, { type: 'audio/webm' });
    extension = 'webm';
  }

  // Sum chunk sizes for history metadata
  const totalSize = chunks.reduce((sum, chunk) => sum + (chunk.size || chunk.byteLength || 0), 0);

  // Create a blob URL. This is scoped to the extension and accessible by the SW!
  const objectUrl = URL.createObjectURL(blob);

  // Send the blob URL to the Service Worker to trigger download
  await chrome.runtime.sendMessage({
    type: MESSAGES.DOWNLOAD_RECORDING,
    target: 'background',
    url: objectUrl,
    extension: extension,
    size: totalSize
  });

  await clearChunks();
  await clearMetadata();
}

async function recoverRecording() {
  const metadata = await getMetadata();
  if (!metadata) throw new Error('No metadata found for recovery.');

  currentFormat = metadata.format;
  await exportRecording();
}

function cleanupResources() {
  stopHeartbeat();
  releaseWebLock();
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }
  splitter.close();
  if (keepAlivePort) {
    keepAlivePort.disconnect();
    keepAlivePort = null;
  }
}

