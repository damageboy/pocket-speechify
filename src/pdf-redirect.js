// Adapted from Mozilla PDF.js extensions/chromium/pdfHandler.js (Apache-2.0).
export function registerPdfRedirect() {
  const redirect = { type: 'redirect', redirect: {
    regexSubstitution: chrome.runtime.getURL('pdfjs/web/viewer.html') + '?DNR:\\0',
  } };
  const rules = [
    ['^https?://.*$', 'application/pdf'],
    ['^https?://[^?#]*\\.pdf([?#].*)?$', 'application/octet-stream'],
  ].map(([regexFilter, mime], i) => ({ id: i + 1, action: redirect, condition: {
    regexFilter, resourceTypes: ['main_frame'], requestMethods: ['get'],
    responseHeaders: [{ header: 'content-type', values: [mime, mime + ';*'] }],
    excludedResponseHeaders: [{ header: 'content-disposition', values: ['attachment*'] }],
  } }));
  rules.push({ id: 3, priority: 2, action: { type: 'allow' }, condition: {
    urlFilter: 'pdfjs.action=download', resourceTypes: ['main_frame'],
  } });
  return chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1, 2, 3], addRules: rules });
}
