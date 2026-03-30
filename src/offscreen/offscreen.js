import { MESSAGES } from '../messaging/messages.js';
import { getMediaStream } from '../audio/StreamManager.js';
import { AudioSplitter } from '../audio/AudioSplitter.js';
import { RecorderEngine } from '../audio/RecorderEngine.js';
import { clearChunks, getAllChunks } from '../storage/RecordingStore.js';

let stream = null;
const splitter = new AudioSplitter();
const recorder = new RecorderEngine();
let keepAlivePort = null;
let heartbeatInterval = null;
let webLockResolver = null; // Resolver to release the Web Lock

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Only handle messages targeted at the offscreen document
  if (request.target !== 'offscreen') {
    return; // Don't return false — that tells Chrome to close the message channel
  }

  if (request.type === MESSAGES.START_RECORDING) {
    startRecording(request.streamId, request.drmBypass)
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
      console.log('[Offscreen] Pausing recorder. MediaRecorder state:', recorder.mediaRecorder?.state);
      recorder.pause();
      console.log('[Offscreen] Paused. New state:', recorder.mediaRecorder?.state);
      sendResponse({ success: true });
    } catch (err) {
      console.error('[Offscreen] Pause error:', err);
      sendResponse({ success: false, error: err.message });
    }
    return false; // Synchronous response
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    try {
      console.log('[Offscreen] Resuming recorder. MediaRecorder state:', recorder.mediaRecorder?.state);
      recorder.resume();
      console.log('[Offscreen] Resumed. New state:', recorder.mediaRecorder?.state);
      sendResponse({ success: true });
    } catch (err) {
      console.error('[Offscreen] Resume error:', err);
      sendResponse({ success: false, error: err.message });
    }
    return false; // Synchronous response
  }
});

function setupKeepAlive() {
  keepAlivePort = chrome.runtime.connect({ name: 'offscreen-keep-alive' });
  keepAlivePort.onDisconnect.addListener(() => {
    // If the service worker crashes or updates, port disconnects
    console.warn("Service worker disconnected. Auto-stopping recording.");
    stopHeartbeat();
    if (recorder.isActive()) {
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

async function startRecording(streamId, drmBypass) {
  if (recorder.isActive()) {
    throw new Error('Recording is already in progress.');
  }

  await clearChunks();
  setupKeepAlive();
  await acquireWebLock();

  // 1. Get the source stream
  stream = await getMediaStream(streamId, drmBypass);

  // If the captured tab's audio track ends unexpectedly (tab navigates, stream
  // interrupted), attempt recovery before stopping.
  stream.getTracks().forEach(track => {
    track.addEventListener('ended', () => {
      console.warn('[Offscreen] Source track ended — checking if recoverable...');
      handleTrackEnded();
    });
  });

  // 2. Set up AudioContext to prevent the "Mute" problem
  const { recordStream, audioContext } = splitter.setup(stream, drmBypass);

  // 3. Start MediaRecorder (with error callback for diagnostics)
  recorder.start(recordStream, (error) => {
    console.error('[Offscreen] MediaRecorder error during recording:', error);
    // Don't auto-stop on error — the MediaRecorder may recover on its own.
    // If the error is fatal, the 'stop' event will fire and we'll handle it there.
  });
}

// ── Track-ended grace period ──
// When Edge suspends the AudioContext, tracks can fire 'ended' prematurely.
// We wait a short period and check if the AudioContext is actually dead
// before triggering a full stop-and-save.
async function handleTrackEnded() {
  if (!recorder.isActive()) return;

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

  if (allTracksEnded && recorder.isActive()) {
    console.warn('[Offscreen] All tracks confirmed ended after grace period — saving recording.');
    await stopRecording();
  } else {
    console.log('[Offscreen] Track recovered or recorder already stopped — no action needed.');
  }
}

async function stopRecording() {
  if (!recorder.isActive()) {
    return;
  }
  
  await recorder.stop();
  await exportRecording();
  cleanupResources();
}

async function exportRecording() {
  const chunks = await getAllChunks();
  if (chunks.length === 0) return;

  const blob = new Blob(chunks, { type: 'audio/webm' });
  
  // Convert blob to a data URL so it can cross the context boundary.
  // Object URLs (blob:...) are scoped to the document that created them
  // and cannot be accessed by the service worker or chrome.downloads API.
  const dataUrl = await blobToDataUrl(blob);
  
  // Send the data URL to the Service Worker to trigger download
  await chrome.runtime.sendMessage({
    type: MESSAGES.DOWNLOAD_RECORDING,
    target: 'background',
    url: dataUrl
  });

  await clearChunks();
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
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

