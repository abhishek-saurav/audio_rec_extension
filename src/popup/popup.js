import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES, HISTORY_CONFIG } from '../shared/constants.js';
import { getOrphanedSessions } from '../storage/RecordingStore.js';
import { formatFileSize } from '../shared/utils.js';

let currentState = RECORDING_STATES.INACTIVE;
let myTabId = null;
let timerInterval = null;
let timerStart = 0;
let elapsedBeforePause = 0;
let animFrame;
let isAutoPaused = false;
let currentFormat = 'mp3';
let currentTabTitle = '';
let allSessions = []; // cache of all active sessions

let ui = {};

// ── Visualizer ──

function drawVisualizer(mode) {
  const canvas = ui.canvas;
  if (!canvas) return;
  if (animFrame) cancelAnimationFrame(animFrame);

  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.offsetWidth * dpr;
  canvas.height = canvas.offsetHeight * dpr;
  ctx.scale(dpr, dpr);

  const width = canvas.offsetWidth;
  const height = canvas.offsetHeight;
  const BAR_COUNT = 24;
  const BAR_GAP = 3;
  const barWidth = Math.floor((width - BAR_GAP * (BAR_COUNT - 1)) / BAR_COUNT);

  function render(ts) {
    ctx.clearRect(0, 0, width, height);
    const t = (ts || 0) * 0.003;

    if (mode === 'active') {
      for (let i = 0; i < BAR_COUNT; i++) {
        const noise = Math.sin(i * 0.55 + t) * 0.45
                    + Math.sin(i * 1.3 + t * 1.8) * 0.3
                    + (Math.random() - 0.5) * 0.25;
        const barH = Math.max(4, ((noise + 1) / 2) * height * 0.88);
        const x = i * (barWidth + BAR_GAP);
        const y = (height - barH) / 2;
        const grad = ctx.createLinearGradient(0, y, 0, y + barH);
        grad.addColorStop(0, 'rgba(63, 185, 80, 0.95)');
        grad.addColorStop(1, 'rgba(63, 185, 80, 0.35)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y, barWidth, barH, 2) : ctx.rect(x, y, barWidth, barH);
        ctx.fill();
      }
      animFrame = requestAnimationFrame(render);
    } else if (mode === 'paused') {
      for (let i = 0; i < BAR_COUNT; i++) {
        const frozen = Math.sin(i * 0.8) * 0.4 + 0.6;
        const barH = Math.max(4, frozen * height * 0.55);
        const x = i * (barWidth + BAR_GAP);
        const y = (height - barH) / 2;
        ctx.fillStyle = 'rgba(227, 179, 65, 0.55)';
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y, barWidth, barH, 2) : ctx.rect(x, y, barWidth, barH);
        ctx.fill();
      }
    } else {
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + BAR_GAP);
        const y = (height - 2) / 2;
        ctx.fillStyle = 'rgba(63, 63, 70, 0.4)';
        ctx.fillRect(x, y, barWidth, 2);
      }
    }
  }
  requestAnimationFrame(render);
}

// ── History ──

async function renderHistory() {
  if (!ui.historyList) return;
  try {
    const data = await chrome.storage.local.get({ [HISTORY_CONFIG.STORAGE_KEY]: [] });
    const history = data[HISTORY_CONFIG.STORAGE_KEY];

    if (history.length === 0) {
      ui.historyList.innerHTML = '<div class="history-empty">No recordings yet</div>';
      if (ui.clearHistoryBtn) ui.clearHistoryBtn.classList.add('hidden');
      return;
    }
    if (ui.clearHistoryBtn) ui.clearHistoryBtn.classList.remove('hidden');

    ui.historyList.innerHTML = history.map(item => {
      const date = new Date(item.date);
      const dateStr = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const timeStr = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const sizeStr = item.size > 0 ? formatFileSize(item.size) : '';
      const durStr = item.duration > 0 ? fmtDuration(item.duration) : '';
      const meta = [durStr, sizeStr, `${dateStr} ${timeStr}`].filter(Boolean).join(' · ');
      return `
        <div class="history-item">
          <span class="history-item-icon">${escHtml((item.format || 'mp3').toUpperCase())}</span>
          <div class="history-item-info">
            <div class="history-item-name" title="${escHtml(item.filename || item.title)}">${escHtml(item.title || 'Recording')}</div>
            <div class="history-item-meta">${escHtml(meta)}</div>
          </div>
        </div>`;
    }).join('');
  } catch (err) { console.warn('[Popup] History render failed:', err); }
}

// ── Active sessions list ──

function renderActiveSessions() {
  const others = allSessions.filter(s => s.tabId !== myTabId);

  if (!ui.sessionsSection) return;

  if (others.length === 0) {
    ui.sessionsSection.classList.add('hidden');
    return;
  }
  ui.sessionsSection.classList.remove('hidden');
  if (ui.sessionCount) ui.sessionCount.textContent = String(others.length);

  if (ui.sessionsList) {
    ui.sessionsList.innerHTML = others.map(sess => {
      const isRec = sess.state === RECORDING_STATES.RECORDING;
      const isPaused = sess.state === RECORDING_STATES.PAUSED;
      const dotClass = isRec ? 'recording' : isPaused ? 'paused' : '';
      const elapsed = calcElapsed(sess);
      const pauseIcon = isRec ? '⏸' : '▶';
      const pauseTitle = isRec ? 'Pause' : 'Resume';
      return `
        <div class="session-item">
          <div class="session-dot ${dotClass}"></div>
          <div class="session-info">
            <div class="session-title">${escHtml(sess.tabTitle || `Tab ${sess.tabId}`)}</div>
            <div class="session-meta" data-tabid="${sess.tabId}">${escHtml((sess.format || 'mp3').toUpperCase())} · ${fmtElapsed(elapsed)}</div>
          </div>
          <div class="session-actions">
            <button class="session-btn session-pause" data-tabid="${sess.tabId}" title="${pauseTitle}">${pauseIcon}</button>
            <button class="session-btn session-stop" data-tabid="${sess.tabId}" title="Stop">⏹</button>
          </div>
        </div>`;
    }).join('');

    ui.sessionsList.querySelectorAll('.session-stop').forEach(btn => {
      btn.addEventListener('click', () => stopSession(Number(btn.dataset.tabid)));
    });
    ui.sessionsList.querySelectorAll('.session-pause').forEach(btn => {
      btn.addEventListener('click', () => toggleSessionPause(Number(btn.dataset.tabid)));
    });
  }
}

function updateSessionTimers() {
  if (!ui.sessionsList) return;
  const others = allSessions.filter(s => s.tabId !== myTabId);
  others.forEach(sess => {
    const el = ui.sessionsList.querySelector(`.session-meta[data-tabid="${sess.tabId}"]`);
    if (el) {
      el.textContent = `${(sess.format || 'mp3').toUpperCase()} · ${fmtElapsed(calcElapsed(sess))}`;
    }
  });
}

function calcElapsed(sess) {
  if (!sess.startTime) return 0;
  if (sess.state === RECORDING_STATES.PAUSED && sess.pausedAt) {
    return Math.floor((sess.pausedAt - sess.startTime) / 1000);
  }
  return Math.floor((Date.now() - sess.startTime) / 1000);
}

function fmtElapsed(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(sec)}`;
  return `${pad(m)}:${pad(sec)}`;
}

function pad(n) { return String(n).padStart(2, '0'); }

async function stopSession(tabId) {
  try {
    await chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING, target: 'background', tabId });
  } catch (err) { showError('Failed to stop: ' + err.message); }
}

async function toggleSessionPause(tabId) {
  const sess = allSessions.find(s => s.tabId === tabId);
  if (!sess) return;
  const type = sess.state === RECORDING_STATES.RECORDING ? MESSAGES.PAUSE_RECORDING : MESSAGES.RESUME_RECORDING;
  try {
    await chrome.runtime.sendMessage({ type, target: 'background', tabId });
  } catch (err) { showError('Error: ' + err.message); }
}

// ── Badge ──

function updateBadge(elapsedSeconds) {
  const activeCount = allSessions.filter(
    s => s.state === RECORDING_STATES.RECORDING || s.state === RECORDING_STATES.PAUSED
  ).length;

  if (activeCount > 1) {
    chrome.action.setBadgeText({ text: String(activeCount) }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#58a6ff' }).catch(() => {});
  } else if (currentState === RECORDING_STATES.RECORDING) {
    const m = Math.floor(elapsedSeconds / 60);
    const s = elapsedSeconds % 60;
    const text = m >= 10 ? `${m}m` : `${m}:${String(s).padStart(2, '0')}`;
    chrome.action.setBadgeText({ text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#3fb950' }).catch(() => {});
  }
}

// ── Size estimate ──

const SIZE_RATE = { mp3: 16000, wav: 176400, webm: 12000 };
function estimateSize(elapsed) { return (SIZE_RATE[currentFormat] || 16000) * elapsed; }

// ── Format selector ──

function setupFormatSelector() {
  chrome.storage.local.get({ audioFormat: 'mp3' }, prefs => {
    currentFormat = prefs.audioFormat || 'mp3';
    applyFormatSelector(currentFormat);
  });
  ui.formatSelector?.querySelectorAll('.fmt-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      currentFormat = pill.dataset.format;
      chrome.storage.local.set({ audioFormat: currentFormat });
      applyFormatSelector(currentFormat);
    });
  });
}

function applyFormatSelector(fmt) {
  ui.formatSelector?.querySelectorAll('.fmt-pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.format === fmt);
  });
  if (ui.infoFormat) ui.infoFormat.textContent = (fmt || 'mp3').toUpperCase();
}

// ── Timer ──

function startTimer() {
  if (timerInterval) return;
  timerStart = Date.now();
  timerInterval = setInterval(() => {
    const elapsed = elapsedBeforePause + Math.floor((Date.now() - timerStart) / 1000);
    const hrs = pad(Math.floor(elapsed / 3600));
    const mins = pad(Math.floor((elapsed % 3600) / 60));
    const secs = pad(elapsed % 60);
    if (ui.time) ui.time.textContent = `${hrs}:${mins}:${secs}`;
    if (ui.infoSize) ui.infoSize.textContent = formatFileSize(estimateSize(elapsed));
    updateBadge(elapsed);
    updateSessionTimers();
  }, 1000);
}

function pauseTimer() {
  if (timerInterval) {
    elapsedBeforePause += Math.floor((Date.now() - timerStart) / 1000);
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
}

// ── UI Update ──

function updateUI(state) {
  currentState = state;
  const isInactive = state === RECORDING_STATES.INACTIVE;
  const isRecording = state === RECORDING_STATES.RECORDING;
  const isPaused = state === RECORDING_STATES.PAUSED;
  const isStarting = state === RECORDING_STATES.STARTING;
  const isActive = isRecording || isPaused;

  if (ui.autoPauseToggle) ui.autoPauseToggle.disabled = !isInactive;

  if (ui.dot) {
    ui.dot.classList.toggle('recording', isRecording);
    ui.dot.classList.toggle('paused', isPaused);
  }

  if (ui.time) {
    ui.time.className = `timer${isRecording ? ' active' : isPaused ? ' paused' : ''}`;
  }

  if (ui.text) {
    const labels = {
      [RECORDING_STATES.INACTIVE]: ['Ready to record', ''],
      [RECORDING_STATES.STARTING]: ['Starting...', ''],
      [RECORDING_STATES.RECORDING]: ['Recording', 'recording'],
      [RECORDING_STATES.PAUSED]: [isAutoPaused ? 'Video paused' : 'Paused', 'paused'],
    };
    const [label, cls] = labels[state] || ['', ''];
    ui.text.textContent = label;
    ui.text.className = `status-text${cls ? ' ' + cls : ''}`;
  }

  if (ui.autoPauseBadge) ui.autoPauseBadge.classList.toggle('hidden', !isAutoPaused);

  if (ui.tabInfoRow && ui.tabTitleText) {
    if (isActive && currentTabTitle) {
      ui.tabInfoRow.classList.remove('hidden');
      ui.tabTitleText.textContent = currentTabTitle;
    } else {
      ui.tabInfoRow.classList.add('hidden');
    }
  }

  if (ui.formatSelector) ui.formatSelector.classList.toggle('hidden', isActive);
  if (ui.recordingInfo) ui.recordingInfo.classList.toggle('hidden', !isActive);

  if (isInactive || isStarting) {
    if (ui.pauseBtn) ui.pauseBtn.classList.add('hidden');
    if (ui.recordBtn) {
      ui.recordBtn.className = 'btn btn-primary';
      ui.recordBtn.textContent = 'Start Recording';
      ui.recordBtn.disabled = isStarting;
    }
  } else if (isRecording) {
    if (ui.pauseBtn) { ui.pauseBtn.classList.remove('hidden'); ui.pauseBtn.className = 'btn btn-pause'; ui.pauseBtn.textContent = 'Pause'; }
    if (ui.recordBtn) { ui.recordBtn.className = 'btn btn-primary stop'; ui.recordBtn.textContent = 'Stop'; ui.recordBtn.disabled = false; }
  } else if (isPaused) {
    if (ui.pauseBtn) { ui.pauseBtn.classList.remove('hidden'); ui.pauseBtn.className = 'btn btn-pause resume'; ui.pauseBtn.textContent = 'Resume'; }
    if (ui.recordBtn) { ui.recordBtn.className = 'btn btn-primary stop'; ui.recordBtn.textContent = 'Stop'; ui.recordBtn.disabled = false; }
  }

  if (isInactive) {
    stopTimer(); elapsedBeforePause = 0; isAutoPaused = false;
    if (ui.time) { ui.time.textContent = '00:00:00'; ui.time.className = 'timer'; }
    if (ui.infoSize) ui.infoSize.textContent = '0 B';
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
    drawVisualizer('idle');
    renderHistory();
  } else if (isRecording) {
    startTimer();
    drawVisualizer('active');
  } else if (isPaused) {
    pauseTimer();
    drawVisualizer('paused');
  }
}

// ── Controls ──

async function toggleRecording() {
  if (ui.errorMsg) ui.errorMsg.classList.add('hidden');

  if (currentState === RECORDING_STATES.INACTIVE) {
    if (ui.recoveryBanner && !ui.recoveryBanner.classList.contains('hidden')) {
      if (!confirm('Discard unsaved recording and start new?')) return;
      ui.recoveryBanner.classList.add('hidden');
    }
    updateUI(RECORDING_STATES.STARTING);
    try {
      const prefs = await chrome.storage.local.get({ audioFormat: currentFormat, drmBypass: false, autoSave: false });
      const resp = await chrome.runtime.sendMessage({
        type: MESSAGES.START_RECORDING,
        target: 'background',
        tabId: myTabId,
        drmBypass: prefs.drmBypass,
        autoPause: ui.autoPauseToggle?.checked ?? true,
        audioFormat: currentFormat,
        autoSave: prefs.autoSave,
      });
      if (!resp?.success) throw new Error(resp?.error ?? 'Connection error.');
    } catch (err) {
      showError(err.message || 'Failed to start recording');
      updateUI(RECORDING_STATES.INACTIVE);
    }
  } else {
    try {
      const resp = await chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING, target: 'background', tabId: myTabId });
      if (!resp?.success) throw new Error(resp?.error ?? 'Failed to stop.');
    } catch (err) { showError(err.message || 'Error stopping recording.'); }
  }
}

async function togglePause() {
  if (ui.errorMsg) ui.errorMsg.classList.add('hidden');
  const type = currentState === RECORDING_STATES.RECORDING ? MESSAGES.PAUSE_RECORDING : MESSAGES.RESUME_RECORDING;
  try {
    const resp = await chrome.runtime.sendMessage({ type, target: 'background', tabId: myTabId });
    if (!resp?.success) throw new Error(resp?.error ?? 'Failed.');
  } catch (err) { showError(err.message || 'Error.'); }
}

function showError(msg) {
  if (ui.errorMsg) {
    ui.errorMsg.textContent = msg;
    ui.errorMsg.classList.remove('hidden');
    setTimeout(() => ui.errorMsg?.classList.add('hidden'), 4000);
  }
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function escHtml(str) {
  return (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── DOMContentLoaded ──

document.addEventListener('DOMContentLoaded', async () => {
  ui = {
    dot: document.getElementById('recDot'),
    time: document.getElementById('timeDisplay'),
    text: document.getElementById('statusText'),
    recordBtn: document.getElementById('recordBtn'),
    pauseBtn: document.getElementById('pauseBtn'),
    errorMsg: document.getElementById('errorMsg'),
    autoPauseToggle: document.getElementById('autoPauseToggle'),
    autoPauseBadge: document.getElementById('autoPauseBadge'),
    canvas: document.getElementById('waveformCanvas'),
    settingsBtn: document.getElementById('settingsBtn'),
    recoveryBanner: document.getElementById('recoveryBanner'),
    continueRecordingBtn: document.getElementById('continueRecordingBtn'),
    recoverBtn: document.getElementById('recoverBtn'),
    dismissRecoveryBtn: document.getElementById('dismissRecoveryBtn'),
    formatSelector: document.getElementById('formatSelector'),
    recordingInfo: document.getElementById('recordingInfo'),
    infoFormat: document.getElementById('infoFormat'),
    infoSize: document.getElementById('infoSize'),
    tabInfoRow: document.getElementById('tabInfoRow'),
    tabTitleText: document.getElementById('tabTitleText'),
    historyList: document.getElementById('historyList'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    sessionsSection: document.getElementById('sessionsSection'),
    sessionCount: document.getElementById('sessionCount'),
    sessionsList: document.getElementById('sessionsList'),
  };

  setupFormatSelector();
  await renderHistory();

  // Identify which tab this popup belongs to
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    myTabId = tab?.id || null;
  } catch {}

  // Load all active sessions
  try {
    const sessResp = await chrome.runtime.sendMessage({ type: MESSAGES.GET_ALL_SESSIONS });
    allSessions = sessResp?.sessions || [];
  } catch {}

  // Sync current tab state
  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGES.GET_RECORDING_STATE,
      tabId: myTabId,
    });
    if (response?.state) {
      isAutoPaused = !!response.isAutoPaused;
      currentTabTitle = response.tabTitle || '';
      if (response.autoPauseEnabled !== undefined && ui.autoPauseToggle) {
        ui.autoPauseToggle.checked = response.autoPauseEnabled;
      }

      if (response.state === RECORDING_STATES.RECORDING || response.state === RECORDING_STATES.PAUSED) {
        const base = response.startTime || 0;
        if (response.state === RECORDING_STATES.PAUSED && response.pausedAt) {
          elapsedBeforePause = Math.floor((response.pausedAt - base) / 1000);
        } else if (base) {
          elapsedBeforePause = Math.floor((Date.now() - base) / 1000);
        }
        const hrs = pad(Math.floor(elapsedBeforePause / 3600));
        const mins = pad(Math.floor((elapsedBeforePause % 3600) / 60));
        const secs = pad(elapsedBeforePause % 60);
        if (ui.time) ui.time.textContent = `${hrs}:${mins}:${secs}`;
      }

      updateUI(response.state);
    } else {
      drawVisualizer('idle');
    }
  } catch { drawVisualizer('idle'); }

  // Render other sessions
  renderActiveSessions();

  // Recovery check — only show banner when no recording is currently active anywhere.
  // This prevents the banner appearing mid-session after a "Continue" on a different tab.
  try {
    const orphaned = await getOrphanedSessions();
    if (orphaned.length > 0) {
      const hasAnyActive = allSessions.some(s => s.state !== RECORDING_STATES.INACTIVE);
      if (!hasAnyActive && ui.recoveryBanner) {
        const count = orphaned.reduce((n, s) => n + s.chunkCount, 0);
        const firstMeta = orphaned[0]?.metadata;
        const tabTitle = firstMeta?.tabTitle;
        const sub = ui.recoveryBanner.querySelector('.recovery-sub');
        if (sub) {
          const label = tabTitle ? `"${tabTitle}"` : `${orphaned.length} session(s)`;
          sub.textContent = `${label} · ${count} chunks`;
        }
        ui.recoveryBanner.classList.remove('hidden');
      }
    }
  } catch {}

  // ── Message listener ──
  chrome.runtime.onMessage.addListener((request) => {
    if (request.type !== MESSAGES.RECORDING_STATE) return;

    const tabId = request.tabId;
    const state = request.state;

    // Update allSessions cache
    const idx = allSessions.findIndex(s => s.tabId === tabId);
    if (state === RECORDING_STATES.INACTIVE) {
      if (idx >= 0) allSessions.splice(idx, 1);
    } else {
      const updated = {
        tabId,
        state,
        tabTitle: request.tabTitle ?? (idx >= 0 ? allSessions[idx].tabTitle : ''),
        startTime: request.startTime ?? (idx >= 0 ? allSessions[idx].startTime : 0),
        pausedAt: request.pausedAt ?? (idx >= 0 ? allSessions[idx].pausedAt : 0),
        format: idx >= 0 ? allSessions[idx].format : '',
        isAutoPaused: !!request.isAutoPaused,
      };
      if (idx >= 0) allSessions[idx] = updated;
      else allSessions.push(updated);
    }

    if (tabId === myTabId) {
      isAutoPaused = !!request.isAutoPaused;
      if (request.tabTitle !== undefined) currentTabTitle = request.tabTitle;
      updateUI(state);
    }

    renderActiveSessions();
  });

  // ── Button bindings ──
  if (ui.recordBtn) ui.recordBtn.addEventListener('click', toggleRecording);
  if (ui.pauseBtn) ui.pauseBtn.addEventListener('click', togglePause);

  if (ui.autoPauseToggle) {
    ui.autoPauseToggle.addEventListener('change', () => {
      chrome.runtime.sendMessage({
        type: 'SET_AUTO_PAUSE',
        target: 'background',
        tabId: myTabId,
        enabled: ui.autoPauseToggle.checked,
      }).catch(() => {});
    });
  }

  if (ui.settingsBtn) {
    ui.settingsBtn.addEventListener('click', () => {
      try {
        if (chrome.runtime.openOptionsPage) {
          chrome.runtime.openOptionsPage(() => {
            if (chrome.runtime.lastError) chrome.tabs.create({ url: 'options/options.html' });
          });
        } else {
          chrome.tabs.create({ url: 'options/options.html' });
        }
      } catch { chrome.tabs.create({ url: 'options/options.html' }); }
    });
  }

  if (ui.clearHistoryBtn) {
    ui.clearHistoryBtn.addEventListener('click', async () => {
      await chrome.storage.local.remove(HISTORY_CONFIG.STORAGE_KEY);
      renderHistory();
    });
  }

  if (ui.continueRecordingBtn) {
    ui.continueRecordingBtn.addEventListener('click', async () => {
      try {
        ui.continueRecordingBtn.disabled = true;
        ui.continueRecordingBtn.textContent = 'Opening...';
        const resp = await chrome.runtime.sendMessage({ type: MESSAGES.CONTINUE_RECORDING, target: 'background' });
        if (resp?.success) {
          if (ui.recoveryBanner) ui.recoveryBanner.classList.add('hidden');
        } else if (resp?.needsManualOpen) {
          // Update the banner subtitle to guide the user, keep banner visible
          const sub = ui.recoveryBanner?.querySelector('.recovery-sub');
          const title = ui.recoveryBanner?.querySelector('.recovery-title');
          if (title) title.textContent = 'Action needed';
          const urlHint = resp.tabUrl ? ` (${new URL(resp.tabUrl).hostname})` : '';
          if (sub) sub.textContent = `Open the original page${urlHint} and click Start Recording to continue.`;
        } else {
          throw new Error(resp?.error || 'Could not continue recording.');
        }
      } catch (err) {
        showError('Continue failed: ' + err.message);
      } finally {
        if (ui.continueRecordingBtn) {
          ui.continueRecordingBtn.disabled = false;
          ui.continueRecordingBtn.textContent = 'Continue';
        }
      }
    });
  }

  if (ui.recoverBtn) {
    ui.recoverBtn.addEventListener('click', async () => {
      try {
        ui.recoverBtn.disabled = true;
        ui.recoverBtn.textContent = '...';
        const resp = await chrome.runtime.sendMessage({ type: MESSAGES.RECOVER_RECORDING, target: 'background' });
        if (resp?.success) {
          if (ui.recoveryBanner) ui.recoveryBanner.classList.add('hidden');
        } else throw new Error(resp?.error || 'Recovery failed.');
      } catch (err) {
        showError('Recovery error: ' + err.message);
      } finally {
        if (ui.recoverBtn) { ui.recoverBtn.disabled = false; ui.recoverBtn.textContent = 'Recover'; }
      }
    });
  }

  if (ui.dismissRecoveryBtn) {
    ui.dismissRecoveryBtn.addEventListener('click', async () => {
      if (confirm('Delete the unsaved recording?')) {
        try {
          await chrome.runtime.sendMessage({ type: MESSAGES.CLEAR_RECOVERY, target: 'background' });
          if (ui.recoveryBanner) ui.recoveryBanner.classList.add('hidden');
        } catch (err) { console.error('[Popup] Clear failed:', err); }
      }
    });
  }
});
