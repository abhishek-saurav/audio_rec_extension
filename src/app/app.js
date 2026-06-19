import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES, HISTORY_CONFIG } from '../shared/constants.js';
import { formatFileSize } from '../shared/utils.js';
import { getOrphanedSessions } from '../storage/RecordingStore.js';

let allSessions = [];
let allTabs = [];
let currentFormat = 'mp3';
let searchQuery = '';

const ui = {};

// ── Helpers ──

function pad(n) { return String(n).padStart(2, '0'); }

function fmtElapsed(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function calcElapsed(sess) {
  if (!sess.startTime) return 0;
  if (sess.state === RECORDING_STATES.PAUSED && sess.pausedAt)
    return Math.max(0, Math.floor((sess.pausedAt - sess.startTime) / 1000));
  return Math.max(0, Math.floor((Date.now() - sess.startTime) / 1000));
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function escHtml(str) {
  return (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getDomain(url) {
  if (!url) return '';
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function isRestricted(url) {
  if (!url) return true;
  return /^(chrome|chrome-extension|edge|about|data|blob|devtools):/.test(url);
}

function getSession(tabId) { return allSessions.find(s => s.tabId === tabId) || null; }

function showToast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, 3000);
}

// ── Render: Active sessions ──

function renderActiveSessions() {
  const active = allSessions.filter(s =>
    s.state === RECORDING_STATES.RECORDING ||
    s.state === RECORDING_STATES.PAUSED ||
    s.state === RECORDING_STATES.STARTING
  );

  ui.activeSection?.classList.toggle('hidden', active.length === 0);

  // Header dot
  if (ui.headerDot) {
    ui.headerDot.classList.remove('recording', 'paused');
    if (active.some(s => s.state === RECORDING_STATES.RECORDING))
      ui.headerDot.classList.add('recording');
    else if (active.length > 0)
      ui.headerDot.classList.add('paused');
  }

  // Badge
  if (ui.recBadge) {
    if (active.length > 0) {
      ui.recBadge.textContent = `${active.length} recording${active.length > 1 ? 's' : ''}`;
      ui.recBadge.classList.remove('hidden');
    } else {
      ui.recBadge.classList.add('hidden');
    }
  }

  // Stop All — only show when 2+ sessions
  if (ui.stopAllBtn) ui.stopAllBtn.classList.toggle('hidden', active.length < 2);

  if (!ui.sessionsList) return;
  ui.sessionsList.innerHTML = active.map(sess => {
    const isPaused  = sess.state === RECORDING_STATES.PAUSED;
    const isStarting = sess.state === RECORDING_STATES.STARTING;
    const elapsed = isStarting ? 0 : calcElapsed(sess);
    const barsHtml = isPaused
      ? `<div class="mini-bars">${'<div class="mini-bar paused"></div>'.repeat(4)}</div>`
      : isStarting
        ? ''
        : `<div class="mini-bars">${'<div class="mini-bar"></div>'.repeat(4)}</div>`;

    return `
      <div class="session-item ${isPaused ? 'paused' : isStarting ? '' : 'recording'}">
        ${isPaused ? '<div class="session-dot"></div>' : barsHtml}
        <div class="session-info">
          <div class="session-title" title="${escHtml(sess.tabTitle || `Tab ${sess.tabId}`)}">${escHtml(sess.tabTitle || `Tab ${sess.tabId}`)}</div>
          <div class="session-meta-row">
            <span class="session-timer ${isPaused ? 'paused' : ''}" data-sess="${sess.tabId}">${isStarting ? 'Starting…' : fmtElapsed(elapsed)}</span>
            <span class="session-fmt">${escHtml((sess.format || 'mp3').toUpperCase())}</span>
          </div>
        </div>
        <div class="session-btns">
          <button class="sess-btn sess-pause" data-tabid="${sess.tabId}" title="${isPaused ? 'Resume' : 'Pause'}" ${isStarting ? 'disabled' : ''}>${isPaused ? '▶' : '⏸'}</button>
          <button class="sess-btn stop sess-stop" data-tabid="${sess.tabId}" title="Stop & Save" ${isStarting ? 'disabled' : ''}>⏹</button>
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
  const scrollTop = ui.tabList.scrollTop;

  const q = searchQuery.toLowerCase();

  // Group by windowId
  const byWindow = new Map();
  for (const tab of allTabs) {
    const matches = !q ||
      (tab.title || '').toLowerCase().includes(q) ||
      getDomain(tab.url).includes(q);
    if (!matches) continue;
    if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
    byWindow.get(tab.windowId).push(tab);
  }

  const windowIds = [...byWindow.keys()];

  if (windowIds.length === 0) {
    ui.tabList.innerHTML = q
      ? `<div class="no-results">No tabs match "${escHtml(q)}"</div>`
      : '<div class="empty-state">No tabs available</div>';
    ui.tabList.scrollTop = scrollTop;
    return;
  }

  const multiWindow = windowIds.length > 1;
  let html = '';
  let winIdx = 0;

  for (const winId of windowIds) {
    winIdx++;
    if (multiWindow) html += `<div class="window-hdr">Window ${winIdx}</div>`;
    for (const tab of byWindow.get(winId)) html += renderTabRow(tab);
  }

  ui.tabList.innerHTML = html;
  ui.tabList.scrollTop = scrollTop;

  ui.tabList.querySelectorAll('.tab-favicon[data-tabid-fav]').forEach(img => {
    img.addEventListener('error', () => {
      img.style.display = 'none';
      const ph = img.nextElementSibling;
      if (ph) ph.style.display = 'flex';
    });
  });

  ui.tabList.querySelectorAll('.btn-rec[data-action="start"]').forEach(btn =>
    btn.addEventListener('click', () => startRecording(Number(btn.dataset.tabid)))
  );
  ui.tabList.querySelectorAll('.btn-rec[data-action="stop"]').forEach(btn =>
    btn.addEventListener('click', () => stopSession(Number(btn.dataset.tabid)))
  );
  ui.tabList.querySelectorAll('.tab-btn[data-action="pause"]').forEach(btn =>
    btn.addEventListener('click', () => togglePause(Number(btn.dataset.tabid)))
  );
  ui.tabList.querySelectorAll('.btn-refresh').forEach(btn =>
    btn.addEventListener('click', () => reloadTab(Number(btn.dataset.tabid), btn))
  );
}

function renderTabRow(tab) {
  const sess       = getSession(tab.id);
  const isRec      = sess?.state === RECORDING_STATES.RECORDING;
  const isPaused   = sess?.state === RECORDING_STATES.PAUSED;
  const isStarting = sess?.state === RECORDING_STATES.STARTING;
  const restricted = isRestricted(tab.url);
  const domain     = getDomain(tab.url);
  const isCurrent  = tab.active;

  const rowClass = isRec ? 'recording' : isPaused ? 'paused' : '';

  const faviconHtml = tab.favIconUrl
    ? `<img class="tab-favicon" src="${escHtml(tab.favIconUrl)}" alt="" data-tabid-fav="${tab.id}">
       <div class="tab-favicon-ph" style="display:none">·</div>`
    : `<div class="tab-favicon-ph">·</div>`;

  const currentBadge = isCurrent ? `<span class="tab-current">current</span>` : '';

  let stateHtml;
  if (isStarting) {
    stateHtml = `<button class="btn-rec starting" disabled>Starting…</button>`;
  } else if (isRec) {
    stateHtml = `
      <span class="tab-rec-dot"></span>
      <span class="tab-rec-timer" data-tab="${tab.id}">${fmtElapsed(calcElapsed(sess))}</span>
      <button class="tab-btn" data-action="pause" data-tabid="${tab.id}" title="Pause">⏸</button>
      <button class="btn-rec stop-btn" data-action="stop" data-tabid="${tab.id}">Stop</button>`;
  } else if (isPaused) {
    stateHtml = `
      <span class="tab-rec-dot paused"></span>
      <span class="tab-rec-timer paused" data-tab="${tab.id}">${fmtElapsed(calcElapsed(sess))}</span>
      <button class="tab-btn" data-action="pause" data-tabid="${tab.id}" title="Resume">▶</button>
      <button class="btn-rec stop-btn" data-action="stop" data-tabid="${tab.id}">Stop</button>`;
  } else {
    const tipText = restricted ? 'Cannot record this page' : 'Record this tab';
    stateHtml = `<button class="btn-rec" data-action="start" data-tabid="${tab.id}"
      ${restricted ? 'disabled' : ''} title="${tipText}">Record</button>`;
  }

  return `
    <div class="tab-row ${rowClass}">
      <div class="tab-favicon-wrap">${faviconHtml}</div>
      <div class="tab-info">
        <div class="tab-title-row">
          <span class="tab-title${restricted ? ' muted' : ''}" title="${escHtml(tab.title || tab.url)}">${escHtml(tab.title || tab.url || 'Untitled')}</span>
          ${currentBadge}
          <button class="btn-refresh" data-tabid="${tab.id}" title="Reload tab">↻</button>
        </div>
        ${domain ? `<div class="tab-domain">${escHtml(domain)}</div>` : ''}
      </div>
      <div class="tab-state">${stateHtml}</div>
    </div>`;
}

// ── Live timer tick (no DOM re-renders) ──

function tickTimers() {
  for (const sess of allSessions) {
    if (sess.state !== RECORDING_STATES.RECORDING && sess.state !== RECORDING_STATES.PAUSED) continue;
    const fmt = fmtElapsed(calcElapsed(sess));
    const sEl = ui.sessionsList?.querySelector(`.session-timer[data-sess="${sess.tabId}"]`);
    if (sEl) sEl.textContent = fmt;
    const tEl = ui.tabList?.querySelector(`.tab-rec-timer[data-tab="${sess.tabId}"]`);
    if (tEl) tEl.textContent = fmt;
  }
}

// ── Controls ──

async function startRecording(tabId) {
  const tab = allTabs.find(t => t.id === tabId);
  const drmBypass = ui.drmToggle?.checked ?? false;
  const autoPause = ui.autoPauseToggle?.checked ?? true;

  // Optimistic STARTING
  const idx = allSessions.findIndex(s => s.tabId === tabId);
  const entry = { tabId, state: RECORDING_STATES.STARTING, tabTitle: tab?.title || '', startTime: 0, pausedAt: 0, format: currentFormat, isAutoPaused: false };
  if (idx >= 0) allSessions[idx] = entry; else allSessions.push(entry);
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

async function stopAll() {
  const active = allSessions.filter(s =>
    s.state === RECORDING_STATES.RECORDING || s.state === RECORDING_STATES.PAUSED
  );
  await Promise.all(active.map(s => stopSession(s.tabId)));
}

async function reloadTab(tabId, btn) {
  btn.classList.add('spinning');
  btn.disabled = true;
  try {
    await chrome.tabs.reload(tabId);
  } catch (err) {
    showToast('Could not reload tab');
  } finally {
    setTimeout(() => { btn.classList.remove('spinning'); btn.disabled = false; }, 1200);
  }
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
          <span class="history-fmt">${escHtml((item.format || 'mp3').toUpperCase())}</span>
          <div class="history-info">
            <div class="history-name" title="${escHtml(item.filename || item.title)}">${escHtml(item.title || 'Recording')}</div>
            <div class="history-meta">${escHtml(parts.join(' · '))}</div>
          </div>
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
  ui.fmtPills?.querySelectorAll('.fmt-pill').forEach(pill =>
    pill.addEventListener('click', () => {
      currentFormat = pill.dataset.fmt;
      chrome.storage.local.set({ audioFormat: currentFormat });
      applyFormat(currentFormat);
    })
  );
}

function applyFormat(fmt) {
  ui.fmtPills?.querySelectorAll('.fmt-pill').forEach(p =>
    p.classList.toggle('active', p.dataset.fmt === fmt)
  );
}

// ── Init ──

document.addEventListener('DOMContentLoaded', async () => {
  const { version } = chrome.runtime.getManifest();
  const vEl = document.getElementById('appVersion');
  if (vEl) vEl.textContent = `v${version}`;

  Object.assign(ui, {
    headerDot:       document.getElementById('headerDot'),
    recBadge:        document.getElementById('recBadge'),
    activeSection:   document.getElementById('activeSection'),
    sessionsList:    document.getElementById('sessionsList'),
    stopAllBtn:      document.getElementById('stopAllBtn'),
    tabList:         document.getElementById('tabList'),
    tabSearch:       document.getElementById('tabSearch'),
    searchClear:     document.getElementById('searchClear'),
    fmtPills:        document.getElementById('fmtPills'),
    drmToggle:       document.getElementById('drmToggle'),
    autoPauseToggle: document.getElementById('autoPauseToggle'),
    historyList:     document.getElementById('historyList'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    recoveryBanner:  document.getElementById('recoveryBanner'),
    recoverySub:     document.getElementById('recoverySub'),
    continueBtn:     document.getElementById('continueBtn'),
    recoverBtn:      document.getElementById('recoverBtn'),
    dismissBtn:      document.getElementById('dismissBtn'),
    settingsBtn:     document.getElementById('settingsBtn'),
  });

  setupFormat();

  // Restore toggles
  chrome.storage.local.get({ drmBypass: false }, prefs => {
    if (ui.drmToggle) ui.drmToggle.checked = prefs.drmBypass;
  });
  ui.drmToggle?.addEventListener('change', () =>
    chrome.storage.local.set({ drmBypass: ui.drmToggle.checked })
  );

  // Load data in parallel
  const [sessResp] = await Promise.allSettled([
    chrome.runtime.sendMessage({ type: MESSAGES.GET_ALL_SESSIONS }),
    chrome.tabs.query({}).then(tabs => { allTabs = tabs; }),
  ]);
  if (sessResp.status === 'fulfilled') allSessions = sessResp.value?.sessions || [];

  renderActiveSessions();
  renderTabList();
  renderHistory();

  // Recovery check — only show when no recording is active (prevents banner during a continue session)
  try {
    const orphaned = await getOrphanedSessions();
    if (orphaned.length > 0 && !allSessions.some(s => s.state !== RECORDING_STATES.INACTIVE)) {
      const count = orphaned.reduce((n, s) => n + s.chunkCount, 0);
      const firstTitle = orphaned[0]?.metadata?.tabTitle;
      const label = firstTitle ? `"${firstTitle}"` : `${orphaned.length} session(s)`;
      if (ui.recoverySub) ui.recoverySub.textContent = `${label} · ${count} chunks`;
      ui.recoveryBanner?.classList.remove('hidden');
    }
  } catch {}

  // Timer tick
  setInterval(tickTimers, 1000);

  // ── Search ──
  ui.tabSearch?.addEventListener('input', () => {
    searchQuery = ui.tabSearch.value.trim();
    ui.searchClear?.classList.toggle('hidden', !searchQuery);
    renderTabList();
  });
  ui.searchClear?.addEventListener('click', () => {
    if (ui.tabSearch) ui.tabSearch.value = '';
    searchQuery = '';
    ui.searchClear?.classList.add('hidden');
    renderTabList();
    ui.tabSearch?.focus();
  });

  // ── RECORDING_STATE from SW ──
  chrome.runtime.onMessage.addListener((request) => {
    if (request.type !== MESSAGES.RECORDING_STATE) return;
    const { tabId, state } = request;
    const idx = allSessions.findIndex(s => s.tabId === tabId);

    if (state === RECORDING_STATES.INACTIVE) {
      if (idx >= 0) allSessions.splice(idx, 1);
    } else {
      const prev = idx >= 0 ? allSessions[idx] : null;
      const updated = {
        tabId, state,
        tabTitle:    request.tabTitle  ?? prev?.tabTitle  ?? '',
        startTime:   request.startTime ?? prev?.startTime ?? 0,
        pausedAt:    request.pausedAt  ?? prev?.pausedAt  ?? 0,
        format:      prev?.format      ?? currentFormat,
        isAutoPaused: !!request.isAutoPaused,
      };
      if (idx >= 0) allSessions[idx] = updated; else allSessions.push(updated);
    }

    renderActiveSessions();
    renderTabList();
    if (state === RECORDING_STATES.INACTIVE) renderHistory();
  });

  // Keep tab list fresh
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.title && !changeInfo.favIconUrl && changeInfo.status !== 'complete') return;
    const idx = allTabs.findIndex(t => t.id === tabId);
    if (idx >= 0) allTabs[idx] = { ...allTabs[idx], ...tab };
    else allTabs.push(tab);
    renderTabList();
  });

  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    // Mark the newly active tab and unmark the old one within that window
    for (const t of allTabs) {
      if (t.windowId === windowId) t.active = (t.id === tabId);
    }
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

  ui.stopAllBtn?.addEventListener('click', stopAll);

  ui.clearHistoryBtn?.addEventListener('click', async () => {
    await chrome.storage.local.remove(HISTORY_CONFIG.STORAGE_KEY);
    renderHistory();
  });

  ui.settingsBtn?.addEventListener('click', () => {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else chrome.tabs.create({ url: 'options/options.html' });
  });

  ui.continueBtn?.addEventListener('click', async () => {
    const origText = ui.continueBtn.textContent;
    try {
      ui.continueBtn.textContent = 'Opening…';
      ui.continueBtn.disabled = true;
      const resp = await chrome.runtime.sendMessage({ type: MESSAGES.CONTINUE_RECORDING, target: 'background' });
      if (resp?.success) {
        ui.recoveryBanner?.classList.add('hidden');
      } else if (resp?.needsManualOpen) {
        // Update banner to guide the user — keep it visible so Recover/Discard still work
        const titleEl = ui.recoveryBanner?.querySelector('.recovery-title');
        if (titleEl) titleEl.textContent = 'Action needed';
        const urlHint = resp.tabUrl ? ` (${new URL(resp.tabUrl).hostname})` : '';
        if (ui.recoverySub) ui.recoverySub.textContent = `Open the original page${urlHint} and click Record to continue.`;
      } else {
        throw new Error(resp?.error || 'Could not continue recording.');
      }
    } catch (err) {
      showToast('Continue failed: ' + err.message);
    } finally {
      if (ui.continueBtn) { ui.continueBtn.textContent = origText; ui.continueBtn.disabled = false; }
    }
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
