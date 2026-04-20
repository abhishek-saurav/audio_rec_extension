import { HISTORY_CONFIG } from '../shared/constants.js';

document.addEventListener('DOMContentLoaded', () => {
  restoreOptions();

  document.getElementById('saveBtn').addEventListener('click', saveOptions);

  const clearBtn = document.getElementById('clearHistoryBtn');
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      await chrome.storage.local.remove(HISTORY_CONFIG.STORAGE_KEY);
      clearBtn.textContent = 'Cleared!';
      setTimeout(() => { clearBtn.textContent = 'Clear History'; }, 2000);
    });
  }
});

function saveOptions() {
  const selectedFormat = document.querySelector('input[name="format"]:checked')?.value || 'mp3';
  const drmBypass = document.getElementById('drmBypassToggle').checked;
  const autoSave = document.getElementById('autoSaveToggle').checked;

  chrome.storage.local.set({
    audioFormat: selectedFormat,
    drmBypass,
    autoSave
  }, () => {
    const status = document.getElementById('statusMessage');
    status.classList.remove('hidden');
    setTimeout(() => status.classList.add('hidden'), 2000);
  });
}

function restoreOptions() {
  chrome.storage.local.get({
    audioFormat: 'mp3',
    drmBypass: false,
    autoSave: false
  }, (items) => {
    const radio = document.querySelector(`input[name="format"][value="${items.audioFormat}"]`);
    if (radio) radio.checked = true;
    document.getElementById('drmBypassToggle').checked = items.drmBypass;
    document.getElementById('autoSaveToggle').checked = items.autoSave;
  });
}
