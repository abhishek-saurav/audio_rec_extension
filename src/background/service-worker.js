import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES, HISTORY_CONFIG } from '../shared/constants.js';
import { buildFilename } from '../shared/utils.js';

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

    // Allow content scripts to access session storage for timer syncing
    if (chrome.storage.session.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
    }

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
    if (recordingState === RECORDING_STATES.INACTIVE) {
      chrome.alarms.clear(KEEP_ALIVE_ALARM);
      return;
    }
    // Update badge with elapsed recording time when popup is closed
    if (recordingState === RECORDING_STATES.RECORDING) {
      chrome.storage.session.get('recordingStartTime').then(data => {
        if (data.recordingStartTime) {
          const elapsed = Math.floor((Date.now() - data.recordingStartTime) / 1000);
          const m = Math.floor(elapsed / 60);
          const s = elapsed % 60;
          const text = m >= 10 ? `${m}m` : `${m}:${String(s).padStart(2, '0')}`;
          chrome.action.setBadgeText({ text }).catch(() => {});
        }
      }).catch(() => {});
    }
  }
});

const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';

// ── Auto-pause state ──
let recordedTabId = null;       // The tab we're capturing
let autoPauseEnabled = true;    // User preference (default ON to match popup toggle)
let autoSaveEnabled = false;    // User preference
let isAutoPaused = false;       // True when we auto-paused (vs user-paused)
let pausedAt = 0;               // Timestamp when recording was paused

// ── v3.0: Smart filenames + history ──
let recordingTabTitle = '';         // Captured tab title at recording start
let recordingSessionStartTime = 0;  // Wall-clock start for duration calculation

// ── Context menu IDs ──
const MENU_START = 'recorder-start';
const MENU_STOP = 'recorder-stop';
const MENU_PAUSE = 'recorder-pause';
const MENU_RESUME = 'recorder-resume';
let contextMenusReady = false;

// Edge does NOT support 'tab' context (Chrome-only). Detect the browser and
// fall back to 'action' context so the menus appear on the extension icon.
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
      startRecording(false, autoPauseEnabled)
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
  if (request.target && request.target !== 'background') {
    return;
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
        console.error('Failed to stop recording:', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  if (request.type === MESSAGES.GET_RECORDING_STATE) {
    sendResponse({
      state: recordingState,
      autoPauseEnabled,
      isAutoPaused,
      tabTitle: recordingTabTitle || '',
    });
    return false;
  }

  if (request.type === MESSAGES.PAUSE_RECORDING) {
    isAutoPaused = false;
    pauseRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error('Failed to pause:', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    isAutoPaused = false;
    resumeRecording()
      .then(() => sendResponse({ success: true }))
      .catch((error) => {
        console.error('Failed to resume:', error);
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
    sendResponse({ alive: true });
    return false;
  }

  if (request.type === 'SET_AUTO_PAUSE') {
    autoPauseEnabled = !!request.enabled;
    sendResponse({ success: true });
    return false;
  }

  // ── Recovery: spin up offscreen doc and forward ──
  if (request.type === MESSAGES.RECOVER_RECORDING) {
    (async () => {
      try {
        await setupOffscreenDocument();
        const resp = await chrome.runtime.sendMessage({
          type: MESSAGES.RECOVER_RECORDING,
          target: 'offscreen'
        });
        chrome.action.setBadgeText({ text: '' });
        sendResponse(resp || { success: false, error: 'No response from offscreen' });
      } catch (err) {
        console.error('[SW] Recovery failed:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.type === MESSAGES.CLEAR_RECOVERY) {
    (async () => {
      try {
        await setupOffscreenDocument();
        const resp = await chrome.runtime.sendMessage({
          type: MESSAGES.CLEAR_RECOVERY,
          target: 'offscreen'
        });
        chrome.action.setBadgeText({ text: '' });
        sendResponse(resp || { success: false, error: 'No response from offscreen' });
        await closeOffscreenDocument();
      } catch (err) {
        console.error('[SW] Clear recovery failed:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.type === MESSAGES.DOWNLOAD_RECORDING) {
    // Capture snapshot of metadata before cleanupSession() can clear it
    const filename = buildFilename(recordingTabTitle || 'recording', request.extension || 'webm');
    const duration = recordingSessionStartTime > 0 ? Date.now() - recordingSessionStartTime : 0;
    const title = recordingTabTitle || 'Recording';
    const format = request.extension || 'webm';
    const size = request.size || 0;

    chrome.downloads.download({
      url: request.url,
      filename,
      saveAs: !autoSaveEnabled
    }, () => {
      closeOffscreenDocument();
      addToHistory({ title, filename, format, size, duration, date: Date.now() });
      recordingTabTitle = '';
      recordingSessionStartTime = 0;
    });
    return false;
  }

});

// ── Media event handlers ──

function handleMediaPaused(sender) {
  if (!autoPauseEnabled) return;
  if (recordingState !== RECORDING_STATES.RECORDING) return;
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
  if (!isAutoPaused) return;
  if (!sender.tab || sender.tab.id !== recordedTabId) return;

  console.log('[SW] Media resumed on recorded tab — auto-resuming recording');
  isAutoPaused = false;
  resumeRecording().catch((err) => {
    console.error('[SW] Auto-resume failed:', err);
  });
}

// ── Recording lifecycle ──

async function startRecording(drmBypass, autoPause, audioFormat, autoSave) {
  const prefs = await chrome.storage.local.get({
    audioFormat: 'mp3',
    autoSave: false
  });

  const format = audioFormat || prefs.audioFormat;
  const saveAuto = (autoSave === undefined) ? prefs.autoSave : !!autoSave;

  setRecordingState(RECORDING_STATES.STARTING);
  autoPauseEnabled = !!autoPause;
  autoSaveEnabled = saveAuto;
  isAutoPaused = false;

  try {
    await closeOffscreenDocument();
    await setupOffscreenDocument();

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) throw new Error('No active tab found to capture.');
    const tab = tabs[0];
    recordedTabId = tab.id;

    // v3.0: capture tab title for smart filename
    recordingTabTitle = tab.title || '';
    recordingSessionStartTime = Date.now();

    let streamId;
    if (drmBypass) {
      streamId = await new Promise((resolve, reject) => {
        chrome.desktopCapture.chooseDesktopMedia(['screen', 'window', 'tab'], tab, (id) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!id) return reject(new Error('User canceled screen capture.'));
          resolve(id);
        });
      });
    } else {
      streamId = await new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          resolve(id);
        });
      });
    }

    if (!streamId) throw new Error('Could not get media stream ID.');

    const offscreenResp = await chrome.runtime.sendMessage({
      type: MESSAGES.START_RECORDING,
      target: 'offscreen',
      streamId,
      drmBypass,
      audioFormat: format
    });

    if (!offscreenResp || !offscreenResp.success) {
      throw new Error((offscreenResp && offscreenResp.error) || 'Offscreen failed to start recording.');
    }

    await injectFloatingUI(tab.id);
    await injectMediaMonitor(tab.id);

    const startTime = Date.now();
    await chrome.storage.session.set({ recordingStartTime: startTime });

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

  await removeMediaMonitor();
  await removeFloatingUI();

  await chrome.runtime.sendMessage({
    type: MESSAGES.STOP_RECORDING,
    target: 'offscreen'
  });

  cleanupSession();
  setRecordingState(RECORDING_STATES.INACTIVE);
}

async function pauseRecording() {
  if (recordingState !== RECORDING_STATES.RECORDING) throw new Error('Not currently recording.');

  const resp = await chrome.runtime.sendMessage({
    type: MESSAGES.PAUSE_RECORDING,
    target: 'offscreen'
  });

  if (resp && !resp.success) throw new Error(resp.error || 'Offscreen failed to pause.');

  pausedAt = Date.now();
  setRecordingState(RECORDING_STATES.PAUSED);

  if (recordedTabId) {
    chrome.tabs.sendMessage(recordedTabId, { type: MESSAGES.PAUSE_TAB_MEDIA }).catch(() => {});
  }
}

async function resumeRecording() {
  if (recordingState !== RECORDING_STATES.PAUSED) throw new Error('Not currently paused.');

  const resp = await chrome.runtime.sendMessage({
    type: MESSAGES.RESUME_RECORDING,
    target: 'offscreen'
  });

  if (resp && !resp.success) throw new Error(resp.error || 'Offscreen failed to resume.');

  // Shift recordingStartTime forward by the paused duration so elapsed time
  // always equals active (non-paused) recording time.
  if (pausedAt > 0) {
    const pauseDuration = Date.now() - pausedAt;
    const data = await chrome.storage.session.get('recordingStartTime');
    if (data.recordingStartTime) {
      await chrome.storage.session.set({
        recordingStartTime: data.recordingStartTime + pauseDuration
      });
    }
    pausedAt = 0;
  }

  setRecordingState(RECORDING_STATES.RECORDING);

  if (recordedTabId) {
    chrome.tabs.sendMessage(recordedTabId, { type: MESSAGES.RESUME_TAB_MEDIA }).catch(() => {});
  }
}

// ── Content script injection ──

async function injectMediaMonitor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/media-monitor.js'],
    });
  } catch (err) {
    console.warn('[SW] Could not inject media monitor:', err.message);
  }
}

async function removeMediaMonitor() {
  if (recordedTabId) {
    try {
      await chrome.tabs.sendMessage(recordedTabId, { type: 'CLEANUP_MEDIA_MONITOR' });
    } catch { /* Tab may be closed */ }
  }
}

async function injectFloatingUI(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ['content/floating-ui.js']
    });
  } catch (err) {
    console.warn('[SW] Could not inject Floating UI:', err.message);
  }
}

async function removeFloatingUI() {
  if (recordedTabId) {
    try {
      await chrome.tabs.sendMessage(recordedTabId, { type: 'CLEANUP_FLOATING_UI' });
    } catch { /* Tab may be closed */ }
  }
}

// ── Offscreen document management ──

async function setupOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (existingContexts.length > 0) return;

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
    if (existingContexts.length > 0) await chrome.offscreen.closeDocument();
  } catch (e) {
    console.warn('Error closing offscreen document:', e);
  }
}

// ── History management ──

async function addToHistory(entry) {
  try {
    const data = await chrome.storage.local.get({ [HISTORY_CONFIG.STORAGE_KEY]: [] });
    const history = data[HISTORY_CONFIG.STORAGE_KEY];
    history.unshift(entry);
    history.splice(HISTORY_CONFIG.MAX_ITEMS);
    await chrome.storage.local.set({ [HISTORY_CONFIG.STORAGE_KEY]: history });
  } catch (err) {
    console.warn('[SW] Could not save to history:', err);
  }
}

// ── State management ──

function cleanupSession() {
  recordedTabId = null;
  isAutoPaused = false;
  pausedAt = 0;
}

function setRecordingState(newState) {
  recordingState = newState;

  chrome.storage.session.set({ recordingState: newState, recordedTabId }).catch(() => {});

  // Badge: live timer when recording (alarm updates it), pause indicator, clear when done
  if (newState === RECORDING_STATES.RECORDING) {
    chrome.action.setBadgeText({ text: 'REC' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#3fb950' }).catch(() => {});
  } else if (newState === RECORDING_STATES.PAUSED) {
    chrome.action.setBadgeText({ text: '⏸' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#e3b341' }).catch(() => {});
  } else if (newState === RECORDING_STATES.INACTIVE) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }

  // Broadcast to Runtime (Popup/Options)
  chrome.runtime.sendMessage({
    type: MESSAGES.RECORDING_STATE,
    state: newState,
    isAutoPaused,
    tabTitle: recordingTabTitle || '',
  }).catch(() => {});

  // Broadcast to Tab (Floating UI)
  if (recordedTabId) {
    chrome.storage.session.get(['recordingStartTime'], (result) => {
      chrome.tabs.sendMessage(recordedTabId, {
        type: MESSAGES.RECORDING_STATE,
        state: newState,
        startTime: result.recordingStartTime
      }).catch(() => {});
    });
  }

  updateContextMenus(newState);
}

function updateContextMenus(state) {
  if (!contextMenusReady) return;

  const isInactive = state === RECORDING_STATES.INACTIVE;
  const isRecording = state === RECORDING_STATES.RECORDING;
  const isPaused = state === RECORDING_STATES.PAUSED;

  const noop = () => { if (chrome.runtime.lastError) { /* swallow */ } };
  chrome.contextMenus.update(MENU_START, { visible: isInactive }, noop);
  chrome.contextMenus.update(MENU_STOP, { visible: isRecording || isPaused }, noop);
  chrome.contextMenus.update(MENU_PAUSE, { visible: isRecording }, noop);
  chrome.contextMenus.update(MENU_RESUME, { visible: isPaused }, noop);
}
