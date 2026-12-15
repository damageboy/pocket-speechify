import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStretchProcessor } from '../src/stretch-processor.js';

vi.mock('wxt/browser', () => ({ get browser() { return globalThis.browser; } }));

vi.mock('../src/stretch-processor.js', () => ({
  createStretchProcessor: vi.fn(async () => ({
    reset() {},
    flush: () => [],
    inputLatency: 0,
    outputLatency: 0,
    process: (data, speed) => new Float32Array(Math.round(data.length / speed)),
  })),
}));

let receive, connect, messages, workers, contexts, deferLoadReplies, deferCancel;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  messages = [];
  workers = [];
  contexts = [];
  deferLoadReplies = false;
  deferCancel = false;
  // Chrome offscreen documents expose runtime, but not storage or other extension APIs.
  vi.stubGlobal('browser', { runtime: {
    onMessage: { addListener: fn => { receive = fn; } },
    onConnect: { addListener: fn => { connect = fn; } },
    sendMessage: msg => {
      messages.push(msg);
      if (msg.type === 'tts-bind-document') return Promise.resolve(true);
    },
    getURL: () => 'data:text/javascript,export default function(){}',
  } });
  vi.stubGlobal('caches', { open: async () => ({ match: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) }) });
  vi.stubGlobal('AudioContext', class {
    currentTime = 10;
    state = 'suspended';
    destination = {};
    constructor() { contexts.push(this); }
    async resume() { this.state = 'running'; }
    async suspend() { this.state = 'suspended'; }
    async close() { this.state = 'closed'; }
    createBuffer(channels, length) { return { getChannelData: () => new Float32Array(length) }; }
    sources = [];
    createGain() {
      return { gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime(value) { this.value = value; } },
        connect(node) { this.output = node; } };
    }
    createBufferSource() {
      const source = { connect(node) { this.output = node; }, disconnect() {}, start() {}, stop() {} };
      this.sources.push(source);
      return source;
    }
  });
  vi.stubGlobal('Worker', class extends EventTarget {
    sent = [];
    constructor() { super(); workers.push(this); }
    postMessage(msg) {
      this.sent.push(msg);
      if (msg.type === 'cancel' && !deferCancel) {
        queueMicrotask(() => this.emit({ type: 'cancelled', genId: msg.genId }));
      }
      if (!deferLoadReplies && (msg.type === 'load-model' || msg.type === 'load-voice')) {
        queueMicrotask(() => this.emit({
          type: msg.type === 'load-model' ? 'model-ready' : 'voice-ready',
          requestId: msg.requestId,
        }));
      }
    }
    emit(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    terminate = vi.fn();
  });
  await import('../entrypoints/offscreen/main.js');
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function reserve({ tabId, documentId, sessionId, intentId }) {
  receive({ source: 'service-worker', type: 'tts-play-intent', tabId, documentId, sessionId, intentId });
}

function sendParagraph(msg) {
  if (!msg.startPlayback) return receive(msg);
  const start = { ...msg, intentId: msg.genId };
  reserve(start);
  receive(start);
}

function requestPlay(overrides = {}) {
  sendParagraph({
    source: 'service-worker', type: 'tts-play-paragraph', genId: 7, tabId: 9, sessionId: 'A',
    startPlayback: true, textRules: [],
    paragraphText: 'Skipped sentence. Tiny elephant.', paragraphIndex: 2,
    startSentenceIndex: 1, startParaWordOffset: 2, sentenceWordOffsets: [0, 2],
    language: 'english', voiceId: 'alba', speed: 1, ...overrides,
  });
}

async function play(overrides = {}) {
  requestPlay(overrides);
  await vi.advanceTimersByTimeAsync(25);
  const worker = workers.at(-1);
  const request = worker.sent.findLast(m => m.type === 'generate');
  expect(request).toBeDefined();
  return { worker, genId: request.genId, ctx: contexts.at(-1), request };
}

const wordMessages = () => messages.filter(m => m.type === 'tts-word');
const keepAwake = () => messages.findLast(m => m.type === 'tts-keep-awake')?.active;

it.each(['cancelled', 'done', 'error'])('dispatches only the latest waiting Play after %s', async type => {
  deferCancel = true;
  requestPlay({ genId: 1 });
  await vi.advanceTimersByTimeAsync(0);
  const worker = workers[0];
  const starts = () => worker.sent.filter(m => m.type === 'generate');
  expect(starts()).toHaveLength(1);
  const first = starts()[0];
  for (let i = 2; i <= 16; i++) {
    requestPlay({ genId: i, paragraphText: `Read paragraph number ${i}.`, voiceId: 'anna' });
    await vi.advanceTimersByTimeAsync(25);
  }
  expect(starts()).toEqual([first]);
  expect(worker.sent.filter(m => m.type === 'cancel')).toEqual([{ type: 'cancel', genId: first.genId }]);
  expect(worker.sent.filter(m => m.type === 'load-voice')).toHaveLength(1);
  worker.emit({ type, genId: first.genId, error: 'obsolete' });
  await vi.advanceTimersByTimeAsync(0);
  expect(worker.sent.slice(-2)).toMatchObject([
    { type: 'load-voice', voiceId: 'anna' }, { type: 'generate', text: 'number 16.' },
  ]);
  worker.emit({ type: 'cancelled', genId: first.genId });
  requestPlay({ genId: 17 });
  await vi.advanceTimersByTimeAsync(25);
  expect(starts()).toHaveLength(2);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
});

it('drops a waiting Play on Stop and ignores the retired worker after replacement', async () => {
  deferCancel = true;
  const first = await play();
  requestPlay({ genId: 8 });
  await vi.advanceTimersByTimeAsync(0); // Finish document binding before stopping the waiter.
  receive({ source: 'service-worker', type: 'tts-cancel', tabId: 9, sessionId: 'A', genId: 8 });
  first.worker.emit({ type: 'cancelled', genId: first.genId });
  await vi.advanceTimersByTimeAsync(25);
  expect(first.worker.sent.filter(m => m.type === 'generate')).toHaveLength(1);
  await play({ genId: 9 });
  const next = await play({ genId: 10, language: 'german', voiceId: 'juergen' });
  expect(next.worker).not.toBe(first.worker);
  first.worker.emit({ type: 'done', genId: next.genId });
  await vi.advanceTimersByTimeAsync(30000);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
  next.worker.emit({ type: 'done', genId: next.genId });
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.filter(m => m.type === 'tts-paragraph-done')).toHaveLength(1);
});

it.each(['crash', 'timeout'])('settles a waiting Play once on cancellation %s', async failure => {
  deferCancel = true;
  const { worker } = await play();
  requestPlay({ genId: 8 });
  await vi.advanceTimersByTimeAsync(0); // The replacement must already be waiting for cleanup.
  if (failure === 'crash') worker.dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(30000);
  expect(messages.filter(m => m.type === 'tts-paragraph-done')).toMatchObject([{ genId: 8, fatal: true }]);
  expect(keepAwake()).toBe(false);
  expect((await play({ genId: 9 })).worker).not.toBe(worker);
});

const page = { source: 'service-worker', type: 'tts-play-paragraph', startPlayback: true,
  tabId: 9, sessionId: 'A', intentId: 1, genId: 7, paragraphText: 'Page.', speed: 1, textRules: [] };
const pdf = { ...page, tabId: 10, sessionId: 'B', paragraphText: 'PDF.' };

it.each(['tts-cancel-tab', 'tts-clear-cache'])('drops an unconsumed reservation on %s', async type => {
  caches.delete = vi.fn();
  reserve(page);
  receive({ source: 'service-worker', type, tabId: page.tabId });
  receive(page);
  await vi.advanceTimersByTimeAsync(25);
  expect(contexts).toHaveLength(0);
  expect(messages.filter(m => m.type === 'tts-superseded')).toMatchObject([{ sessionId: 'A' }]);
});

it('does not replace a live stretcher when a superseded initialization finishes late', async () => {
  const first = Promise.withResolvers();
  createStretchProcessor.mockReturnValueOnce(first.promise);
  requestPlay();
  await vi.advanceTimersByTimeAsync(0);
  expect(workers[0].sent.at(-1).type).toBe('load-voice');
  const { worker, genId, ctx } = await play({ tabId: 10, sessionId: 'B' });
  const chunk = { type: 'chunk', genId, data: new Float32Array(2400) };
  worker.emit(chunk);
  await vi.advanceTimersByTimeAsync(25);
  const process = vi.fn(data => data);
  first.resolve({ process });
  await vi.advanceTimersByTimeAsync(0);
  worker.emit(chunk);
  await vi.advanceTimersByTimeAsync(25);
  expect(ctx.sources).toHaveLength(2);
  expect(process).not.toHaveBeenCalled();
});

it('requires the reserving tab, document, session and intent without consuming mismatches', async () => {
  reserve(page);
  receive({ ...page, tabId: 10 });
  receive({ ...page, documentId: 'previous' });
  receive({ ...page, sessionId: 'previous' });
  receive({ ...page, intentId: 0, genId: 6 });
  expect(keepAwake()).not.toBe(true);
  receive(page);
  await vi.advanceTimersByTimeAsync(25);
  expect(keepAwake()).toBe(true);
  expect(messages.filter(m => m.type === 'tts-superseded')).toHaveLength(4);
});

it('rejects a slower page before and after the PDF starts, without ending a duplicate winner', async () => {
  reserve(page);
  reserve(pdf);
  receive(page);
  await vi.advanceTimersByTimeAsync(25);
  expect(workers).toHaveLength(0);
  receive(pdf);
  await vi.advanceTimersByTimeAsync(25);
  receive(page);
  receive(pdf);
  await vi.advanceTimersByTimeAsync(25);
  expect(workers[0].sent.filter(m => m.type === 'generate')).toHaveLength(1);
  expect(messages.filter(m => m.type === 'tts-superseded').map(m => m.sessionId)).toEqual(['A', 'A']);
  expect(contexts[0].state).not.toBe('closed');
  expect(keepAwake()).toBe(true);
  receive({ ...pdf, type: 'tts-cancel' });
  receive(pdf);
  await vi.advanceTimersByTimeAsync(25);
  expect(keepAwake()).toBe(false);
  expect(workers[0].sent.filter(m => m.type === 'generate')).toHaveLength(1);
});

it('allows an owner continuation without consuming a different pending start', async () => {
  const first = await play();
  reserve(pdf);
  expect(first.ctx.state).not.toBe('closed');
  first.worker.emit({ type: 'done', genId: first.genId });
  await vi.advanceTimersByTimeAsync(25);
  const next = await play({ startPlayback: false, paragraphIndex: 3 });
  expect(next.genId).not.toBe(first.genId);
  receive(pdf);
  await vi.advanceTimersByTimeAsync(25);
  expect(next.ctx.state).toBe('closed');
  expect(messages.filter(m => m.type === 'tts-superseded').map(m => m.sessionId)).toEqual(['A']);
});

it('retires only an abandoned older generation of the rejected client', async () => {
  const first = await play();
  const replacement = { ...page, intentId: 8, genId: 8 };
  reserve(replacement);
  reserve(pdf);
  receive({ ...page, genId: 6 });
  expect(first.ctx.state).not.toBe('closed');
  receive(replacement);
  expect(first.ctx.state).toBe('closed');
  expect(keepAwake()).toBe(false);
  receive(pdf);
  await vi.advanceTimersByTimeAsync(25);
  expect(keepAwake()).toBe(true);
});

it('holds the system awake across paragraphs, releases on pause and completion, and ignores stale controls', async () => {
  const first = await play();
  expect(keepAwake()).toBe(true);
  first.worker.emit({ type: 'done', genId: first.genId });
  await vi.advanceTimersByTimeAsync(25);
  expect(keepAwake()).toBe(true);
  await play({ startPlayback: false, paragraphIndex: 3 });
  const control = { source: 'service-worker', tabId: 9, sessionId: 'A', genId: 7 };
  receive({ ...control, type: 'tts-pause' });
  expect(keepAwake()).toBe(false);
  // A continuation already in flight must not reacquire while paused.
  await play({ startPlayback: false, paragraphIndex: 4 });
  expect(keepAwake()).toBe(false);
  receive({ ...control, type: 'tts-resume' });
  expect(keepAwake()).toBe(true);
  const next = await play({ tabId: 10, sessionId: 'B', genId: 8 });
  receive({ ...control, type: 'tts-cancel' });
  receive({ ...control, type: 'tts-pause' });
  receive({ ...control, sessionId: 'B', tabId: 10, type: 'tts-cancel' });
  expect(keepAwake()).toBe(true);
  receive({ ...control, sessionId: 'B', tabId: 10, genId: 8, type: 'tts-cancel' });
  expect(keepAwake()).toBe(false);
  expect(next.ctx.state).toBe('closed');
});

it('applies volume to scheduled audio without restarting and keeps mute on the next paragraph', async () => {
  const { worker, genId, ctx } = await play({ volume: 0.37 });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  const output = ctx.sources[0].output;
  expect(output.gain?.value).toBe(0.37);
  expect(output.output).toBe(ctx.destination);
  const control = { source: 'service-worker', type: 'tts-set-volume', tabId: 9, sessionId: 'A', genId: 7 };
  receive({ ...control, volume: 0.82, tabId: 10 });
  receive({ ...control, volume: 0.82, genId: 6 });
  expect(output.gain.value).toBe(0.37);
  receive({ ...control, volume: 0 });
  expect(output.gain.value).toBe(0);
  expect(ctx.state).toBe('running');
  expect(contexts).toHaveLength(1);
  worker.emit({ type: 'done', genId });
  ctx.currentTime = 11;
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.find(m => m.type === 'tts-paragraph-done')).toMatchObject({ sourceSec: 1 });
  const next = await play({ startPlayback: false, volume: 0 });
  next.worker.emit({ type: 'chunk', genId: next.genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  expect(next.ctx.sources[0].output.gain.value).toBe(0);
});

it('submits and reports processed text after seeking, retaining original highlight indices', async () => {
  const textRules = [
    { name: 'Title', pattern: 'Dr\\.', replacement: 'Medical doctor', flags: 'g', enabled: true },
    { name: 'Citation', pattern: '\\[12\\] ', replacement: '', flags: 'g', enabled: true },
  ];
  const { request, worker, genId, ctx } = await play({ paragraphText: 'Skip this. Dr. Ada [12] arrived.', textRules });
  expect(request.text).toBe('Medical doctor Ada arrived.');
  expect(messages.find(m => m.type === 'tts-processed-text')).toMatchObject({
    tabId: 9, sessionId: 'A', genId: 7,
    detail: { paragraphIndex: 2, text: 'Medical doctor Ada arrived.' },
  });
  worker.emit({ type: 'words', genId, events: [
    { kind: 'word_start', word: 'arrived', word_index: 3, start_time: 0.4 },
  ] });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  ctx.currentTime = 10.5;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.wordIndex).toBe(5);
});

it('removes quotes with no saved rules after seeking, mapping native timestamps across removed quote-only words', async () => {
  const { request, worker, genId, ctx } = await play({
    paragraphText: 'Skip this. “  🙶Don’t🙷 say «hello» ” again.',
  });
  expect(request.text).toBe('  Dont say hello  again.');
  worker.emit({ type: 'words', genId, events: [
    { kind: 'word_start', word: 'Dont', word_index: 0, start_time: 0 },
    { kind: 'word_start', word: 'say', word_index: 1, start_time: 0.2 },
    { kind: 'word_start', word: 'hello', word_index: 2, start_time: 0.4 },
    { kind: 'word_start', word: 'again', word_index: 3, start_time: 0.6 },
  ] });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  for (const [time, wordIndex, word] of [[10.1, 3, 'Dont'], [10.3, 4, 'say'], [10.5, 5, 'hello'], [10.7, 7, 'again']]) {
    ctx.currentTime = time;
    await vi.advanceTimersByTimeAsync(25);
    expect(wordMessages().at(-1).detail).toEqual({ paragraphIndex: 2, wordIndex, word });
  }
});

it('skips fully removed paragraphs without sending blank text to WASM or recording a submission', async () => {
  const textRules = [
    { name: 'Remove', pattern: '[\\s\\S]+', replacement: '', flags: 'g', enabled: true },
  ];
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', genId: 7, tabId: 9, sessionId: 'A',
    startPlayback: true, paragraphText: 'Remove me.', speed: 1, textRules });
  await vi.advanceTimersByTimeAsync(25);
  expect(workers.flatMap(worker => worker.sent).some(m => m.type === 'generate')).toBe(false);
  expect(messages.some(m => m.type === 'tts-processed-text')).toBe(false);
  expect(messages.find(m => m.type === 'tts-paragraph-done')).toMatchObject({ sourceSec: 0, genId: 7 });
});

it('uses original text and exact seek offsets, and resumes each new paragraph audio context', async () => {
  const first = await play();
  expect(first.request.text).toBe('Tiny elephant.');
  expect(first.worker.sent.find(m => m.type === 'load-model').timestamps).toBe(true);
  first.worker.emit({ type: 'words', genId: first.genId, events: [
    { kind: 'word_start', word: 'Tiny', word_index: 0, start_time: 0.4 },
  ] });
  first.worker.emit({ type: 'chunk', genId: first.genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.wordIndex).toBeNull();
  first.ctx.currentTime = 10.5;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail).toEqual({ paragraphIndex: 2, wordIndex: 2, word: 'Tiny' });
  first.worker.emit({ type: 'done', genId: first.genId });
  first.ctx.currentTime = 11;
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.filter(m => m.type === 'tts-paragraph-done')).toHaveLength(1);
  const next = await play({ paragraphIndex: 3, startPlayback: false });
  expect(next.genId).not.toBe(first.genId);
  expect(next.ctx.state).toBe('running');
});

it('schedules waiting audio on Resume even when every Pause beats the scheduler tick', async () => {
  const { worker, genId, ctx } = await play();
  const control = { source: 'service-worker', tabId: 9, sessionId: 'A', genId: 7 };
  for (let i = 0; i < 4; i++) {
    receive({ ...control, type: 'tts-pause' });
    worker.emit({ type: 'chunk', genId, data: new Float32Array(480) });
    expect(ctx.sources).toHaveLength(i);
    receive({ ...control, type: 'tts-resume' });
    ctx.currentTime += 0.015;
    await vi.advanceTimersByTimeAsync(15);
    expect(ctx.sources).toHaveLength(i + 1);
  }
});

it('keeps pending timestamps through pause and clears at the native word end', async () => {
  const { worker, genId, ctx } = await play();
  worker.emit({ type: 'words', genId, events: [
    { kind: 'word_start', word: 'Tiny', word_index: 0, start_time: 0.4 },
  ] });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  receive({ source: 'service-worker', type: 'tts-pause', tabId: 9, sessionId: 'A', genId: 7 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(wordMessages().at(-1).detail.wordIndex).toBeNull();
  receive({ source: 'service-worker', type: 'tts-resume', tabId: 9, sessionId: 'A', genId: 7 });
  ctx.currentTime = 10.5;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.wordIndex).toBe(2);
  worker.emit({ type: 'words', genId, events: [
    { kind: 'word_end', word: 'Tiny', word_index: 0, start_time: 0.4, end_time: 0.6 },
  ] });
  ctx.currentTime = 10.7;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.wordIndex).toBeNull();
});

it('waits for queued as well as scheduled audio after generation finishes', async () => {
  const { worker, genId, ctx } = await play();
  for (let i = 0; i < 8; i++) worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  worker.emit({ type: 'done', genId });
  ctx.currentTime = 15;
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
  ctx.currentTime = 18;
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.filter(m => m.type === 'tts-paragraph-done')).toHaveLength(1);
});

it('ignores late events and completion from a cancelled generation', async () => {
  const { worker, genId } = await play();
  receive({ source: 'service-worker', type: 'tts-cancel', genId: 7, tabId: 9, sessionId: 'A' });
  const count = wordMessages().length;
  const contextCount = contexts.length;
  worker.emit({ type: 'words', genId, events: [{ kind: 'word_start', word: 'Tiny', word_index: 0, start_time: 0 }] });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  worker.emit({ type: 'done', genId });
  await vi.advanceTimersByTimeAsync(1000);
  expect(wordMessages()).toHaveLength(count);
  expect(contexts).toHaveLength(contextCount);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
});

it('uses the speed of each scheduled chunk rather than the newest speed', async () => {
  const { worker, genId, ctx } = await play();
  worker.emit({ type: 'words', genId, events: [
    { kind: 'word_end', word: 'Tiny', word_index: 0, start_time: 0.2, end_time: 1 },
    { kind: 'word_start', word: 'elephant', word_index: 1, start_time: 1.6 },
  ] });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  receive({ source: 'service-worker', type: 'tts-set-speed', speed: 2, genId: 7, tabId: 9, sessionId: 'A' });
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  ctx.currentTime = 10.5;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.word).toBe('Tiny');
  ctx.currentTime = 11.25;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.wordIndex).toBeNull();
  ctx.currentTime = 11.31;
  await vi.advanceTimersByTimeAsync(25);
  expect(wordMessages().at(-1).detail.word).toBe('elephant');
});

it.each([
  ['german', 'juergen'],
  ['french_24l', 'estelle'],
  ['english_2m_refl_2026-10', 'alba'],
])('enables native timestamps for newly supported model %s', async (language, voiceId) => {
  const { worker } = await play({ language, voiceId });
  expect(worker.sent.find(m => m.type === 'load-model').timestamps).toBe(true);
});

it('supersedes ownership and rejects old-tab and old-generation controls', async () => {
  await play();
  const next = await play({ tabId: 10, sessionId: 'B' });
  expect(messages.find(m => m.type === 'tts-superseded')).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7 });
  for (const type of ['tts-pause', 'tts-resume', 'tts-cancel', 'tts-set-speed']) {
    receive({ source: 'service-worker', type, tabId: 9, sessionId: 'A', genId: 7, speed: 4 });
    receive({ source: 'service-worker', type, tabId: 10, sessionId: 'B', genId: 6, speed: 4 });
  }
  expect(next.ctx.state).toBe('running');
  next.worker.emit({ type: 'chunk', genId: next.genId, data: new Float32Array(24000) });
  next.worker.emit({ type: 'done', genId: next.genId });
  next.ctx.currentTime = 11;
  await vi.advanceTimersByTimeAsync(25);
  expect(messages.find(m => m.type === 'tts-paragraph-done')).toMatchObject({ tabId: 10, sessionId: 'B', genId: 7, sourceSec: 1 });
});

it('keeps asynchronous load failure attached to its original owner', async () => {
  let rejectFetch;
  caches.open = async () => ({ match: async () => null });
  vi.stubGlobal('fetch', () => new Promise((resolve, reject) => { rejectFetch = reject; }));
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9, sessionId: 'A', genId: 7, startPlayback: true, paragraphText: 'Hello', speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(0);
  const failOld = rejectFetch;
  caches.open = async () => ({ match: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  await play({ tabId: 10, sessionId: 'B' });
  expect(keepAwake()).toBe(true);
  failOld(new Error('old download failed'));
  await vi.advanceTimersByTimeAsync(0);
  expect(messages.find(m => m.type === 'tts-paragraph-done')).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7, fatal: true });
  expect(keepAwake()).toBe(true);
});

it.each([200, 206])('resumes download with HTTP %i and caches exactly the final bytes', async status => {
  const { getModelCacheKey } = await import('../src/languages.js');
  const key = getModelCacheKey('english');
  const url = k => `https://pocket-tts-cache.local/${k}`;
  const entries = new Map([
    [url(key + '.partial'), new Uint8Array([1, 2]).buffer],
    // A stale length record (a torn write or an older format) must be ignored:
    // the partial body's own length is the resume offset.
    [url(key + '.partial-meta'), new TextEncoder().encode('{"received":1}').buffer],
  ]);
  let modelMissing = true;
  let finishDownload;
  caches.open = async () => ({
    match: async k => {
      if (k === url(key) && modelMissing) return null;
      if (entries.has(k)) return { arrayBuffer: async () => entries.get(k) };
      if (k.endsWith('.partial') || k.endsWith('.partial-meta')) return null;
      return { arrayBuffer: async () => new ArrayBuffer(1) };
    },
    put: async (req, resp) => { entries.set(req.url, await resp.arrayBuffer()); },
    delete: async k => entries.delete(k),
  });
  vi.stubGlobal('fetch', vi.fn(async () => {
    let read = false;
    const bytes = new Uint8Array(status === 200 ? [1, 2, 3, 4] : [3, 4]);
    const response = { ok: true, status, headers: new Headers({ 'content-length': String(bytes.length) }),
      body: { getReader: () => ({ read: async () => {
        if (read) return { done: true };
        read = true;
        return { done: false, value: bytes };
      } }) },
    };
    return new Promise(resolve => { finishDownload = () => resolve(response); });
  }));
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9,
    sessionId: 'A', genId: 7, startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(0);
  modelMissing = false;
  const next = await play({ tabId: 10, sessionId: 'B' });
  finishDownload();
  await vi.advanceTimersByTimeAsync(25);
  expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: { Range: 'bytes=2-' } }));
  expect([...new Uint8Array(entries.get(url(key)))]).toEqual([1, 2, 3, 4]);
  expect(entries.has(url(key + '.partial'))).toBe(false);
  expect(messages.find(m => m.type === 'download-progress')).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7, percent: 100 });
  expect(messages.find(m => m.type === 'download-complete')).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7 });
  expect(next.ctx.state).toBe('running');
});

it('restarts from zero when the stored partial cannot be resumed', async () => {
  const { getModelCacheKey } = await import('../src/languages.js');
  const key = getModelCacheKey('english');
  const url = k => `https://pocket-tts-cache.local/${k}`;
  const entries = new Map([[url(key + '.partial'), new Uint8Array([9]).buffer]]);
  let fetchCount = 0;
  caches.open = async () => ({
    match: async k => {
      if (k === url(key)) return null;
      if (entries.has(k)) return { arrayBuffer: async () => entries.get(k) };
      if (k.endsWith('.partial') || k.endsWith('.partial-meta')) return null;
      return { arrayBuffer: async () => new ArrayBuffer(1) };
    },
    put: async (req, resp) => { entries.set(req.url, await resp.arrayBuffer()); },
    delete: async k => { entries.delete(k); },
  });
  vi.stubGlobal('fetch', vi.fn(async () => {
    fetchCount++;
    if (fetchCount === 1) {
      return { ok: false, status: 416, statusText: 'Range Not Satisfiable', headers: new Headers(), body: null };
    }
    const bytes = new Uint8Array([1, 2, 3, 4]);
    return {
      ok: true, status: 200, headers: new Headers({ 'content-length': '4' }),
      body: { getReader: () => {
        let read = false;
        return { read: async () => read ? { done: true } : (read = true, { done: false, value: bytes }) };
      } },
    };
  }));
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9, sessionId: 'A', genId: 7,
    startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(25);
  expect(fetch.mock.calls[0][1].headers).toEqual({ Range: 'bytes=1-' });
  expect(fetch.mock.calls[1][1].headers).toEqual({});
  expect([...new Uint8Array(entries.get(url(key)))]).toEqual([1, 2, 3, 4]);
  expect(entries.has(url(key + '.partial'))).toBe(false);
});

it('shares one in-flight download between concurrent requests for the same asset', async () => {
  const { getModelCacheKey } = await import('../src/languages.js');
  const key = getModelCacheKey('english');
  const url = k => `https://pocket-tts-cache.local/${k}`;
  let modelCached = false;
  let finishFetch;
  caches.open = async () => ({
    match: async k => {
      if (k === url(key)) return modelCached ? { arrayBuffer: async () => new ArrayBuffer(4) } : null;
      if (k.endsWith('.partial') || k.endsWith('.partial-meta')) return null;
      return { arrayBuffer: async () => new ArrayBuffer(1) };
    },
    put: async req => { if (req.url === url(key)) modelCached = true; },
    delete: async () => {},
  });
  vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => {
    finishFetch = () => resolve({
      ok: true, status: 200, headers: new Headers({ 'content-length': '4' }),
      body: { getReader: () => {
        let read = false;
        return { read: async () => read ? { done: true } : (read = true, { done: false, value: new Uint8Array([1, 2, 3, 4]) }) };
      } },
    });
  })));
  const playFrom = (tabId, sessionId) => ({
    source: 'service-worker', type: 'tts-play-paragraph', tabId, sessionId, genId: 7,
    startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [],
  });
  sendParagraph(playFrom(9, 'A'));
  await vi.advanceTimersByTimeAsync(0);
  sendParagraph(playFrom(10, 'B'));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(finishFetch).toBeTypeOf('function');
  finishFetch();
  await vi.advanceTimersByTimeAsync(25);
  expect(modelCached).toBe(true);
});

it('reloads Alba when Anna replaced the WASM voice before her reply arrived', async () => {
  const { worker } = await play();
  deferLoadReplies = true;
  requestPlay({ genId: 8, voiceId: 'anna' });
  await vi.advanceTimersByTimeAsync(0);
  const anna = worker.sent.at(-1);
  expect(anna).toMatchObject({ type: 'load-voice', voiceId: 'anna' });
  requestPlay({ tabId: 10, sessionId: 'B' });
  await vi.advanceTimersByTimeAsync(0);
  const alba = worker.sent.at(-1);
  expect(alba).toMatchObject({ type: 'load-voice', voiceId: 'alba' });
  worker.emit({ type: 'voice-ready', requestId: anna.requestId });
  await vi.advanceTimersByTimeAsync(0);
  expect(worker.sent.filter(m => m.type === 'generate')).toHaveLength(1);
  worker.emit({ type: 'voice-ready', requestId: alba.requestId });
  await vi.advanceTimersByTimeAsync(0);
  expect(worker.sent.at(-1)).toMatchObject({ type: 'generate', voiceId: 'alba' });
});

const clearCache = () => receive({ source: 'service-worker', type: 'tts-clear-cache', tabId: 10 });

it.each(['playing', 'paused', 'loading'])('clearing from another tab ends the %s owner immediately', async phase => {
  caches.delete = async () => true;
  deferLoadReplies = phase === 'loading';
  requestPlay();
  await vi.advanceTimersByTimeAsync(0);
  const owner = { tabId: 9, sessionId: 'A', genId: 7 };
  const worker = workers[0];
  if (phase !== 'loading') {
    worker.emit({ type: 'chunk', genId: worker.sent.at(-1).genId, data: new Float32Array(24000) });
    await vi.advanceTimersByTimeAsync(25);
    expect(contexts[0].sources).toHaveLength(1);
  }
  if (phase === 'paused') receive({ source: 'service-worker', type: 'tts-pause', ...owner });
  clearCache();
  expect(messages.filter(m => m.type === 'tts-superseded')).toMatchObject([owner]);
  expect(contexts[0].state).toBe('closed');
  expect(keepAwake()).toBe(false);
  expect(worker.terminate).toHaveBeenCalledOnce();
  requestPlay({ startPlayback: false });
  await vi.advanceTimersByTimeAsync(30001);
  expect(contexts).toHaveLength(1);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
});

it('waits for cache deletion and starts a fresh download on immediate replay', async () => {
  const { getModelCacheKey } = await import('../src/languages.js');
  const key = getModelCacheKey('english');
  const deletion = Promise.withResolvers();
  const oldFetch = Promise.withResolvers();
  caches.delete = () => deletion.promise;
  const put = vi.fn();
  caches.open = vi.fn(async () => ({
    match: async k => k.endsWith(key) || k.endsWith('.partial') ? null : new Response('cached'),
    put, delete: async () => true,
  }));
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(oldFetch.promise).mockResolvedValue(new Response('fresh')));
  requestPlay();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledOnce();
  clearCache();
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  caches.open.mockClear();
  requestPlay({ genId: 8 });
  await vi.advanceTimersByTimeAsync(0);
  expect(caches.open).not.toHaveBeenCalled();
  deletion.resolve(true);
  await vi.advanceTimersByTimeAsync(25);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(workers[0].sent.at(-1).type).toBe('generate');
  put.mockClear();
  oldFetch.resolve(new Response('obsolete'));
  await vi.advanceTimersByTimeAsync(25);
  expect(put).not.toHaveBeenCalled();
  expect(messages.some(m => m.genId === 7 && (m.type.startsWith('download-') || m.type === 'tts-paragraph-done'))).toBe(false);
  expect(keepAwake()).toBe(true);
});

it('ignores an old document disconnect but cancels the current document on reload', async () => {
  function bind(documentId, sessionId) {
    let close;
    connect({
      name: `tts:${sessionId}:7`, sender: { tab: { id: 9 }, documentId },
      onDisconnect: { addListener: fn => { close = fn; } },
      postMessage: vi.fn(), disconnect: vi.fn(),
    });
    return close;
  }
  await play({ documentId: 'old' });
  const oldDisconnect = bind('old', 'A');
  const { ctx } = await play({ documentId: 'new', sessionId: 'B' });
  expect(bind('old', 'B')).toBeUndefined();
  const currentDisconnect = bind('new', 'B');
  oldDisconnect();
  expect(ctx.state).toBe('running');
  expect(keepAwake()).toBe(true);
  currentDisconnect();
  expect(ctx.state).toBe('closed');
  expect(keepAwake()).toBe(false);
});

it('never starts audio for a document lost before binding', async () => {
  const send = browser.runtime.sendMessage;
  browser.runtime.sendMessage = msg => msg.type === 'tts-bind-document' ? Promise.resolve(false) : send(msg);
  requestPlay({ documentId: 'gone' });
  await vi.advanceTimersByTimeAsync(25);
  expect(contexts).toHaveLength(0);
  expect(workers).toHaveLength(0);
  expect(keepAwake()).toBe(false);
  expect(messages.find(m => m.type === 'tts-superseded')).toMatchObject({ sessionId: 'A', genId: 7 });
});

it('cancels playback only for the tab that owned it', async () => {
  const { worker, genId, ctx } = await play();
  receive({ source: 'service-worker', type: 'tts-cancel-tab', tabId: 10 });
  expect(ctx.state).toBe('running');
  expect(keepAwake()).toBe(true);
  receive({ source: 'service-worker', type: 'tts-cancel-tab', tabId: 9 });
  expect(ctx.state).toBe('closed');
  expect(keepAwake()).toBe(false);
  const count = wordMessages().length;
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  worker.emit({ type: 'done', genId });
  await vi.advanceTimersByTimeAsync(1000);
  expect(wordMessages()).toHaveLength(count);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
});

it('reports a worker failure during loading as a fatal error without waiting for a timeout', async () => {
  deferLoadReplies = true;
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9, sessionId: 'A', genId: 7,
    startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(0);
  const worker = workers.at(-1);
  expect(worker.sent.some(m => m.type === 'load-model')).toBe(true);
  worker.dispatchEvent(Object.assign(new Event('error'), { message: 'wasm aborted' }));
  await vi.advanceTimersByTimeAsync(0);
  const done = messages.find(m => m.type === 'tts-paragraph-done');
  expect(done).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7, fatal: true });
  expect(done.error).toContain('TTS worker failed');
  expect(done.error).toContain('wasm aborted');
  expect(keepAwake()).toBe(false);
});

it('reports an unresponsive worker load as a fatal error after the timeout', async () => {
  deferLoadReplies = true;
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9, sessionId: 'A', genId: 7,
    startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(30000);
  const done = messages.find(m => m.type === 'tts-paragraph-done');
  expect(done).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7, fatal: true });
  expect(done.error).toContain('did not respond');
  expect(keepAwake()).toBe(false);
});

it('reports a worker crash during generation and cancels the paragraph', async () => {
  const { worker, genId, ctx } = await play();
  worker.emit({ type: 'chunk', genId, data: new Float32Array(24000) });
  await vi.advanceTimersByTimeAsync(25);
  worker.dispatchEvent(Object.assign(new Event('error'), { message: 'worker crashed' }));
  await vi.advanceTimersByTimeAsync(25);
  const done = messages.find(m => m.type === 'tts-paragraph-done');
  expect(done).toMatchObject({ tabId: 9, sessionId: 'A', genId: 7, fatal: true });
  expect(done.error).toContain('worker crashed');
  expect(ctx.state).toBe('closed');
  expect(keepAwake()).toBe(false);
  const count = messages.filter(m => m.type === 'tts-paragraph-done').length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(messages.filter(m => m.type === 'tts-paragraph-done')).toHaveLength(count);
});

it('ignores a stale generation error while a new worker load is pending', async () => {
  deferLoadReplies = true;
  const playFrom = (tabId, sessionId, genId) => sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph',
    tabId, sessionId, genId, startPlayback: true, paragraphText: 'Hello.', speed: 1, textRules: [] });
  playFrom(9, 'A', 7);
  await vi.advanceTimersByTimeAsync(0);
  playFrom(10, 'B', 8);
  await vi.advanceTimersByTimeAsync(0);
  const worker = workers.at(-1);
  const loadRequest = worker.sent.find(m => m.type === 'load-model');
  expect(loadRequest).toBeDefined();
  // A stale generation error must not settle the pending model load.
  worker.emit({ type: 'error', genId: 1, error: 'old generation failed' });
  deferLoadReplies = false;
  worker.emit({ type: 'model-ready', requestId: loadRequest.requestId });
  await vi.advanceTimersByTimeAsync(25);
  expect(worker.sent.findLast(m => m.type === 'generate')).toBeDefined();
  expect(messages.some(m => m.type === 'tts-paragraph-done' && m.fatal && m.tabId === 10)).toBe(false);
});

it('rejects a late old paragraph continuation without reclaiming the new owner', async () => {
  const old = await play();
  old.worker.emit({ type: 'done', genId: old.genId });
  await vi.advanceTimersByTimeAsync(0);
  const next = await play({ tabId: 10, sessionId: 'B' });
  const count = contexts.length;
  receive({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9,
    sessionId: 'A', genId: 7, startPlayback: false, paragraphText: 'Late old paragraph.', speed: 1, textRules: [] });
  old.worker.emit({ type: 'done', genId: old.genId });
  await vi.advanceTimersByTimeAsync(25);
  expect(contexts).toHaveLength(count);
  expect(next.ctx.state).toBe('running');
  expect(next.worker.sent.findLast(m => m.type === 'generate').genId).toBe(next.genId);
});

it.each(['tts-pause', 'tts-cancel'])('honors %s while the first play is awaiting model download', async type => {
  const { getModelCacheKey } = await import('../src/languages.js');
  let loaded;
  caches.open = async () => ({ match: async key => ({ arrayBuffer: async () => {
    if (key.endsWith('/' + getModelCacheKey('english'))) return new Promise(resolve => { loaded = resolve; });
    return new ArrayBuffer(1);
  } }) });
  sendParagraph({ source: 'service-worker', type: 'tts-play-paragraph', tabId: 9,
    sessionId: 'A', genId: 7, startPlayback: true, paragraphText: 'Hello.',
    paragraphIndex: 0, startSentenceIndex: 0, sentenceWordOffsets: [0], speed: 1, textRules: [] });
  await vi.advanceTimersByTimeAsync(0);
  const ctx = contexts.at(-1);
  expect(keepAwake()).toBe(true);
  receive({ source: 'service-worker', type, tabId: 9, sessionId: 'A', genId: 7 });
  loaded(new ArrayBuffer(1));
  await vi.advanceTimersByTimeAsync(25);
  expect(ctx.state).toBe(type === 'tts-pause' ? 'suspended' : 'closed');
  expect(keepAwake()).toBe(false);
  expect(messages.some(m => m.type === 'tts-paragraph-done')).toBe(false);
  if (type === 'tts-cancel') expect(workers).toHaveLength(0);
  else {
    receive({ source: 'service-worker', type: 'tts-resume', tabId: 9, sessionId: 'A', genId: 7 });
    expect(ctx.state).toBe('running');
    expect(keepAwake()).toBe(true);
  }
});
