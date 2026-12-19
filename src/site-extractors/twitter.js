import { buildParagraph, replaceParagraphs } from "../content-paragraphs.js";
import { createRangeFromOffsets, isContentMutation, isVisibleElement, readText } from "../dom-utils.js";

const TWITTER_HOSTS = new Set([
	"x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com",
]);
const TWEET_TEXT_SELECTOR = 'article div[dir="auto"][lang]';
const QUOTE_FRAME = '[data-slot="embedded-tweet-frame"]';
const STATUS_PATH = /\/status\/(\d+)(?:\/|$)/;
const ARTICLE_BODY = '[data-article-part="body"]';
const ARTICLE_TITLE = '[data-article-part="title"]';
const ARTICLE_BLOCK = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, pre';
const REFRESH_DELAY_MS = 100;

export function matchesTwitterUrl(url) {
	const hostname = typeof url === "string" ? new URL(url).hostname : url?.hostname;
	return TWITTER_HOSTS.has(String(hostname || "").toLowerCase());
}

export function createTwitterContentSource(doc = document, url = doc.location) {
	const listeners = new Set();
	const paragraphs = [];
	const metadata = {
		hasPlayableContent: false, autoShow: false, dynamic: true, playbackMode: "single",
	};
	let observer = null;
	let refreshTimer = null;

	function refresh({ notifyOnChange = true } = {}) {
		const previous = paragraphs.slice();
		const article = extractArticleParagraphs(doc);
		metadata.playbackMode = article.length ? "continuous" : "single";
		replaceParagraphs(paragraphs, article.length ? article : extractTwitterParagraphs(doc));
		const changed = previous.length !== paragraphs.length ||
			previous.some((paragraph, index) => paragraph !== paragraphs[index]);
		metadata.hasPlayableContent = paragraphs.length > 0;
		metadata.autoShow = paragraphs.length > 0;
		console.log(`[Pocket Speechify] Twitter extractor refresh triggered: accepted=${paragraphs.length}, changed=${changed}`);
		if (changed && notifyOnChange) {
			listeners.forEach(listener => listener({ paragraphs, metadata }));
		}
		return paragraphs;
	}

	refresh({ notifyOnChange: false });
	if (typeof MutationObserver !== "undefined" && doc.body) {
		observer = new MutationObserver(mutations => {
			if (refreshTimer !== null) return;
			if (!mutations.some(mutation => isContentMutation(mutation, `article, ${ARTICLE_BODY}, ${ARTICLE_TITLE}`))) return;
			refreshTimer = setTimeout(() => {
				refreshTimer = null;
				refresh();
			}, REFRESH_DELAY_MS);
		});
		observer.observe(doc.body, {
			childList: true, subtree: true, characterData: true, attributes: true,
			attributeFilter: ["style", "class", "hidden", "aria-hidden", "lang", "dir", "href", "data-href", "data-slot", "data-article-part"],
		});
	}

	return {
		site: "twitter", metadata,
		getParagraphs() { return paragraphs; },
		getStartParagraph() {
			// X navigates between threads without recreating the content source.
			const location = matchesTwitterUrl(doc.location) ? doc.location : url;
			const status = location.pathname.match(STATUS_PATH)?.[1];
			return status ? Math.max(0, paragraphs.findIndex(p => p.identity === `status:${status}`)) : 0;
		},
		paragraphAt(x, y) {
			const selector = metadata.playbackMode === "continuous" ? `${ARTICLE_TITLE}, ${ARTICLE_BLOCK}` : TWEET_TEXT_SELECTOR;
			const hit = doc.elementFromPoint(x, y);
			if (hit?.closest("button")) return null;
			const element = hit?.closest(selector);
			if (!element) return null;
			const first = paragraphs.findIndex(p => p.element === element);
			if (first < 0) return null;
			if (paragraphs[first + 1]?.element !== element) return { index: first, rect: element.getBoundingClientRect() };
			const { segments } = readText(element);
			for (let i = first; paragraphs[i]?.element === element; i++) {
				const { startOffset, endOffset } = paragraphs[i];
				const rect = createRangeFromOffsets(element, startOffset, endOffset, segments)?.getBoundingClientRect();
				if (rect && y >= rect.top && y <= rect.bottom) return { index: i, rect };
			}
			return null;
		},
		refresh,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		destroy() {
			clearTimeout(refreshTimer);
			observer?.disconnect();
			listeners.clear();
		},
	};
}

function extractArticleParagraphs(doc) {
	for (const body of doc.querySelectorAll(ARTICLE_BODY)) {
		if (!isVisibleElement(body)) continue;
		const view = body.parentElement;
		const paragraphs = [];
		for (const element of [view.querySelector(ARTICLE_TITLE), ...body.querySelectorAll(ARTICLE_BLOCK)]) {
			if (!element) continue;
			const { text, segments } = readText(element);
			const paragraph = buildParagraph(element, text, "twitter");
			if (paragraph) {
				paragraph.textNodes = segments.map(segment => segment.node);
				paragraphs.push(paragraph);
			}
		}
		return paragraphs;
	}
	return [];
}

function tweetIdentity(article) {
	const frame = article.closest(QUOTE_FRAME);
	if (frame) {
		const id = frame.dataset.href?.match(STATUS_PATH)?.[1];
		return id && `quote:${id}`;
	}
	for (const link of article.querySelectorAll('a[href*="/status/"]')) {
		if (link.closest(`${TWEET_TEXT_SELECTOR}, ${QUOTE_FRAME}`)) continue;
		const id = link.pathname.match(STATUS_PATH)?.[1];
		if (id) return `status:${id}`;
	}
}

function extractTwitterParagraphs(doc) {
	const seenIdentities = new Set();
	const next = [];
	for (const element of doc.querySelectorAll(TWEET_TEXT_SELECTOR)) {
		const identity = tweetIdentity(element.closest("article"));
		if (!identity || seenIdentities.has(identity)) continue;
		const { text: raw, segments } = readText(element);
		// The localized expansion button follows the text inside the same div.
		const button = segments.find(segment => segment.node.parentElement.closest("button"));
		const text = raw.slice(0, button?.start);
		const textNodes = segments.map(segment => segment.node);
		for (const line of text.matchAll(/[^\r\n]+/g)) {
			const paragraph = buildParagraph(element, line[0], "twitter", line.index);
			if (!paragraph) continue;
			seenIdentities.add(identity);
			paragraph.identity = identity;
			paragraph.textNodes = textNodes;
			next.push(paragraph);
		}
	}
	return next;
}
