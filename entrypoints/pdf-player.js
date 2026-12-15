import { bootPlayer } from '../src/boot-player.js';
import { createPdfSource } from '../src/site-extractors/pdf.js';

export default defineUnlistedScript(() => {
  if (window !== window.top) return;
  const raw = location.search.startsWith('?DNR:') ? location.search.slice(5) : new URLSearchParams(location.search).get('source');
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return;
  // Keep embedded '&' and percent escapes out of PDF.js's own query parser.
  history.replaceState(null, '', `?source=${encodeURIComponent(url.href)}${location.hash}`);
  document.addEventListener('webviewerloaded', async () => {
    const app = window.PDFViewerApplication;
    const options = window.PDFViewerApplicationOptions;
    options.set('disablePreferences', true);
    options.set('defaultUrl', '');
    options.set('enableScripting', false);
    // History writes on scroll surface as tabs.onUpdated({status:'loading'})
    // without a URL, indistinguishable from reload to the playback owner.
    options.set('disableHistory', true);
    await app.initializedPromise;
    const loaded = new Promise(resolve => app.eventBus.on('pagesloaded', resolve, { once: true }));
    // Use the viewer API instead of modifying its cross-origin file= validator.
    await app.open({ url: url.href });
    await loaded;
    await bootPlayer(createPdfSource(app), url, fn => window.addEventListener('pagehide', fn, { once: true }));
  }, { once: true });
});
