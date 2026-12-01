export const PLAYBACK_MODE_CONTINUOUS = "continuous";
export const PLAYBACK_MODE_SINGLE = "single";

// Never map old audio onto edited text or another fragment of the same element.
export function findParagraphIndex(paragraphs, target) {
	if (!target) return -1;
	return paragraphs.findIndex(paragraph => paragraph === target ||
		(paragraph.text === target.text && (target.identity
			? paragraph.identity === target.identity && (!target.element || paragraph.startOffset === target.startOffset)
			: target.element && paragraph.element === target.element &&
				paragraph.startOffset === target.startOffset)));
}

export function createPlaybackPlan({
	paragraphs,
	fromParagraph = 0,
	playbackMode = PLAYBACK_MODE_CONTINUOUS,
}) {
	if (playbackMode === PLAYBACK_MODE_SINGLE) {
		// One tweet may contain several paragraphs. Keep them available for
		// seeking, but begin speech at the paragraph the user selected.
		const selected = paragraphs[fromParagraph];
		const group = selected?.identity ? paragraphs.filter(p => p.identity === selected.identity) : paragraphs.slice(fromParagraph, fromParagraph + 1);
		return {
			playbackMode,
			ttsParagraphs: group,
			ttsStartParagraph: Math.max(0, group.indexOf(selected)),
			sourceParagraphs: paragraphs,
		};
	}

	return {
		playbackMode: PLAYBACK_MODE_CONTINUOUS,
		ttsParagraphs: paragraphs.slice(),
		ttsStartParagraph: fromParagraph,
		sourceParagraphs: paragraphs,
	};
}

/** Current index in the (live) source paragraphs, or null if it is gone. */
export function toGlobalParagraphIndex(playbackPlan, ttsParagraphIndex) {
	const index = findParagraphIndex(
		playbackPlan.sourceParagraphs, playbackPlan.ttsParagraphs[ttsParagraphIndex],
	);
	return index === -1 ? null : index;
}

export function canMoveToParagraph(playbackPlan, targetParagraphIndex) {
	if (playbackPlan.playbackMode !== PLAYBACK_MODE_SINGLE) return true;
	return findParagraphIndex(playbackPlan.ttsParagraphs, playbackPlan.sourceParagraphs[targetParagraphIndex]) !== -1;
}
