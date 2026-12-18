/* global $scramjetController */
import EpoxyTransport from "/epoxy/index.mjs";

const SEARCH_TEMPLATES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  startpage: "https://www.startpage.com/sp/search?query=%s",
  brave: "https://search.brave.com/search?q=%s",
};

const SEARCH_LABELS = {
  duckduckgo: "DuckDuckGo",
  google: "Google",
  startpage: "Startpage",
  brave: "Brave Search",
};

const homeScreen = document.getElementById("home-screen");
const homeSearchForm = document.getElementById("home-search-form");
const homeSearchInput = document.getElementById("home-search-input");
const viewport = document.getElementById("viewport");
const statusBanner = document.getElementById("status-banner");
const quickLinks = document.getElementById("quick-links");

let trustedAppOrigin = null;
let controller = null;
let frame = null;
let initialized = false;
let pendingNavigation = null;
let defaultSearchEngine = "duckduckgo";
let lastReportedUrl = "carbon://home";
let lastReportedTitle = "New Tab";

function updateSearchPlaceholder() {
  if (!homeSearchInput) return;
  const label = SEARCH_LABELS[defaultSearchEngine] || "DuckDuckGo";
  homeSearchInput.placeholder = `Search ${label} or enter a URL...`;
}

function setStatus(text, isError = false) {
  statusBanner.textContent = text;
  statusBanner.className = isError ? "error" : "";
}

function postToParent(payload) {
  if (!trustedAppOrigin || window.parent === window) return;
  window.parent.postMessage(payload, trustedAppOrigin);
}

function normalizeUserInput(input) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed || trimmed === "carbon://home") {
    return "carbon://home";
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Domain-like input (contains a dot, no whitespace)
  if (!/\s/.test(trimmed) && /^[a-z0-9.-]+\.[a-z]{2,}(?:[:/?#].*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }

  const template = SEARCH_TEMPLATES[defaultSearchEngine] || SEARCH_TEMPLATES.duckduckgo;
  return template.replace("%s", encodeURIComponent(trimmed));
}

function buildWispUrl(ticket) {
  const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${location.host}/wisp/?ticket=${encodeURIComponent(ticket)}`;
}

async function createEpoxyTransport(ticket) {
  const transport = new EpoxyTransport({
    wisp: buildWispUrl(ticket),
    wisp_v2: false,
    udp_extension_required: false,
  });
  await transport.init();
  return transport;
}

async function getActiveServiceWorker() {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  if (registration.active) return registration.active;

  const worker = registration.installing || registration.waiting;
  if (!worker) {
    throw new Error("Service Worker failed to activate.");
  }

  await new Promise((resolve, reject) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") resolve();
      else if (worker.state === "redundant") reject(new Error("Service Worker became redundant."));
    });
  });

  return registration.active;
}

async function initProxyEngine({ ticket, url, searchEngine }) {
  if (searchEngine && SEARCH_TEMPLATES[searchEngine]) {
    defaultSearchEngine = searchEngine;
  }
  updateSearchPlaceholder();

  if (!("serviceWorker" in navigator)) {
    const msg =
      "Service Workers are unavailable. Access Carbon Labs over HTTPS (or localhost) to enable the private browser.";
    setStatus(msg, true);
    postToParent({ type: "carbon:error", error: msg });
    return;
  }

  try {
    setStatus("Connecting encrypted Epoxy/Wisp transport...");
    const transport = await createEpoxyTransport(ticket);

    if (!initialized) {
      setStatus("Activating isolated Service Worker...");
      const sw = await getActiveServiceWorker();

      setStatus("Loading Scramjet WebAssembly engine...");
      const { Controller } = $scramjetController;
      controller = new Controller({
        serviceworker: sw,
        transport,
        config: {
          prefix: "/scram/",
          scramjetPath: "/scramjet/scramjet.js",
          wasmPath: "/scramjet/scramjet.wasm",
          injectPath: "/controller/controller.inject.js",
        },
      });
      await controller.wait();
      frame = controller.createFrame(viewport);
      initialized = true;
    } else if (controller) {
      controller.setTransport(transport);
    }

    setStatus("Encrypted proxy ready.");
    postToParent({ type: "carbon:ready" });

    const initialTarget = pendingNavigation || url;
    pendingNavigation = null;

    if (initialTarget && initialTarget !== "carbon://home") {
      navigateTo(initialTarget);
    } else {
      showHome();
    }
  } catch (err) {
    const msg = err?.message || "Failed to initialize Scramjet proxy sandbox.";
    setStatus(msg, true);
    postToParent({ type: "carbon:error", error: msg });
  }
}

function showHome() {
  viewport.style.display = "none";
  viewport.src = "about:blank";
  homeScreen.style.display = "flex";
  if (homeSearchInput) {
    homeSearchInput.value = "";
    homeSearchInput.focus();
  }
  lastReportedUrl = "carbon://home";
  lastReportedTitle = "New Tab";
  postToParent({ type: "carbon:state", url: lastReportedUrl, title: lastReportedTitle });
}

function navigateTo(rawInput) {
  const target = normalizeUserInput(rawInput);
  if (!initialized || !frame) {
    if (target !== "carbon://home") {
      pendingNavigation = target;
      setStatus("Connecting encrypted proxy transport...");
    }
    return;
  }
  if (target === "carbon://home") {
    showHome();
    return;
  }

  homeScreen.style.display = "none";
  viewport.style.display = "block";
  frame.go(target);
  lastReportedUrl = target;
  postToParent({ type: "carbon:state", url: target, title: target });
}

function decodeProxiedHref(href) {
  if (!href || !controller?.config?.prefix) return null;
  try {
    const parsed = new URL(href);
    const prefix = controller.config.prefix;
    if (!parsed.pathname.startsWith(prefix)) return null;
    const encoded = parsed.pathname.slice(prefix.length) + parsed.search + parsed.hash;
    if (typeof controller.config.codec?.decode === "function") {
      return controller.config.codec.decode(encoded);
    }
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function syncViewportState() {
  if (!initialized || viewport.style.display === "none") return;
  try {
    const href = viewport.contentWindow?.location?.href;
    if (!href || href === "about:blank") return;
    const decoded = decodeProxiedHref(href);
    const title = viewport.contentDocument?.title || decoded || "Browsing";
    if (decoded && (decoded !== lastReportedUrl || title !== lastReportedTitle)) {
      lastReportedUrl = decoded;
      lastReportedTitle = title;
      postToParent({ type: "carbon:state", url: decoded, title });
    }
  } catch {
    // Ignore transient navigation errors while iframe is switching documents
  }
}

async function clearSandboxData() {
  try {
    localStorage.clear();
    sessionStorage.clear();
    if (controller?.cookieJar && typeof controller.cookieJar.clear === "function") {
      controller.cookieJar.clear();
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if ("indexedDB" in window && typeof indexedDB.databases === "function") {
      const dbs = await indexedDB.databases();
      await Promise.all(
        dbs
          .filter((d) => d.name)
          .map(
            (d) =>
              new Promise((resolve) => {
                const req = indexedDB.deleteDatabase(d.name);
                req.onsuccess = resolve;
                req.onerror = resolve;
                req.onblocked = resolve;
              }),
          ),
      );
    }
    showHome();
    postToParent({ type: "carbon:data-cleared" });
  } catch (err) {
    postToParent({
      type: "carbon:error",
      error: err?.message || "Could not clear sandbox data.",
    });
  }
}

viewport.addEventListener("load", syncViewportState);
setInterval(syncViewportState, 1200);

homeSearchForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  const query = homeSearchInput?.value?.trim();
  if (!query) return;
  navigateTo(query);
});

quickLinks.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-url]");
  if (!btn) return;
  const targetUrl = btn.getAttribute("data-url");
  if (targetUrl) navigateTo(targetUrl);
});

window.addEventListener("message", (event) => {
  if (!trustedAppOrigin || event.origin !== trustedAppOrigin || event.source !== window.parent) {
    return;
  }
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "carbon:init":
      initProxyEngine(msg);
      break;
    case "carbon:refresh-ticket":
      if (msg.ticket && controller) {
        createEpoxyTransport(msg.ticket)
          .then((t) => controller.setTransport(t))
          .catch(() => {});
      }
      break;
    case "carbon:navigate":
      navigateTo(msg.url);
      break;
    case "carbon:home":
      showHome();
      break;
    case "carbon:back":
      frame?.back();
      break;
    case "carbon:forward":
      frame?.forward();
      break;
    case "carbon:reload":
      frame?.reload();
      break;
    case "carbon:clear-data":
      clearSandboxData();
      break;
    default:
      break;
  }
});

async function bootstrap() {
  try {
    const res = await fetch("/sandbox-config.json", { cache: "no-store" });
    const cfg = await res.json();
    if (!cfg?.appOrigin) {
      throw new Error("Missing appOrigin in sandbox-config.json");
    }
    trustedAppOrigin = String(cfg.appOrigin).replace(/\/+$/, "");
    postToParent({ type: "carbon:sandbox-loaded" });
  } catch (err) {
    setStatus(err?.message || "Failed to load sandbox configuration.", true);
  }
}

bootstrap();
