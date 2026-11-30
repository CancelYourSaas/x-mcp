const statusEl = document.getElementById('status');
const enabledEl = document.getElementById('enabled');

function paint(status) {
  const on = status?.connected;
  statusEl.textContent = on ? 'Connected to x-mcp' : (status?.lastError || 'Not connected. Start the x-mcp server.');
  enabledEl.checked = status?.enabled !== false;
}

chrome.runtime.sendMessage({ type: 'getStatus' }, (res) => paint(res?.status || {}));

enabledEl.addEventListener('change', () => {
  chrome.runtime.sendMessage({ type: 'setEnabled', enabled: enabledEl.checked });
});

document.getElementById('reconnect').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'reconnect' }, () => {
    chrome.runtime.sendMessage({ type: 'getStatus' }, (res) => paint(res?.status || {}));
  });
});
