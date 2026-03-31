import { MESSAGES } from '../messaging/messages.js';
import { RECORDING_STATES } from '../shared/constants.js';
import { getChunkCount } from '../storage/RecordingStore.js';

let currentState = RECORDING_STATES.INACTIVE;
let timerInterval = null;
let startTime = 0;
let elapsedBeforePause = 0;
let animFrame;
let isAutoPaused = false;

// UI references — initialized after DOM is ready
let ui = {};

function drawVisualizer(mode) {
  const ctx = ui.canvas.getContext('2d');
  ui.canvas.width = ui.canvas.offsetWidth * (window.devicePixelRatio || 1);
  ui.canvas.height = ui.canvas.offsetHeight * (window.devicePixelRatio || 1);
  ctx.scale(window.devicePixelRatio || 1, window.devicePixelRatio || 1);
  
  const width = ui.canvas.offsetWidth;
  const height = ui.canvas.offsetHeight;
  
  function render() {
    ctx.clearRect(0, 0, width, height);
    
    if (mode === 'active') {
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      for (let i = 0; i < width; i++) {
        const amplitude = 15 + Math.sin(i * 0.02 + Date.now() * 0.005) * 10 
                             + Math.random() * 5;
        const y = Math.sin(i * 0.05 + Date.now() * 0.015) * amplitude + height / 2;
        ctx.lineTo(i, y);
      }
      ctx.strokeStyle = '#00f2fe';
      ctx.lineWidth = 2;
      ctx.shadowBlur = 10;
      ctx.shadowColor = '#00f2fe';
      ctx.stroke();
      animFrame = requestAnimationFrame(render);
    } else if (mode === 'paused') {
      // Frozen waveform — static sine wave in amber
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      for (let i = 0; i < width; i++) {
        const y = Math.sin(i * 0.05) * 15 + height / 2;
        ctx.lineTo(i, y);
      }
      ctx.strokeStyle = '#ffb347';
      ctx.lineWidth = 2;
      ctx.shadowBlur = 6;
      ctx.shadowColor = '#ffb347';
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.strokeStyle = '#333';
      ctx.lineWidth = 2;
      ctx.shadowBlur = 0;
      ctx.stroke();
    }
  }
  
  if (animFrame) cancelAnimationFrame(animFrame);
  render();
}

document.addEventListener('DOMContentLoaded', async () => {
    ui = {
        dot: document.getElementById('recordingDot'),
        time: document.getElementById('timeDisplay'),
        text: document.getElementById('statusText'),
        btn: document.getElementById('recordBtn'),
        btnText: document.getElementById('btnText'),
        pauseBtn: document.getElementById('pauseBtn'),
        pauseBtnText: document.getElementById('pauseBtnText'),
        error: document.getElementById('errorMsg'),
        autoPauseToggle: document.getElementById('autoPauseToggle'),
        autoPauseBadge: document.getElementById('autoPauseBadge'),
        canvas: document.getElementById('waveformCanvas'),
        settingsBtn: document.getElementById('settingsBtn'),
        recoveryBanner: document.getElementById('recoveryBanner'),
        recoverBtn: document.getElementById('recoverBtn'),
        dismissRecoveryBtn: document.getElementById('dismissRecoveryBtn')
    };

    try {
        const response = await chrome.runtime.sendMessage({ type: MESSAGES.GET_RECORDING_STATE });
        if (response && response.state) {
            isAutoPaused = !!response.isAutoPaused;
            if (response.autoPauseEnabled !== undefined) {
                ui.autoPauseToggle.checked = response.autoPauseEnabled;
            }
            updateUI(response.state);
        } else {
            drawVisualizer('idle');
        }
    } catch (e) {
        console.error("Could not fetch initial state: ", e);
        drawVisualizer('idle');
    }

    // Check for orphaned chunks for recovery banner
    try {
        const count = await getChunkCount();
        if (count > 0) {
            const stateResp = await chrome.runtime.sendMessage({ type: MESSAGES.GET_RECORDING_STATE });
            if (stateResp && stateResp.state === RECORDING_STATES.INACTIVE) {
                ui.recoveryBanner.classList.remove('hidden');
            }
        }
    } catch (e) {
        console.warn("Storage check failed:", e);
    }

    chrome.runtime.onMessage.addListener((request) => {
        if (request.type === MESSAGES.RECORDING_STATE) {
            isAutoPaused = !!request.isAutoPaused;
            updateUI(request.state);
        }
    });

    ui.btn.addEventListener('click', toggleRecording);
    ui.pauseBtn.addEventListener('click', togglePause);

    // Auto-pause toggle — send setting to service worker live
    ui.autoPauseToggle.addEventListener('change', () => {
        chrome.runtime.sendMessage({
            type: 'SET_AUTO_PAUSE',
            target: 'background',
            enabled: ui.autoPauseToggle.checked
        }).catch(() => {});
    });

    if (ui.settingsBtn) {
        ui.settingsBtn.addEventListener('click', () => {
            try {
                if (chrome.runtime.openOptionsPage) {
                    chrome.runtime.openOptionsPage((err) => {
                        if (chrome.runtime.lastError) {
                            console.warn("openOptionsPage failed, falling back to tabs.create:", chrome.runtime.lastError.message);
                            chrome.tabs.create({ url: 'options/options.html' });
                        }
                    });
                } else {
                    chrome.tabs.create({ url: 'options/options.html' });
                }
            } catch (err) {
                console.error("Critical failure opening options:", err);
                chrome.tabs.create({ url: 'options/options.html' });
            }
        });
    }
});

async function toggleRecording() {
    ui.error.classList.add('hidden');
    
    if (currentState === RECORDING_STATES.INACTIVE) {
        // If recovery banner is active, warn user
        if (!ui.recoveryBanner.classList.contains('hidden')) {
            if (!confirm('You have an unsaved recording. Starting a new one will delete it forever! Proceed anyway?')) {
                return;
            }
            ui.recoveryBanner.classList.add('hidden');
        }

        updateUI(RECORDING_STATES.STARTING);
        try {
            const prefs = await chrome.storage.local.get({
                audioFormat: 'wav',
                drmBypass: false,
                autoSave: false
            });

            const resp = await chrome.runtime.sendMessage({ 
                type: MESSAGES.START_RECORDING,
                drmBypass: prefs.drmBypass,
                autoPause: ui.autoPauseToggle.checked,
                audioFormat: prefs.audioFormat,
                autoSave: prefs.autoSave
            });
            if (!resp || !resp.success) {
                throw new Error((resp && resp.error) ? resp.error : 'Connection error.');
            }
        } catch (err) {
            showError(err.message || 'Failed to start recording');
            updateUI(RECORDING_STATES.INACTIVE);
        }
    } else if (currentState === RECORDING_STATES.RECORDING || currentState === RECORDING_STATES.PAUSED) {
        try {
            const resp = await chrome.runtime.sendMessage({ type: MESSAGES.STOP_RECORDING });
            if (!resp || !resp.success) {
                throw new Error((resp && resp.error) ? resp.error : 'Failed to stop.');
            }
        } catch (err) {
            showError(err.message || 'Error occurred stopping.');
        }
    }
}

async function togglePause() {
    ui.error.classList.add('hidden');

    if (currentState === RECORDING_STATES.RECORDING) {
        try {
            const resp = await chrome.runtime.sendMessage({ type: MESSAGES.PAUSE_RECORDING });
            if (!resp || !resp.success) {
                throw new Error((resp && resp.error) ? resp.error : 'Failed to pause.');
            }
        } catch (err) {
            showError(err.message || 'Error pausing.');
        }
    } else if (currentState === RECORDING_STATES.PAUSED) {
        try {
            const resp = await chrome.runtime.sendMessage({ type: MESSAGES.RESUME_RECORDING });
            if (!resp || !resp.success) {
                throw new Error((resp && resp.error) ? resp.error : 'Failed to resume.');
            }
        } catch (err) {
            showError(err.message || 'Error resuming.');
        }
    }
}

function updateUI(state) {
    currentState = state;
    
    ui.btn.className = 'primary-btn';
    ui.pauseBtn.className = 'secondary-btn hidden';
    ui.autoPauseBadge.classList.add('hidden');
    
    // Lock both toggles while recording
    // Lock auto-pause toggle while recording
    const isInactive = (state === RECORDING_STATES.INACTIVE);
    ui.autoPauseToggle.disabled = !isInactive;
    
    if (state === RECORDING_STATES.INACTIVE) {
        ui.text.textContent = 'Ready to record';
        ui.text.className = 'status-ready';
        ui.btnText.textContent = 'Start Recording';
        ui.dot.classList.remove('recording');
        ui.dot.classList.remove('paused');
        ui.btn.disabled = false;
        isAutoPaused = false;
        stopTimer();
        elapsedBeforePause = 0;
        ui.time.textContent = '00:00:00';
        drawVisualizer('idle');
    } else if (state === RECORDING_STATES.STARTING) {
        ui.text.textContent = 'Starting engine...';
        ui.text.className = 'status-ready';
        ui.btnText.textContent = 'Please Wait';
        ui.btn.disabled = true;
    } else if (state === RECORDING_STATES.RECORDING) {
        ui.text.textContent = 'Recording active';
        ui.text.className = 'status-recording';
        ui.btn.classList.add('stop');
        ui.btn.disabled = false;
        ui.btnText.textContent = 'Stop';
        ui.dot.classList.add('recording');
        ui.dot.classList.remove('paused');
        // Show pause button
        ui.pauseBtn.className = 'secondary-btn';
        ui.pauseBtnText.textContent = 'Pause';
        startTimer();
        drawVisualizer('active');
    } else if (state === RECORDING_STATES.PAUSED) {
        ui.text.textContent = isAutoPaused ? 'Video paused' : 'Paused';
        ui.text.className = 'status-paused';
        ui.btn.classList.add('stop');
        ui.btn.disabled = false;
        ui.btnText.textContent = 'Stop';
        ui.dot.classList.remove('recording');
        ui.dot.classList.add('paused');
        // Show resume button
        ui.pauseBtn.className = 'secondary-btn resume';
        ui.pauseBtnText.textContent = 'Resume';
        // Show auto-pause badge
        if (isAutoPaused) {
            ui.autoPauseBadge.classList.remove('hidden');
        }
        pauseTimer();
        drawVisualizer('paused');
    }
}

function startTimer() {
    if (timerInterval) return;
    startTime = Date.now();
    timerInterval = setInterval(() => {
        const elapsed = elapsedBeforePause + Math.floor((Date.now() - startTime) / 1000);
        const hrs = String(Math.floor(elapsed / 3600)).padStart(2, '0');
        const mins = String(Math.floor((elapsed % 3600) / 60)).padStart(2, '0');
        const secs = String(elapsed % 60).padStart(2, '0');
        ui.time.textContent = `${hrs}:${mins}:${secs}`;
    }, 1000);
}

function pauseTimer() {
    if (timerInterval) {
        elapsedBeforePause += Math.floor((Date.now() - startTime) / 1000);
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

function stopTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

function showError(msg) {
    ui.error.textContent = msg;
    ui.error.classList.remove('hidden');
}

// ── Recovery Handlers ──

if (ui.recoverBtn) {
    ui.recoverBtn.addEventListener('click', async () => {
        try {
            ui.recoverBtn.disabled = true;
            ui.recoverBtn.textContent = 'Recovering...';
            const resp = await chrome.runtime.sendMessage({ 
                type: MESSAGES.RECOVER_RECORDING,
                target: 'offscreen'
            });
            if (resp && resp.success) {
                ui.recoveryBanner.classList.add('hidden');
            } else {
                throw new Error(resp.error || 'Recovery failed.');
            }
        } catch (err) {
            showError("Recovery error: " + err.message);
        } finally {
            ui.recoverBtn.disabled = false;
            ui.recoverBtn.textContent = 'Recover';
        }
    });
}

if (ui.dismissRecoveryBtn) {
    ui.dismissRecoveryBtn.addEventListener('click', async () => {
        if (confirm('Are you sure you want to delete the unsaved recording?')) {
            try {
                await chrome.runtime.sendMessage({ 
                    type: MESSAGES.CLEAR_RECOVERY,
                    target: 'offscreen'
                });
                ui.recoveryBanner.classList.add('hidden');
            } catch (err) {
                console.error("Clear failed:", err);
            }
        }
    });
}
