import React, { useCallback, useEffect, useRef, useState } from "react";

let tabCounter = 1;

function createTab(initialUrl = "carbon://home") {
  const id = `tab-${tabCounter++}`;
  return {
    id,
    title: "New Tab",
    url: initialUrl,
    sandboxLoaded: false,
    initSent: false,
    ready: false,
  };
}

export default function BrowserSession({ requestApi, onExit }) {
  const [proxyOrigin, setProxyOrigin] = useState("");
  const [defaultSearchEngine, setDefaultSearchEngine] = useState("duckduckgo");
  const [ticket, setTicket] = useState("");
  const [ticketTtlSeconds, setTicketTtlSeconds] = useState(300);
  const [initError, setInitError] = useState("");
  const [statusNotice, setStatusNotice] = useState("");

  const [tabs, setTabs] = useState(() => [createTab("carbon://home")]);
  const [activeTabId, setActiveTabId] = useState(() => tabs[0].id);
  const [addressInput, setAddressInput] = useState("");

  const iframeRefs = useRef(new Map());
  const ticketRef = useRef("");
  const proxyOriginRef = useRef("");
  const searchEngineRef = useRef("duckduckgo");

  ticketRef.current = ticket;
  proxyOriginRef.current = proxyOrigin;
  searchEngineRef.current = defaultSearchEngine;

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];

  const sendToTab = useCallback((tabId, payload) => {
    const iframe = iframeRefs.current.get(tabId);
    const origin = proxyOriginRef.current;
    if (!iframe?.contentWindow || !origin) return;
    iframe.contentWindow.postMessage(payload, origin);
  }, []);

  const broadcastToAllTabs = useCallback(
    (payload) => {
      for (const tabId of iframeRefs.current.keys()) {
        sendToTab(tabId, payload);
      }
    },
    [sendToTab],
  );

  // Mint initial Wisp ticket and auto-refresh before expiration
  useEffect(() => {
    let cancelled = false;
    let refreshTimer = null;

    async function fetchTicket(isRefresh = false) {
      try {
        const data = await requestApi("/api/proxy/ticket", { method: "POST" });
        if (cancelled) return;

        const cleanOrigin = String(data.proxyOrigin || "").replace(/\/+$/, "");
        setProxyOrigin(cleanOrigin);
        setDefaultSearchEngine(data.defaultSearchEngine || "duckduckgo");
        setTicket(data.ticket);
        setTicketTtlSeconds(data.ttlSeconds || 300);
        setInitError("");

        if (isRefresh) {
          broadcastToAllTabs({ type: "carbon:refresh-ticket", ticket: data.ticket });
        }

        const nextDelayMs = Math.max(30_000, Math.floor((data.ttlSeconds || 300) * 700));
        refreshTimer = setTimeout(() => fetchTicket(true), nextDelayMs);
      } catch (err) {
        if (!cancelled) {
          setInitError(err.message || "Unable to authenticate proxy session.");
        }
      }
    }

    fetchTicket(false);
    return () => {
      cancelled = true;
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [requestApi, broadcastToAllTabs]);

  // Listen for origin-verified messages from Origin B sandbox iframes
  useEffect(() => {
    if (!proxyOrigin) return;

    function handleMessage(event) {
      if (event.origin !== proxyOrigin) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      let sourceTabId = null;
      for (const [id, iframe] of iframeRefs.current.entries()) {
        if (iframe?.contentWindow === event.source) {
          sourceTabId = id;
          break;
        }
      }
      if (!sourceTabId) return;

      if (msg.type === "carbon:sandbox-loaded") {
        setTabs((prev) =>
          prev.map((t) => (t.id === sourceTabId ? { ...t, sandboxLoaded: true } : t)),
        );
      } else if (msg.type === "carbon:ready") {
        setTabs((prev) =>
          prev.map((t) => (t.id === sourceTabId ? { ...t, ready: true } : t)),
        );
      } else if (msg.type === "carbon:state") {
        const nextUrl = msg.url || "carbon://home";
        const nextTitle = msg.title || (nextUrl === "carbon://home" ? "New Tab" : nextUrl);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === sourceTabId ? { ...t, url: nextUrl, title: nextTitle } : t,
          ),
        );
      } else if (msg.type === "carbon:data-cleared") {
        setStatusNotice("Browsing data cleared.");
        setTimeout(() => setStatusNotice(""), 3000);
      } else if (msg.type === "carbon:error") {
        setInitError(msg.error || "Proxy sandbox encountered an error.");
      }
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [proxyOrigin, sendToTab, tabs]);

  // Initialize each sandbox iframe exactly once when both its shell and Wisp ticket are ready
  useEffect(() => {
    if (!ticket || !proxyOrigin) return;
    const toInit = tabs.filter((tab) => tab.sandboxLoaded && !tab.initSent);
    if (toInit.length === 0) return;

    const initIds = new Set(toInit.map((t) => t.id));
    setTabs((prev) =>
      prev.map((t) => (initIds.has(t.id) ? { ...t, initSent: true } : t)),
    );

    for (const tab of toInit) {
      sendToTab(tab.id, {
        type: "carbon:init",
        ticket,
        url: tab.url,
        searchEngine: defaultSearchEngine,
      });
    }
  }, [ticket, proxyOrigin, tabs, defaultSearchEngine, sendToTab]);

  // Sync address bar whenever active tab or its URL changes
  useEffect(() => {
    if (!activeTab) return;
    setAddressInput(activeTab.url === "carbon://home" ? "" : activeTab.url);
  }, [activeTab?.id, activeTab?.url]);

  function handleNavigateSubmit(event) {
    event.preventDefault();
    if (!activeTab) return;
    const raw = addressInput.trim();
    sendToTab(activeTab.id, {
      type: raw ? "carbon:navigate" : "carbon:home",
      url: raw || "carbon://home",
    });
  }

  function handleAddTab() {
    const next = createTab("carbon://home");
    setTabs((prev) => [...prev, next]);
    setActiveTabId(next.id);
  }

  function handleCloseTab(event, tabId) {
    event.stopPropagation();
    setTabs((prev) => {
      if (prev.length === 1) {
        sendToTab(tabId, { type: "carbon:home" });
        return prev;
      }
      const idx = prev.findIndex((t) => t.id === tabId);
      const remaining = prev.filter((t) => t.id !== tabId);
      iframeRefs.current.delete(tabId);
      if (activeTabId === tabId) {
        const nextFocus = remaining[Math.max(0, idx - 1)] || remaining[0];
        setActiveTabId(nextFocus.id);
      }
      return remaining;
    });
  }

  function handleClearBrowsingData() {
    if (
      !window.confirm(
        "Clear all sandboxed cookies, site storage, and cache in your private browser?",
      )
    ) {
      return;
    }
    if (activeTab) {
      sendToTab(activeTab.id, { type: "carbon:clear-data" });
    }
  }

  const searchLabel =
    defaultSearchEngine.charAt(0).toUpperCase() + defaultSearchEngine.slice(1);

  return (
    <section className="browser-session" aria-label="Carbon Labs private browser">
      {/* Multi-tab strip */}
      <div className="browser-tabbar">
        <div className="browser-tabs-list" role="tablist" aria-label="Browser tabs">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                className={`browser-tab ${isActive ? "is-active" : ""}`}
                onClick={() => setActiveTabId(tab.id)}
                title={tab.title}
              >
                <span className="browser-tab-title">{tab.title}</span>
                <button
                  type="button"
                  className="browser-tab-close"
                  aria-label={`Close ${tab.title}`}
                  onClick={(e) => handleCloseTab(e, tab.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="browser-tab-add"
            onClick={handleAddTab}
            title="New tab"
            aria-label="Open new tab"
          >
            +
          </button>
        </div>

        <div className="session-actions">
          <div className="session-connection" title={`Auto-refreshing encrypted ticket (${ticketTtlSeconds}s TTL)`}>
            <span className="connection-indicator" />
            <span>{statusNotice || "Encrypted Proxy — Ports 80/443"}</span>
          </div>
          <button
            className="session-toolbar-button"
            type="button"
            onClick={handleClearBrowsingData}
            title="Clear sandboxed cookies and site storage"
          >
            Clear Data
          </button>
          <button
            className="session-toolbar-button"
            type="button"
            onClick={onExit}
            title="Return to Carbon Labs dashboard"
          >
            Exit View
          </button>
        </div>
      </div>

      {/* Browser navigation & omnibox toolbar */}
      <div className="session-toolbar browser-nav-toolbar">
        <div className="browser-nav-controls">
          <button
            className="browser-icon-btn"
            type="button"
            title="Back"
            aria-label="Back"
            onClick={() => activeTab && sendToTab(activeTab.id, { type: "carbon:back" })}
          >
            ←
          </button>
          <button
            className="browser-icon-btn"
            type="button"
            title="Forward"
            aria-label="Forward"
            onClick={() => activeTab && sendToTab(activeTab.id, { type: "carbon:forward" })}
          >
            →
          </button>
          <button
            className="browser-icon-btn"
            type="button"
            title="Reload"
            aria-label="Reload"
            onClick={() => activeTab && sendToTab(activeTab.id, { type: "carbon:reload" })}
          >
            ↻
          </button>
          <button
            className="browser-icon-btn"
            type="button"
            title="Home"
            aria-label="Home"
            onClick={() => activeTab && sendToTab(activeTab.id, { type: "carbon:home" })}
          >
            ⌂
          </button>
        </div>

        <form className="browser-omnibox-form" onSubmit={handleNavigateSubmit}>
          <input
            type="text"
            className="browser-omnibox-input"
            value={addressInput}
            onChange={(e) => setAddressInput(e.target.value)}
            placeholder={`Search with ${searchLabel} or enter a URL (e.g. wikipedia.org)`}
            aria-label="Address bar"
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="browser-go-btn">
            Go
          </button>
        </form>
      </div>

      {initError && (
        <div className="browser-error-strip" role="alert">
          {initError}
        </div>
      )}

      {/* Isolated cross-origin sandbox iframes (one per tab, shared SW & BareMux transport) */}
      <div className="browser-frames-container">
        {proxyOrigin ? (
          tabs.map((tab) => (
            <iframe
              key={tab.id}
              ref={(el) => {
                if (el) iframeRefs.current.set(tab.id, el);
                else iframeRefs.current.delete(tab.id);
              }}
              className="browser-frame"
              style={{ display: tab.id === activeTab?.id ? "block" : "none" }}
              src={`${proxyOrigin}/`}
              title={`Carbon Labs Private Tab — ${tab.title}`}
              referrerPolicy="no-referrer"
              allow="clipboard-read; clipboard-write; fullscreen; autoplay"
              allowFullScreen
            />
          ))
        ) : (
          <div className="auth-loading" role="status">
            Negotiating encrypted Wisp session...
          </div>
        )}
      </div>
    </section>
  );
}
