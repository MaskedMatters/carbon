import net from "node:net";
import { config } from "./config.js";

const MAX_RESPONSE_HEADER_BYTES = 8192;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n");

/**
 * Opens an outbound TCP tunnel to `hostname:port` strictly through the hardened
 * Squid egress firewall (`carbon-egress-proxy:3128`) using HTTP CONNECT.
 */
export function dialViaSquid(hostname, port, timeoutMs = config.dialTimeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({
      host: config.egressProxyHost,
      port: config.egressProxyPort,
    });

    socket.setNoDelay(true);

    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      fail(new Error("Squid CONNECT handshake timed out"), "timeout");
    }, timeoutMs);

    function cleanupListeners() {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    }

    function fail(err, code = "egress_error") {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.destroy();
      err.dialCode = code;
      reject(err);
    }

    function onConnect() {
      const target = `${hostname}:${port}`;
      const request =
        `CONNECT ${target} HTTP/1.1\r\n` +
        `Host: ${target}\r\n` +
        `Proxy-Connection: keep-alive\r\n` +
        `\r\n`;
      socket.write(request);
    }

    function onData(chunk) {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf(HEADER_TERMINATOR);

      if (idx === -1) {
        if (headerBuf.length > MAX_RESPONSE_HEADER_BYTES) {
          fail(new Error("Squid response header exceeded maximum size"), "egress_error");
        }
        return;
      }

      const headerText = headerBuf.subarray(0, idx).toString("latin1");
      const firstLine = headerText.split("\r\n")[0] || "";
      const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(firstLine);
      const statusCode = match ? Number.parseInt(match[1], 10) : 0;

      if (statusCode !== 200) {
        const code = statusCode === 403 ? "squid_denied" : "unreachable";
        fail(
          new Error(`Squid rejected CONNECT to ${hostname}:${port} (${firstLine || "invalid response"})`),
          code,
        );
        return;
      }

      const leftover = headerBuf.subarray(idx + HEADER_TERMINATOR.length);
      settled = true;
      cleanupListeners();
      resolve({ socket, leftover: leftover.length > 0 ? leftover : null });
    }

    function onError(err) {
      fail(err, "unreachable");
    }

    function onClose() {
      fail(new Error("Squid closed connection during CONNECT handshake"), "unreachable");
    }

    socket.on("connect", onConnect);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

export function checkSquidHealth(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.createConnection({
      host: config.egressProxyHost,
      port: config.egressProxyPort,
    });
    let done = false;

    const finish = (healthy, error = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({
        healthy,
        latencyMs: healthy ? Date.now() - start : null,
        endpoint: `${config.egressProxyHost}:${config.egressProxyPort}`,
        error,
      });
    };

    const timer = setTimeout(() => finish(false, "Connection timed out"), timeoutMs);
    socket.on("connect", () => finish(true));
    socket.on("error", (err) => finish(false, err.message));
  });
}
