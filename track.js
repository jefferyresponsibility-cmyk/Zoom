(() => {
  "use strict";

  // Tracking is served by server.js. Opening the HTML files directly (file://)
  // has no endpoint, so stay silent instead of throwing errors.
  if (location.protocol === "file:") {
    console.warn("[analytics] Reports need server.js. Open http://localhost:3000 instead of the file.");
    return;
  }

  const VISITOR_KEY = "ma_vid";
  const SESSION_KEY = "ma_sid";
  const pageStartedAt = performance.now();

  function isLocalHost(host) {
    if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return true;
    if (/^10\./.test(host)) return true;
    if (/^192\.168\./.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    return false;
  }

  // Normally posts to the same origin. If the pages are opened through another
  // local server (VS Code Live Server, XAMPP, file preview), fall back to the
  // report server on port 3000 so visits still reach Telegram.
  const ENDPOINTS = (() => {
    const list = [];
    const override = typeof window.MA_TRACK_ENDPOINT === "string" ? window.MA_TRACK_ENDPOINT.trim() : "";
    if (override) list.push(override);
    list.push("/api/track");

    if (isLocalHost(location.hostname) && location.port !== "3000") {
      const host = location.hostname.includes(":") && !location.hostname.startsWith("[")
        ? `[${location.hostname}]`
        : location.hostname;
      list.push(`http://${host}:3000/api/track`);
    }

    return [...new Set(list)];
  })();

  let warnedOnce = false;
  const FILE_PATTERN = /\.(exe|msi|dmg|pkg|zip|apk|7z|rar|pdf|png|jpe?g|webp|svg|csv|xlsx?|docx?)$/i;

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID().replace(/-/g, "");
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }

  function readStore(store, key) {
    try {
      return store.getItem(key) || "";
    } catch {
      return "";
    }
  }

  function writeStore(store, key, value) {
    try {
      store.setItem(key, value);
    } catch {
      /* storage blocked — analytics degrades to per-pageview only */
    }
  }

  const visitorId = readStore(localStorage, VISITOR_KEY) || (() => {
    const id = randomId();
    writeStore(localStorage, VISITOR_KEY, id);
    return id;
  })();

  let sessionId = readStore(sessionStorage, SESSION_KEY);
  if (!sessionId) {
    sessionId = randomId();
    writeStore(sessionStorage, SESSION_KEY, sessionId);
  }

  function pageName() {
    const file = location.pathname.split("/").pop();
    return `/${file || "index.html"}`;
  }

  function payload(extra) {
    return JSON.stringify({
      vid: visitorId,
      sid: sessionId,
      page: pageName(),
      ref: document.referrer || "",
      lang: (navigator.language || "").slice(0, 12),
      screen: `${window.screen?.width || 0}x${window.screen?.height || 0}`,
      secondsOnPage: Math.round((performance.now() - pageStartedAt) / 100) / 10,
      ...extra,
    });
  }

  function send(body, index = 0) {
    const url = ENDPOINTS[index];
    if (!url) {
      if (!warnedOnce) {
        warnedOnce = true;
        console.warn(
          "[analytics] Could not reach the report server. Run `node server.js` and open http://localhost:3000."
        );
      }
      return;
    }

    const absolute = /^https?:/i.test(url);

    try {
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: true,
        mode: absolute ? "cors" : "same-origin",
      })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
        })
        .catch(() => send(body, index + 1));
    } catch {
      send(body, index + 1);
    }
  }

  function trackVisit() {
    send(payload({ type: "visit" }));
  }

  function labelFor(link) {
    const explicit = link.getAttribute("data-track-label");
    if (explicit) return explicit.trim().slice(0, 60);

    const text = (link.textContent || "").replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 60);

    const download = link.getAttribute("download");
    if (download) return download.slice(0, 60);

    return (link.getAttribute("href") || "").split("/").pop().slice(0, 60) || "Download";
  }

  function trackDownload(link, event) {
    const href = link.getAttribute("href") || "";
    if (!href || href.startsWith("#") || /^(mailto|tel|javascript):/i.test(href)) return;

    let target;
    try {
      target = new URL(href, location.href);
    } catch {
      return;
    }

    const hasDownloadAttr = link.hasAttribute("download");
    const looksLikeFile = FILE_PATTERN.test(target.pathname);
    if (!hasDownloadAttr && !looksLikeFile) return;

    const body = payload({
      type: "download",
      label: labelFor(link),
      href: target.pathname,
      source: "button",
      middle: event?.button === 1 ? "middle" : "left",
    });

    // Beacon first: the click may navigate away immediately.
    send(body);
  }

  function init() {
    trackVisit();

    document.addEventListener(
      "click",
      (event) => {
        if (!event.target || typeof event.target.closest !== "function") return;
        const link = event.target.closest("a[href]");
        if (!link) return;
        trackDownload(link, event);
      },
      true
    );

    document.addEventListener("auxclick", (event) => {
      if (event.button !== 1 || !event.target || typeof event.target.closest !== "function") return;
      const link = event.target.closest("a[href]");
      if (!link) return;
      trackDownload(link, event);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
