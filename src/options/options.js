document.addEventListener('DOMContentLoaded', restoreOptions);

document.getElementById('saveBtn').addEventListener('click', saveOptions);

function saveOptions() {
    const audioFormat = document.getElementById('audioFormatSelect').value;
    const drmBypass = document.getElementById('drmBypassToggle').checked;
    const autoSave = document.getElementById('autoSaveToggle').checked;

    chrome.storage.local.set({
        audioFormat: audioFormat,
        drmBypass: drmBypass,
        autoSave: autoSave
    }, () => {
        const status = document.getElementById('statusMessage');
        status.classList.remove('hidden');
        setTimeout(() => {
            status.classList.add('hidden');
        }, 2000);
    });
}

function restoreOptions() {
    // defaults
    chrome.storage.local.get({
        audioFormat: 'wav',
        drmBypass: false,
        autoSave: false
    }, (items) => {
        document.getElementById('audioFormatSelect').value = items.audioFormat;
        document.getElementById('drmBypassToggle').checked = items.drmBypass;
        document.getElementById('autoSaveToggle').checked = items.autoSave;
    });
}
