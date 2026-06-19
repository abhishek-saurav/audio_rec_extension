import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES, HISTORY_CONFIG } from '../shared/constants.js';
import { buildFilename } from '../shared/utils.js';
import { getOrphanedSessions } from '../storage/RecordingStore.js';

// ── Session store ──
// Map<tabId (number), SessionData>
const sessions = new Map();
/*
SessionData = {
  state, tabTitle, startTime, format,
  autoPause, isAutoPaused, pausedAt, autoSave
}
*/

// Pending downloads: tabId → { tabTitle, format, autoSave, duration }
// Held between stopSession() and the DOWNLOAD_RECORDING message from offscreen.
const pendingDownloads = new Map();

const KEEP_ALIVE_ALARM = 'recorder-keep-alive';
const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';

let appWindowId = null;
let contextMenusReady = false;
const isEdge = navigator.userAgent.includes('Edg/');
const menuContext = isEdge ? ['action'] : ['tab'];

// ── SW restart recovery ──
(async () => {
  try {
    if (chrome.storage.session.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
    }
    const data = await chrome.storage.session.get(['sessions']);
    const saved = data.sessions || {};
    const interrupted = Object.values(saved).filter(
      s => s.state && s.state !== RECORDING_STATES.INACTIVE
    );
    if (interrupted.length > 0) {
      console.warn('[SW] Restarted with', interrupted.length, 'active session(s).');
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#FF4444' });
      await chrome.storage.session.set({ sessions: {} });
    }
  } catch {}
})();

// ── App window ──

chrome.action.onClicked.addListener(async () => {
  if (appWindowId !== null) {
    try {
      await chrome.windows.update(appWindowId, { focused: true });
      return;
    } catch {
      appWindowId = null;
    }
  }
  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL('app/app.html'),
      type: 'popup',
      width: 580,
      height: 700,
      focused: true,
    });
    appWindowId = win.id;
  } catch (err) {
    console.error('[SW] Failed to open app window:', err);
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === appWindowId) appWindowId = null;
});

// ── Keep-alive alarm ──
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEP_ALIVE_ALARM) return;
  if (sessions.size === 0) { chrome.alarms.clear(KEEP_ALIVE_ALARM); return; }
  updateGlobalBadge(true); // alarm-tick = true → update elapsed timer
});

// ── Context menus ──
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    const startProps = { id: 'recorder-start', title: '🎙️ Start Recording This Tab', contexts: menuContext, visible: true };
    if (menuContext[0] === 'tab') startProps.targetUrlPatterns = ['http://*/*', 'https://*/*', 'ftp://*/*'];
    chrome.contextMenus.create(startProps);
    chrome.contextMenus.create({ id: 'recorder-pause', title: '⏸️ Pause Recording', contexts: menuContext, visible: false });
    chrome.contextMenus.create({ id: 'recorder-resume', title: '▶️ Resume Recording', contexts: menuContext, visible: false });
    chrome.contextMenus.create({ id: 'recorder-stop', title: '⏹️ Stop Recording', contexts: menuContext, visible: false }, () => {
      contextMenusReady = true;
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const tabId = tab?.id;
  if (!tabId) return;
  switch (info.menuItemId) {
    case 'recorder-start':
      if (tab?.url && /^(chrome|chrome-extension|edge|about|data|blob|devtools):/.test(tab.url)) {
        console.warn('[CM] Ignoring record request on restricted URL:', tab?.url);
        return;
      }
      startRecording(tabId, false, true).catch(err => console.error('[CM] Start failed:', err));
      break;
    case 'recorder-stop':
      stopRecording(tabId).catch(err => console.error('[CM] Stop failed:', err));
      break;
    case 'recorder-pause':
      pauseRecording(tabId).catch(err => console.error('[CM] Pause failed:', err));
      break;
    case 'recorder-resume':
      resumeRecording(tabId).catch(err => console.error('[CM] Resume failed:', err));
      break;
  }
});

// Update context menus when user switches tabs
chrome.tabs.onActivated.addListener(({ tabId }) => {
  const sess = sessions.get(tabId);
  updateContextMenusForState(sess?.state || RECORDING_STATES.INACTIVE);
});

// ── Offscreen keep-alive port ──
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen-keep-alive') return;
  port.onDisconnect.addListener(() => {
    console.warn('[SW] Offscreen disconnected. Active sessions:', sessions.size);
    chrome.alarms.clear(KEEP_ALIVE_ALARM);
    if (sessions.size > 0) {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#FF4444' });
      // Notify popup and clean up content scripts for each interrupted session
      for (const tabId of [...sessions.keys()]) {
        removeFloatingUI(tabId).catch(() => {});
        removeMediaMonitor(tabId).catch(() => {});
        chrome.runtime.sendMessage({
          type: MESSAGES.RECORDING_STATE, tabId,
          state: RECORDING_STATES.INACTIVE, tabTitle: '', startTime: 0, pausedAt: 0,
        }).catch(() => {});
      }
    }
    for (const tabId of [...sessions.keys()]) cleanupSessionLocal(tabId);
    pendingDownloads.clear();
    persistSessionsToStorage();
  });
});

// ── Message router ──
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.target && request.target !== 'background') return;

  // Resolve tabId: explicit > content-script sender > null
  const resolvedTabId = request.tabId
    ? Number(request.tabId)
    : (sender.tab?.id ? sender.tab.id : null);

  if (request.type === MESSAGES.START_RECORDING) {
    const tabId = resolvedTabId;
    if (!tabId) { sendResponse({ success: false, error: 'tabId required' }); return false; }
    startRecording(tabId, request.drmBypass, request.autoPause, request.audioFormat, request.autoSave, request.streamId)
      .then(() => sendResponse({ success: true }))
      .catch(err => {
        console.error('[SW] Start failed:', err);
        cleanupSessionLocal(tabId);
        persistSessionsToStorage();
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.type === MESSAGES.STOP_RECORDING) {
    const tabId = resolvedTabId;
    if (!tabId) { sendResponse({ success: false, error: 'tabId required' }); return false; }
    stopRecording(tabId)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.GET_RECORDING_STATE) {
    const tabId = resolvedTabId;
    const sess = tabId ? sessions.get(tabId) : null;
    sendResponse({
      state: sess?.state || RECORDING_STATES.INACTIVE,
      autoPauseEnabled: sess?.autoPause ?? true,
      isAutoPaused: sess?.isAutoPaused ?? false,
      tabTitle: sess?.tabTitle || '',
      startTime: sess?.startTime || 0,
      pausedAt: sess?.pausedAt || 0,
    });
    return false;
  }

  if (request.type === MESSAGES.GET_ALL_SESSIONS) {
    sendResponse({
      sessions: [...sessions.entries()].map(([tabId, s]) => ({
        tabId,
        state: s.state,
        tabTitle: s.tabTitle,
        startTime: s.startTime,
        pausedAt: s.pausedAt,
        format: s.format,
        isAutoPaused: s.isAutoPaused,
      }))
    });
    return false;
  }

  if (request.type === MESSAGES.PAUSE_RECORDING) {
    const tabId = resolvedTabId;
    if (!tabId) { sendResponse({ success: false, error: 'tabId required' }); return false; }
    const sess = sessions.get(tabId);
    if (sess) sess.isAutoPaused = false;
    pauseRecording(tabId)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.RESUME_RECORDING) {
    const tabId = resolvedTabId;
    if (!tabId) { sendResponse({ success: false, error: 'tabId required' }); return false; }
    const sess = sessions.get(tabId);
    if (sess) sess.isAutoPaused = false;
    resumeRecording(tabId)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === MESSAGES.TOGGLE_PLAYBACK_MUTE) {
    const tabId = sender.tab?.id || resolvedTabId;
    if (!tabId) { sendResponse({ success: false }); return false; }
    chrome.runtime.sendMessage({ type: MESSAGES.TOGGLE_PLAYBACK_MUTE, target: 'offscreen', tabId })
      .then(resp => sendResponse(resp || { success: false }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  if (request.type === MESSAGES.MEDIA_PAUSED) { handleMediaPaused(sender); return false; }
  if (request.type === MESSAGES.MEDIA_PLAYING) { handleMediaPlaying(sender); return false; }

  if (request.type === 'OFFSCREEN_HEARTBEAT') { sendResponse({ alive: true }); return false; }

  if (request.type === 'SET_AUTO_PAUSE') {
    const tabId = resolvedTabId;
    const sess = tabId ? sessions.get(tabId) : null;
    if (sess) sess.autoPause = !!request.enabled;
    sendResponse({ success: true });
    return false;
  }

  if (request.type === MESSAGES.RECOVER_RECORDING) {
    (async () => {
      try {
        await setupOffscreenDocument();
        const resp = await chrome.runtime.sendMessage({ type: MESSAGES.RECOVER_RECORDING, target: 'offscreen' });
        chrome.action.setBadgeText({ text: '' });
        sendResponse(resp || { success: false, error: 'No response from offscreen' });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.type === MESSAGES.CLEAR_RECOVERY) {
    (async () => {
      try {
        await setupOffscreenDocument();
        const resp = await chrome.runtime.sendMessage({ type: MESSAGES.CLEAR_RECOVERY, target: 'offscreen' });
        chrome.action.setBadgeText({ text: '' });
        sendResponse(resp || { success: false, error: 'No response from offscreen' });
        await closeOffscreenDocument();
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.type === MESSAGES.CONTINUE_RECORDING) {
    (async () => {
      try {
        const orphaned = await getOrphanedSessions();
        if (orphaned.length === 0) {
          sendResponse({ success: false, error: 'No recoverable sessions found.' });
          return;
        }

        // Use the most recent interrupted session
        const session = [...orphaned].sort(
          (a, b) => (b.metadata?.startTime || 0) - (a.metadata?.startTime || 0)
        )[0];
        const originalTabId = Number(session.tabId);
        const tabUrl = session.metadata?.tabUrl || '';
        const tabTitle = session.metadata?.tabTitle || '';
        const format = session.metadata?.format || 'mp3';

        const tabResult = await findOrOpenTab(originalTabId, tabUrl);
        if (!tabResult) {
          sendResponse({ success: false, needsManualOpen: true, tabUrl, tabTitle });
          return;
        }

        await startRecording(tabResult.tabId, false, true, format, false, null, true, originalTabId);
        chrome.action.setBadgeText({ text: '' });
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.type === MESSAGES.DOWNLOAD_RECORDING) {
    const tabId = Number(request.tabId);
    const pending = pendingDownloads.get(tabId);
    pendingDownloads.delete(tabId);

    // Fallback to live session data for track-end or recovery initiated downloads
    const liveSess = sessions.get(tabId);
    const title = pending?.tabTitle || liveSess?.tabTitle || 'recording';
    const format = pending?.format || liveSess?.format || (request.extension || 'webm');
    const autoSave = pending?.autoSave ?? liveSess?.autoSave ?? false;
    const duration = pending?.duration ?? (liveSess?.startTime ? Date.now() - liveSess.startTime : 0);

    // No pending entry means this was a track-end or unexpected stop — clean up SW state
    if (!pending && liveSess) {
      removeFloatingUI(tabId).catch(() => {});
      removeMediaMonitor(tabId).catch(() => {});
      setRecordingState(tabId, RECORDING_STATES.INACTIVE);
      cleanupSessionLocal(tabId);
      persistSessionsToStorage().catch(() => {});
      if (sessions.size === 0) chrome.alarms.clear(KEEP_ALIVE_ALARM);
    }

    const filename = buildFilename(title, request.extension || format);

    chrome.downloads.download({
      url: request.url,
      filename,
      saveAs: !autoSave,
    }, () => {
      addToHistory({ title, filename, format, size: request.size || 0, duration, date: Date.now() });
      if (sessions.size === 0 && pendingDownloads.size === 0) {
        closeOffscreenDocument();
      }
    });
    return false;
  }
});

// ── Media auto-pause ──

function handleMediaPaused(sender) {
  const tabId = sender?.tab?.id;
  const sess = tabId ? sessions.get(tabId) : null;
  if (!sess || !sess.autoPause || sess.state !== RECORDING_STATES.RECORDING) return;
  sess.isAutoPaused = true;
  pauseRecording(tabId).catch(err => { console.error('[SW] Auto-pause failed:', err); sess.isAutoPaused = false; });
}

function handleMediaPlaying(sender) {
  const tabId = sender?.tab?.id;
  const sess = tabId ? sessions.get(tabId) : null;
  if (!sess || !sess.autoPause || !sess.isAutoPaused || sess.state !== RECORDING_STATES.PAUSED) return;
  sess.isAutoPaused = false;
  resumeRecording(tabId).catch(err => console.error('[SW] Auto-resume failed:', err));
}

// ── Recording lifecycle ──

async function findOrOpenTab(originalTabId, tabUrl) {
  // Try the original tab first (it may still be open)
  try {
    const tab = await chrome.tabs.get(originalTabId);
    if (tab) {
      await chrome.tabs.update(originalTabId, { active: true });
      await new Promise(resolve => setTimeout(resolve, 200));
      return { tabId: originalTabId, opened: false };
    }
  } catch {} // Tab was closed

  // Try opening the URL in a new tab
  if (tabUrl && !/^(chrome|chrome-extension|edge|about:|data:|blob:|devtools:)/.test(tabUrl)) {
    const newTab = await chrome.tabs.create({ url: tabUrl, active: true });
    await waitForTabLoad(newTab.id);
    return { tabId: newTab.id, opened: true };
  }

  return null; // Cannot recover without manual user action
}

async function waitForTabLoad(tabId, timeoutMs = 15000) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.status === 'complete') return;
  } catch { return; }

  return new Promise(resolve => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function startRecording(tabId, drmBypass, autoPause, audioFormat, autoSave, preStreamId = null, continueMode = false, originalTabId = null) {
  const prefs = await chrome.storage.local.get({ audioFormat: 'mp3', autoSave: false });
  const format = audioFormat || prefs.audioFormat;
  const saveAuto = (autoSave === undefined) ? prefs.autoSave : !!autoSave;

  sessions.set(tabId, {
    state: RECORDING_STATES.STARTING,
    tabTitle: '',
    startTime: 0,
    format,
    autoPause: !!autoPause,
    isAutoPaused: false,
    pausedAt: 0,
    autoSave: saveAuto,
  });
  setRecordingState(tabId, RECORDING_STATES.STARTING);

  try {
    await setupOffscreenDocument();
    const tab = await chrome.tabs.get(tabId);
    const sess = sessions.get(tabId);
    sess.tabTitle = tab.title || '';

    // Only block explicitly restricted schemes. Empty URL (tab still loading)
    // is allowed through — tabCapture will fail naturally and the error
    // message transform below will show a readable message.
    if (tab.url && /^(chrome|chrome-extension|edge|about:|data:|blob:|devtools:)/.test(tab.url)) {
      throw new Error('Cannot record Chrome internal pages. Open a website first.');
    }

    let streamId;
    if (preStreamId) {
      streamId = preStreamId;
    } else if (drmBypass) {
      streamId = await new Promise((resolve, reject) => {
        chrome.desktopCapture.chooseDesktopMedia(['screen', 'window', 'tab'], tab, (id) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!id) return reject(new Error('User canceled screen capture.'));
          resolve(id);
        });
      });
    } else {
      // tabCapture requires the target tab to be the active tab in its window.
      // Activate it programmatically and wait for Chrome to register the change
      // before calling getMediaStreamId.
      await chrome.tabs.update(tabId, { active: true });
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolve(); } };
        const handler = (info) => { if (info.tabId === tabId) { chrome.tabs.onActivated.removeListener(handler); finish(); } };
        chrome.tabs.onActivated.addListener(handler);
        setTimeout(finish, 400); // fallback if tab was already active
      });

      streamId = await new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
          if (chrome.runtime.lastError) {
            const msg = chrome.runtime.lastError.message || '';
            return reject(new Error(msg || 'tabCapture failed. Try the DRM bypass toggle.'));
          }
          resolve(id);
        });
      });
    }

    if (!streamId) throw new Error('Could not get media stream ID.');

    const offscreenResp = await chrome.runtime.sendMessage({
      type: MESSAGES.START_RECORDING,
      target: 'offscreen',
      tabId,
      streamId,
      drmBypass,
      audioFormat: format,
      tabUrl: tab.url || '',
      tabTitle: tab.title || '',
      continueMode: !!continueMode,
      originalTabId: continueMode ? String(originalTabId ?? tabId) : null,
    });

    if (!offscreenResp?.success) {
      throw new Error(offscreenResp?.error || 'Offscreen failed to start recording.');
    }

    await injectFloatingUI(tabId);
    await injectMediaMonitor(tabId);

    sess.startTime = Date.now();
    await persistSessionsToStorage();
    setRecordingState(tabId, RECORDING_STATES.RECORDING);
    // Create alarm only if not already running (Chrome ignores duplicate creates)
    chrome.alarms.get(KEEP_ALIVE_ALARM, existing => {
      if (!existing) chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.4 });
    });

  } catch (err) {
    cleanupSessionLocal(tabId);
    await persistSessionsToStorage();
    if (sessions.size === 0) await closeOffscreenDocument();
    throw err;
  }
}

async function stopRecording(tabId) {
  const sess = sessions.get(tabId);
  if (!sess) return;

  // Cache metadata before any async ops so it's available for the download
  pendingDownloads.set(tabId, {
    tabTitle: sess.tabTitle,
    format: sess.format,
    autoSave: sess.autoSave,
    duration: sess.startTime > 0 ? Date.now() - sess.startTime : 0,
  });

  await removeMediaMonitor(tabId);
  await removeFloatingUI(tabId);

  try {
    await chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING, target: 'offscreen', tabId });
  } catch (err) {
    // Offscreen may be dead — remove the pending entry so it's not orphaned
    console.warn('[SW] Offscreen STOP failed:', err.message);
    pendingDownloads.delete(tabId);
  }

  // Broadcast INACTIVE while session still in map (for tabTitle etc.)
  setRecordingState(tabId, RECORDING_STATES.INACTIVE);
  cleanupSessionLocal(tabId);
  await persistSessionsToStorage();

  if (sessions.size === 0) {
    chrome.alarms.clear(KEEP_ALIVE_ALARM);
    // Close offscreen only when no downloads are still in flight
    if (pendingDownloads.size === 0) await closeOffscreenDocument();
  }
  updateGlobalBadge();
}

async function pauseRecording(tabId) {
  const sess = sessions.get(tabId);
  if (!sess || sess.state !== RECORDING_STATES.RECORDING) throw new Error('Not currently recording.');

  const resp = await chrome.runtime.sendMessage({ type: MESSAGES.PAUSE_RECORDING, target: 'offscreen', tabId });
  if (resp && !resp.success) throw new Error(resp.error || 'Offscreen failed to pause.');

  sess.pausedAt = Date.now();
  setRecordingState(tabId, RECORDING_STATES.PAUSED);

  chrome.tabs.sendMessage(tabId, { type: MESSAGES.PAUSE_TAB_MEDIA }).catch(() => {});
}

async function resumeRecording(tabId) {
  const sess = sessions.get(tabId);
  if (!sess || sess.state !== RECORDING_STATES.PAUSED) throw new Error('Not currently paused.');

  const resp = await chrome.runtime.sendMessage({ type: MESSAGES.RESUME_RECORDING, target: 'offscreen', tabId });
  if (resp && !resp.success) throw new Error(resp.error || 'Offscreen failed to resume.');

  // Shift startTime forward by the paused duration so elapsed always = active time
  if (sess.pausedAt > 0) {
    sess.startTime += Date.now() - sess.pausedAt;
    sess.pausedAt = 0;
  }

  setRecordingState(tabId, RECORDING_STATES.RECORDING);
  chrome.tabs.sendMessage(tabId, { type: MESSAGES.RESUME_TAB_MEDIA }).catch(() => {});
}

// ── Content script injection ──

async function injectFloatingUI(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: ['content/floating-ui.js'] });
  } catch (err) { console.warn('[SW] Could not inject Floating UI:', err.message); }
}

async function removeFloatingUI(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: 'CLEANUP_FLOATING_UI' }); } catch {}
}

async function injectMediaMonitor(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/media-monitor.js'] });
  } catch (err) { console.warn('[SW] Could not inject media monitor:', err.message); }
}

async function removeMediaMonitor(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: 'CLEANUP_MEDIA_MONITOR' }); } catch {}
}

// ── Offscreen document management ──

async function setupOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['USER_MEDIA'],
    justification: 'Recording tab audio',
  });
}

async function closeOffscreenDocument() {
  try {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing.length > 0) await chrome.offscreen.closeDocument();
  } catch (e) { console.warn('[SW] Error closing offscreen doc:', e); }
}

// ── State management ──

function cleanupSessionLocal(tabId) {
  sessions.delete(tabId);
}

function setRecordingState(tabId, newState) {
  const sess = sessions.get(tabId);
  if (sess) sess.state = newState;

  persistSessionsToStorage().catch(() => {});
  updateGlobalBadge();

  chrome.runtime.sendMessage({
    type: MESSAGES.RECORDING_STATE,
    tabId,
    state: newState,
    isAutoPaused: sess?.isAutoPaused ?? false,
    tabTitle: sess?.tabTitle || '',
    startTime: sess?.startTime || 0,
    pausedAt: sess?.pausedAt || 0,
  }).catch(() => {});

  chrome.tabs.sendMessage(tabId, {
    type: MESSAGES.RECORDING_STATE,
    state: newState,
    startTime: sess?.startTime || 0,
  }).catch(() => {});

  updateContextMenusForState(newState);
}

function updateGlobalBadge(alarmTick = false) {
  const active = [...sessions.values()].filter(
    s => s.state === RECORDING_STATES.RECORDING || s.state === RECORDING_STATES.PAUSED
  );

  if (active.length === 0) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
    return;
  }

  if (active.length > 1) {
    chrome.action.setBadgeText({ text: String(active.length) }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#58a6ff' }).catch(() => {});
    return;
  }

  // Single active session
  const sess = active[0];
  if (sess.state === RECORDING_STATES.PAUSED) {
    chrome.action.setBadgeText({ text: '⏸' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#e3b341' }).catch(() => {});
    return;
  }

  // Recording — update elapsed timer only on alarm tick, show REC on state change
  if (alarmTick && sess.startTime > 0) {
    const elapsed = Math.floor((Date.now() - sess.startTime) / 1000);
    const m = Math.floor(elapsed / 60);
    const s = elapsed % 60;
    const text = m >= 10 ? `${m}m` : `${m}:${String(s).padStart(2, '0')}`;
    chrome.action.setBadgeText({ text }).catch(() => {});
  } else if (!alarmTick) {
    chrome.action.setBadgeText({ text: 'REC' }).catch(() => {});
  }
  chrome.action.setBadgeBackgroundColor({ color: '#3fb950' }).catch(() => {});
}

async function persistSessionsToStorage() {
  const data = {};
  for (const [tabId, s] of sessions.entries()) {
    data[tabId] = { state: s.state, tabTitle: s.tabTitle, startTime: s.startTime, format: s.format };
  }
  await chrome.storage.session.set({ sessions: data }).catch(() => {});
}

function updateContextMenusForState(state) {
  if (!contextMenusReady) return;
  const inactive = state === RECORDING_STATES.INACTIVE;
  const recording = state === RECORDING_STATES.RECORDING;
  const paused = state === RECORDING_STATES.PAUSED;
  const noop = () => { chrome.runtime.lastError; };
  chrome.contextMenus.update('recorder-start', { visible: inactive }, noop);
  chrome.contextMenus.update('recorder-stop', { visible: recording || paused }, noop);
  chrome.contextMenus.update('recorder-pause', { visible: recording }, noop);
  chrome.contextMenus.update('recorder-resume', { visible: paused }, noop);
}

// ── History ──

async function addToHistory(entry) {
  try {
    const data = await chrome.storage.local.get({ [HISTORY_CONFIG.STORAGE_KEY]: [] });
    const history = data[HISTORY_CONFIG.STORAGE_KEY];
    history.unshift(entry);
    history.splice(HISTORY_CONFIG.MAX_ITEMS);
    await chrome.storage.local.set({ [HISTORY_CONFIG.STORAGE_KEY]: history });
  } catch (err) { console.warn('[SW] Could not save to history:', err); }
}
