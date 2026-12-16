import { bootPlayer } from '../src/boot-player.js';
import { createPdfSource } from '../src/site-extractors/pdf.js';

export default defineUnlistedScript(() => {
  if (window !== window.top) return;
  const raw = location.search.startsWith('?DNR:') ? location.search.slice(5) : new URLSearchParams(location.search).get('source');
  const url = URL.parse(raw);
  if (!url) return;
  if (location.pathname === '/pdfjs/web/local.html') {
    if (url.protocol !== 'file:' || url.host || !/\.pdf$/i.test(url.pathname)) return;
  } else if (!['http:', 'https:'].includes(url.protocol)) return;
  // Keep embedded '&' and percent escapes out of PDF.js's own query parser.
  history.replaceState(null, '', `?source=${encodeURIComponent(url.href)}${location.hash}`);
  document.addEventListener('webviewerloaded', async () => {
    const app = window.PDFViewerApplication;
    const options = window.PDFViewerApplicationOptions;
    options.set('disablePreferences', true);
    options.set('defaultUrl', '');
    options.set('enableScripting', false);
    // Keep the original source URL stable as the reader scrolls.
    options.set('disableHistory', true);
    await app.initializedPromise;
    const source = createPdfSource(app);
    const player = bootPlayer(source, url, fn => window.addEventListener('pagehide', fn, { once: true }));
    // Use the viewer API instead of modifying its cross-origin file= validator.
    await Promise.all([app.open({ url: url.href }), player]);
  }, { once: true });
});
