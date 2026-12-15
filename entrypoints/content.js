import { bootPlayer } from '../src/boot-player.js';
import { createContentSource } from '../src/content-extractor.js';

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main(ctx) {
    if (document.getElementById('pocket-speechify-host')) return;
    const url = new URL(location.href);
    return bootPlayer(createContentSource(url, document), url, fn => ctx.onInvalidated(fn));
  },
});
