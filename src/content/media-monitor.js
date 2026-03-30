/**
 * Media Monitor — Content Script
 * Injected into the recorded tab to detect video/audio pause/play events.
 * Sends MEDIA_PAUSED / MEDIA_PLAYING messages to the service worker.
 * 
 * This file is injected via chrome.scripting.executeScript, so it
 * CANNOT use ES module imports. All constants are inlined.
 */

(() => {
  // Guard against double-injection
  if (window.__audioRecorder_mediaMonitorActive) return;
  window.__audioRecorder_mediaMonitorActive = true;

  const MSG = {
    MEDIA_PAUSED: 'MEDIA_PAUSED',
    MEDIA_PLAYING: 'MEDIA_PLAYING',
  };

  // Track all monitored elements to avoid duplicate listeners
  const monitoredElements = new WeakSet();

  // Debounce: avoid rapid-fire pause/play toggles (e.g. seeking)
  let debounceTimer = null;
  const DEBOUNCE_MS = 300;

  function getActiveMediaCount() {
    const allMedia = document.querySelectorAll('video, audio');
    let playingCount = 0;
    for (const el of allMedia) {
      if (!el.paused && !el.ended && el.readyState > 2) {
        playingCount++;
      }
    }
    return { total: allMedia.length, playing: playingCount };
  }

  function sendMediaState() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const { total, playing } = getActiveMediaCount();
      
      // Only send if there are media elements on the page
      if (total === 0) return;

      const type = playing > 0 ? MSG.MEDIA_PLAYING : MSG.MEDIA_PAUSED;
      
      try {
        chrome.runtime.sendMessage({ 
          type, 
          target: 'background',
          detail: { total, playing }
        });
      } catch (e) {
        // Extension context invalidated (e.g. extension was reloaded)
        cleanup();
      }
    }, DEBOUNCE_MS);
  }

  function attachListeners(element) {
    if (monitoredElements.has(element)) return;
    monitoredElements.add(element);

    element.addEventListener('pause', sendMediaState);
    element.addEventListener('play', sendMediaState);
    element.addEventListener('playing', sendMediaState);
    element.addEventListener('ended', sendMediaState);
  }

  function scanAndAttach() {
    const allMedia = document.querySelectorAll('video, audio');
    for (const el of allMedia) {
      attachListeners(el);
    }
  }

  // Initial scan
  scanAndAttach();

  // Watch for dynamically added media elements (SPA players, lazy-loaded videos, etc.)
  const observer = new MutationObserver((mutations) => {
    let hasNewMedia = false;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') {
          hasNewMedia = true;
        }
        // Check children for video/audio elements
        if (node.querySelectorAll) {
          const nested = node.querySelectorAll('video, audio');
          if (nested.length > 0) hasNewMedia = true;
        }
      }
    }
    if (hasNewMedia) scanAndAttach();
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  function cleanup() {
    observer.disconnect();
    clearTimeout(debounceTimer);
    window.__audioRecorder_mediaMonitorActive = false;
  }

  // Listen for cleanup signal from the service worker
  chrome.runtime.onMessage.addListener((request) => {
    if (request.type === 'CLEANUP_MEDIA_MONITOR') {
      cleanup();
    }
  });
})();
