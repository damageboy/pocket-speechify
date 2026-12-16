import { beforeEach, it, expect, vi } from 'vitest';
import { DEFAULT_TEXT_RULES, TEXT_RULES_KEY } from '../src/text-rules.js';

let background, receive, tabRemoved, tabUpdated;
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('chrome', {
    storage: { local: { get: vi.fn(async () => ({})) } },
    runtime: {
      onMessage: { addListener: fn => { receive = fn; } },
      getContexts: vi.fn(async () => [{}]),
      sendMessage: vi.fn(async () => {}),
    },
    offscreen: { createDocument: vi.fn(async () => {}) },
    tabs: {
      sendMessage: vi.fn(async () => {}),
      get: vi.fn(async () => ({ id: 1 })),
      onRemoved: { addListener: fn => { tabRemoved = fn; } },
      onUpdated: { addListener: fn => { tabUpdated = fn; } },
    },
    action: { onClicked: { addListener() {} } },
  });
  background = (await import('../entrypoints/background.js')).default;
  background.main();
  await Promise.resolve();
  chrome.storage.local.get.mockClear();
});

it('persists local PDF interception independently of web PDF rules and file access', async () => {
  const rules = new Map([[1, { id: 1 }]]);
  chrome.declarativeNetRequest = {
    getDynamicRules: async () => [...rules.values()],
    updateDynamicRules: async ({ removeRuleIds, addRules }) => {
      for (const id of removeRuleIds) rules.delete(id);
      for (const rule of addRules) rules.set(rule.id, rule);
    },
  };
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  chrome.extension = { isAllowedFileSchemeAccess: async () => false };
  const settings = enabled => new Promise(resolve => {
    expect(receive({ type: 'local-pdf-settings', enabled }, { tab: { id: 1 } }, resolve)).toBe(true);
  });
  expect(await settings()).toEqual({ enabled: false, fileAccess: false });
  expect(await settings(true)).toEqual({ enabled: true, fileAccess: false });
  const [, local] = rules.values();
  expect(local.condition.resourceTypes).toEqual(['main_frame']);
  const filter = new RegExp(local.condition.regexFilter, 'i');
  expect('file:///My%20Files/A&B.PDF#page=2').toMatch(filter);
  expect('file:///a.pdf.txt').not.toMatch(filter);
  expect('file:///a.txt?b.pdf').not.toMatch(filter);
  expect('https://example.org/a.pdf').not.toMatch(filter);
  expect(local.action.redirect.regexSubstitution).toBe('chrome-extension://test/pdfjs/web/local.html?DNR:\\0');
  background.main();
  chrome.extension.isAllowedFileSchemeAccess = async () => true;
  expect(await settings()).toEqual({ enabled: true, fileAccess: true });
  await settings(false);
  expect([...rules.keys()]).toEqual([1]);
});

it('applies offscreen system wake-lock changes even after a service-worker restart', () => {
  let level = null;
  chrome.power = {
    requestKeepAwake: value => { level = value; },
    releaseKeepAwake: () => { level = null; },
  };
  receive({ source: 'offscreen', type: 'tts-keep-awake', active: true }, {});
  expect(level).toBe('system');
  // Page scripts cannot bypass the offscreen player's ownership checks.
  receive({ source: 'offscreen', type: 'tts-keep-awake', active: false }, { tab: { id: 42 } });
  expect(level).toBe('system');
  background.main();
  receive({ source: 'offscreen', type: 'tts-keep-awake', active: false }, {});
  expect(level).toBeNull();
});

it.each(['missing', 'throws'])('keeps routing playback when the power API %s', async mode => {
  if (mode === 'throws') chrome.power = {
    requestKeepAwake() { throw new Error('Not supported'); },
    releaseKeepAwake() { throw new Error('Not supported'); },
  };
  expect(() => receive({ source: 'offscreen', type: 'tts-keep-awake', active: true }, {})).not.toThrow();
  expect(() => receive({ source: 'offscreen', type: 'tts-keep-awake', active: false }, {})).not.toThrow();
  receive({ type: 'tts-resume', sessionId: 'A', genId: 1 }, { tab: { id: 1 } });
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'tts-resume' })));
});

it.each(['open', 'closed', 'expired'])('refreshes only the requesting tab after extension restart, once (%s tab)', async (tabState) => {
  const stored = {};
  chrome.storage.local.get.mockImplementation(async key => ({ [key]: stored[key] }));
  chrome.storage.local.set = async values => Object.assign(stored, structuredClone(values));
  chrome.storage.local.remove = async key => { delete stored[key]; };
  let extensionReloads = 0;
  chrome.runtime.reload = () => { extensionReloads++; };
  const refreshed = [];
  chrome.tabs.reload = async id => {
    expect(extensionReloads).toBe(1);
    if (tabState === 'closed') throw new Error('No tab with id: 42');
    refreshed.push(id);
  };
  receive({ type: 'extension-reload', source: 'offscreen' }, {}, () => {});
  expect(extensionReloads).toBe(0);
  const response = await new Promise(resolve => {
    receive({ type: 'extension-reload', tabId: 7 }, { tab: { id: 42 } }, resolve);
  });
  expect(response).toEqual({ ok: true });
  expect(extensionReloads).toBe(1);
  expect(refreshed).toEqual([]);
  if (tabState === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60000);
  try {
    // A new worker has no in-memory state from the request, only Chrome storage.
    vi.resetModules();
    background = (await import('../entrypoints/background.js')).default;
    background.main();
    await vi.waitFor(() => {
      expect(stored).toEqual({});
      expect(refreshed).toEqual(tabState === 'open' ? [42] : []);
    });
    background.main();
    await Promise.resolve();
    expect(refreshed).toEqual(tabState === 'open' ? [42] : []);
    expect(chrome.runtime.getContexts).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

it('reports a pending-tab save failure without reloading the extension', async () => {
  chrome.storage.local.set = async () => { throw new Error('Disk full'); };
  let reloaded = false;
  chrome.runtime.reload = () => { reloaded = true; };
  const result = await new Promise(resolve => {
    receive({ type: 'extension-reload' }, { tab: { id: 42 } }, resolve);
  });
  expect(result.error).toContain('Disk full');
  expect(reloaded).toBe(false);
});

it('attaches defaults, current saved rules, and an intentionally empty list to paragraph requests', async () => {
  const saved = [{ name: 'Expand', pattern: 'TTS', flags: 'g', replacement: 'text to speech', enabled: true }];
  chrome.storage.local.get.mockResolvedValueOnce({})
    .mockResolvedValueOnce({ [TEXT_RULES_KEY]: saved })
    .mockResolvedValueOnce({ [TEXT_RULES_KEY]: [] });
  for (let paragraphIndex = 0; paragraphIndex < 3; paragraphIndex++) {
    receive({ type: 'tts-play-paragraph', sessionId: 'A', genId: 2, paragraphIndex }, { tab: { id: 1 } });
  }
  for (const type of ['tts-pause', 'tts-resume', 'tts-set-speed', 'tts-cancel']) {
    receive({ type, sessionId: 'A', genId: 2 }, { tab: { id: 1 } });
  }
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(7));
  expect(chrome.runtime.sendMessage.mock.calls.slice(0, 3).map(([msg]) => msg.textRules))
    .toEqual([DEFAULT_TEXT_RULES, saved, []]);
  expect(chrome.storage.local.get).toHaveBeenCalledTimes(3);
  expect(chrome.storage.local.get).toHaveBeenCalledWith(TEXT_RULES_KEY);
  expect(chrome.runtime.sendMessage.mock.calls.slice(3).every(([msg]) => !('textRules' in msg))).toBe(true);
});

it('preserves play/pause/cancel arrival order while reading rules', async () => {
  let loaded;
  chrome.storage.local.get.mockReturnValueOnce(new Promise(resolve => { loaded = resolve; }));
  for (const type of ['tts-play-paragraph', 'tts-pause', 'tts-cancel']) {
    receive({ type, sessionId: 'A', genId: 1 }, { tab: { id: 1 } });
  }
  await vi.waitFor(() => expect(chrome.storage.local.get).toHaveBeenCalled());
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  loaded({});
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(3));
  expect(chrome.runtime.sendMessage.mock.calls.map(([msg]) => msg.type))
    .toEqual(['tts-play-paragraph', 'tts-pause', 'tts-cancel']);
});

it('reports a rules read failure to its owner and continues forwarding the next request', async () => {
  chrome.storage.local.get.mockRejectedValueOnce(new Error('rules unavailable'));
  receive({ type: 'tts-play-paragraph', sessionId: 'A', genId: 2 }, { tab: { id: 1 } });
  receive({ type: 'tts-play-paragraph', sessionId: 'B', genId: 3 }, { tab: { id: 4 } });
  await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
  expect(chrome.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(1, {
    type: 'tts-paragraph-done', sessionId: 'A', genId: 2, error: 'Error: rules unavailable', fatal: true,
  });
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
    type: 'tts-play-paragraph', sessionId: 'B', genId: 3, tabId: 4,
    source: 'service-worker', textRules: DEFAULT_TEXT_RULES,
  }));
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
    type: 'tts-cancel', sessionId: 'A', genId: 2, tabId: 1, source: 'service-worker',
  });
});

it('routes original ownership while another tab is awaiting offscreen readiness', async () => {
  chrome.runtime.getContexts.mockReturnValue(new Promise(() => {}));
  receive({ type: 'tts-play-paragraph', genId: 1, sessionId: 'A' }, { tab: { id: 1 } });
  receive({ type: 'tts-play-paragraph', genId: 1, sessionId: 'B' }, { tab: { id: 2 } });
  receive({ source: 'offscreen', type: 'tts-paragraph-done', tabId: 1, sessionId: 'A', genId: 1 }, {});
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({ sessionId: 'A' }));
});

it('routes events after a service worker restart without a previous play message', () => {
  receive({ source: 'offscreen', type: 'tts-superseded', tabId: 4, sessionId: 'old', genId: 1 }, {});
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(4, { type: 'tts-superseded', sessionId: 'old', genId: 1, tabId: 4 });
});

it('routes processed engine text only to its owner and strips the offscreen source', () => {
  receive({ source: 'offscreen', type: 'tts-processed-text', tabId: 4, sessionId: 'A', genId: 2,
    detail: { paragraphIndex: 3, text: 'Doctor Ada.' } }, {});
  expect(chrome.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(4, {
    type: 'tts-processed-text', tabId: 4, sessionId: 'A', genId: 2,
    detail: { paragraphIndex: 3, text: 'Doctor Ada.' },
  });
});

it('preserves play/pause/cancel arrival order across getContexts delays', async () => {
  let ready;
  chrome.runtime.getContexts.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  for (const type of ['tts-play-paragraph', 'tts-pause', 'tts-cancel']) {
    receive({ type, sessionId: 'A', genId: 1 }, { tab: { id: 1 } });
  }
  await vi.waitFor(() => expect(ready).toBeTypeOf('function'));
  await Promise.resolve();
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  ready([{}]);
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(3));
  expect(chrome.runtime.sendMessage.mock.calls.map(([m]) => m.type)).toEqual(['tts-play-paragraph', 'tts-pause', 'tts-cancel']);
});

it('returns asynchronous forwarding failures to the original identity', async () => {
  chrome.runtime.sendMessage.mockRejectedValueOnce(new Error('offline'));
  receive({ type: 'tts-play-paragraph', sessionId: 'A', genId: 2 }, { tab: { id: 1 } });
  await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({ sessionId: 'A', genId: 2, fatal: true }));
});

it('cancels the owning tab playback when that tab is closed or discarded', async () => {
  tabRemoved(1);
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
    { type: 'tts-cancel-tab', tabId: 1, source: 'service-worker' }));
  chrome.runtime.sendMessage.mockClear();
  tabUpdated(3, { discarded: true });
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
    { type: 'tts-cancel-tab', tabId: 3, source: 'service-worker' }));
});

it('does not infer a document change from loading or URL updates after worker restart', async () => {
  const doc = 'https://docs.google.com/document/d/x/edit?tab=t.0';
  receive({ type: 'tts-pause', sessionId: 'A', genId: 1 }, { tab: { id: 5 }, frameId: 0, url: doc });
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1));
  chrome.runtime.sendMessage.mockClear();
  background.main();
  tabUpdated(5, { status: 'loading', url: `${doc}#heading=h.abc` });
  tabUpdated(5, { status: 'loading', url: `${doc}#heading=h.abc` });
  tabUpdated(5, { status: 'loading' });
  tabUpdated(5, { status: 'loading', url: 'https://docs.google.com/document/d/other/edit' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('binds only the Chrome sender document, even when the tab has a new occupant', async () => {
  const owner = { sessionId: 'A', genId: 1 };
  receive({ type: 'tts-play-paragraph', ...owner, documentId: 'fake' }, { tab: { id: 5 }, documentId: 'old' });
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ documentId: 'old', tabId: 5 })));
  chrome.tabs.sendMessage.mockRejectedValueOnce(new Error('Document no longer exists'));
  const result = await new Promise(resolve => {
    expect(receive({ type: 'tts-bind-document', source: 'offscreen', tabId: 5, documentId: 'old', ...owner }, {}, resolve)).toBe(true);
  });
  expect(result).toBe(false);
  expect(chrome.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(5,
    { type: 'tts-bind-document', tabId: 5, ...owner }, { documentId: 'old' });
});

it('does not create an offscreen document just to cancel a closed tab', async () => {
  let awake = true;
  chrome.power = { releaseKeepAwake: () => { awake = false; } };
  chrome.runtime.getContexts.mockResolvedValue([]);
  tabRemoved(7);
  await vi.waitFor(() => expect(chrome.runtime.getContexts).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  expect(awake).toBe(false);
});

it('drops a play from a tab that no longer exists', async () => {
  chrome.tabs.get.mockRejectedValueOnce(new Error('No tab with id: 1'));
  receive({ type: 'tts-play-paragraph', sessionId: 'A', genId: 2 }, { tab: { id: 1 } });
  await vi.waitFor(() => expect(chrome.tabs.get).toHaveBeenCalledWith(1));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('answers profile patches from different tabs without creating an offscreen document', async () => {
  const stored = {};
  chrome.storage.local.get.mockImplementation(async keys => Object.fromEntries(keys.map(key => [key, stored[key]])));
  chrome.storage.local.set = async values => Object.assign(stored, values);
  const request = (language, patch, tabId) => new Promise(resolve => {
    expect(receive({ type: 'speech-profile-update', language, patch }, { tab: { id: tabId } }, resolve)).toBe(true);
  });
  await Promise.all([request('english', { speed: 1.7 }, 1), request('english', { voiceId: 'vera' }, 2), request('french', { speed: 0.8 }, 3)]);
  expect(stored['pocket-speechify-speech-profile-v1:english']).toEqual({ modelId: 'english', voiceId: 'vera', speed: 1.7 });
  expect(stored['pocket-speechify-speech-profile-v1:french'].speed).toBe(0.8);
  expect(chrome.runtime.getContexts).not.toHaveBeenCalled();
});

it('saves global muted volume independently of language profiles and serializes reads after writes', async () => {
  const stored = {};
  chrome.storage.local.get.mockImplementation(async key => ({ [key]: stored[key] }));
  chrome.storage.local.set = async values => Object.assign(stored, values);
  const request = (type, settings, tabId) => new Promise(resolve => {
    expect(receive({ type, settings }, { tab: { id: tabId } }, resolve)).toBe(true);
  });
  expect(await request('volume-settings-get', undefined, 1)).toEqual({ volume: 1, lastNonzeroVolume: 1 });
  await Promise.all([
    request('volume-settings-update', { volume: 0.37, lastNonzeroVolume: 0.37 }, 1),
    request('volume-settings-update', { volume: 0, lastNonzeroVolume: 0.37 }, 1),
    request('volume-settings-get', undefined, 2).then(settings => {
      expect(settings).toEqual({ volume: 0, lastNonzeroVolume: 0.37 });
    }),
  ]);
  expect(chrome.runtime.getContexts).not.toHaveBeenCalled();
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('uses browser text detection and returns failures without forwarding them to audio', async () => {
  chrome.i18n = { detectLanguage: vi.fn(async () => ({ isReliable: true, languages: [{ language: 'fr', percentage: 100 }] })) };
  const request = () => new Promise(resolve => {
    expect(receive({ type: 'speech-detect-language', text: 'Bonjour' }, { tab: { id: 1 } }, resolve)).toBe(true);
  });
  expect(await request()).toEqual({ isReliable: true, languages: [{ language: 'fr', percentage: 100 }] });
  chrome.i18n.detectLanguage.mockRejectedValue(new Error('unavailable'));
  expect(await request()).toMatchObject({ error: 'Error: unavailable' });
  expect(chrome.runtime.getContexts).not.toHaveBeenCalled();
});
