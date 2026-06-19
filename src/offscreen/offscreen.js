import { MESSAGES } from '../messaging/messages.js';
import { getMediaStream } from '../audio/StreamManager.js';
import { AudioSplitter } from '../audio/AudioSplitter.js';
import { RecorderEngine } from '../audio/RecorderEngine.js';
import { WavEncoder, createWavHeader } from '../audio/WavEncoder.js';
import { Mp3Encoder } from '../audio/Mp3Encoder.js';
import {
  clearChunks, getAllChunks, clearMetadata, saveChunk,
  setMetadata, getOrphanedSessions,
} from '../storage/RecordingStore.js';

// Map<tabId, SessionResources>
const sessions = new Map();

let keepAlivePort = null;
let heartbeatInterval = null;
let webLockResolver = null;

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.target !== 'offscreen') return;

  if (request.type === MESSAGES.START_RECORDING) {
    const { tabId, streamId, drmBypass, audioFormat, continueMode, originalTabId, tabUrl, tabTitle } = request;
    startSession(tabId, streamId, drmBypass, audioFormat, continueMode, originalTabId, tabUrl, tabTitle)
      .then(() => sendResponse({ success: true }))
      .catch(err => {
        console.error('[Offscreen] Start failed:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.type === MESSAGES.STOP_RECORDING) {
    stopSession(request.tabId)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.PAUSE_RECORDING) {
    const sess = sessions.get(request.tabId);
    if (!sess) { sendResponse({ success: false, error: 'Session not found' }); return false; }
    try {
      if (sess.format === 'wav') sess.wavEncoder.pause();
      else if (sess.format === 'mp3') sess.mp3Encoder.pause();
      else sess.recorder.pause();
      sendResponse({ success: true });
    } catch (err) { sendResponse({ success: false, error: err.message }); }
    return false;
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    const sess = sessions.get(request.tabId);
    if (!sess) { sendResponse({ success: false, error: 'Session not found' }); return false; }
    try {
      if (sess.format === 'wav') sess.wavEncoder.resume();
      else if (sess.format === 'mp3') sess.mp3Encoder.resume();
      else sess.recorder.resume();
      sendResponse({ success: true });
    } catch (err) { sendResponse({ success: false, error: err.message }); }
    return false;
  }

  if (request.type === MESSAGES.TOGGLE_PLAYBACK_MUTE) {
    const sess = sessions.get(request.tabId);
    if (!sess) { sendResponse({ success: false }); return false; }
    const newMuted = !sess.playbackMuted;
    sess.playbackMuted = newMuted;
    sess.splitter.setSilentMode(newMuted);
    sendResponse({ success: true, muted: newMuted });
    return false;
  }

  if (request.type === MESSAGES.RECOVER_RECORDING) {
    recoverAllSessions()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.CLEAR_RECOVERY) {
    Promise.all([clearChunks(), clearMetadata()])
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

// ── Keep-alive / Web Lock ──

function ensureKeepAlive() {
  if (keepAlivePort) return;
  keepAlivePort = chrome.runtime.connect({ name: 'offscreen-keep-alive' });
  keepAlivePort.onDisconnect.addListener(() => {
    console.warn('[Offscreen] SW disconnected — stopping all sessions');
    keepAlivePort = null;
    stopHeartbeat();
    for (const tabId of [...sessions.keys()]) {
      stopSession(tabId).catch(() => {});
    }
  });
  heartbeatInterval = setInterval(() => {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT', target: 'background' }).catch(() => {});
  }, 15000);
}

function releaseKeepAliveIfIdle() {
  if (sessions.size > 0) return;
  stopHeartbeat();
  releaseWebLock();
  if (keepAlivePort) { keepAlivePort.disconnect(); keepAlivePort = null; }
}

function stopHeartbeat() {
  if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
}

async function ensureWebLock() {
  if (webLockResolver) return;
  try {
    navigator.locks.request('audio-recorder-session', { mode: 'exclusive' }, () =>
      new Promise(resolve => { webLockResolver = resolve; })
    );
  } catch (err) {
    console.warn('[Offscreen] Web Lock unavailable:', err.message);
  }
}

function releaseWebLock() {
  if (webLockResolver) { webLockResolver(); webLockResolver = null; }
}

// ── Session lifecycle ──

const AUDIO_CTX_LIMIT = 6; // Chrome caps AudioContexts per document at ~6

async function startSession(tabId, streamId, drmBypass, audioFormat = 'wav', continueMode = false, originalTabId = null, tabUrl = '', tabTitle = '') {
  if (sessions.has(tabId)) throw new Error(`Session for tab ${tabId} already active`);

  if (audioFormat === 'wav' || audioFormat === 'mp3') {
    const audioCtxCount = [...sessions.values()].filter(s => s.format === 'wav' || s.format === 'mp3').length;
    if (audioCtxCount >= AUDIO_CTX_LIMIT) {
      throw new Error(`Max ${AUDIO_CTX_LIMIT} concurrent WAV/MP3 recordings reached (browser AudioContext limit). Switch to WebM to record more tabs simultaneously.`);
    }
  }

  // In continue mode, preserve existing chunks under the original tab's key
  const storeTabId = (continueMode && originalTabId) ? String(originalTabId) : String(tabId);
  const onSave = (chunk) => saveChunk(storeTabId, chunk);

  if (!continueMode) {
    await clearChunks(storeTabId);
    await setMetadata(storeTabId, { format: audioFormat, startTime: Date.now(), sampleRate: 44100, tabUrl, tabTitle });
  }

  ensureKeepAlive();
  await ensureWebLock();

  let stream;
  try {
    stream = await getMediaStream(streamId, drmBypass);
  } catch (err) {
    if (!continueMode) {
      await clearChunks(storeTabId);
      await clearMetadata(storeTabId);
    }
    releaseKeepAliveIfIdle();
    throw err;
  }

  const splitter = new AudioSplitter();
  const recorder = new RecorderEngine();
  const wavEncoder = new WavEncoder();
  const mp3Encoder = new Mp3Encoder();

  stream.getTracks().forEach(track => {
    track.addEventListener('ended', () => handleTrackEnded(tabId));
  });

  const { recordStream, audioContext, sourceNode } = splitter.setup(stream, drmBypass);

  // storeTabId ensures new chunks land under the original session's key when continuing,
  // so exportSession merges both the pre-crash and post-continue audio into one file.
  sessions.set(tabId, { stream, splitter, recorder, wavEncoder, mp3Encoder, format: audioFormat, tabIdStr: storeTabId });

  if (audioFormat === 'wav') {
    await wavEncoder.start(audioContext, sourceNode, onSave, err => console.error('[Offscreen] WavEncoder error:', err));
  } else if (audioFormat === 'mp3') {
    await mp3Encoder.start(audioContext, sourceNode, onSave, err => console.error('[Offscreen] Mp3Encoder error:', err));
  } else {
    recorder.start(recordStream, onSave, err => console.error('[Offscreen] MediaRecorder error:', err));
  }
}

async function handleTrackEnded(tabId) {
  const sess = sessions.get(tabId);
  if (!sess) return;

  const audioCtx = sess.splitter.audioContext;
  if (audioCtx?.state === 'suspended') {
    try { await audioCtx.resume(); } catch {}
  }

  await new Promise(resolve => setTimeout(resolve, 2000));

  const { stream } = sess;
  const allEnded = !stream || stream.getTracks().every(t => t.readyState === 'ended');

  if (allEnded && sessions.has(tabId)) {
    console.warn(`[Offscreen] Tab ${tabId} tracks ended — saving recording.`);
    await stopSession(tabId);
  }
}

async function stopSession(tabId) {
  const sess = sessions.get(tabId);
  if (!sess) return;

  sessions.delete(tabId);

  const { stream, splitter, recorder, wavEncoder, mp3Encoder, format, tabIdStr } = sess;

  try {
    if (format === 'wav') await wavEncoder.stop();
    else if (format === 'mp3') await mp3Encoder.stop();
    else await recorder.stop();

    await exportSession(tabId, tabIdStr, format);
  } finally {
    if (stream) stream.getTracks().forEach(t => t.stop());
    splitter.close();
    releaseKeepAliveIfIdle();
  }
}

async function exportSession(tabId, tabIdStr, format) {
  const chunks = await getAllChunks(tabIdStr);
  if (chunks.length === 0) return;

  let blob, extension;

  if (format === 'wav') {
    const rawBlob = new Blob(chunks, { type: 'audio/raw' });
    const headerBlob = createWavHeader(rawBlob.size, 44100, 2, 16);
    blob = new Blob([headerBlob, rawBlob], { type: 'audio/wav' });
    extension = 'wav';
  } else if (format === 'mp3') {
    blob = new Blob(chunks, { type: 'audio/mpeg' });
    extension = 'mp3';
  } else {
    blob = new Blob(chunks, { type: 'audio/webm' });
    extension = 'webm';
  }

  const totalSize = chunks.reduce((sum, c) => sum + (c.size || c.byteLength || 0), 0);
  const objectUrl = URL.createObjectURL(blob);

  await chrome.runtime.sendMessage({
    type: MESSAGES.DOWNLOAD_RECORDING,
    target: 'background',
    tabId,
    url: objectUrl,
    extension,
    size: totalSize,
  });

  await clearChunks(tabIdStr);
  await clearMetadata(tabIdStr);
}

async function recoverAllSessions() {
  const orphaned = await getOrphanedSessions();
  if (orphaned.length === 0) throw new Error('No orphaned sessions found.');
  for (const { tabId, metadata } of orphaned) {
    await exportSession(tabId, String(tabId), metadata?.format || 'webm');
  }
}
