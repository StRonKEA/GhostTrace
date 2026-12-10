// GhostTrace - 3. Taraf Iz Gozlemcisi (icerik script'i). webRequest degil: o yol her istekte SW'yi uyandirir ve tum trafigi okuma yetkisi ister.

(() => {
  'use strict';

  // Ayni sayfada iki kez calismayi engelle.
  const previous = window.__ghostTraceObserver;
  if (previous && !previous.stopped) return;
  const self = { stopped: false };
  window.__ghostTraceObserver = self;

  const FLUSH_INTERVAL_MS = 3000;
  const MAX_HOSTS_PER_BATCH = 60;
  const MAX_TOTAL_HOSTS = 300;

  const selfHost = location.hostname;
  if (!selfHost) return;

  // URL temizligi bagimsiz url-cleaner script'inin sorumlulugudur.

  const reported = new Set();
  const pending = new Set();
  const inFlight = new Set();
  const MAX_CONSECUTIVE_FAILURES = 3;
  let flushTimer = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let liveObserver = null;
  let suspended = false;
  let onStopMessage = null;
  let onPageHide = null;
  let onPageShow = null;

  /** Durumu pencereye de yansitir ve kalici dinleyicileri soker. */
  const markStopped = () => {
    stopped = true;
    self.stopped = true;
    pending.clear();
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (liveObserver) {
      try { liveObserver.disconnect(); } catch { /* zaten kapali */ }
      liveObserver = null;
    }
    if (onStopMessage) {
      try { chrome.runtime.onMessage?.removeListener?.(onStopMessage); } catch { /* yok say */ }
      onStopMessage = null;
    }
    if (onPageHide) {
      window.removeEventListener?.('pagehide', onPageHide);
      onPageHide = null;
    }
    if (onPageShow) {
      window.removeEventListener?.('pageshow', onPageShow);
      onPageShow = null;
    }
  };

  function consider(rawUrl) {
    if (stopped || reported.size + pending.size + inFlight.size >= MAX_TOTAL_HOSTS) return;
    if (!rawUrl || rawUrl.length > 2048) return;

    let host;
    try {
      const url = new URL(rawUrl, location.href);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
      host = url.hostname;
    } catch {
      return;
    }

    if (!host || host === selfHost) return;
    // Ayni sitenin alt alan adlarini 3. taraf saymak icin kok karsilastirmasi gerekir.
    if (reported.has(host) || pending.has(host) || inFlight.has(host)) return;

    pending.add(host);
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer || stopped) return;
    flushTimer = setTimeout(flush, FLUSH_INTERVAL_MS);
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (stopped || pending.size === 0) return;

    const batch = Array.from(pending).slice(0, MAX_HOSTS_PER_BATCH);
    for (const host of batch) {
      pending.delete(host);
      inFlight.add(host);
    }

    try {
      chrome.runtime.sendMessage(
        { action: 'REPORT_THIRD_PARTY', parent: selfHost, hosts: batch },
        response => {
          if (response?.stop === true) {
            for (const host of batch) inFlight.delete(host);
            markStopped();
            return;
          }
          const failed = Boolean(chrome.runtime.lastError || response?.success === false);
          for (const host of batch) {
            inFlight.delete(host);
            if (failed) pending.add(host);
            else reported.add(host);
          }
          if (failed) {
            consecutiveFailures++;
            if (consecutiveFailures < MAX_CONSECUTIVE_FAILURES && !stopped && pending.size > 0) {
              scheduleFlush();
            }
          } else {
            consecutiveFailures = 0;
            if (!stopped && pending.size > 0) scheduleFlush();
          }
        }
      );
    } catch {
      // Eklenti guncellendi/kaldirildi: gozlemi tamamen durdur.
      markStopped();
      return;
    }

    if (pending.size > 0 && !stopped) scheduleFlush();
  }

  // Service worker "dur" derse gozlemi tamamen kapat.
  try {
    onStopMessage = (message) => {
      if (message?.action !== 'STOP_THIRD_PARTY_OBSERVER') return;
      markStopped();
    };
    chrome.runtime.onMessage.addListener(onStopMessage);
  } catch {
    // Mesaj dinleyicisi kurulamadi; gozlem yine de calisir.
  }

  // Origin'in depolama kullanimini BIR KEZ olcup bildirir.
  const STORAGE_MEASURE_DELAY_MS = 6000;

  function measureStorageOnce() {
    if (stopped) return;
    // Olcum YALNIZCA ust cerceveden: alt cerceve kendi origin'ini olcer ama SW degeri sekme url'sine yazar - reklam cercevesinin depolamasi haber sitesine mal edilirdi. 3. taraf HOST bildirimi bundan etkilenmez.
    if (window !== window.top) return;
    if (!navigator.storage?.estimate) return;

    navigator.storage.estimate().then(estimate => {
      if (stopped) return;
      const usage = Number(estimate?.usage);
      if (!Number.isFinite(usage) || usage <= 0) return;
      try {
        chrome.runtime.sendMessage(
          { action: 'REPORT_STORAGE_ESTIMATE', usage },
          () => { void chrome.runtime.lastError; }
        );
      } catch {
        markStopped();
      }
    }).catch(() => {
      // Olcum yapilamadi; sessizce vazgec.
    });
  }

  setTimeout(measureStorageOnce, STORAGE_MEASURE_DELAY_MS);

  // 1. Sayfa yuklenirken olusan kayitlar
  try {
    for (const entry of performance.getEntriesByType('resource')) {
      consider(entry.name);
    }
  } catch {
    // Resource Timing kullanilamiyor
  }

  // 2. Sonradan gelen kayitlar
  try {
    const observer = new PerformanceObserver(list => {
      if (stopped) return;
      for (const entry of list.getEntries()) consider(entry.name);
    });
    observer.observe({ type: 'resource', buffered: true });
    liveObserver = observer;

    onPageHide = event => {
      // ONCE BOSALT, sonra dur.
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const batches = Math.ceil(pending.size / MAX_HOSTS_PER_BATCH);
      for (let i = 0; i < batches; i++) flush();
      suspended = Boolean(event?.persisted);
      stopped = true;
      self.stopped = true;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      observer.disconnect();
      liveObserver = null;
    };
    onPageShow = () => {
      if (!suspended || window.__ghostTraceObserver !== self) return;
      suspended = false;
      stopped = false;
      self.stopped = false;
      consecutiveFailures = 0;
      observer.observe({ type: 'resource', buffered: true });
      liveObserver = observer;
      if (pending.size) scheduleFlush();
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
  } catch {
    // PerformanceObserver yok: yalnizca ilk anlik goruntu ile yetinilir
  }
})();
