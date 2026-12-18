import React from "react";

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUptime(seconds) {
  const s = Number(seconds) || 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export default function NetworkStatsTab({
  networkStats,
  onRefresh,
  onDisconnectUser,
  isRefreshing,
}) {
  return (
    <div className="panel-card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        <div>
          <h2>Network &amp; Proxy Statistics</h2>
          <p style={{ marginBottom: 0 }}>
            Real-time telemetry from the hardened Wisp gateway and Squid egress firewall.
          </p>
        </div>
        <button
          type="button"
          className="btn-small"
          onClick={onRefresh}
          disabled={isRefreshing}
        >
          {isRefreshing ? "Refreshing..." : "Refresh Telemetry"}
        </button>
      </div>

      {!networkStats ? (
        <p style={{ marginTop: "20px", fontStyle: "italic", color: "#9a9e97" }}>
          Loading proxy gateway telemetry...
        </p>
      ) : (
        <>
          <div className="stats-card-row" style={{ marginTop: "20px" }}>
            <div className="stats-stat-box">
              <div className="stats-stat-label">Active Proxy Users</div>
              <div className="stats-stat-value" style={{ color: "var(--green)" }}>
                {networkStats.summary.activeUsers}
              </div>
            </div>
            <div className="stats-stat-box">
              <div className="stats-stat-label">Active TCP Streams</div>
              <div className="stats-stat-value">{networkStats.summary.activeStreams}</div>
            </div>
            <div className="stats-stat-box">
              <div className="stats-stat-label">Traffic (Down / Up)</div>
              <div className="stats-stat-value" style={{ fontSize: "18px", lineHeight: 1.5 }}>
                {formatBytes(networkStats.summary.totalBytesDown)} /{" "}
                {formatBytes(networkStats.summary.totalBytesUp)}
              </div>
            </div>
            <div className="stats-stat-box">
              <div className="stats-stat-label">Blocked Attempts</div>
              <div className="stats-stat-value" style={{ color: "#b35639" }}>
                {networkStats.summary.totalBlocked}
              </div>
            </div>
          </div>

          {/* Egress Firewall & Policy Card */}
          <div
            style={{
              padding: "16px 20px",
              borderRadius: "6px",
              background: "#fbfaf7",
              border: "1px solid #e7e6de",
              marginBottom: "24px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "12px",
            }}
          >
            <div>
              <div className="stats-stat-label">Egress Firewall &amp; Home LAN Isolation</div>
              <div style={{ marginTop: "8px", display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <span
                  className={`role-badge ${networkStats.egressFirewall?.healthy ? "admin" : "pending"}`}
                >
                  {networkStats.egressFirewall?.healthy
                    ? `Squid Healthy (${networkStats.egressFirewall.latencyMs} ms)`
                    : "Squid Unreachable"}
                </span>
                <span className="role-badge user">
                  Ports: {networkStats.policy.allowedPorts.join(", ")} Only
                </span>
                <span className="role-badge user">UDP: Blocked</span>
                <span className="role-badge user">Raw IPs / LAN: Blocked</span>
                <span className="role-badge user">
                  DNS: {networkStats.policy.dnsResolvers.join(" / ")}
                </span>
                <span className="role-badge user">
                  Cap: {networkStats.policy.userBandwidthMbps} Mbps / user
                </span>
              </div>
            </div>
            <div className="info-badge">
              Gateway uptime: <strong>{formatUptime(networkStats.uptimeSeconds)}</strong>
            </div>
          </div>

          {/* Active Wisp Sessions */}
          <div className="card-kicker" style={{ marginBottom: "8px" }}>
            <span className="kicker-dot" />
            ACTIVE WISP PROXY SESSIONS
          </div>
          {networkStats.sessions.length === 0 ? (
            <p style={{ fontStyle: "italic", color: "#9a9e97" }}>
              No users are currently connected to the Wisp proxy gateway.
            </p>
          ) : (
            <div className="data-table-wrapper" style={{ marginBottom: "28px" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Role</th>
                    <th>Sockets</th>
                    <th>Active Streams</th>
                    <th>Transferred</th>
                    <th>Last Activity</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {networkStats.sessions.map((s) => (
                    <tr key={s.userId}>
                      <td>
                        <strong>{s.username}</strong>
                      </td>
                      <td>
                        <span className={`role-badge ${s.role}`}>{s.role}</span>
                      </td>
                      <td>{s.sockets}</td>
                      <td>{s.activeStreams}</td>
                      <td>
                        ↓ {formatBytes(s.bytesDown)} / ↑ {formatBytes(s.bytesUp)}
                      </td>
                      <td>{new Date(s.lastActivityAt).toLocaleTimeString()}</td>
                      <td>
                        <button
                          type="button"
                          className="btn-small danger"
                          onClick={() => onDisconnectUser(s.userId, s.username)}
                        >
                          Disconnect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Recent Policy Blocks */}
          <div className="card-kicker" style={{ marginBottom: "8px" }}>
            <span className="kicker-dot" />
            RECENT BLOCKED ATTEMPTS (LAN / PORT / UDP / DOMAIN POLICY)
          </div>
          {networkStats.recentBlocked.length === 0 ? (
            <p style={{ fontStyle: "italic", color: "#9a9e97" }}>
              No blocked connection attempts recorded since gateway startup.
            </p>
          ) : (
            <div className="data-table-wrapper">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>User</th>
                    <th>Category</th>
                    <th>Target</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {networkStats.recentBlocked.map((evt, idx) => (
                    <tr key={`${evt.timestamp}-${idx}`}>
                      <td>{new Date(evt.timestamp).toLocaleTimeString()}</td>
                      <td>{evt.username}</td>
                      <td>
                        <span className="role-badge pending">{evt.category}</span>
                      </td>
                      <td>
                        <code>{evt.target || "—"}</code>
                      </td>
                      <td>{evt.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
