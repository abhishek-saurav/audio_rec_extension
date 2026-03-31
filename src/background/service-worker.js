import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES } from '../shared/constants.js';

let recordingState = RECORDING_STATES.INACTIVE;

// ── Alarm-based SW keep-alive ──
// Chrome MV3 service workers can be killed (memory pressure, older Chrome versions)
// even with an open port. A periodic alarm ensures the SW stays awake during recording.
const KEEP_ALIVE_ALARM = 'recorder-keep-alive';

// ── Recover state on service worker restart ──
// If the SW was killed and restarted, restore the recording state from session storage.
// This allows us to detect that a recording was interrupted and notify the user.
(async () => {
  try {
    const data = await chrome.storage.session.get(['recordingState', 'recordedTabId']);
    if (data.recordingState && data.recordingState !== RECORDING_STATES.INACTIVE) {
      console.warn('[SW] Restarted while recording was active. Previous state:', data.recordingState);
      // Recording was in progress but the SW was killed — the offscreen doc is gone.
      // Mark as interrupted and notify user via badge.
      recordingState = RECORDING_STATES.INACTIVE;
      await chrome.storage.session.set({ recordingState: RECORDING_STATES.INACTIVE });
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#FF4444' });
    }
  } catch (e) {
    // storage.session may not exist — non-fatal
  }
})();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEP_ALIVE_ALARM) {
    // Executing code resets the SW idle timer.
    // If somehow the SW restarted and lost state, reset the alarm.
    if (recordingState === RECORDING_STATES.INACTIVE) {
      chrome.alarms.clear(KEEP_ALIVE_ALARM);
    }
  }
});
const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';

// ── Auto-pause state ──
let recordedTabId = null;       // The tab we're capturing
let autoPauseEnabled = false;   // User preference
let autoSaveEnabled = false;    // User preference
let isAutoPaused = false;       // True when we auto-paused (vs user-paused)

// ── Context menu IDs ──
const MENU_START = 'recorder-start';
const MENU_STOP = 'recorder-stop';
const MENU_PAUSE = 'recorder-pause';
const MENU_RESUME = 'recorder-resume';
let contextMenusReady = false;

// Edge does NOT support 'tab' context (Chrome-only). Detect the browser and
// fall back to 'action' context so the menus appear on the extension icon.
// Without this, onInstalled fails and the SW crashes on every update() call.
const isEdge = navigator.userAgent.includes('Edg/');
const menuContext = isEdge ? ['action'] : ['tab'];

// Create context menu items on install/update
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_START,
      title: '🎙️ Start Recording This Tab',
      contexts: menuContext,
      visible: true,
    });
    chrome.contextMenus.create({
      id: MENU_PAUSE,
      title: '⏸️ Pause Recording',
      contexts: menuContext,
      visible: false,
    });
    chrome.contextMenus.create({
      id: MENU_RESUME,
      title: '▶️ Resume Recording',
      contexts: menuContext,
      visible: false,
    });
    chrome.contextMenus.create({
      id: MENU_STOP,
      title: '⏹️ Stop Recording',
      contexts: menuContext,
      visible: false,
    }, () => {
      // All menus created — safe to update them now
      contextMenusReady = true;
      if (chrome.runtime.lastError) {
        console.warn('[SW] Context menu creation error:', chrome.runtime.lastError.message);
      }
    });
  });
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
  switch (info.menuItemId) {
    case MENU_START:
      startRecording(false /* drmBypass */, autoPauseEnabled)
        .catch((err) => console.error('[ContextMenu] Start failed:', err));
      break;
    case MENU_STOP:
      stopRecording()
        .catch((err) => console.error('[ContextMenu] Stop failed:', err));
      break;
    case MENU_PAUSE:
      isAutoPaused = false;
      pauseRecording()
        .catch((err) => console.error('[ContextMenu] Pause failed:', err));
      break;
    case MENU_RESUME:
      isAutoPaused = false;
      resumeRecording()
        .catch((err) => console.error('[ContextMenu] Resume failed:', err));
      break;
  }
});

// Keep-alive port from the offscreen document
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'offscreen-keep-alive') {
    port.onDisconnect.addListener(() => {
      console.warn('[SW] Offscreen keep-alive port disconnected. Recording State:', recordingState);
      chrome.alarms.clear(KEEP_ALIVE_ALARM);

      // If we were actively recording when the offscreen doc died, that's an
      // unexpected interruption. Notify the user via badge.
      if (recordingState === RECORDING_STATES.RECORDING || recordingState === RECORDING_STATES.PAUSED) {
        console.error('[SW] Recording was interrupted! Offscreen document was killed.');
        chrome.action.setBadgeText({ text: '!' });
        chrome.action.setBadgeBackgroundColor({ color: '#FF4444' });
      }

      cleanupSession();
      setRecordingState(RECORDING_STATES.INACTIVE);
    });
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Only handle messages targeted at the background, or without a target (from popup/content)
  if (request.target && request.target !== 'background') {
    return; // Don't return false — that tells Chrome to close the message channel
  }

  if (request.type === MESSAGES.START_RECORDING) {
    startRecording(request.drmBypass, request.autoPause, request.audioFormat, request.autoSave)
      .then(() => sendResponse({ success: true }))
      .catch((err) => {
        console.error('Failed to start recording:', err);
        cleanupSession();
        setRecordingState(RECORDING_STATES.INACTIVE);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.type === MESSAGES.STOP_RECORDING) {
    stopRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error("Failed to stop recording:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  if (request.type === MESSAGES.GET_RECORDING_STATE) {
    sendResponse({ 
      state: recordingState,
      autoPauseEnabled,
      isAutoPaused,
    });
    return false;
  }

  if (request.type === MESSAGES.PAUSE_RECORDING) {
    isAutoPaused = false; // Manual pause
    pauseRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error("Failed to pause:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    isAutoPaused = false; // Manual resume
    resumeRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error("Failed to resume:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // ── Media monitoring messages from the content script ──
  if (request.type === MESSAGES.MEDIA_PAUSED) {
    handleMediaPaused(sender);
    return false;
  }

  if (request.type === MESSAGES.MEDIA_PLAYING) {
    handleMediaPlaying(sender);
    return false;
  }

  if (request.type === 'OFFSCREEN_HEARTBEAT') {
    // Keep-alive ping from the offscreen document — no action needed.
    sendResponse({ alive: true });
    return false;
  }

  // ── Toggle auto-pause setting ──
  if (request.type === 'SET_AUTO_PAUSE') {
    autoPauseEnabled = !!request.enabled;
    console.log('[SW] Auto-pause set to:', autoPauseEnabled);
    sendResponse({ success: true });
    return false;
  }

  if (request.type === MESSAGES.DOWNLOAD_RECORDING) {
    chrome.downloads.download({
      url: request.url,
      filename: `recording_${new Date().getTime()}.${request.extension || 'webm'}`,
      saveAs: !autoSaveEnabled
    }, () => {
      closeOffscreenDocument();
    });
    return false;
  }
});

// ── Media event handlers ──

function handleMediaPaused(sender) {
  if (!autoPauseEnabled) return;
  if (recordingState !== RECORDING_STATES.RECORDING) return;
  
  // Only react to events from the tab we're recording
  if (!sender.tab || sender.tab.id !== recordedTabId) return;
  
  console.log('[SW] Media paused on recorded tab — auto-pausing recording');
  isAutoPaused = true;
  
  pauseRecording().catch((err) => {
    console.error('[SW] Auto-pause failed:', err);
    isAutoPaused = false;
  });
}

function handleMediaPlaying(sender) {
  if (!autoPauseEnabled) return;
  if (recordingState !== RECORDING_STATES.PAUSED) return;
  if (!isAutoPaused) return; // Don't auto-resume if user manually paused
  
  // Only react to events from the tab we're recording
  if (!sender.tab || sender.tab.id !== recordedTabId) return;
  
  console.log('[SW] Media resumed on recorded tab — auto-resuming recording');
  isAutoPaused = false;
  
  resumeRecording().catch((err) => {
    console.error('[SW] Auto-resume failed:', err);
  });
}

// ── Recording lifecycle ──

async function startRecording(drmBypass, autoPause, audioFormat, autoSave) {
  // Fetch defaults from storage if not provided (e.g., from context menu)
  const prefs = await chrome.storage.local.get({
    audioFormat: 'wav',
    autoSave: false
  });

  const format = audioFormat || prefs.audioFormat;
  const saveAuto = (autoSave === undefined) ? prefs.autoSave : !!autoSave;

  setRecordingState(RECORDING_STATES.STARTING);
  autoPauseEnabled = !!autoPause;
  autoSaveEnabled = saveAuto;
  isAutoPaused = false;

  try {
    // 0. Ensure we start clean by closing any zombie offscreen documents
    await closeOffscreenDocument();

    // 1. Ensure Offscreen Document exists
    await setupOffscreenDocument();

    // 2. Get the active tab
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) {
      throw new Error('No active tab found to capture.');
    }
    const tab = tabs[0];
    recordedTabId = tab.id;

    // 3. Get the stream ID
    let streamId;
    if (drmBypass) {
      streamId = await new Promise((resolve, reject) => {
        chrome.desktopCapture.chooseDesktopMedia(['screen', 'window', 'tab'], tab, (id) => {
          if (chrome.runtime.lastError) {
            return reject(new Error(chrome.runtime.lastError.message));
          }
          if (!id) {
            return reject(new Error('User canceled screen capture.'));
          }
          resolve(id);
        });
      });
    } else {
      streamId = await new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
          if (chrome.runtime.lastError) {
            return reject(new Error(chrome.runtime.lastError.message));
          }
          resolve(id);
        });
      });
    }

    if (!streamId) {
      throw new Error('Could not get media stream ID.');
    }

    const offscreenResp = await chrome.runtime.sendMessage({
      type: MESSAGES.START_RECORDING,
      target: 'offscreen',
      streamId: streamId,
      drmBypass: drmBypass,
      audioFormat: format
    });

    if (!offscreenResp || !offscreenResp.success) {
      throw new Error((offscreenResp && offscreenResp.error) || 'Offscreen failed to start recording.');
    }

    // 5. Inject media monitor content script if auto-pause is enabled
    if (autoPauseEnabled) {
      await injectMediaMonitor(tab.id);
    }

    setRecordingState(RECORDING_STATES.RECORDING);
    chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.4 }); // fires every ~24s
  } catch (err) {
    cleanupSession();
    setRecordingState(RECORDING_STATES.INACTIVE);
    await closeOffscreenDocument();
    throw err;
  }
}

async function stopRecording() {
  if (recordingState === RECORDING_STATES.INACTIVE) return;

  chrome.alarms.clear(KEEP_ALIVE_ALARM);

  // Clean up content script before stopping
  await removeMediaMonitor();

  // Signal the offscreen document to stop
  await chrome.runtime.sendMessage({
    type: MESSAGES.STOP_RECORDING,
    target: 'offscreen'
  });

  cleanupSession();
  setRecordingState(RECORDING_STATES.INACTIVE);
}

async function pauseRecording() {
  if (recordingState !== RECORDING_STATES.RECORDING) {
    throw new Error('Not currently recording.');
  }

  const resp = await chrome.runtime.sendMessage({
    type: MESSAGES.PAUSE_RECORDING,
    target: 'offscreen'
  });

  console.log('[SW] Pause response from offscreen:', resp);

  if (resp && !resp.success) {
    throw new Error(resp.error || 'Offscreen failed to pause.');
  }

  setRecordingState(RECORDING_STATES.PAUSED);
}

async function resumeRecording() {
  if (recordingState !== RECORDING_STATES.PAUSED) {
    throw new Error('Not currently paused.');
  }

  const resp = await chrome.runtime.sendMessage({
    type: MESSAGES.RESUME_RECORDING,
    target: 'offscreen'
  });

  console.log('[SW] Resume response from offscreen:', resp);

  if (resp && !resp.success) {
    throw new Error(resp.error || 'Offscreen failed to resume.');
  }

  setRecordingState(RECORDING_STATES.RECORDING);
}

// ── Content script injection ──

async function injectMediaMonitor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/media-monitor.js'],
    });
    console.log('[SW] Media monitor injected into tab', tabId);
  } catch (err) {
    console.warn('[SW] Could not inject media monitor:', err.message);
    // Non-fatal — auto-pause just won't work for this tab
  }
}

async function removeMediaMonitor() {
  if (!recordedTabId) return;
  try {
    await chrome.tabs.sendMessage(recordedTabId, { type: 'CLEANUP_MEDIA_MONITOR' });
  } catch (e) {
    // Tab may have been closed
  }
}

// ── Offscreen document management ──

async function setupOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });

  if (existingContexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['USER_MEDIA'],
    justification: 'Recording tab audio'
  });
}

async function closeOffscreenDocument() {
  try {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });

    if (existingContexts.length > 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch (e) {
    console.warn('Error closing offscreen document:', e);
  }
}

// ── State management ──

function cleanupSession() {
  recordedTabId = null;
  isAutoPaused = false;
}

function setRecordingState(newState) {
  recordingState = newState;

  // Persist state to session storage for SW restart recovery
  chrome.storage.session.set({
    recordingState: newState,
    recordedTabId,
  }).catch(() => {});

  // Clear the "interrupted" badge when transitioning to a known-good state
  if (newState === RECORDING_STATES.RECORDING || newState === RECORDING_STATES.INACTIVE) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }

  chrome.runtime.sendMessage({
    type: MESSAGES.RECORDING_STATE,
    state: newState,
    isAutoPaused,
  }).catch(() => {});

  // Update context menu visibility based on new state
  updateContextMenus(newState);
}

function updateContextMenus(state) {
  // Don't attempt updates if menus were never created (e.g. Edge first run)
  if (!contextMenusReady) return;

  const isInactive = state === RECORDING_STATES.INACTIVE;
  const isRecording = state === RECORDING_STATES.RECORDING;
  const isPaused = state === RECORDING_STATES.PAUSED;

  // chrome.contextMenus.update() is callback-based — errors are async and
  // bypass try-catch. Use a callback to swallow errors silently.
  const noop = () => { if (chrome.runtime.lastError) { /* swallow */ } };
  chrome.contextMenus.update(MENU_START, { visible: isInactive }, noop);
  chrome.contextMenus.update(MENU_STOP, { visible: isRecording || isPaused }, noop);
  chrome.contextMenus.update(MENU_PAUSE, { visible: isRecording }, noop);
  chrome.contextMenus.update(MENU_RESUME, { visible: isPaused }, noop);
}
