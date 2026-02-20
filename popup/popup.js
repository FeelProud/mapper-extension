/* popup/popup.js — Popup UI logic */

(function () {
  "use strict";

  // ── Element refs — shared ─────────────────────────────────────────────
  const siteName        = document.getElementById("site-name");
  const beautifyToggle  = document.getElementById("beautify-toggle");

  // ── Element refs — Source Maps section ───────────────────────────────
  const scanIndicator       = document.getElementById("scan-indicator");
  const mapStatus           = document.getElementById("map-status");
  const mapsProgress        = document.getElementById("maps-progress");
  const mapsPhaseLabel      = document.getElementById("maps-phase-label");
  const mapsProgressBar     = document.getElementById("maps-progress-bar");
  const mapsProgressText    = document.getElementById("maps-progress-text");
  const mapsResults         = document.getElementById("maps-results");
  const sourceCount         = document.getElementById("source-count");
  const mapsErrorCount      = document.getElementById("maps-error-count");
  const mapsErrorLog        = document.getElementById("maps-error-log");
  const mapsErrorList       = document.getElementById("maps-error-list");
  const extractBtn          = document.getElementById("extract-btn");
  const downloadMapsZipBtn  = document.getElementById("download-maps-zip-btn");

  // ── Element refs — JS Files section ──────────────────────────────────
  const jsSection        = document.getElementById("js-section");
  const jsProgress       = document.getElementById("js-progress");
  const jsPhaseLabel     = document.getElementById("js-phase-label");
  const jsProgressBar    = document.getElementById("js-progress-bar");
  const jsProgressText   = document.getElementById("js-progress-text");
  const jsResults        = document.getElementById("js-results");
  const jsCount          = document.getElementById("js-count");
  const jsErrorCount     = document.getElementById("js-error-count");
  const jsErrorLog       = document.getElementById("js-error-log");
  const jsErrorList      = document.getElementById("js-error-list");
  const downloadJsBtn    = document.getElementById("download-js-btn");
  const downloadJsZipBtn = document.getElementById("download-js-zip-btn");

  let currentTabId  = null;
  let currentJsUrls = [];

  // ── Persist beautify toggle ──────────────────────────────────────────
  try {
    browser.storage.local.get("beautify").then((data) => {
      beautifyToggle.checked = data.beautify !== false;
    }).catch(() => {});
  } catch (_e) {}

  beautifyToggle.addEventListener("change", () => {
    try { browser.storage.local.set({ beautify: beautifyToggle.checked }); } catch (_e) {}
  });

  // ── Init: get active tab then scan ───────────────────────────────────
  browser.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
    if (!tabs[0]) return;
    currentTabId = tabs[0].id;
    try {
      siteName.textContent = new URL(tabs[0].url).hostname;
    } catch (_e) {
      siteName.textContent = tabs[0].url || "---";
    }
    doScan();
  });

  // ── Live status updates from background ──────────────────────────────
  browser.runtime.onMessage.addListener((message) => {
    if (message.action === "statusUpdate" && message.tabId === currentTabId) {
      routeProgress(message.status);
    }
  });

  // ── Scan then restore state / auto-extract ───────────────────────────
  function doScan() {
    setIndicator("scanning", "Scanning page...");
    extractBtn.disabled = true;
    jsSection.classList.add("hidden");
    currentJsUrls = [];

    browser.runtime
      .sendMessage({ action: "scanPage", tabId: currentTabId })
      .then((result) => {
        if (!result || result.error) {
          setIndicator("error", result ? result.error : "Scan failed.");
          return;
        }

        currentJsUrls = result.jsUrls || [];

        if (currentJsUrls.length > 0) {
          jsSection.classList.remove("hidden");
          downloadJsBtn.textContent = `Download JS Files (${currentJsUrls.length})`;
          downloadJsBtn.disabled = false;
        }

        if (result.mapsFound > 0) {
          const n = result.mapsFound;
          setIndicator("found", `${n} source map${n > 1 ? "s" : ""} detected`);
          extractBtn.disabled = false;
        } else {
          setIndicator("none", "No source maps found");
          extractBtn.disabled = true;
        }

        // Restore any pending ZIPs from a previous session
        browser.runtime
          .sendMessage({ action: "hasPendingDownload", tabId: currentTabId })
          .then(({ maps, js }) => {
            if (js) {
              jsPhaseLabel.textContent = "ZIP ready from previous download";
              jsProgress.classList.remove("hidden");
              jsProgressBar.style.width = "100%";
              downloadJsZipBtn.classList.remove("hidden");
              downloadJsZipBtn.disabled = false;
            }
            if (maps) {
              mapsPhaseLabel.textContent = "ZIP ready from previous extraction";
              mapsProgress.classList.remove("hidden");
              mapsProgressBar.style.width = "100%";
              downloadMapsZipBtn.classList.remove("hidden");
              downloadMapsZipBtn.disabled = false;
              extractBtn.textContent = "Re-extract";
            }
          })
          .catch(() => {});
      })
      .catch((err) => setIndicator("error", "Scan failed: " + err.message));
  }

  // ── Route status update to correct section ───────────────────────────
  function routeProgress(status) {
    if (!status) return;
    if (status.phase === "downloading-js" || status.phase === "ready-js") {
      updateJsProgress(status);
    } else {
      updateMapsProgress(status);
    }
  }

  // ── Maps extraction ───────────────────────────────────────────────────
  function startExtraction() {
    resetMapsProgress();
    extractBtn.disabled = true;
    extractBtn.textContent = "Extracting...";

    browser.runtime
      .sendMessage({ action: "extractSources", tabId: currentTabId, beautify: beautifyToggle.checked })
      .then((result) => {
        if (result && result.error) {
          mapsPhaseLabel.textContent = "Error: " + result.error;
          extractBtn.disabled = false;
          extractBtn.textContent = "Retry";
        } else {
          updateMapsProgress(result);
        }
      })
      .catch((err) => {
        mapsPhaseLabel.textContent = "Error: " + err.message;
        extractBtn.disabled = false;
        extractBtn.textContent = "Retry";
      });
  }

  extractBtn.addEventListener("click", () => {
    if (!currentTabId) return;
    startExtraction();
  });

  // ── JS download ───────────────────────────────────────────────────────
  downloadJsBtn.addEventListener("click", () => {
    if (!currentTabId || currentJsUrls.length === 0) return;
    resetJsProgress();
    downloadJsBtn.disabled = true;
    downloadJsBtn.textContent = "Downloading...";

    browser.runtime
      .sendMessage({ action: "downloadJsFiles", tabId: currentTabId, jsUrls: currentJsUrls, beautify: beautifyToggle.checked })
      .then((result) => {
        if (result && result.error) {
          jsPhaseLabel.textContent = "Error: " + result.error;
          downloadJsBtn.disabled = false;
          downloadJsBtn.textContent = `Download JS Files (${currentJsUrls.length})`;
        } else {
          updateJsProgress(result);
        }
      })
      .catch((err) => {
        jsPhaseLabel.textContent = "Error: " + err.message;
        downloadJsBtn.disabled = false;
        downloadJsBtn.textContent = `Download JS Files (${currentJsUrls.length})`;
      });
  });

  // ── Download ZIP buttons ──────────────────────────────────────────────
  downloadMapsZipBtn.addEventListener("click", () => {
    if (!currentTabId) return;
    triggerDownload("maps", downloadMapsZipBtn, "Download Maps ZIP", mapsPhaseLabel);
  });

  downloadJsZipBtn.addEventListener("click", () => {
    if (!currentTabId) return;
    triggerDownload("js", downloadJsZipBtn, "Download JS ZIP", jsPhaseLabel);
  });

  function triggerDownload(type, btn, label, phaseLabel) {
    btn.disabled = true;
    btn.textContent = "Saving...";
    browser.runtime
      .sendMessage({ action: "triggerDownload", tabId: currentTabId, type })
      .then((result) => {
        if (result && result.error) {
          phaseLabel.textContent = "Download error: " + result.error;
          btn.disabled = false;
          btn.textContent = label;
        } else {
          btn.textContent = "Saved!";
          setTimeout(() => {
            btn.textContent = label;
            btn.disabled = false;
          }, 2000);
        }
      })
      .catch((err) => {
        phaseLabel.textContent = "Download error: " + err.message;
        btn.disabled = false;
        btn.textContent = label;
      });
  }

  // ── Indicator ────────────────────────────────────────────────────────
  function setIndicator(state, text) {
    scanIndicator.className = "indicator " + state;
    mapStatus.textContent = text;
  }

  // ── Maps progress UI ─────────────────────────────────────────────────
  const MAPS_PHASE_LABELS = {
    scanning:   "Scanning page for resources...",
    extracting: "Extracting original sources...",
    zipping:    "Creating ZIP archive...",
    ready:      "Done — review errors then download",
    error:      "Failed",
  };

  function resetMapsProgress() {
    mapsProgress.classList.remove("hidden");
    mapsResults.classList.add("hidden");
    mapsErrorLog.classList.add("hidden");
    mapsErrorCount.classList.add("hidden");
    downloadMapsZipBtn.classList.add("hidden");
    mapsProgressBar.style.width = "0%";
    mapsProgressText.textContent = "";
    mapsPhaseLabel.textContent = "";
  }

  function updateMapsProgress(status) {
    if (!status) return;
    mapsProgress.classList.remove("hidden");
    mapsPhaseLabel.textContent = MAPS_PHASE_LABELS[status.phase] || status.phase;

    if (status.total > 0) {
      const pct = Math.round((status.processed / status.total) * 100);
      mapsProgressBar.style.width = pct + "%";
      mapsProgressText.textContent = `${status.processed} / ${status.total} map file${status.total > 1 ? "s" : ""} processed`;
    }

    if (status.found > 0) {
      mapsResults.classList.remove("hidden");
      sourceCount.textContent = `${status.found} source files recovered`;
    }

    if (status.errors && status.errors.length > 0) {
      mapsErrorCount.classList.remove("hidden");
      mapsErrorCount.textContent = `${status.errors.length} error(s)`;
      mapsErrorLog.classList.remove("hidden");
      mapsErrorList.innerHTML = "";
      for (const e of status.errors) {
        const li = document.createElement("li");
        li.textContent = e;
        mapsErrorList.appendChild(li);
      }
    }

    if (status.phase === "ready") {
      mapsProgressBar.style.width = "100%";
      downloadMapsZipBtn.classList.remove("hidden");
      downloadMapsZipBtn.disabled = false;
      downloadMapsZipBtn.textContent = "Download Maps ZIP";
      extractBtn.disabled = false;
      extractBtn.textContent = "Re-extract";
    }

    if (status.phase === "error") {
      extractBtn.disabled = false;
      extractBtn.textContent = "Retry";
    }
  }

  // ── JS progress UI ───────────────────────────────────────────────────
  const JS_PHASE_LABELS = {
    "downloading-js": "Downloading JS files...",
    "ready-js":       "Done — review errors then download",
    error:            "Failed",
  };

  function resetJsProgress() {
    jsProgress.classList.remove("hidden");
    jsResults.classList.add("hidden");
    jsErrorLog.classList.add("hidden");
    jsErrorCount.classList.add("hidden");
    downloadJsZipBtn.classList.add("hidden");
    jsProgressBar.style.width = "0%";
    jsProgressText.textContent = "";
    jsPhaseLabel.textContent = "";
  }

  function updateJsProgress(status) {
    if (!status) return;
    jsProgress.classList.remove("hidden");
    jsPhaseLabel.textContent = JS_PHASE_LABELS[status.phase] || status.phase;

    if (status.total > 0) {
      const pct = Math.round((status.processed / status.total) * 100);
      jsProgressBar.style.width = pct + "%";
      jsProgressText.textContent = `${status.processed} / ${status.total} JS files`;
    }

    if (status.found > 0) {
      jsResults.classList.remove("hidden");
      jsCount.textContent = `${status.found} files downloaded`;
    }

    if (status.errors && status.errors.length > 0) {
      jsErrorCount.classList.remove("hidden");
      jsErrorCount.textContent = `${status.errors.length} error(s)`;
      jsErrorLog.classList.remove("hidden");
      jsErrorList.innerHTML = "";
      for (const e of status.errors) {
        const li = document.createElement("li");
        li.textContent = e;
        jsErrorList.appendChild(li);
      }
    }

    if (status.phase === "ready-js") {
      jsProgressBar.style.width = "100%";
      downloadJsZipBtn.classList.remove("hidden");
      downloadJsZipBtn.disabled = false;
      downloadJsZipBtn.textContent = "Download JS ZIP";
      downloadJsBtn.disabled = false;
      downloadJsBtn.textContent = `Re-download JS (${currentJsUrls.length})`;
    }

    if (status.phase === "error") {
      downloadJsBtn.disabled = false;
      downloadJsBtn.textContent = `Download JS Files (${currentJsUrls.length})`;
    }
  }
})();
