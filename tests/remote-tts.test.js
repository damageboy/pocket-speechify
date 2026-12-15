import { beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteTTS } from "../src/remote-tts.js";

function paragraph(text = "Hallo Welt.") {
	return {
		text,
		words: [{ text: "Hallo" }, { text: "Welt." }],
		sentences: [{ text, words: [{ text: "Hallo" }, { text: "Welt." }] }],
	};
}

beforeEach(() => {
	globalThis.WebAssembly = globalThis.WebAssembly || {};
	globalThis.chrome = {
		runtime: {
			onMessage: {
				addListener: vi.fn(),
				removeListener: vi.fn(),
			},
			sendMessage: vi.fn(),
		},
	};
});

describe("RemoteTTS language routing", () => {
	it("includes selected language in tts-play-paragraph payload", () => {
		const tts = new RemoteTTS();
		tts.setVoice("juergen");
		tts.setLanguage("german");
		tts.play([paragraph()], 0, 0, 1.0);

		expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "tts-play-paragraph",
				language: "german",
				voiceId: "juergen",
			}),
		);
	});

	it("lets play() override the previously configured language", () => {
		const tts = new RemoteTTS();
		tts.setVoice("lola");
		tts.setLanguage("english");
		tts.play([paragraph("Hola mundo.")], 0, 0, 1.0, "spanish");

		expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				language: "spanish",
				voiceId: "lola",
			}),
		);
	});
});

describe("RemoteTTS paragraph errors", () => {
	function setup() {
		const tts = new RemoteTTS();
		const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
		tts.play([paragraph("One."), paragraph("Two.")], 0, 0, 1.0);
		const { genId, sessionId } = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
		chrome.runtime.sendMessage.mockClear();
		return { tts, deliver: msg => deliver({ sessionId, ...msg }), genId };
	}

	it("stops with an error event on fatal errors", () => {
		const { tts, deliver, genId } = setup();
		const onError = vi.fn();
		tts.addEventListener("error", onError);
		deliver({ type: "tts-paragraph-done", genId, error: "Download failed: 404", fatal: true });
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0][0].detail.error).toBe("Download failed: 404");
		expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
	});

	it("skips to the next paragraph on non-fatal errors", () => {
		const { deliver, genId } = setup();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		deliver({ type: "tts-paragraph-done", genId, error: "bad text" });
		expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "tts-play-paragraph", paragraphText: "Two.", startPlayback: false }),
		);
	});
});

describe("RemoteTTS speech-rate measurement", () => {
	it("reports measured audio and the words spoken from the start sentence", () => {
		const tts = new RemoteTTS();
		const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
		const twoSentences = {
			text: "One two. Three four five.",
			words: [{}, {}, {}, {}, {}],
			sentences: [{ words: [{}, {}] }, { words: [{}, {}, {}] }],
		};
		tts.play([twoSentences], 0, 2, 1.0); // starts at the second sentence
		const { genId, sessionId } = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
		const onMeasured = vi.fn();
		tts.addEventListener("measured", onMeasured);

		deliver({ type: "tts-paragraph-done", genId, sessionId, sourceSec: 1.5 });

		expect(onMeasured.mock.calls[0][0].detail).toEqual({ sourceSec: 1.5, words: 3 });
	});
});

it('reserves another start without retagging the active continuation or its controls', () => {
  const tts = new RemoteTTS();
  const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  tts.play([paragraph('One.'), paragraph('Two.')]);
  const [[intent], [start]] = chrome.runtime.sendMessage.mock.calls;
  expect(intent).toMatchObject({ type: 'tts-play-intent', sessionId: start.sessionId, intentId: start.intentId });
  const next = tts.registerPlay();
  expect(next).not.toBe(start.intentId);
  tts.pause();
  deliver({ type: 'tts-paragraph-done', genId: start.genId, sessionId: start.sessionId, sourceSec: 1 });
  const [[pause], [continuation]] = chrome.runtime.sendMessage.mock.calls.slice(-2);
  expect(pause).toMatchObject({ type: 'tts-pause', genId: start.genId });
  expect(continuation).toMatchObject({ startPlayback: false, genId: start.genId, paragraphText: 'Two.' });
  expect(continuation).not.toHaveProperty('intentId');
});

it('signals playback cleanup only after the final paragraph', () => {
  const tts = new RemoteTTS();
  const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  tts.play([paragraph('One.'), paragraph('Two.')]);
  const { genId, sessionId } = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  const end = vi.fn();
  tts.addEventListener('end', end);
  chrome.runtime.sendMessage.mockClear();
  deliver({ type: 'tts-paragraph-done', genId, sessionId, sourceSec: 1 });
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'tts-play-paragraph', paragraphText: 'Two.', startPlayback: false,
  }));
  expect(end).not.toHaveBeenCalled();
  chrome.runtime.sendMessage.mockClear();
  deliver({ type: 'tts-paragraph-done', genId, sessionId, sourceSec: 1 });
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
    type: 'tts-cancel', genId, sessionId, source: 'content',
  });
  // A takeover can race the owner's final cancellation.
  deliver({ type: 'tts-superseded', genId, sessionId });
  expect(end).toHaveBeenCalledTimes(1);
});

it('distinguishes reloaded clients and ignores old completion during first play', () => {
  const old = new RemoteTTS();
  old.play([paragraph()]);
  const previous = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  const tts = new RemoteTTS();
  const deliver = chrome.runtime.onMessage.addListener.mock.calls.at(-1)[0];
  tts.play([paragraph('First.'), paragraph('Second.')]);
  const current = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  expect(current.startPlayback).toBe(true);
  expect(current.sessionId).toBeTruthy();
  expect(current.sessionId).not.toBe(previous.sessionId);
  chrome.runtime.sendMessage.mockClear();
  deliver({ ...previous, type: 'tts-paragraph-done', source: undefined, sourceSec: 1 });
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('binds the active generation and resets the pill before entering the back-forward cache', () => {
  const tts = new RemoteTTS();
  const end = vi.fn();
  tts.addEventListener('end', end);
  const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  const port = {
    onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() }, disconnect: vi.fn(),
  };
  chrome.runtime.connect = vi.fn(() => port);
  tts.play([paragraph()]);
  const { sessionId, genId } = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  const bind = { type: 'tts-bind-document', sessionId, genId };
  const respond = vi.fn();
  deliver({ ...bind, genId: genId - 1 }, {}, respond);
  expect(chrome.runtime.connect).not.toHaveBeenCalled();
  expect(deliver(bind, {}, respond)).toBe(true);
  expect(respond).not.toHaveBeenCalled();
  port.onMessage.addListener.mock.calls[0][0](true);
  expect(respond).toHaveBeenCalledExactlyOnceWith(true);
  window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(port.disconnect).toHaveBeenCalledTimes(1);
  port.onDisconnect.addListener.mock.calls[0][0]();
  expect(end).toHaveBeenCalledTimes(1);
  tts.destroy();
});

it('ends a superseded client without cancelling its replacement and ignores late events', () => {
  const tts = new RemoteTTS();
  const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  tts.play([paragraph(), paragraph()]);
  const request = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  const end = vi.fn();
  tts.addEventListener('end', end);
  chrome.runtime.sendMessage.mockClear();
  deliver({ ...request, source: undefined, type: 'tts-superseded' });
  deliver({ ...request, source: undefined, type: 'tts-paragraph-done', sourceSec: 1 });
  expect(end).toHaveBeenCalledTimes(1);
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('tags pause/resume/speed/stop with the playback identity and ignores completion after stop', () => {
  const tts = new RemoteTTS();
  const deliver = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  tts.play([paragraph(), paragraph()]);
  const { genId, sessionId } = chrome.runtime.sendMessage.mock.calls.at(-1)[0];
  tts.pause(); tts.resume(); tts.setSpeed(2); tts.stop();
  for (const [msg] of chrome.runtime.sendMessage.mock.calls.slice(1)) {
    expect(msg).toMatchObject({ genId, sessionId });
  }
  chrome.runtime.sendMessage.mockClear();
  deliver({ type: 'tts-paragraph-done', genId, sessionId, sourceSec: 1 });
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
});

it('can create a playback identity on HTTP pages without crypto.randomUUID', () => {
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error('Secure context only'); });
  expect(() => new RemoteTTS()).not.toThrow();
  vi.restoreAllMocks();
});
