// Global Privacy Control (GPC) JS sinyali: sendGpcHeader acikken MAIN world'de calisir.
(() => {
  try {
    if (navigator.globalPrivacyControl === true) return;
    const proto = Object.getPrototypeOf(navigator);
    if (!proto) return;
    Object.defineProperty(proto, 'globalPrivacyControl', {
      get: () => true,
      configurable: true,
      enumerable: true
    });
  } catch { /* salt okunur veya desteklenmiyor */ }
})();
