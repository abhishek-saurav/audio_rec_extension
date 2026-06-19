import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES } from '../shared/constants.js';

/**
 * Audio Tab Recorder — Floating UI v2
 * Pill-shaped recording controller injected into the recorded tab.
 * Shadow DOM isolated, draggable, glass-morphism dark design.
 */
(() => {
  if (window.__audioRecorder_floatingUIActive) return;
  window.__audioRecorder_floatingUIActive = true;

  const CONTAINER_ID = 'atr-floating-root';

  let container = null;
  let shadowRoot = null;
  let state = RECORDING_STATES.INACTIVE;
  let startTime = 0;
  let timerInterval = null;
  let tabMuted = false;
  const pausedByUs = new Set();

  // ── Build UI ──

  function createUI() {
    container = document.createElement('div');
    container.id = CONTAINER_ID;
    Object.assign(container.style, {
      position: 'fixed',
      bottom: '28px',
      right: '28px',
      zIndex: '2147483647',
      userSelect: 'none',
      opacity: '0',
      transition: 'opacity 0.35s cubic-bezier(0.4, 0, 0.2, 1)',
      pointerEvents: 'none',
    });

    const host = document.createElement('div');
    host.style.pointerEvents = 'auto';
    container.appendChild(host);
    shadowRoot = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }

      .pill {
        display: flex;
        align-items: center;
        gap: 0;
        background: rgba(13, 17, 23, 0.88);
        backdrop-filter: blur(20px) saturate(180%);
        -webkit-backdrop-filter: blur(20px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 999px;
        padding: 0 4px 0 14px;
        height: 40px;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5), 0 0 0 0.5px rgba(255,255,255,0.04);
        cursor: grab;
        transition: border-color 0.2s, box-shadow 0.2s;
        white-space: nowrap;
        font-family: -apple-system, 'Inter', 'SF Pro Display', system-ui, sans-serif;
      }

      .pill:active { cursor: grabbing; }

      .pill:hover {
        border-color: rgba(0, 242, 254, 0.25);
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5), 0 0 12px rgba(0, 242, 254, 0.08);
      }

      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #f85149;
        flex-shrink: 0;
        transition: background 0.3s;
      }

      .recording .dot {
        background: #3fb950;
        animation: pulse 1.6s ease infinite;
      }

      .paused .dot {
        background: #e3b341;
        animation: pulse 2.5s ease infinite;
      }

      @keyframes pulse {
        0%, 100% { transform: scale(0.8); opacity: 0.7; }
        50% { transform: scale(1.2); opacity: 1; }
      }

      .timer {
        font-family: 'SF Mono', 'Fira Code', 'JetBrains Mono', monospace;
        font-size: 13px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: rgba(230, 237, 243, 0.9);
        letter-spacing: 0.02em;
        min-width: 60px;
        margin-left: 9px;
      }

      .sep {
        width: 1px;
        height: 18px;
        background: rgba(255, 255, 255, 0.07);
        margin: 0 6px;
        flex-shrink: 0;
      }

      .btn {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        border: none;
        background: transparent;
        color: rgba(230, 237, 243, 0.7);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: all 0.15s ease;
        font-size: 13px;
        flex-shrink: 0;
        outline: none;
      }

      .btn:hover {
        background: rgba(255, 255, 255, 0.08);
        color: rgba(230, 237, 243, 1);
      }

      .btn:active {
        background: rgba(255, 255, 255, 0.04);
        transform: scale(0.92);
      }

      .btn-stop:hover {
        background: rgba(248, 81, 73, 0.18);
        color: #f85149;
      }

      .btn-mute.muted {
        color: #e3b341;
      }

      .btn-mute:hover {
        background: rgba(227, 179, 65, 0.15);
        color: #e3b341;
      }
    `;

    const html = `
      <div class="pill" id="pill">
        <div class="dot"></div>
        <div class="timer" id="timer">00:00:00</div>
        <div class="sep"></div>
        <button class="btn btn-mute" id="muteBtn" title="Mute tab speakers (recording continues)">🔊</button>
        <button class="btn" id="pauseResumeBtn" title="Pause / Resume">⏸</button>
        <button class="btn btn-stop" id="stopBtn" title="Stop & Save">⏹</button>
      </div>
    `;

    shadowRoot.appendChild(style);
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    shadowRoot.appendChild(wrap);

    document.body.appendChild(container);
    requestAnimationFrame(() => { container.style.opacity = '1'; });

    setupDragging();
    setupEvents();
  }

  // ── Dragging ──

  function setupDragging() {
    let dragging = false;
    let startX = 0, startY = 0, initX = 0, initY = 0;
    const pill = shadowRoot.getElementById('pill');

    pill.addEventListener('mousedown', (e) => {
      if (e.target.closest('.btn')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = container.getBoundingClientRect();
      initX = rect.left;
      initY = rect.top;
      pill.style.cursor = 'grabbing';
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      container.style.bottom = 'auto';
      container.style.right = 'auto';
      let nx = initX + (e.clientX - startX);
      let ny = initY + (e.clientY - startY);
      nx = Math.max(8, Math.min(nx, window.innerWidth - container.offsetWidth - 8));
      ny = Math.max(8, Math.min(ny, window.innerHeight - container.offsetHeight - 8));
      container.style.left = `${nx}px`;
      container.style.top = `${ny}px`;
    });

    window.addEventListener('mouseup', () => {
      if (dragging) { dragging = false; pill.style.cursor = 'grab'; }
    });
  }

  // ── Events ──

  function updateMuteBtn() {
    const btn = shadowRoot.getElementById('muteBtn');
    if (!btn) return;
    btn.textContent = tabMuted ? '🔇' : '🔊';
    btn.title = tabMuted ? 'Unmute tab speakers' : 'Mute tab speakers (recording continues)';
    btn.classList.toggle('muted', tabMuted);
  }

  function setupEvents() {
    shadowRoot.getElementById('muteBtn').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: MESSAGES.TOGGLE_PLAYBACK_MUTE, target: 'background' }, (resp) => {
        if (resp?.success) { tabMuted = resp.muted; updateMuteBtn(); }
      });
    });

    shadowRoot.getElementById('pauseResumeBtn').addEventListener('click', () => {
      const type = state === RECORDING_STATES.RECORDING
        ? MESSAGES.PAUSE_RECORDING
        : MESSAGES.RESUME_RECORDING;
      chrome.runtime.sendMessage({ type, target: 'background' });
    });

    shadowRoot.getElementById('stopBtn').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING, target: 'background' });
    });

    window.addEventListener('beforeunload', cleanup);
  }

  // ── Timer ──

  function formatTime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return [h, m, sec].map(v => String(v).padStart(2, '0')).join(':');
  }

  function tickTimer() {
    const el = shadowRoot.getElementById('timer');
    if (!el) return;
    el.textContent = formatTime(startTime > 0 ? Date.now() - startTime : 0);
  }

  // ── State sync ──

  function syncState(newState, data) {
    state = newState;
    const pill = shadowRoot.getElementById('pill');
    const pauseBtn = shadowRoot.getElementById('pauseResumeBtn');

    pill.classList.remove('recording', 'paused');

    if (state === RECORDING_STATES.RECORDING) {
      pill.classList.add('recording');
      pauseBtn.textContent = '⏸';
      if (data?.startTime) startTime = data.startTime;
      if (!timerInterval) timerInterval = setInterval(tickTimer, 500);
    } else if (state === RECORDING_STATES.PAUSED) {
      pill.classList.add('paused');
      pauseBtn.textContent = '▶';
      clearInterval(timerInterval);
      timerInterval = null;
    } else if (state === RECORDING_STATES.INACTIVE) {
      cleanup();
    }
  }

  // ── Media sync (pause/resume page video/audio) ──

  function pausePageMedia() {
    pausedByUs.clear();
    document.querySelectorAll('video, audio').forEach(el => {
      if (!el.paused) { el.pause(); pausedByUs.add(el); }
    });
  }

  function resumePageMedia() {
    pausedByUs.forEach(el => el.play().catch(() => {}));
    pausedByUs.clear();
  }

  // ── Cleanup ──

  function cleanup() {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    pausedByUs.clear();
    tabMuted = false;
    if (container) {
      container.style.opacity = '0';
      setTimeout(() => { container?.remove(); }, 350);
      container = null;
    }
    window.__audioRecorder_floatingUIActive = false;
  }

  // ── Init ──

  createUI();

  chrome.runtime.sendMessage({ type: MESSAGES.GET_RECORDING_STATE }, (resp) => {
    if (resp && resp.state !== RECORDING_STATES.INACTIVE) {
      syncState(resp.state, { startTime: resp.startTime || 0 });
    }
  });

  chrome.runtime.onMessage.addListener((request) => {
    if (request.type === MESSAGES.RECORDING_STATE) {
      syncState(request.state, { startTime: request.startTime });
    }
    if (request.type === 'CLEANUP_FLOATING_UI') cleanup();
    if (request.type === MESSAGES.PAUSE_TAB_MEDIA) pausePageMedia();
    if (request.type === MESSAGES.RESUME_TAB_MEDIA) resumePageMedia();
  });

})();
