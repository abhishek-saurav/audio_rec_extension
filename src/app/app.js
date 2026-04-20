import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES, HISTORY_CONFIG } from '../shared/constants.js';
import { formatFileSize } from '../shared/utils.js';
import { getOrphanedSessions } from '../storage/RecordingStore.js';

let allSessions = []; // { tabId, state, tabTitle, startTime, pausedAt, format, isAutoPaused }
let allTabs = [];     // chrome.Tab[]
let currentFormat = 'mp3';

const ui = {};

// ── Helpers ──

function pad(n) { return String(n).padStart(2, '0'); }

function fmtElapsed(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function calcElapsed(sess) {
  if (!sess.startTime) return 0;
  if (sess.state === RECORDING_STATES.PAUSED && sess.pausedAt) {
    return Math.max(0, Math.floor((sess.pausedAt - sess.startTime) / 1000));
  }
  return Math.max(0, Math.floor((Date.now() - sess.startTime) / 1000));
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
  return (str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isRestricted(url) {
  if (!url) return true;
  return /^(chrome|chrome-extension|edge|about|data|blob):/.test(url);
}

function showToast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, 3000);
}

function getSession(tabId) {
  return allSessions.find(s => s.tabId === tabId) || null;
}

// ── Render: Active sessions panel ──

function renderActiveSessions() {
  const active = allSessions.filter(
    s => s.state === RECORDING_STATES.RECORDING
      || s.state === RECORDING_STATES.PAUSED
      || s.state === RECORDING_STATES.STARTING
  );

  ui.activePanel?.classList.toggle('hidden', active.length === 0);

  if (ui.sessionBadge) {
    if (active.length > 0) {
      ui.sessionBadge.textContent = `${active.length} recording${active.length > 1 ? 's' : ''}`;
      ui.sessionBadge.classList.remove('hidden');
    } else {
      ui.sessionBadge.classList.add('hidden');
    }
  }

  if (ui.headerDot) {
    ui.headerDot.classList.remove('recording', 'paused');
    if (active.some(s => s.state === RECORDING_STATES.RECORDING)) {
      ui.headerDot.classList.add('recording');
    } else if (active.length > 0) {
      ui.headerDot.classList.add('paused');
    }
  }

  if (!ui.sessionsList) return;
  ui.sessionsList.innerHTML = active.map(sess => {
    const isPaused = sess.state === RECORDING_STATES.PAUSED;
    const isStarting = sess.state === RECORDING_STATES.STARTING;
    const elapsed = isStarting ? 0 : calcElapsed(sess);
    return `
      <div class="session-item">
        <div class="session-dot ${isPaused ? 'paused' : ''}"></div>
        <div class="session-title" title="${escHtml(sess.tabTitle || `Tab ${sess.tabId}`)}">${escHtml(sess.tabTitle || `Tab ${sess.tabId}`)}</div>
        <span class="session-fmt">${escHtml((sess.format || 'mp3').toUpperCase())}</span>
        <span class="session-timer" data-sess="${sess.tabId}">${isStarting ? '…' : fmtElapsed(elapsed)}</span>
        <div class="session-btns">
          <button class="btn-ico sess-pause" data-tabid="${sess.tabId}" title="${isPaused ? 'Resume' : 'Pause'}" ${isStarting ? 'disabled' : ''}>${isPaused ? '▶' : '⏸'}</button>
          <button class="btn-ico sess-stop"  data-tabid="${sess.tabId}" title="Stop" ${isStarting ? 'disabled' : ''}>⏹</button>
        </div>
      </div>`;
  }).join('');

  ui.sessionsList.querySelectorAll('.sess-stop').forEach(btn =>
    btn.addEventListener('click', () => stopSession(Number(btn.dataset.tabid)))
  );
  ui.sessionsList.querySelectorAll('.sess-pause').forEach(btn =>
    btn.addEventListener('click', () => togglePause(Number(btn.dataset.tabid)))
  );
}

// ── Render: Tab list ──

function renderTabList() {
  if (!ui.tabList) return;

  // Group tabs by windowId, preserving order
  const byWindow = new Map();
  for (const tab of allTabs) {
    if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
    byWindow.get(tab.windowId).push(tab);
  }

  const windowIds = [...byWindow.keys()];
  const multiWindow = windowIds.length > 1;

  let html = '';
  let winIdx = 0;
  for (const winId of windowIds) {
    winIdx++;
    if (multiWindow) html += `<div class="window-hdr">Window ${winIdx}</div>`;
    for (const tab of byWindow.get(winId)) {
      html += renderTabRow(tab);
    }
  }

  ui.tabList.innerHTML = html || '<div class="empty-state">No tabs available</div>';

  ui.tabList.querySelectorAll('.btn-rec[data-action="start"]').forEach(btn =>
    btn.addEventListener('click', () => startRecording(Number(btn.dataset.tabid)))
  );
  ui.tabList.querySelectorAll('.btn-rec[data-action="stop"]').forEach(btn =>
    btn.addEventListener('click', () => stopSession(Number(btn.dataset.tabid)))
  );
  ui.tabList.querySelectorAll('.btn-ico[data-action="pause"]').forEach(btn =>
    btn.addEventListener('click', () => togglePause(Number(btn.dataset.tabid)))
  );
}

function renderTabRow(tab) {
  const sess = getSession(tab.id);
  const isRec     = sess?.state === RECORDING_STATES.RECORDING;
  const isPaused  = sess?.state === RECORDING_STATES.PAUSED;
  const isStarting = sess?.state === RECORDING_STATES.STARTING;
  const restricted = isRestricted(tab.url);

  const faviconHtml = tab.favIconUrl
    ? `<img class="tab-favicon" src="${escHtml(tab.favIconUrl)}" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
       <div class="tab-favicon-ph" style="display:none">·</div>`
    : `<div class="tab-favicon-ph">·</div>`;

  let stateHtml;
  if (isStarting) {
    stateHtml = `<button class="btn-rec" disabled>Starting…</button>`;
  } else if (isRec) {
    const elapsed = calcElapsed(sess);
    stateHtml = `
      <span class="rec-dot"></span>
      <span class="tab-timer" data-tab="${tab.id}">${fmtElapsed(elapsed)}</span>
      <button class="btn-ico" data-action="pause" data-tabid="${tab.id}" title="Pause">⏸</button>
      <button class="btn-rec stop-btn" data-action="stop" data-tabid="${tab.id}">Stop</button>`;
  } else if (isPaused) {
    const elapsed = calcElapsed(sess);
    stateHtml = `
      <span class="rec-dot paused"></span>
      <span class="tab-timer paused" data-tab="${tab.id}">${fmtElapsed(elapsed)}</span>
      <button class="btn-ico" data-action="pause" data-tabid="${tab.id}" title="Resume">▶</button>
      <button class="btn-rec stop-btn" data-action="stop" data-tabid="${tab.id}">Stop</button>`;
  } else {
    const title = restricted ? 'Cannot record this page' : 'Start recording this tab';
    stateHtml = `<button class="btn-rec" data-action="start" data-tabid="${tab.id}" ${restricted ? 'disabled' : ''} title="${title}">Record</button>`;
  }

  return `
    <div class="tab-row">
      ${faviconHtml}
      <div class="tab-title${restricted ? ' muted' : ''}" title="${escHtml(tab.title || tab.url)}">${escHtml(tab.title || tab.url || 'Untitled')}</div>
      <div class="tab-state">${stateHtml}</div>
    </div>`;
}

// ── Live timer tick ──

function tickTimers() {
  allSessions.forEach(sess => {
    if (sess.state !== RECORDING_STATES.RECORDING && sess.state !== RECORDING_STATES.PAUSED) return;
    const elapsed = calcElapsed(sess);
    const fmt = fmtElapsed(elapsed);
    const sessEl = ui.sessionsList?.querySelector(`.session-timer[data-sess="${sess.tabId}"]`);
    if (sessEl) sessEl.textContent = fmt;
    const tabEl = ui.tabList?.querySelector(`.tab-timer[data-tab="${sess.tabId}"]`);
    if (tabEl) tabEl.textContent = fmt;
  });
}

// ── Controls ──

async function startRecording(tabId) {
  const tab = allTabs.find(t => t.id === tabId);
  const drmBypass = ui.drmToggle?.checked ?? false;
  const autoPause = ui.autoPauseToggle?.checked ?? true;

  // Optimistic STARTING state while SW works
  const existing = allSessions.findIndex(s => s.tabId === tabId);
  const optimistic = { tabId, state: RECORDING_STATES.STARTING, tabTitle: tab?.title || '', startTime: 0, pausedAt: 0, format: currentFormat, isAutoPaused: false };
  if (existing >= 0) allSessions[existing] = optimistic;
  else allSessions.push(optimistic);
  renderActiveSessions();
  renderTabList();

  try {
    const prefs = await chrome.storage.local.get({ autoSave: false });
    const resp = await chrome.runtime.sendMessage({
      type: MESSAGES.START_RECORDING,
      target: 'background',
      tabId,
      drmBypass,
      autoPause,
      audioFormat: currentFormat,
      autoSave: prefs.autoSave,
    });
    if (!resp?.success) throw new Error(resp?.error || 'Failed to start recording');
  } catch (err) {
    // Roll back optimistic entry
    allSessions = allSessions.filter(s => !(s.tabId === tabId && s.state === RECORDING_STATES.STARTING));
    renderActiveSessions();
    renderTabList();
    showToast(err.message || 'Failed to start');
  }
}

async function stopSession(tabId) {
  try {
    const resp = await chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING, target: 'background', tabId });
    if (!resp?.success) throw new Error(resp?.error || 'Failed to stop');
  } catch (err) { showToast(err.message || 'Error stopping'); }
}

async function togglePause(tabId) {
  const sess = getSession(tabId);
  if (!sess) return;
  const type = sess.state === RECORDING_STATES.RECORDING ? MESSAGES.PAUSE_RECORDING : MESSAGES.RESUME_RECORDING;
  try {
    const resp = await chrome.runtime.sendMessage({ type, target: 'background', tabId });
    if (!resp?.success) throw new Error(resp?.error || 'Failed');
  } catch (err) { showToast(err.message || 'Error'); }
}

// ── History ──

async function renderHistory() {
  if (!ui.historyList) return;
  try {
    const data = await chrome.storage.local.get({ [HISTORY_CONFIG.STORAGE_KEY]: [] });
    const history = data[HISTORY_CONFIG.STORAGE_KEY];
    if (history.length === 0) {
      ui.historyList.innerHTML = '<div class="empty-state">No recordings yet</div>';
      ui.clearHistoryBtn?.classList.add('hidden');
      return;
    }
    ui.clearHistoryBtn?.classList.remove('hidden');
    ui.historyList.innerHTML = history.map(item => {
      const d = new Date(item.date);
      const dateStr = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const parts = [
        item.duration > 0 ? fmtDuration(item.duration) : '',
        item.size > 0 ? formatFileSize(item.size) : '',
        `${dateStr} ${timeStr}`,
      ].filter(Boolean);
      return `
        <div class="history-item">
          <span class="history-icon">${escHtml((item.format || 'mp3').toUpperCase())}</span>
          <div class="history-name" title="${escHtml(item.filename || item.title)}">${escHtml(item.title || 'Recording')}</div>
          <div class="history-meta">${escHtml(parts.join(' · '))}</div>
        </div>`;
    }).join('');
  } catch (err) { console.warn('[App] History render failed:', err); }
}

// ── Format selector ──

function setupFormat() {
  chrome.storage.local.get({ audioFormat: 'mp3' }, prefs => {
    currentFormat = prefs.audioFormat || 'mp3';
    applyFormat(currentFormat);
  });
  ui.fmtPills?.querySelectorAll('.fmt-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      currentFormat = pill.dataset.fmt;
      chrome.storage.local.set({ audioFormat: currentFormat });
      applyFormat(currentFormat);
    });
  });
}

function applyFormat(fmt) {
  ui.fmtPills?.querySelectorAll('.fmt-pill').forEach(p =>
    p.classList.toggle('active', p.dataset.fmt === fmt)
  );
}

// ── Init ──

document.addEventListener('DOMContentLoaded', async () => {
  Object.assign(ui, {
    headerDot:      document.getElementById('headerDot'),
    sessionBadge:   document.getElementById('sessionBadge'),
    activePanel:    document.getElementById('activePanel'),
    sessionsList:   document.getElementById('sessionsList'),
    tabList:        document.getElementById('tabList'),
    fmtPills:       document.getElementById('fmtPills'),
    drmToggle:      document.getElementById('drmToggle'),
    autoPauseToggle: document.getElementById('autoPauseToggle'),
    historyList:    document.getElementById('historyList'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    recoveryBanner: document.getElementById('recoveryBanner'),
    recoverySub:    document.getElementById('recoverySub'),
    recoverBtn:     document.getElementById('recoverBtn'),
    dismissBtn:     document.getElementById('dismissBtn'),
    settingsBtn:    document.getElementById('settingsBtn'),
  });

  setupFormat();

  // Restore persisted prefs
  chrome.storage.local.get({ drmBypass: false }, prefs => {
    if (ui.drmToggle) ui.drmToggle.checked = prefs.drmBypass;
  });
  if (ui.drmToggle) {
    ui.drmToggle.addEventListener('change', () =>
      chrome.storage.local.set({ drmBypass: ui.drmToggle.checked })
    );
  }

  // Load data
  try {
    const resp = await chrome.runtime.sendMessage({ type: MESSAGES.GET_ALL_SESSIONS });
    allSessions = resp?.sessions || [];
  } catch {}

  try {
    allTabs = await chrome.tabs.query({});
  } catch {}

  renderActiveSessions();
  renderTabList();
  renderHistory();

  // Recovery check
  try {
    const orphaned = await getOrphanedSessions();
    const anyActive = allSessions.some(s => s.state !== RECORDING_STATES.INACTIVE);
    if (orphaned.length > 0 && !anyActive) {
      const count = orphaned.reduce((n, s) => n + s.chunkCount, 0);
      if (ui.recoverySub) ui.recoverySub.textContent = `${orphaned.length} session(s) · ${count} chunks`;
      ui.recoveryBanner?.classList.remove('hidden');
    }
  } catch {}

  // Live timers
  setInterval(tickTimers, 1000);

  // ── RECORDING_STATE broadcasts from SW ──
  chrome.runtime.onMessage.addListener((request) => {
    if (request.type !== MESSAGES.RECORDING_STATE) return;
    const { tabId, state } = request;
    const idx = allSessions.findIndex(s => s.tabId === tabId);

    if (state === RECORDING_STATES.INACTIVE) {
      if (idx >= 0) allSessions.splice(idx, 1);
    } else {
      const prev = idx >= 0 ? allSessions[idx] : null;
      const updated = {
        tabId,
        state,
        tabTitle:    request.tabTitle   ?? prev?.tabTitle   ?? '',
        startTime:   request.startTime  ?? prev?.startTime  ?? 0,
        pausedAt:    request.pausedAt   ?? prev?.pausedAt   ?? 0,
        format:      prev?.format       ?? currentFormat,
        isAutoPaused: !!request.isAutoPaused,
      };
      if (idx >= 0) allSessions[idx] = updated;
      else allSessions.push(updated);
    }

    renderActiveSessions();
    renderTabList();
    if (state === RECORDING_STATES.INACTIVE) renderHistory();
  });

  // Keep tab list fresh as the user navigates
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.title && !changeInfo.favIconUrl && changeInfo.status !== 'complete') return;
    const idx = allTabs.findIndex(t => t.id === tabId);
    if (idx >= 0) allTabs[idx] = { ...allTabs[idx], ...tab };
    else allTabs.push(tab);
    renderTabList();
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    allTabs = allTabs.filter(t => t.id !== tabId);
    renderTabList();
  });

  chrome.tabs.onCreated.addListener((tab) => {
    allTabs.push(tab);
    renderTabList();
  });

  // ── Button handlers ──

  ui.clearHistoryBtn?.addEventListener('click', async () => {
    await chrome.storage.local.remove(HISTORY_CONFIG.STORAGE_KEY);
    renderHistory();
  });

  ui.settingsBtn?.addEventListener('click', () => {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else chrome.tabs.create({ url: 'options/options.html' });
  });

  ui.recoverBtn?.addEventListener('click', async () => {
    try {
      ui.recoverBtn.textContent = '…';
      ui.recoverBtn.disabled = true;
      const resp = await chrome.runtime.sendMessage({ type: MESSAGES.RECOVER_RECORDING, target: 'background' });
      if (resp?.success) ui.recoveryBanner?.classList.add('hidden');
      else throw new Error(resp?.error || 'Recovery failed');
    } catch (err) {
      showToast('Recovery error: ' + err.message);
    } finally {
      if (ui.recoverBtn) { ui.recoverBtn.textContent = 'Recover'; ui.recoverBtn.disabled = false; }
    }
  });

  ui.dismissBtn?.addEventListener('click', async () => {
    if (!confirm('Delete the unsaved recording?')) return;
    try {
      await chrome.runtime.sendMessage({ type: MESSAGES.CLEAR_RECOVERY, target: 'background' });
      ui.recoveryBanner?.classList.add('hidden');
    } catch (err) { showToast('Error: ' + err.message); }
  });
});
