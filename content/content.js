/* content/content.js — DOM scanner for script and stylesheet resources */

(function () {
  "use strict";

  const inlineScripts = new Map();

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === "getResources") {
      sendResponse(collectResourceUrls());
    }
    if (message.action === "getInlineScript") {
      sendResponse(inlineScripts.get(message.key) || null);
    }
  });

  function collectResourceUrls() {
    const urls = new Set();

    // 1. <script src="..."> — includes lazy-injected chunks
    document.querySelectorAll("script[src]").forEach((el) => {
      urls.add(el.src);
    });

    // 2. <link rel="stylesheet" href="...">
    document.querySelectorAll('link[rel="stylesheet"][href]').forEach((el) => {
      urls.add(el.href);
    });

    // 3. Inline <script> with sourceMappingURL
    document.querySelectorAll("script:not([src])").forEach((el, idx) => {
      const text = el.textContent;
      if (text && text.includes("sourceMappingURL")) {
        const key = `inline-script://${location.hostname}/inline-${idx}`;
        urls.add(key);
        inlineScripts.set(key, text);
      }
    });

    // 4. Performance Resource Timing API
    //    Use URL extension to catch ALL .js/.mjs regardless of initiatorType
    //    (lazy chunks via import(), fetch-eval, preload links, etc.)
    if (window.performance && performance.getEntriesByType) {
      performance.getEntriesByType("resource").forEach((entry) => {
        try {
          const pathname = new URL(entry.name).pathname;
          if (/\.(js|mjs)(\?|$)/i.test(pathname) ||
              entry.initiatorType === "script") {
            urls.add(entry.name);
          }
        } catch (_e) {
          if (entry.initiatorType === "script") urls.add(entry.name);
        }
      });
    }

    return Array.from(urls);
  }
})();
