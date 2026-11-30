// MAIN-world, document_start. Stops X's native "Leave site?" dialog so
// the extension and Browser MCP can leave compose/reply without a human click.
(() => {
  if (window.__xgorithmNoLeave) return;
  window.__xgorithmNoLeave = true;
  window.addEventListener(
    'beforeunload',
    (e) => {
      e.stopImmediatePropagation();
    },
    true,
  );
  try {
    Object.defineProperty(window, 'onbeforeunload', {
      configurable: true,
      enumerable: true,
      get() {
        return null;
      },
      set() {},
    });
  } catch {
    window.onbeforeunload = null;
  }
})();
