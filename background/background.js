/* background/background.js — Core orchestrator for source map extraction */
// @ts-nocheck — globals (JSZip, js_beautify) are injected via manifest background scripts

(function () {
  "use strict";

  // ── State ────────────────────────────────────────────────────────────
  const tabSourceMaps  = new Map(); // tabId -> Map<resourceUrl, sourceMapUrl>  (headers)
  const tabStatus      = new Map(); // tabId -> statusObject
  const tabScannedMaps = new Map(); // tabId -> Map<resourceUrl, mapInfo>  (validated map cache)
  const tabCheckedUrls = new Map(); // tabId -> Set<resourceUrl>            (already-scanned URLs)
  const tabScanTimers  = new Map(); // tabId -> timer handle
  const tabMapBlobs    = new Map(); // tabId -> { blobUrl, filename }  (source map ZIPs)
  const tabJsBlobs     = new Map(); // tabId -> { blobUrl, filename }  (JS file ZIPs)
  const inlineScriptCache = new Map();

  // ── Header interception ──────────────────────────────────────────────
  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (!["main_frame", "script", "stylesheet"].includes(details.type))
        return;
      for (const header of details.responseHeaders || []) {
        const name = header.name.toLowerCase();
        if (name === "sourcemap" || name === "x-sourcemap") {
          const mapUrl = resolveUrl(header.value.trim(), details.url);
          ensureTabMap(details.tabId);
          tabSourceMaps.get(details.tabId).set(details.url, mapUrl);
        }
      }
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );

  // ── Auto-scan on page load ───────────────────────────────────────────
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === "loading") {
      // New navigation — clear everything for this tab
      clearBadge(tabId);
      cancelScanTimer(tabId);
      tabScannedMaps.delete(tabId);
      tabCheckedUrls.delete(tabId);
      tabSourceMaps.delete(tabId);
      const pm = tabMapBlobs.get(tabId); if (pm) { URL.revokeObjectURL(pm.blobUrl); tabMapBlobs.delete(tabId); }
      const pj = tabJsBlobs.get(tabId);  if (pj) { URL.revokeObjectURL(pj.blobUrl); tabJsBlobs.delete(tabId); }
    }

    if (changeInfo.status === "complete") {
      // Page ready — wait a bit for dynamic scripts, then scan
      cancelScanTimer(tabId);
      const timer = setTimeout(async () => {
        tabScanTimers.delete(tabId);
        try {
          const result = await handleScan(tabId);
          if (!result.error && result.mapsFound > 0) {
            setBadge(tabId, result.mapsFound);
          }
        } catch (_e) {}
      }, 1500);
      tabScanTimers.set(tabId, timer);
    }
  });

  // ── Message handling ─────────────────────────────────────────────────
  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === "scanPage") {
      handleScan(message.tabId)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
      return true;
    }

    if (message.action === "extractSources") {
      handleExtraction(message.tabId, message.beautify !== false)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
      return true;
    }

    if (message.action === "downloadJsFiles") {
      handleJsDownload(message.tabId, message.jsUrls, message.beautify !== false)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
      return true;
    }

    if (message.action === "triggerDownload") {
      const blobStore = message.type === "js" ? tabJsBlobs : tabMapBlobs;
      const pending = blobStore.get(message.tabId);
      if (!pending) {
        sendResponse({ error: "No pending download found." });
        return false;
      }
      browser.downloads
        .download({ url: pending.blobUrl, filename: pending.filename, saveAs: true })
        .then(() => {
          setTimeout(() => URL.revokeObjectURL(pending.blobUrl), 60000);
          blobStore.delete(message.tabId);
          sendResponse({ ok: true });
        })
        .catch((err) => sendResponse({ error: err.message }));
      return true;
    }

    if (message.action === "hasPendingDownload") {
      sendResponse({
        maps: tabMapBlobs.has(message.tabId),
        js:   tabJsBlobs.has(message.tabId),
      });
      return false;
    }

    if (message.action === "getStatus") {
      sendResponse(tabStatus.get(message.tabId) || null);
      return false;
    }

    if (message.action === "inlineScriptContent") {
      inlineScriptCache.set(message.key, message.content);
      return false;
    }
  });

  // ── Cleanup ──────────────────────────────────────────────────────────
  browser.tabs.onRemoved.addListener((tabId) => {
    tabSourceMaps.delete(tabId);
    tabStatus.delete(tabId);
    tabScannedMaps.delete(tabId);
    tabCheckedUrls.delete(tabId);
    cancelScanTimer(tabId);
    const pm = tabMapBlobs.get(tabId); if (pm) { URL.revokeObjectURL(pm.blobUrl); tabMapBlobs.delete(tabId); }
    const pj = tabJsBlobs.get(tabId);  if (pj) { URL.revokeObjectURL(pj.blobUrl); tabJsBlobs.delete(tabId); }
  });

  // ── Scan phase (detect only, no download) ────────────────────────────
  async function handleScan(tabId) {
    // Always fetch fresh resource list from the page (catches lazy-loaded chunks)
    let resourceUrls;
    try {
      resourceUrls = await browser.tabs.sendMessage(tabId, { action: "getResources" });
    } catch (e) {
      return { error: "Could not communicate with page. Try reloading." };
    }

    if (!resourceUrls || resourceUrls.length === 0) {
      if (!tabScannedMaps.has(tabId)) tabScannedMaps.set(tabId, new Map());
      return { mapsFound: tabScannedMaps.get(tabId).size, jsUrls: [] };
    }

    // Ensure per-tab state maps exist
    if (!tabScannedMaps.has(tabId))  tabScannedMaps.set(tabId, new Map());
    if (!tabCheckedUrls.has(tabId))  tabCheckedUrls.set(tabId, new Set());

    const scannedMaps  = tabScannedMaps.get(tabId);
    const checkedUrls  = tabCheckedUrls.get(tabId);
    const headerMaps   = tabSourceMaps.get(tabId) || new Map();

    // Seed already-known header maps as checked + validated
    for (const [resUrl, mapUrl] of headerMaps) {
      if (!checkedUrls.has(resUrl)) {
        checkedUrls.add(resUrl);
        scannedMaps.set(resUrl, { type: "url", url: mapUrl });
      }
    }

    // Only scan resources we haven't checked yet
    const newUrls = resourceUrls.filter((u) => !checkedUrls.has(u));

    // Step 1 — find sourceMappingURL comments in new resources
    const candidateMaps = new Map(); // resUrl -> mapInfo (unvalidated)
    for (const batch of chunk(newUrls, 6)) {
      await Promise.all(
        batch.map(async (url) => {
          checkedUrls.add(url); // mark as checked regardless of outcome
          try {
            let content;
            if (url.startsWith("inline-script://")) {
              content =
                inlineScriptCache.get(url) ||
                (await browser.tabs.sendMessage(tabId, { action: "getInlineScript", key: url }));
              if (!content) return;
            } else {
              const resp = await fetch(url, { credentials: "omit" });
              if (!resp.ok) return;
              content = await resp.text();
            }
            const mapInfo = extractSourceMappingURL(content, url);
            if (mapInfo) candidateMaps.set(url, mapInfo);
          } catch (_e) {}
        })
      );
    }

    // Step 2 — validate URL-type candidates (filter out HTML / 404 / SPA catchalls)
    for (const batch of chunk(Array.from(candidateMaps.entries()), 6)) {
      await Promise.all(
        batch.map(async ([resUrl, mapInfo]) => {
          if (mapInfo.type === "inline") {
            scannedMaps.set(resUrl, mapInfo);
            return;
          }
          try {
            const resp = await fetch(mapInfo.url, { credentials: "omit" });
            if (!resp.ok) return;
            const text = await resp.text();
            const t = text.trimStart();
            if (t.startsWith("{") || t.startsWith("[")) {
              scannedMaps.set(resUrl, mapInfo);
            }
          } catch (_e) {}
        })
      );
    }

    // jsUrls: always built from the fresh full resource list
    const jsUrls = resourceUrls.filter((url) => {
      if (url.startsWith("inline-script://")) return false;
      try { return /\.(js|mjs)(\?|$)/i.test(new URL(url).pathname); } catch (_e) { return false; }
    });

    return { mapsFound: scannedMaps.size, jsUrls };
  }

  // ── Main extraction flow ─────────────────────────────────────────────
  async function handleExtraction(tabId, beautify = true) {
    const status = { phase: "extracting", found: 0, processed: 0, total: 0, errors: [] };
    tabStatus.set(tabId, status);
    notifyPopup(tabId, status);

    // Use cached scan if available, else scan now
    let allMapInfos = tabScannedMaps.get(tabId);
    if (!allMapInfos) {
      status.phase = "scanning";
      notifyPopup(tabId, status);
      const scanResult = await handleScan(tabId);
      if (scanResult.error) {
        status.phase = "error";
        status.errors.push(scanResult.error);
        notifyPopup(tabId, status);
        return status;
      }
      allMapInfos = tabScannedMaps.get(tabId) || new Map();
    }

    if (allMapInfos.size === 0) {
      status.phase = "error";
      status.errors.push("No source maps found on this page.");
      notifyPopup(tabId, status);
      return status;
    }

    status.phase = "extracting";
    status.total = allMapInfos.size;
    notifyPopup(tabId, status);

    const allFiles = [];
    for (const [resourceUrl, mapInfo] of allMapInfos) {
      try {
        const files = await processSourceMap(mapInfo, resourceUrl);
        for (const file of files) {
          if (file.content === null) {
            try {
              const sourceUrl = resolveUrl(file.sourceUrl, mapInfo.url || resourceUrl);
              const resp = await fetch(sourceUrl, { credentials: "omit" });
              if (resp.ok) file.content = await resp.text();
            } catch (_e) {}
            if (file.content === null) {
              file.content = `// Source content unavailable: ${file.sourceUrl}`;
            }
          }
        }
        allFiles.push(...files.filter((f) => f.content !== null));
        status.processed++;
      } catch (e) {
        status.errors.push(`${truncateUrl(resourceUrl)}: ${e.message}`);
        status.processed++;
      }
      notifyPopup(tabId, status);
    }

    if (allFiles.length === 0) {
      status.phase = "error";
      status.errors.push("Source maps were found but contained no extractable source files.");
      notifyPopup(tabId, status);
      return status;
    }

    const dedupedFiles = deduplicateByPath(allFiles);
    status.found = dedupedFiles.length;

    status.phase = "zipping";
    notifyPopup(tabId, status);

    const zip = new JSZip();
    for (const file of dedupedFiles) {
      const content = beautify ? beautifyJs(file.content, file.path) : file.content;
      zip.file(file.path, content);
    }

    const blob = await zip.generateAsync({
      type: "blob",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });

    const tab = await browser.tabs.get(tabId);
    let hostname = "unknown";
    try { hostname = new URL(tab.url).hostname; } catch (_e) {}

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `sourcemaps-${hostname}-${timestamp}.zip`;

    tabMapBlobs.set(tabId, { blobUrl: URL.createObjectURL(blob), filename });

    status.phase = "ready";
    notifyPopup(tabId, status);
    return status;
  }

  // ── JS file bulk download ────────────────────────────────────────────
  async function handleJsDownload(tabId, jsUrls, beautify = true) {
    const status = { phase: "downloading-js", found: 0, processed: 0, total: jsUrls.length, errors: [] };
    tabStatus.set(tabId, status);
    notifyPopup(tabId, status);

    const zip = new JSZip();
    for (const batch of chunk(jsUrls, 6)) {
      await Promise.all(
        batch.map(async (url) => {
          try {
            const resp = await fetch(url, { credentials: "omit" });
            if (!resp.ok) {
              status.errors.push(`${truncateUrl(url)}: HTTP ${resp.status}`);
              return;
            }
            const content = await resp.text();
            const fname = urlToFilename(url);
            zip.file(fname, beautify ? beautifyJs(content, fname) : content);
            status.found++;
          } catch (e) {
            status.errors.push(`${truncateUrl(url)}: ${e.message}`);
          } finally {
            status.processed++;
            notifyPopup(tabId, status);
          }
        })
      );
    }

    if (status.found === 0) {
      status.phase = "error";
      status.errors.push("Could not download any JS file (CORS or network error).");
      notifyPopup(tabId, status);
      return status;
    }

    const tab = await browser.tabs.get(tabId);
    let hostname = "unknown";
    try { hostname = new URL(tab.url).hostname; } catch (_e) {}

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `jsfiles-${hostname}-${timestamp}.zip`;

    const blob = await zip.generateAsync({
      type: "blob",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });

    tabJsBlobs.set(tabId, { blobUrl: URL.createObjectURL(blob), filename });

    status.phase = "ready-js";
    notifyPopup(tabId, status);
    return status;
  }

  // ── Source map URL extraction ────────────────────────────────────────
  function extractSourceMappingURL(content, resourceUrl) {
    const tail = content.slice(-1024);
    const jsMatch  = tail.match(/\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m);
    const cssMatch = tail.match(/\/\*[#@]\s*sourceMappingURL=(\S+?)\s*\*\//m);
    const rawUrl   = (jsMatch && jsMatch[1]) || (cssMatch && cssMatch[1]);
    if (!rawUrl) return null;
    if (rawUrl.startsWith("data:")) return { type: "inline", data: rawUrl };
    return { type: "url", url: resolveUrl(rawUrl, resourceUrl) };
  }

  // ── Source map processing ────────────────────────────────────────────
  async function processSourceMap(mapInfo, _resourceUrl) {
    let sourceMapJson;
    if (mapInfo.type === "inline") {
      sourceMapJson = decodeInlineSourceMap(mapInfo.data);
    } else {
      const response = await fetch(mapInfo.url, { credentials: "omit", cache: "force-cache" });
      if (!response.ok) throw new Error(`HTTP ${response.status} — map file not found`);
      const text = await response.text();
      const trimmed = text.trimStart();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        throw new Error(`Not a JSON file — server returned HTML or redirected (map likely inaccessible)`);
      }
      try {
        sourceMapJson = JSON.parse(text);
      } catch (e) {
        throw new Error(`Invalid JSON: ${e.message}`);
      }
    }
    if (!isValidSourceMap(sourceMapJson)) throw new Error("Invalid source map format");
    return extractSources(sourceMapJson);
  }

  function decodeInlineSourceMap(dataUri) {
    const commaIndex = dataUri.indexOf(",");
    const meta = dataUri.substring(5, commaIndex);
    const body = dataUri.substring(commaIndex + 1);
    if (meta.includes("base64")) return JSON.parse(atob(body));
    return JSON.parse(decodeURIComponent(body));
  }

  function isValidSourceMap(obj) {
    return (
      obj &&
      typeof obj === "object" &&
      (obj.version === 3 || obj.sections) &&
      (Array.isArray(obj.sources) || Array.isArray(obj.sections))
    );
  }

  // ── Source extraction ────────────────────────────────────────────────
  function extractSources(sourceMap) {
    if (sourceMap.sections && Array.isArray(sourceMap.sections)) {
      const allResults = [];
      for (const section of sourceMap.sections) {
        if (section.map) allResults.push(...extractSourcesFromMap(section.map));
      }
      return allResults;
    }
    return extractSourcesFromMap(sourceMap);
  }

  function extractSourcesFromMap(map) {
    const results = [];
    const { sources, sourcesContent, sourceRoot } = map;
    if (!sources || sources.length === 0) return results;
    for (let i = 0; i < sources.length; i++) {
      let sourcePath = sources[i];
      if (!sourcePath || sourcePath === "<no source>") continue;
      if (sourceRoot) sourcePath = sourceRoot.replace(/\/$/, "") + "/" + sourcePath;
      sourcePath = cleanSourcePath(sourcePath);
      if (!sourcePath) continue;
      const content = sourcesContent && i < sourcesContent.length ? sourcesContent[i] : null;
      results.push({ path: sourcePath, content, sourceUrl: sources[i] });
    }
    return results;
  }

  // ── Path cleaning ────────────────────────────────────────────────────
  function cleanSourcePath(p) {
    p = p.replace(/^webpack:\/\/\//, "");
    p = p.replace(/^webpack:\/\/[^/]*\//, "");
    p = p.replace(/^ng:\/\/\//, "");
    p = p.replace(/^ng:\/\//, "");
    p = p.replace(/^vite:\/\/\//, "");
    p = p.replace(/^vite:\/\//, "");
    p = p.replace(/^turbopack:\/\/\//, "");
    p = p.replace(/^\.\//, "");
    p = p.replace(/^\/+/, "");
    p = p.split("/").filter((seg) => seg !== "..").join("/");
    p = p.split("?")[0].split("#")[0];
    return p;
  }

  // ── Deduplication ────────────────────────────────────────────────────
  function deduplicateByPath(files) {
    const pathMap = new Map();
    const result = [];
    for (const file of files) {
      if (pathMap.has(file.path)) {
        if (pathMap.get(file.path).content !== file.content) {
          let counter = 2, newPath = file.path;
          while (pathMap.has(newPath)) {
            const dotIdx = file.path.lastIndexOf(".");
            newPath = dotIdx > -1
              ? file.path.slice(0, dotIdx) + `_${counter}` + file.path.slice(dotIdx)
              : file.path + `_${counter}`;
            counter++;
          }
          file.path = newPath;
          pathMap.set(newPath, file);
          result.push(file);
        }
      } else {
        pathMap.set(file.path, file);
        result.push(file);
      }
    }
    return result;
  }

  // ── Badge helpers ────────────────────────────────────────────────────
  function setBadge(tabId, count) {
    browser.browserAction.setBadgeText({ text: String(count), tabId });
    browser.browserAction.setBadgeBackgroundColor({ color: "#a6e3a1", tabId });
  }

  function clearBadge(tabId) {
    browser.browserAction.setBadgeText({ text: "", tabId });
  }

  function cancelScanTimer(tabId) {
    if (tabScanTimers.has(tabId)) {
      clearTimeout(tabScanTimers.get(tabId));
      tabScanTimers.delete(tabId);
    }
  }

  // ── JS Beautify ──────────────────────────────────────────────────────
  const BEAUTIFY_OPTS = {
    indent_size: 2,
    indent_char: " ",
    max_preserve_newlines: 2,
    preserve_newlines: true,
    end_with_newline: true,
    wrap_line_length: 0,
    jslint_happy: false,
    brace_style: "collapse",
  };

  const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"]);

  function beautifyJs(content, filename) {
    try {
      const ext = filename ? "." + filename.split(".").pop().toLowerCase() : ".js";
      if (!JS_EXTENSIONS.has(ext)) return content;
      return window.js_beautify(content, BEAUTIFY_OPTS);
    } catch (_e) {
      return content; // fall back to original if beautify fails
    }
  }

  // ── Generic helpers ──────────────────────────────────────────────────
  function urlToFilename(url) {
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      return parts.length > 0 ? parts.join("/") : "script.js";
    } catch (_e) { return "script.js"; }
  }

  function resolveUrl(relativeOrAbsolute, baseUrl) {
    try { return new URL(relativeOrAbsolute, baseUrl).href; }
    catch (_e) { return relativeOrAbsolute; }
  }

  function ensureTabMap(tabId) {
    if (!tabSourceMaps.has(tabId)) tabSourceMaps.set(tabId, new Map());
  }

  function chunk(array, size) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
    return chunks;
  }

  function truncateUrl(url) {
    if (url.length <= 80) return url;
    return url.slice(0, 40) + "..." + url.slice(-37);
  }

  function notifyPopup(tabId, status) {
    browser.runtime.sendMessage({ action: "statusUpdate", tabId, status }).catch(() => {});
  }
})();
