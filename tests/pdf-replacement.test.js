import { afterEach, expect, it, vi } from 'vitest';
import { bootPlayer } from '../src/boot-player.js';
import { createPdfSource } from '../src/site-extractors/pdf.js';
import { findParagraphIndex } from '../src/playback-plan.js';

const ui = vi.hoisted(() => ({}));
vi.mock('wxt/browser', () => ({ get browser() { return globalThis.chrome; } }));
vi.mock('../src/pill-player.js', () => ({
  initPillPlayer: async (shadow, state, actions) => {
    shadow.innerHTML = '<div class="pill-container"></div>';
    Object.assign(ui, { shadow, state, actions });
  },
}));

function viewer() {
  const events = new Map();
  const eventBus = {
    on(name, fn) { events.set(name, [...(events.get(name) || []), fn]); },
    off(name, fn) { events.set(name, events.get(name).filter(f => f !== fn)); },
    dispatch(name) { return Promise.all(events.get(name).map(fn => fn())); },
  };
  const pdfViewer = { container: document.body, currentPageNumber: 1, getPageView: vi.fn() };
  const source = createPdfSource({ pdfViewer, eventBus });
  function open(...pages) {
    if (pdfViewer.pdfDocument) eventBus.dispatch('pagesdestroy');
    pdfViewer.pdfDocument = {
      numPages: pages.length,
      getPage: vi.fn(async n => ({
        getTextContent: async () => ({ items: [{ str: await pages[n - 1], transform: [1, 0, 0, 12, 0, 50] }] }),
        getStructTree: () => null,
      })),
    };
    return eventBus.dispatch('pagesinit');
  }
  return { source, open, events, pdfViewer };
}

it('discards partial and late extractions, including destruction errors during the first load', async () => {
  const { open, source, pdfViewer } = viewer();
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  const first = open('Partial.', a.promise, 'Not needed.');
  const old = pdfViewer.pdfDocument;
  await vi.waitFor(() => expect(old.getPage).toHaveBeenCalledWith(2));
  expect(source.getParagraphs()).toEqual([]);
  const second = open(b.promise);
  await Promise.resolve();
  await open('Only current text.');
  await source.ready;
  a.resolve('Late.');
  b.reject(new Error('Document destroyed'));
  await Promise.all([first, second]);
  expect(old.getPage).toHaveBeenCalledTimes(2);
  expect(source.getParagraphs().map(p => p.text)).toEqual(['Only current text.']);
});

it('never matches a stale hover target or looks up a missing page after replacement', async () => {
  const { open, source, pdfViewer } = viewer();
  await open('Same opening.', 'Page two.');
  const paragraphs = source.getParagraphs(), old = paragraphs[0];
  const loading = open('Same opening.');
  expect(paragraphs).toEqual([]);
  expect(source.geometry.rangeRects(1, 0, 5)).toEqual([]);
  expect(source.geometry.locate(0, 0, 5)).toBeNull();
  expect(pdfViewer.getPageView).not.toHaveBeenCalled();
  await loading;
  expect(source.getParagraphs()).toBe(paragraphs);
  expect(findParagraphIndex(paragraphs, old)).toBe(-1);
  expect(source.geometry.locate(0, 0, 5)).toBeNull();
  expect(pdfViewer.getPageView).toHaveBeenCalledWith(0);
});

let cleanup;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function player(source, detect) {
  const listeners = new Set();
  const runtime = {
    getURL: () => 'data:text/css,',
    onMessage: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) },
    sendMessage: vi.fn(async msg => msg.type === 'speech-detect-language' ? detect?.(msg.text) : {}),
  };
  vi.stubGlobal('chrome', { runtime, storage: { local: { get: async () => ({}) } } });
  const boot = bootPlayer(source, new URL('https://example.org/a.pdf'), fn => { cleanup = fn; });
  const messages = type => runtime.sendMessage.mock.calls.map(([msg]) => msg).filter(m => m.type === type);
  return { boot, messages, listeners };
}

it.each(['playing', 'paused'])('stops a %s PDF synchronously and ignores its late completion', async mode => {
  const { open, source, events } = viewer();
  await open('Old opening.', 'Old continuation.');
  const { boot, messages, listeners } = player(source);
  await boot;
  await ui.actions.play();
  const [old] = messages('tts-play-paragraph');
  if (mode === 'paused') ui.actions.pause();
  const layer = document.querySelector('[data-ps-highlight]');
  layer.append(document.createElement('div'));
  const replacement = open('New opening.');
  expect(ui.state.get()).toMatchObject({ playback: 'idle', hasPlayableContent: false, currentParagraphIndex: null });
  expect(layer.childElementCount).toBe(0);
  expect(messages('tts-cancel')).toMatchObject([{ sessionId: old.sessionId, genId: old.genId }]);
  await replacement;
  for (const listener of listeners) listener({ type: 'tts-paragraph-done', sessionId: old.sessionId, genId: old.genId });
  expect(messages('tts-play-paragraph')).toHaveLength(1);
  await ui.actions.play();
  expect(messages('tts-play-paragraph').map(m => m.paragraphText)).toEqual(['Old opening.', 'New opening.']);
  await open('');
  expect(ui.state.get().hasPlayableContent).toBe(false);
  expect(document.querySelectorAll('[data-ps-highlight]')).toHaveLength(1);
  expect(ui.shadow.querySelectorAll('.hover-player')).toHaveLength(1);
  expect(events.get('textlayerrendered')).toHaveLength(1);
  cleanup();
  cleanup = null;
  for (const handlers of events.values()) expect(handlers).toHaveLength(0);
});

it('cancels a pending Play even when the player is still idle', async () => {
  const { open, source } = viewer();
  await open('First.');
  const detect = vi.fn();
  const { boot, messages } = player(source, detect);
  await boot;
  const pending = Promise.withResolvers();
  detect.mockClear().mockReturnValueOnce(pending.promise);
  const play = ui.actions.play();
  await vi.waitFor(() => expect(detect).toHaveBeenCalled());
  await open('Replacement.');
  pending.resolve({});
  await play;
  expect(messages('tts-play-paragraph')).toEqual([]);
  expect(ui.state.get().playback).toBe('idle');
});

it('reconciles a replacement during boot and ignores late language detection from a previous file', async () => {
  const { open, source } = viewer();
  await open('First.');
  const pending = Promise.withResolvers();
  const french = { isReliable: true, languages: [{ language: 'fr', percentage: 100 }] };
  const detect = vi.fn(text => text.startsWith('Bonjour') ? french : pending.promise);
  const { boot } = player(source, detect);
  await vi.waitFor(() => expect(detect).toHaveBeenCalled());
  await open('Bonjour.');
  pending.resolve({});
  await boot;
  await vi.waitFor(() => expect(ui.state.get().activeLanguage).toBe('french'));
  const late = Promise.withResolvers();
  detect.mockReturnValueOnce(late.promise);
  await open('Another.');
  await open('Bonjour encore.');
  late.resolve({ isReliable: true, languages: [{ language: 'en', percentage: 100 }] });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(ui.state.get().activeLanguage).toBe('french');
});
