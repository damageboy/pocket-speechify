import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
	createContentSource,
	extractContent,
} from "../src/content-extractor.js";
import { createRangeFromOffsets } from "../src/dom-utils.js";
import { canMoveToParagraph, createPlaybackPlan, toGlobalParagraphIndex } from "../src/playback-plan.js";

function makeVisible(el) {
	Object.defineProperty(el, "offsetParent", {
		get: () => document.body,
		configurable: true,
	});
	Object.defineProperty(el, "offsetWidth", {
		get: () => 100,
		configurable: true,
	});
	Object.defineProperty(el, "offsetHeight", {
		get: () => 20,
		configurable: true,
	});
}

function appendTextElement(parent, tagName, text) {
	const element = document.createElement(tagName);
	element.textContent = text;
	parent.appendChild(element);
	makeVisible(element);
	return element;
}

function appendTweet(id, text, parent = document.body) {
	const article = document.createElement("article");
	article.innerHTML = `<a href="/user/status/${id}">Today</a><div dir="auto" lang="en"></div>`;
	const body = article.querySelector("div");
	body.textContent = text;
	parent.append(article);
	return body;
}

beforeEach(() => {
	vi.useFakeTimers();
	document.body.replaceChildren();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("createContentSource", () => {
	it.each(["generic", "twitter"])("refreshes %s during continuous text updates", async site => {
		const element = site === "twitter"
			? appendTweet(1, "Initial.")
			: appendTextElement(document.body, "p", "Initial.");
		const source = createContentSource(new URL(site === "twitter" ? "https://x.com" : "https://example.com"), document);
		try {
			for (let i = 0; i < 3; i++) {
				element.firstChild.data = `Update ${i}.`;
				await vi.advanceTimersByTimeAsync(40);
			}
			// A trailing debounce would still expose Initial. until the stream stops.
			expect(source.getParagraphs()[0].text).toBe("Update 2.");
			element.firstChild.data = "Final.";
			await vi.advanceTimersByTimeAsync(120);
			expect(source.getParagraphs()[0].text).toBe("Final.");
		} finally {
			source.destroy();
		}
	});

	it("debounces generic changes, preserves objects, and notifies only changed output", async () => {
		const first = appendTextElement(document.body, "p", "First.");
		const source = createContentSource(new URL("https://example.com"), document);
		const paragraphs = source.getParagraphs();
		const original = paragraphs[0];
		const changed = vi.fn();
		source.subscribe(changed);
		const settle = async () => { await Promise.resolve(); vi.runAllTimers(); };
		const second = appendTextElement(document.body, "p", "Second.");
		second.firstChild.data = "Updated.";
		await settle();
		expect(paragraphs.map(p => p.text)).toEqual(["First.", "Updated."]);
		expect(source.getParagraphs()).toBe(paragraphs);
		expect(paragraphs[0]).toBe(original);
		expect(changed).toHaveBeenCalledTimes(1);
		second.style.visibility = "hidden";
		await settle();
		expect(paragraphs).toEqual([original]);
		first.replaceWith(first.cloneNode(true));
		await settle();
		expect(paragraphs[0]).not.toBe(original);
		expect(changed).toHaveBeenCalledTimes(3);
		document.querySelector("p").remove();
		await settle();
		expect(paragraphs).toEqual([]);
		expect(changed).toHaveBeenCalledTimes(4);
		source.destroy();
		appendTextElement(document.body, "p", "After destroy.");
		await settle();
		expect(changed).toHaveBeenCalledTimes(4);
	});

	it.each(["generic", "twitter"])("ignores own and unrelated %s mutations without refreshing", async (site) => {
		if (site === "twitter") appendTweet(1, "Tweet.");
		else appendTextElement(document.body, "p", "Prose.");
		const unrelated = appendTextElement(document.body, "div", "Outside.");
		const source = createContentSource(new URL(site === "twitter" ? "https://x.com" : "https://example.com"), document);
		const original = source.getParagraphs()[0];
		const changed = vi.fn();
		source.subscribe(changed);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		unrelated.firstChild.data = "Unrelated.";
		const overlay = document.createElement("p");
		overlay.dataset.psHighlight = "word";
		document.body.append(overlay);
		overlay.remove();
		const pill = document.createElement("div");
		pill.dataset.psScrollnav = "true";
		document.body.append(pill);
		pill.textContent = "word";
		await Promise.resolve();
		vi.runAllTimers();
		expect(changed).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
		expect(source.getParagraphs()[0]).toBe(original);
		source.destroy();
	});

	it.each(["generic", "twitter"])("refreshes %s for text and ancestor visibility changes while reusing unaffected paragraphs", async (site) => {
		const container = document.createElement("section");
		document.body.append(container);
		const append = text => site === "twitter" ? appendTweet(container.childElementCount + 1, text, container) : appendTextElement(container, "p", text);
		const first = append("First.");
		append("Second.");
		const source = createContentSource(new URL(site === "twitter" ? "https://x.com" : "https://example.com"), document);
		const unchanged = source.getParagraphs()[1];
		const changed = vi.fn();
		const unsubscribe = source.subscribe(changed);
		const settle = async () => { await Promise.resolve(); vi.runAllTimers(); };
		first.firstChild.data = "Edited.";
		await settle();
		expect(source.getParagraphs().map(p => p.text)).toEqual(["Edited.", "Second."]);
		expect(source.getParagraphs()[1]).toBe(unchanged);
		container.setAttribute("aria-hidden", "true");
		await settle();
		expect(source.getParagraphs()).toEqual([]);
		container.removeAttribute("aria-hidden");
		await settle();
		expect(source.getParagraphs()).toHaveLength(2);
		expect(changed).toHaveBeenCalledTimes(3);
		container.style.display = "contents";
		await settle();
		expect(changed).toHaveBeenCalledTimes(3);
		unsubscribe();
		first.textContent = "After unsubscribe.";
		await settle();
		expect(changed).toHaveBeenCalledTimes(3);
		source.destroy();
	});

	it("uses the generic extractor on non-site pages and keeps ignoring generic div text", () => {
		appendTextElement(document.body, "div", "Just a div should not be read.");
		appendTextElement(document.body, "p", "A paragraph should be read.");

		const source = createContentSource(
			new URL("https://example.com/story"),
			document,
		);

		expect(source.site).toBe("generic");
		expect(source.getParagraphs().map((p) => p.text)).toEqual([
			"A paragraph should be read.",
		]);
		source.destroy();
	});

	it("tracks live X posts through expansion and removal without reading controls", async () => {
		const source = createContentSource(new URL("https://x.com/home"), document);
		document.body.innerHTML = `<article role="none"><a href="/alice/status/11">Today</a>
			<div dir="auto" lang="en"><span>Read <a>this</a></span> <button lang="en">Mehr anzeigen</button></div>
			<div data-slot="embedded-tweet-frame" data-href="/bob/status/22"><article>
				<div dir="auto" lang="en">Separate quote</div></article></div></article>
			<article><a href="/bob/status/23">Today</a><button>View media</button></article>
			<article><div dir="auto" lang="en">Unrelated content</div></article>`;
		await vi.advanceTimersByTimeAsync(120);
		const paragraphs = source.getParagraphs();
		expect(paragraphs.map(p => p.text)).toEqual(["Read this", "Separate quote"]);
		const body = document.querySelector("div[lang]");
		const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(body.querySelector("a"));
		expect(source.paragraphAt(5, 5)?.index).toBe(0);
		hit.mockReturnValue(body.querySelector("button"));
		expect(source.paragraphAt(5, 5)).toBeNull();
		body.innerHTML = "<span>Read this in full.\n\nSecond line.</span>";
		await vi.advanceTimersByTimeAsync(120);
		const plan = createPlaybackPlan({ paragraphs, playbackMode: source.metadata.playbackMode });
		expect(plan.ttsParagraphs.map(p => p.text)).toEqual(["Read this in full.", "Second line."]);
		expect(canMoveToParagraph(plan, 2)).toBe(false);
		document.querySelector("article").remove();
		await vi.advanceTimersByTimeAsync(120);
		expect(source.metadata.hasPlayableContent).toBe(false);
		source.destroy();
	});

	it("starts on the linked status even when a parent precedes it", () => {
		document.body.innerHTML = `<article role="none"><a href="/a/status/123">Today</a><div dir="auto" lang="en">Parent</div></article>
			<article><div dir="auto" lang="en">Main post</div><a href="/b/status/12">Today</a></article>
			<article role="none"><a href="/c/status/13">Today</a><div dir="auto" lang="en">Reply</div></article>`;
		const source = createContentSource(new URL("https://x.com/b/status/12"), document);
		expect(source.getParagraphs().map(p => p.text)).toEqual(["Parent", "Main post", "Reply"]);
		expect(source.getStartParagraph()).toBe(1);
		source.destroy();
	});

	it("reads only the expanded X article, then restores single-tweet playback", async () => {
		appendTweet(123, "Feed teaser.");
		appendTweet(124, "Reply.");
		const source = createContentSource(new URL("https://x.com/user/status/123"), document);
		const texts = () => source.getParagraphs().map(p => p.text);
		const view = document.createElement("section");
		view.innerHTML = `<h1 data-article-part="title">Article title</h1><div data-article-part="body">
			<p>First <a>link</a>.</p><ol><li>Last point.</li></ol></div><p>Author bio.</p>`;
		try {
			expect(texts()).toEqual(["Feed teaser.", "Reply."]);
			document.body.append(view);
			await vi.advanceTimersByTimeAsync(120);
			expect(texts()).toEqual(["Article title", "First link.", "Last point."]);
			expect(source.metadata.playbackMode).toBe("continuous");
			vi.spyOn(document, "elementFromPoint").mockReturnValue(view.querySelector("a"));
			expect(source.paragraphAt(10, 10)?.index).toBe(1);
			view.hidden = true;
			await vi.advanceTimersByTimeAsync(120);
			expect(texts()).toEqual(["Feed teaser.", "Reply."]);
			expect(source.metadata.playbackMode).toBe("single");
		} finally {
			source.destroy();
		}
	});

	it("keeps paragraph offsets and tweet boundaries across a timeline rerender", async () => {
		const tweet = appendTweet(1, "");
		tweet.innerHTML = "<span>Opening.\n  Repeat.\n\nFollow <a>this link</a>.\nRepeat.  </span>";
		appendTweet(2, "Next tweet.");
		const source = createContentSource(new URL("https://x.com/home"), document);
		const paragraphs = source.getParagraphs();
		const plan = createPlaybackPlan({ paragraphs, fromParagraph: 1, playbackMode: source.metadata.playbackMode });
		expect(plan.ttsParagraphs.slice(plan.ttsStartParagraph).map(p => p.text)).toEqual([
			"Repeat.", "Follow this link.", "Repeat.",
		]);
		const link = paragraphs[2].words[2];
		expect(createRangeFromOffsets(tweet, link.startOffset, link.endOffset).toString()).toBe("link.");
		const changed = vi.fn();
		source.subscribe(changed);
		tweet.replaceWith(tweet.cloneNode(true));
		await vi.advanceTimersByTimeAsync(120);
		expect(changed).toHaveBeenCalledTimes(1);
		expect(paragraphs[0].element).not.toBe(tweet);
		expect(toGlobalParagraphIndex(plan, plan.ttsParagraphs.length - 1)).toBe(3);
		expect(canMoveToParagraph(plan, 0)).toBe(true);
		expect(canMoveToParagraph(plan, 4)).toBe(false);
		source.destroy();
	});

	it("deduplicates visible posts by status, not by text", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		appendTweet(1, "Hidden").setAttribute("aria-hidden", "true");
		appendTweet(1, "Same words");
		appendTweet(1, "Duplicate");
		appendTweet(2, "Same words");
		const source = createContentSource(new URL("https://twitter.com/home"), document);
		expect(source.getParagraphs().map(p => p.text)).toEqual(["Same words", "Same words"]);
		expect(log.mock.calls.flat().join(" ")).not.toContain("Same words");
		source.destroy();
	});
});

describe("extractContent compatibility", () => {
	it("still exposes the original generic extraction API", () => {
		appendTextElement(document.body, "p", "Existing API still works.");

		expect(extractContent().map((p) => p.text)).toEqual([
			"Existing API still works.",
		]);
	});
});
