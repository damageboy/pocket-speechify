import { loadTextRules } from '../src/text-rules.js';
import { registerPdfRedirect } from '../src/pdf-redirect.js';
import { createSpeechProfileStore, normalizeVolumeSettings, VOLUME_SETTINGS_KEY } from '../src/speech-preferences.js';

const RELOAD_TAB_KEY = 'pocket-speechify-reload-tab';

export default defineBackground(() => {
  chrome.runtime.onInstalled?.addListener(() => registerPdfRedirect().catch(console.error));
  const profiles = createSpeechProfileStore(chrome.storage.local);
  let volumeSettingsQueue = Promise.resolve();
  let siteVisibilityQueue = Promise.resolve();
  let offscreenCreating = null;
  // Preserve command order even when offscreen discovery/creation is asynchronous.
  let forwarding = Promise.resolve();

  // Local storage survives extension reload; session storage does not. Consume
  // this once in the new worker, after its synchronous listeners are registered.
  const pendingPageReload = chrome.storage.local.get(RELOAD_TAB_KEY).then(async saved => {
    const pending = saved[RELOAD_TAB_KEY];
    if (!pending) return;
    await chrome.storage.local.remove(RELOAD_TAB_KEY);
    // Don't refresh an unrelated tab if a crash left this behind until a later
    // browser session, where Chrome may reuse the numeric tab ID.
    if (Date.now() - pending.requestedAt > 30000) return;
    console.log('[Pocket Speechify] Page reload after extension restart triggered');
    await chrome.tabs.reload(pending.tabId);
  }).catch(error => console.warn('[Pocket Speechify] Pending page reload failed:', error));

  async function hasOffscreenDocument() {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    return existingContexts.length > 0;
  }

  async function ensureOffscreenDocument() {
    if (await hasOffscreenDocument()) return;

    if (offscreenCreating) {
      await offscreenCreating;
      return;
    }

    offscreenCreating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK', 'WORKERS'],
      justification: 'TTS audio playback, WASM inference, and model download',
    });
    try {
      await offscreenCreating;
    } finally {
      // Reset on failure too, so the next request retries creation.
      offscreenCreating = null;
    }
  }

  const lastLoggedBucket = new Map();
  // Last known top-frame URL per tab. A fragment-only change keeps the document
  // and its playback: Google Docs rewrites #heading=… as the cursor moves, and
  // Chrome reports that as a loading tab. Change URLs are only visible where
  // the extension has host access (Google Docs).
  const tabUrls = new Map();
  const withoutFragment = url => url.split('#')[0];

  function setKeepAwake(active) {
    try {
      // Some mobile browsers expose extensions without a working power API.
      if (active) {
        if (!chrome.power?.requestKeepAwake) {
          console.warn('[Pocket Speechify] System wake lock unavailable in this browser');
          return;
        }
        chrome.power.requestKeepAwake('system');
      } else {
        chrome.power?.releaseKeepAwake();
      }
      console.log(`[Pocket Speechify] System wake lock ${active ? 'requested' : 'released'}`);
    } catch (error) {
      console.warn('[Pocket Speechify] System wake lock failed:', error);
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;

    // --- Messages FROM content scripts (have sender.tab) ---
    if (sender.tab) {
      if (msg.type === 'extension-reload') {
        console.log('[Pocket Speechify] Extension reload request triggered');
        pendingPageReload.then(async () => {
          await chrome.storage.local.set({
            [RELOAD_TAB_KEY]: { tabId: sender.tab.id, requestedAt: Date.now() },
          });
          // Acknowledge before reloading tears down this message channel.
          sendResponse({ ok: true });
          chrome.runtime.reload();
        }).catch(error => {
          console.warn('[Pocket Speechify] Extension reload failed:', error);
          sendResponse({ error: String(error) });
        });
        return true;
      }
      if (msg.type === 'site-visibility-get' || msg.type === 'site-visibility-set') {
        const result = siteVisibilityQueue.then(async () => {
          // Use Chrome's sender URL, not a hostname supplied by the message.
          const { hostname } = new URL(sender.url);
          if (!hostname) return { visible: null };
          const key = `pocket-speechify-site-visibility:${hostname}`;
          if (msg.type === 'site-visibility-set') {
            if (typeof msg.visible !== 'boolean') throw new Error('Invalid site visibility');
            await chrome.storage.local.set({ [key]: msg.visible });
            return { visible: msg.visible };
          }
          const saved = (await chrome.storage.local.get(key))[key];
          return { visible: typeof saved === 'boolean' ? saved : null };
        });
        siteVisibilityQueue = result.catch(() => {});
        result.then(sendResponse, error => {
          console.warn('[Pocket Speechify] Site visibility request failed:', error);
          sendResponse({ error: String(error) });
        });
        return true;
      }
      if (msg.type === 'volume-settings-get' || msg.type === 'volume-settings-update') {
        const result = volumeSettingsQueue.then(async () => {
          if (msg.type === 'volume-settings-get') {
            const saved = await chrome.storage.local.get(VOLUME_SETTINGS_KEY);
            return normalizeVolumeSettings(saved[VOLUME_SETTINGS_KEY]);
          }
          const settings = normalizeVolumeSettings(msg.settings);
          await chrome.storage.local.set({ [VOLUME_SETTINGS_KEY]: settings });
          return settings;
        });
        volumeSettingsQueue = result.catch(() => {});
        result.then(sendResponse, error => {
          console.warn('[Pocket Speechify] Volume settings request failed:', error);
          sendResponse({ error: String(error) });
        });
        return true;
      }
      if (['speech-detect-language', 'speech-profile-get', 'speech-profile-update'].includes(msg.type)) {
        // Detection and preferences never create or block the audio pipeline.
        const result = Promise.resolve().then(() => {
          if (msg.type === 'speech-detect-language') return chrome.i18n.detectLanguage(String(msg.text || '').slice(0, 12000));
          return msg.type === 'speech-profile-get'
            ? profiles.get(msg.language) : profiles.update(msg.language, msg.patch || {});
        });
        result.then(sendResponse, error => {
          console.warn('[Pocket Speechify] Speech settings request failed:', error);
          sendResponse({ error: String(error) });
        });
        return true;
      }
      console.log('[SW] From content script:', msg.type, msg);
      if (sender.frameId === 0 && sender.url) tabUrls.set(sender.tab.id, sender.url);
      // TTS control messages: forward to offscreen document
      if (msg.type.startsWith('tts-')) {
        forwarding = forwarding.then(() => handleTTSFromContent(msg, sender.tab.id));
      }
      return;
    }

    // --- Messages FROM offscreen document (source: 'offscreen') ---
    if (msg.source === 'offscreen') {
      if (msg.type === 'tts-keep-awake') {
        // Offscreen has already checked playback ownership. No worker-local
        // ownership state to lose when Chrome suspends/restarts this worker.
        setKeepAwake(msg.active);
        return;
      }
      if (msg.type === 'diag') {
        console.log('[DIAG]', msg.message);
        return;
      }
      if (msg.type === 'download-progress') {
        const key = `${msg.language || ''}:${msg.asset}:${msg.voiceId || ''}`;
        const bucket = Math.floor(msg.percent / 5) * 5;
        if (!lastLoggedBucket.has(key) || lastLoggedBucket.get(key) < bucket) {
          lastLoggedBucket.set(key, bucket);
          const languageLabel = msg.language ? `${msg.language}:` : '';
          console.log(`[SW] Download ${languageLabel}${msg.asset}${msg.voiceId ? ':' + msg.voiceId : ''}: ${msg.percent}%`);
        }
      } else {
        console.log('[SW] From offscreen:', msg.type, msg);
      }
      // Forward events only to the tab that initiated playback
      if (msg.type === 'download-progress' || msg.type === 'download-complete' ||
          msg.type === 'tts-word' || msg.type === 'tts-sentence-event' ||
          msg.type === 'tts-processed-text' ||
          msg.type === 'tts-paragraph-done' || msg.type === 'tts-superseded') {
        sendToOwner(msg);
      }
      return;
    }

    // Ignore messages from self or other extension contexts
  });

  async function handleTTSFromContent(msg, tabId) {
    try {
      const payload = { ...msg, source: 'service-worker', tabId };
      if (msg.type === 'tts-play-paragraph') {
        // Offscreen documents only expose runtime. Read fresh rules here so
        // settings changes also reach paragraphs from already-open tabs.
        payload.textRules = await loadTextRules(chrome.storage.local);
        // A tab that closed while its play was in flight must not start audio.
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) {
          console.log('[SW] Dropping play for missing tab', tabId);
          return;
        }
      }
      console.log('[SW] Ensuring offscreen document...');
      await ensureOffscreenDocument();
      console.log('[SW] Offscreen ready. Forwarding:', msg.type);
      // Forward to offscreen doc with source tag + tab ID so it knows origin
      await chrome.runtime.sendMessage(payload);
      console.log('[SW] Message forwarded to offscreen');
    } catch (err) {
      console.error('[SW] handleTTSFromContent error:', err);
      await cancelOffscreenPlayback({
        type: 'tts-cancel', tabId, sessionId: msg.sessionId, genId: msg.genId,
      }).catch(error => console.warn('[SW] Failed playback cleanup:', error));
      if (msg.type === 'tts-play-paragraph') {
        chrome.tabs.sendMessage(tabId, {
          type: 'tts-paragraph-done', sessionId: msg.sessionId, genId: msg.genId, error: String(err), fatal: true,
        }).catch(() => {});
      }
    }
  }

  async function cancelOffscreenPlayback(msg) {
    if (!(await hasOffscreenDocument())) {
      // No audio owner remains, even if the document vanished unexpectedly.
      setKeepAwake(false);
      return;
    }
    await chrome.runtime.sendMessage({ ...msg, source: 'service-worker' });
  }

  // Stop orphan audio when the tab that owns playback disappears. Queued on the
  // same chain as play/pause, so a close racing a play cannot start after cancel.
  function cancelTabPlayback(tabId) {
    forwarding = forwarding
      .then(async () => {
        console.log('[SW] Cancelling playback for tab', tabId);
        await cancelOffscreenPlayback({ type: 'tts-cancel-tab', tabId });
      })
      .catch(err => console.warn('[SW] Tab playback cancel failed:', err));
  }

  function sendToOwner(msg) {
    if (msg.tabId == null) return;
    const { source, ...payload } = msg;
    chrome.tabs.sendMessage(msg.tabId, payload).catch(() => {});
  }

  // Tab close, reload, navigation, or discard: unload messaging from the
  // content script is unreliable, so the service worker owns this signal.
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabUrls.delete(tabId);
    console.log('[SW] Tab removed:', tabId);
    cancelTabPlayback(tabId);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const previousUrl = tabUrls.get(tabId);
    if (changeInfo.url) tabUrls.set(tabId, changeInfo.url);
    if (changeInfo.status !== 'loading' && !changeInfo.discarded) return;
    // Reloads report no URL; same-document fragment updates report the URL,
    // possibly unchanged when Docs re-sets the same #heading.
    if (!changeInfo.discarded && changeInfo.url && previousUrl &&
        withoutFragment(changeInfo.url) === withoutFragment(previousUrl)) {
      console.log('[SW] Tab fragment changed, keeping playback:', tabId);
      return;
    }
    console.log('[SW] Tab navigating or discarded:', tabId);
    cancelTabPlayback(tabId);
  });

  // Toolbar button click: toggle pill player visibility on the active tab
  chrome.action.onClicked.addListener((tab) => {
    console.log('[SW] Toolbar button clicked, toggling pill on tab', tab.id);
    chrome.tabs.sendMessage(tab.id, { type: 'toggle-pill' }).catch(() => {});
  });
});
