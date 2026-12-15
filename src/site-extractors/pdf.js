import { buildParagraph } from '../content-paragraphs.js';

// Index the exact item stream used by PDF.js 6.5's text-layer builder.
// Marked-content delimiters don't have a corresponding textDiv; empty items do.
function groupItems(items, tree) {
  const runs = [], marked = new Map(), stack = [];
  for (const item of items) {
    if (item.type === 'endMarkedContent') stack.pop();
    else if (!('str' in item)) stack.push(item.id);
    else {
      const run = { ...item, index: runs.length };
      runs.push(run);
      const id = stack.findLast(Boolean);
      if (id) {
        if (!marked.has(id)) marked.set(id, []);
        marked.get(id).push(run);
      }
    }
  }
  const blocks = [];
  function leaves(node) {
    return node.type === 'content' ? marked.get(node.id) || [] : (node.children || []).flatMap(leaves);
  }
  function walk(node) {
    if (/^(P|H[1-6]?|LI|LBody|Caption|TD|TH|Title|BlockQuote|Note)$/.test(node.role)) {
      const block = leaves(node);
      if (block.some(r => r.str.trim())) { blocks.push(block); return; }
    }
    node.children?.forEach(walk);
  }
  if (tree) walk(tree);
  if (blocks.length) return blocks;

  let prev, line, right;
  for (const run of runs) {
    const [, , , , x, y] = run.transform;
    const h = run.height || Math.abs(run.transform[3]);
    if (run.str.trim() && (!line || Math.abs(y - line.y) > h * 0.5)) {
      prev = line || prev;
      const gap = prev && prev.y - y;
      if (!prev || gap < -prev.h || gap > prev.h * 1.84 || Math.abs(x - prev.x) > 100 ||
          Math.abs(h - prev.h) > Math.max(prev.h, h) * 0.15 ||
          (x - prev.x > prev.h * 0.8 && prev.right < right - 2 * prev.h)) {
        blocks.push([]);
        right = x;
      } else if (blocks.at(-1).length) blocks.at(-1).at(-1).hasEOL = true;
      line = { x, y, h, right: x };
    }
    if (line) {
      blocks.at(-1).push(run);
      line.right = Math.max(line.right, x + run.width);
      right = Math.max(right, line.right);
      if (run.hasEOL) { prev = line; line = null; }
    }
  }
  return blocks;
}

function paragraphFromRuns(runs, page, block, epoch) {
  let text = '', newline = false;
  const spans = [];
  for (const run of runs) {
    if (newline && run.str) {
      if (text.endsWith('-') && /^[a-z]/.test(run.str)) {
        text = text.slice(0, -1);
        spans.at(-1).end--;
      } else if (text && !/\s$/.test(text)) text += ' ';
      newline = false;
    }
    if (run.str) {
      spans.push({ item: run.index, start: text.length, end: text.length + run.str.length });
      text += run.str;
    }
    newline ||= run.hasEOL;
  }
  const para = buildParagraph(null, text, 'pdf');
  return para && { ...para, page, identity: `pdf:${epoch}:${page}:${block}`, spans, origin: runs[0].transform.slice(4) };
}

export function createPdfSource({ pdfViewer, eventBus }) {
  const paragraphs = [];
  const ready = Promise.withResolvers();
  let active = null, epoch = 0, notify;

  function reset() {
    console.log('[Pocket Speechify] PDF document reset triggered');
    active = null;
    epoch++;
    paragraphs.length = 0;
    notify?.();
  }

  async function load() {
    console.log('[Pocket Speechify] PDF extraction triggered');
    const pdfDocument = pdfViewer.pdfDocument;
    if (!pdfDocument || active === pdfDocument) return;
    active = pdfDocument;
    const revision = epoch;
    const current = () => revision === epoch && pdfViewer.pdfDocument === pdfDocument;
    const next = [];
    try {
      for (let n = 1; n <= pdfDocument.numPages; n++) {
        const page = await pdfDocument.getPage(n);
        if (!current()) return;
        const [content, tree] = await Promise.all([
          page.getTextContent({ includeMarkedContent: true, disableNormalization: true }), page.getStructTree(),
        ]);
        if (!current()) return;
        groupItems(content.items, tree).forEach((runs, i) => {
          const para = paragraphFromRuns(runs, n, i, revision);
          if (para) next.push(para);
        });
      }
    } catch (error) {
      if (!current()) return;
      console.error('[Pocket Speechify] PDF extraction failed:', error);
      next.length = 0;
    }
    // Consumers keep this array for the viewer's lifetime. Publish only complete documents.
    for (const paragraph of next) paragraphs.push(paragraph);
    ready.resolve();
    if (paragraphs.length) notify?.();
  }
  eventBus.on('pagesdestroy', reset);
  eventBus.on('pagesinit', load);

  function viewFor(index) {
    if (!paragraphs[index] || active !== pdfViewer.pdfDocument) return null;
    return pdfViewer.getPageView(paragraphs[index].page - 1);
  }
  function rangeRects(index, start, end) {
    const builder = viewFor(index)?.textLayer;
    if (!builder?.div.isConnected || builder.div.hidden) return [];
    const divs = builder.highlighter?.textDivs;
    const boxes = [];
    for (const span of paragraphs[index].spans) {
      const a = Math.max(span.start, start), b = Math.min(span.end, end);
      if (a >= b) continue;
      const div = divs?.[span.item];
      if (!div?.isConnected) continue;
      // Find highlighting can split a single PDF.js span into several text nodes.
      const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
      let node, pos = span.start;
      while ((node = walker.nextNode())) {
        const next = pos + node.length;
        if (a < next && b > pos) {
          const range = document.createRange();
          range.setStart(node, Math.max(a - pos, 0));
          range.setEnd(node, Math.min(b, next) - pos);
          boxes.push(...Array.from(range.getClientRects(), rect => rect.toJSON()).filter(rect => rect.width && rect.height));
        }
        pos = next;
      }
    }
    return boxes;
  }
  const geometry = {
    rangeRects,
    locate(index, start, end) {
      const rect = rangeRects(index, start, end)[0];
      if (rect) return rect;
      const page = viewFor(index);
      if (!page) return null;
      const [, y] = page.viewport.convertToViewportPoint(...paragraphs[index].origin);
      const top = page.div.getBoundingClientRect().top + y;
      return { top, bottom: top + 1, height: 1, estimated: true };
    },
    paragraphAt(x, y) {
      const page = Number(document.elementFromPoint(x, y)?.closest('.page')?.dataset.pageNumber);
      if (!page) return null;
      for (const [index, para] of paragraphs.entries()) {
        if (para.page !== page) continue;
        const boxes = rangeRects(index, para.startOffset, para.endOffset);
        if (boxes.some(b => b.left <= x && x <= b.right && b.top <= y && y <= b.bottom)) return { index, rect: boxes[0] };
      }
      return null;
    },
    viewport: () => pdfViewer.container.getBoundingClientRect(),
    scroller: () => pdfViewer.container,
    onChange(fn) {
      const events = ['textlayerrendered', 'scalechanging'];
      for (const event of events) eventBus.on(event, fn);
      return () => { for (const event of events) eventBus.off(event, fn); };
    },
    invalidate() {}, // Always resolve spans against the live page view.
    destroy() {},
  };
  return {
    site: 'pdf', ready: ready.promise, geometry, getParagraphs: () => paragraphs,
    get metadata() { return { autoShow: true, hasPlayableContent: !!paragraphs.length }; },
    getStartParagraph: () => paragraphs.findIndex(p => p.page >= pdfViewer.currentPageNumber),
    refresh() {},
    subscribe(fn) { notify = fn; },
    destroy() {
      eventBus.off('pagesdestroy', reset);
      eventBus.off('pagesinit', load);
      notify = null;
      reset();
    },
  };
}
