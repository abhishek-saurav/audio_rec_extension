(() => {
  // Prevent multiple injections
  if (window.__chromeAudioRecorder_floatingUI) return;
  window.__chromeAudioRecorder_floatingUI = true;

  // ── MESSAGING CONSTANTS (Copied from constants.js for content script) ──
  const MESSAGES = {
    PAUSE_RECORDING: 'PAUSE_RECORDING',
    RESUME_RECORDING: 'RESUME_RECORDING',
    STOP_RECORDING: 'STOP_RECORDING',
    RECORDING_STATE: 'RECORDING_STATE'
  };

  // ── CREATE HOST AND SHADOW DOM ──
  const HOST_ID = 'chrome-audio-recorder-floating-host';
  
  // Clean up any existing instances just in case
  const existingHost = document.getElementById(HOST_ID);
  if (existingHost) existingHost.remove();

  const hostElement = document.createElement('div');
  hostElement.id = HOST_ID;
  hostElement.style.position = 'fixed';
  hostElement.style.top = '20px';
  hostElement.style.right = '20px';
  hostElement.style.zIndex = '2147483647'; // Max z-index
  hostElement.style.pointerEvents = 'auto'; // allow dragging

  const shadowRoot = hostElement.attachShadow({ mode: 'closed' });

  // ── TEMPLATE & CSS ──
  const template = document.createElement('template');
  template.innerHTML = `
    <style>
      :host {
        all: initial; /* Resets host styling */
      }
      .widget-container {
        display: flex;
        align-items: center;
        gap: 12px;
        background: rgba(30, 30, 30, 0.85);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(0, 242, 254, 0.3);
        border-radius: 50px;
        padding: 6px 12px 6px 6px;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        color: #fff;
        user-select: none;
        transition: border-color 0.3s;
      }
      .widget-container:hover {
        border-color: rgba(0, 242, 254, 0.7);
      }
      .drag-handle {
        width: 30px;
        height: 30px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.1);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: grab;
        transition: background 0.2s;
      }
      .drag-handle:hover {
        background: rgba(255, 255, 255, 0.2);
      }
      .drag-handle:active {
        cursor: grabbing;
      }
      .drag-handle svg {
        width: 14px;
        height: 14px;
        fill: #aaa;
      }
      .recording-indicator {
        width: 10px;
        height: 10px;
        background: #ff4444;
        border-radius: 50%;
        box-shadow: 0 0 8px rgba(255, 68, 68, 0.6);
        animation: pulse 2s infinite;
      }
      .recording-indicator.paused {
        background: #f0ad4e;
        box-shadow: 0 0 8px rgba(240, 173, 78, 0.6);
        animation: none;
      }
      @keyframes pulse {
        0% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.3); opacity: 0.7; }
        100% { transform: scale(1); opacity: 1; }
      }
      .btn {
        background: none;
        border: none;
        color: #fff;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        padding: 6px 12px;
        border-radius: 20px;
        transition: all 0.2s;
        outline: none;
      }
      .btn:hover {
        background: rgba(255, 255, 255, 0.1);
      }
      .btn-stop {
        color: #ff4444;
      }
      .btn-stop:hover {
        background: rgba(255, 68, 68, 0.15);
      }
      .divider {
        width: 1px;
        height: 20px;
        background: rgba(255, 255, 255, 0.2);
      }
    </style>
    <div class="widget-container">
      <div class="drag-handle" title="Drag to move">
        <svg viewBox="0 0 24 24">
          <path d="M10 9h4V6h3l-5-5-5 5h3v3zm-1 1H6V7l-5 5 5 5v-3h3v-4zm14 2l-5-5v3h-3v4h3v3l5-5zm-9 3h-4v3H7l5 5 5-5h-3v-3z"/>
        </svg>
      </div>
      <div class="recording-indicator" id="statusIndicator"></div>
      <span style="font-size: 13px; font-weight: 600; margin-right: 4px;">Recorder</span>
      <div class="divider"></div>
      <button class="btn" id="pauseResumeBtn">Pause</button>
      <button class="btn btn-stop" id="stopBtn">Stop</button>
    </div>
  `;

  shadowRoot.appendChild(template.content.cloneNode(true));
  document.body.appendChild(hostElement);

  // ── ELEMENTS & STATE ──
  const dragHandle = shadowRoot.querySelector('.drag-handle');
  const pauseResumeBtn = shadowRoot.getElementById('pauseResumeBtn');
  const stopBtn = shadowRoot.getElementById('stopBtn');
  const statusIndicator = shadowRoot.getElementById('statusIndicator');

  let isPaused = false;

  // ── DRAG LOGIC ──
  let isDragging = false;
  let offsetX = 0;
  let offsetY = 0;

  dragHandle.addEventListener('mousedown', (e) => {
    isDragging = true;
    const rect = hostElement.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    
    // Calculate new position
    let newX = e.clientX - offsetX;
    let newY = e.clientY - offsetY;
    
    // Constrain to viewport
    const maxX = window.innerWidth - hostElement.offsetWidth;
    const maxY = window.innerHeight - hostElement.offsetHeight;
    
    newX = Math.max(0, Math.min(newX, maxX));
    newY = Math.max(0, Math.min(newY, maxY));

    hostElement.style.left = `${newX}px`;
    hostElement.style.top = `${newY}px`;
    hostElement.style.right = 'auto'; // Disable right anchoring once moved
  });

  window.addEventListener('mouseup', () => {
    isDragging = false;
  });

  // ── BUTTON ACTIONS ──
  pauseResumeBtn.addEventListener('click', () => {
    const action = isPaused ? MESSAGES.RESUME_RECORDING : MESSAGES.PAUSE_RECORDING;
    chrome.runtime.sendMessage({ type: action }, (response) => {
      if (chrome.runtime.lastError) {
        console.error('[Floating UI] Communication error:', chrome.runtime.lastError);
        return;
      }
      
      // Optimistic UI update
      if (response && response.success) {
        isPaused = !isPaused;
        updateUIState();
      }
    });
  });

  stopBtn.addEventListener('click', () => {
    // Optimistically hide the UI so the user thinks it stopped instantly
    hostElement.style.display = 'none';
    chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING });
  });

  function updateUIState() {
    if (isPaused) {
      pauseResumeBtn.textContent = 'Resume';
      statusIndicator.classList.add('paused');
    } else {
      pauseResumeBtn.textContent = 'Pause';
      statusIndicator.classList.remove('paused');
    }
  }

  // ── EXTERNAL STATE LISTENER ──
  // Listen for background messages (like auto-pause kicking in)
  const messageListener = (request, sender, sendResponse) => {
    if (request.type === 'CLEANUP_FLOATING_UI') {
      hostElement.remove();
      chrome.runtime.onMessage.removeListener(messageListener);
      window.__chromeAudioRecorder_floatingUI = false;
      return;
    }
    
    if (request.type === MESSAGES.RECORDING_STATE) {
      const isNowPaused = request.state === 'PAUSED';
      if (isNowPaused !== isPaused) {
        isPaused = isNowPaused;
        updateUIState();
      }
      return;
    }
  };

  chrome.runtime.onMessage.addListener(messageListener);
})();
