export function renderLocalPdfSettings(container) {
  const row = document.createElement('div');
  row.className = 'settings-field-row settings-local-pdf';
  const label = document.createElement('label');
  label.className = 'settings-field-label-row settings-field-label';
  label.textContent = 'Open local PDFs in Pocket Speechify';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-describedby', 'local-pdf-help');
  label.append(toggle);
  const help = document.createElement('div');
  help.id = 'local-pdf-help';
  help.className = 'settings-field-desc';
  help.setAttribute('role', 'status');
  const permissions = document.createElement('button');
  permissions.textContent = 'Open Chrome settings';
  permissions.hidden = true;
  row.append(label, help, permissions);
  container.append(row);

  async function update(enabled) {
    toggle.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'local-pdf-settings', enabled });
      if (result.error) throw new Error(result.error);
      toggle.checked = result.enabled;
      permissions.hidden = !result.enabled || result.fileAccess;
      help.textContent = permissions.hidden
        ? 'Use the built-in reader for PDF files you open from your computer in Chrome.'
        : 'Turn on “Allow access to file URLs” in Chrome’s extension settings, then reopen the PDF.';
      toggle.disabled = false;
    } catch {
      if (enabled !== undefined) toggle.checked = !enabled;
      help.textContent = 'Could not update PDF settings. Reopen settings to try again.';
    }
  }

  toggle.addEventListener('change', () => {
    console.log('[Pocket Speechify] Local PDF toggle triggered');
    update(toggle.checked);
  });
  permissions.addEventListener('click', async () => {
    console.log('[Pocket Speechify] Open file permissions clicked');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'open-file-permissions' });
      if (result.error) throw new Error(result.error);
    } catch {
      help.textContent = 'Go to chrome://extensions, open Pocket Speechify details and turn on “Allow access to file URLs”.';
    }
  });
  update();
}
