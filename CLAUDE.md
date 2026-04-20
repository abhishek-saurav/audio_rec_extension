# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Audio Tab Recorder** (v2.0.0) is a Manifest V3 Chrome extension that captures audio from browser tabs and desktop.

Key capabilities:
- Tab audio capture (tabCapture API) or desktop capture (DRM bypass mode)
- Real-time encoding to MP3, WAV, or WebM formats
- In-page floating pill-widget controller with pause/resume/stop
- Auto-pause: recording pauses when page video pauses
- Media sync: pausing recording also pauses videos on the page
- Crash recovery: orphaned chunks recoverable from IndexedDB after SW/tab crash
- Context menu integration, settings, and waveform visualization
- **v3.0** Smart filenames (tab title + date/time), live badge timer, recording history

## Build & Development

**Install dependencies:**
```bash
npm install
```

**Development mode (watch with hot reload):**
```bash
npm run dev
```
The extension will be built to `dist/` and auto-rebuild on file changes. Load `dist/` as an unpacked extension in Chrome.

**Production build:**
```bash
npm run build
```

**Load the extension in Chrome:**
1. Go to `chrome://extensions/`
2. Enable "Developer mode"
3. Click "Load unpacked" and select the `dist/` folder

**Testing:**
- No test framework is configured; manual testing in the extension itself is the current approach
- Use Chrome DevTools on the popup, service worker, offscreen document, and tab contexts for debugging

## Architecture

The extension uses **Chrome message passing** to coordinate five execution contexts:

```
┌─────────────┐     ┌──────────────────┐     ┌──────────────────┐
│   Popup      │────▶│  Service Worker   │────▶│ Offscreen Doc    │
│  (popup.js)  │◀────│ (service-worker)  │◀────│ (offscreen.js)   │
└─────────────┘     └──────────────────┘     └──────────────────┘
                            │   ▲
                     ┌──────▼───┴──────┐
                     │  Content Scripts  │
                     │  - floating-ui.js │
                     │  - media-monitor  │
                     └──────────────────┘
```

### Core Modules

**`src/background/service-worker.js`** — Orchestrator & lifecycle manager
- Routes chrome.runtime messages between popup, offscreen, and content scripts
- Manages recording state, context menus, downloads, keep-alive alarm
- Detects SW restarts and marks recordings as interrupted for recovery
- Injects content scripts into the recorded tab
- Handles media sync: pauses/resumes videos on the page when recording pauses/resumes

**`src/popup/popup.js`** — User-facing control panel
- Start/stop/pause/resume recording
- Display waveform visualization and timer
- Recovery banner showing orphaned chunks
- Auto-pause toggle, audio format selector, DRM bypass toggle
- Settings link to options page

**`src/offscreen/offscreen.js`** — Audio engine & chunk persistence
- Captures media stream via tabCapture/desktopCapture APIs
- Instantiates encoder (RecorderEngine with Mp3Encoder/WavEncoder/WebM)
- Persists audio chunks to IndexedDB during encoding
- On stop, exports final blob and sends download URL to service worker
- **Only one offscreen document should exist at a time** (enforced by SW)

**`src/content/floating-ui.js`** — Tab overlay controller
- Injected into the recorded tab as a content script
- Shadow DOM overlay with pause/resume/stop buttons
- Draggable position (saved to session storage)
- Live timer synced from session storage
- Handles media sync: pauses/resumes `<video>` and `<audio>` on the page when requested by SW

**`src/content/media-monitor.js`** — Auto-pause trigger
- Detects video/audio pause/play events in the page
- Notifies service worker via MEDIA_PAUSED/MEDIA_PLAYING messages
- SW uses this to auto-pause/resume the recording (if autoSauceEnabled)

### Storage

- **`chrome.storage.session`** — Ephemeral, cleared when browser closes
  - `recordingState`: INACTIVE, STARTING, RECORDING, PAUSED
  - `recordedTabId`: ID of the tab being recorded
  - `recordingStartTime`: Timestamp for timer
  - `floatingUiPosition`: X,Y coords of floating UI
  
- **`chrome.storage.local`** — Persistent user preferences + history
  - `audioFormat`: 'mp3', 'wav', or 'webm'
  - `drmBypass`: boolean to enable desktop capture
  - `autoSave`: boolean to auto-download after stop
  - `tapflow_history`: array of last 10 recording entries (title, filename, format, size, duration, date)
  
- **IndexedDB (AudioRecordingDB v4)**
  - `chunks` store: audio data chunks with timestamps
  - `metadata` store: recording metadata (duration, format, etc.)
  - Used for crash recovery; chunks remain after SW/tab crash until manually cleared

## Key Message Types

See `src/messaging/messages.js` for the complete list. Common ones:

- `START_RECORDING` / `STOP_RECORDING` / `PAUSE_RECORDING` / `RESUME_RECORDING` — Control flow
- `GET_RECORDING_STATE` / `RECORDING_STATE` — State queries and broadcasts
- `DOWNLOAD_RECORDING` — Download the final file
- `RECOVER_RECORDING` / `CLEAR_RECOVERY` — Crash recovery
- `MEDIA_PAUSED` / `MEDIA_PLAYING` — From content script to SW (auto-pause trigger)
- `PAUSE_TAB_MEDIA` / `RESUME_TAB_MEDIA` — From SW to content script (media sync)

**Message routing:**
- Popup always targets the service worker (`target: 'background'`)
- Service worker routes to offscreen, content scripts, or handles itself
- Content scripts message the service worker directly

## Audio Encoding Pipeline

**`src/audio/RecorderEngine.js`** — Main audio processor
- Wraps the MediaRecorder/custom encoder logic
- Routes raw PCM to the selected encoder
- Triggers chunk persistence at regular intervals

**`src/audio/Mp3Encoder.js`** — LAME MP3 encoding (via `@breezystack/lamejs`)
**`src/audio/WavEncoder.js`** — Raw WAV/PCM encoding
- Both export chunks to the RecordingStore for IndexedDB persistence

**`src/audio/AudioSplitter.js`** — Splits multi-channel audio to mono (if needed)
**`src/audio/StreamManager.js`** — Manages MediaStream lifecycle and constraints

**`src/storage/RecordingStore.js`** — IndexedDB interface
- `addChunk()`: insert audio data
- `getMetadata()` / `setMetadata()`: store recording info
- `getAllChunks()`: retrieve for crash recovery
- `clear()`: wipe after export or user discard

**`src/storage/ChunkBuffer.js`** — In-memory chunk buffer before DB writes

## Important Patterns & Gotchas

**Service Worker Lifecycle:**
- Service workers are killed if idle. We use a periodic alarm (`recorder-keep-alive`) to keep it awake during recording.
- If SW restarts while recording, we detect it on init and set a red badge ('!') to alert the user.

**Offscreen Document Lifetime:**
- Only one offscreen document can exist; we close it before starting a new recording.
- If the offscreen doc dies (crash, Chrome memory pressure), the SW detects silence and allows recovery.

**Content Script Injection:**
- We inject `floating-ui.js` and `media-monitor.js` into the recorded tab dynamically.
- They only run when a recording is active, and are removed on stop.

**IndexedDB Chunk Persistence:**
- Chunks are written **during encoding**, not just at the end.
- This allows recovery if the offscreen document crashes mid-recording.
- Recovery UI in popup shows orphaned chunks; user can recover or discard.

**Message Routing Guard:**
- The service worker router has a guard: messages must have `target: 'background'` to be processed.
- Messages targeting 'offscreen' go directly via chrome.runtime.sendMessage; the SW doesn't forward them.

## Development Notes

**To add a new audio format:**
1. Create `src/audio/NewEncoder.js` matching the interface of Mp3Encoder or WavEncoder
2. Update `offscreen.js` to instantiate it based on audioFormat preference
3. Update messaging/UI to offer the new format option

**To modify the floating UI:**
- Edit `src/content/floating-ui.js` (Shadow DOM, CSS-in-JS)
- Changes apply on next recording start (content script is re-injected)

**To debug the service worker:**
- Go to `chrome://extensions/` → your extension → "background" or "service worker"
- Or use `chrome://serviceworker-internals/` to inspect memory/lifecycle

**To debug offscreen document:**
- Service worker will list the offscreen tab ID; visit `chrome-extension://[ID]/offscreen/offscreen.html` in DevTools

**Crash recovery flow:**
- User sees "!" badge and recovery banner in popup
- Clicking "Recover" calls `RECOVER_RECORDING` → SW → Offscreen (creates new instance)
- Offscreen merges chunks from IndexedDB and exports as a single blob
- If "Discard", message goes to SW → triggers `CLEAR_RECOVERY` → clears IndexedDB

## Manifest & Permissions

- **Manifest version:** 3
- **Permissions:** tabCapture, desktopCapture, activeTab, offscreen, storage, downloads, scripting, contextMenus, alarms
- **Host permissions:** `<all_urls>` (needed for content script injection and tab capture)

## Edge Cases & Known Behaviors

1. **DRM audio:** Desktop capture mode (`drmBypass: true`) bypasses tabCapture's DRM limitations.
2. **Multiple tabs:** Only one recording active at a time; starting a new one stops the previous.
3. **Auto-pause:** Disabled by default in some scenarios; user can toggle via popup.
4. **Browser restart:** Session storage clears; user sees recovery banner if recording was interrupted.
5. **Large files:** WebM chunks are stored in IndexedDB; very long recordings may hit quota limits.
