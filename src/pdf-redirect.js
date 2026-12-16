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

// Dynamic rules survive browser restarts and updates. Keep the preference in
// the rule itself, independent of Chrome's separate file access permission.
const LOCAL_PDF_RULE = 4;

export async function localPdfSettings(enabled) {
  const dnr = chrome.declarativeNetRequest;
  const fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
  if (enabled === undefined) {
    const rules = await dnr.getDynamicRules();
    return { enabled: rules.some(rule => rule.id === LOCAL_PDF_RULE), fileAccess };
  }
  if (typeof enabled !== 'boolean') throw new Error('Invalid local PDF setting');
  await dnr.updateDynamicRules({
    removeRuleIds: [LOCAL_PDF_RULE],
    addRules: enabled ? [{
      id: LOCAL_PDF_RULE,
      action: { type: 'redirect', redirect: {
        regexSubstitution: chrome.runtime.getURL('pdfjs/web/local.html') + '?DNR:\\0',
      } },
      condition: { regexFilter: '^file:///[^?#]*\\.pdf([?#].*)?$', resourceTypes: ['main_frame'] },
    }] : [],
  });
  return { enabled, fileAccess };
}
