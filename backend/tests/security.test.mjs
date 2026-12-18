import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

// Set required test secrets before importing config-dependent modules
process.env.WISP_TOKEN_SECRET = "test-wisp-secret-0123456789abcdef0123456789";
process.env.INTERNAL_API_SECRET = "test-internal-secret-0123456789abcdef012345";
process.env.PROXY_PUBLIC_ORIGIN = "http://localhost:8001";

import path from "node:path";
import { pathToFileURL } from "node:url";

const wispDir = process.env.WISP_DIR
  ? path.resolve(process.env.WISP_DIR)
  : path.resolve(import.meta.dirname, "../wisp");

const {
  validateConnectTarget,
  verifyWispTicket,
  revokeUser,
  isOriginAllowed,
  SlidingWindowLimiter,
} = await import(pathToFileURL(path.join(wispDir, "policy.js")).href);

const {
  PACKET_TYPE,
  STREAM_TYPE,
  CLOSE_REASON,
  parsePacket,
  encodeContinue,
  encodeData,
  encodeClose,
} = await import(pathToFileURL(path.join(wispDir, "protocol.js")).href);

function makeTicket(payload, secret = process.env.WISP_TOKEN_SECRET) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

test("Wisp policy allows only TCP 80 & 443 to public FQDNs", () => {
  assert.equal(
    validateConnectTarget({ streamType: STREAM_TYPE.TCP, port: 443, hostname: "example.com" }).ok,
    true,
  );
  assert.equal(
    validateConnectTarget({ streamType: STREAM_TYPE.TCP, port: 80, hostname: "Sub.Example.ORG" }).ok,
    true,
  );
});

test("Wisp policy blocks UDP and all non-80/443 ports", () => {
  assert.equal(
    validateConnectTarget({ streamType: STREAM_TYPE.UDP, port: 443, hostname: "example.com" })
      .category,
    "udp_blocked",
  );
  for (const port of [22, 25, 53, 465, 587, 3128, 3389, 6881, 8000, 8080]) {
    const res = validateConnectTarget({
      streamType: STREAM_TYPE.TCP,
      port,
      hostname: "example.com",
    });
    assert.equal(res.ok, false);
    assert.equal(res.category, "port_blocked");
  }
});

test("Wisp policy blocks raw IPs, obfuscated IPs, single-label hosts, LAN TLDs, DoH, tunnels, and trackers", () => {
  const blockedHosts = [
    "127.0.0.1",
    "192.168.1.1",
    "10.0.0.1",
    "169.254.169.254",
    "[::1]",
    "::1",
    "2130706433",
    "0177.0.0.1",
    "localhost",
    "router",
    "carbon-api",
    "nas.local",
    "printer.lan",
    "gateway.home",
    "service.internal",
    "hidden.onion",
    "dns.google",
    "cloudflare-dns.com",
    "one.one.one.one",
    "demo.ngrok-free.app",
    "evil.trycloudflare.com",
    "tracker.opentrackr.org",
    "example.com\r\nX-Injected: 1",
  ];

  for (const hostname of blockedHosts) {
    const res = validateConnectTarget({ streamType: STREAM_TYPE.TCP, port: 443, hostname });
    assert.equal(res.ok, false, `Expected ${hostname} to be blocked`);
  }
});

test("Wisp ticket verification rejects tampered, expired, and admin-revoked tickets", () => {
  const now = Math.floor(Date.now() / 1000);
  const validTicket = makeTicket({
    uid: "user-123",
    usr: "alice",
    role: "user",
    iat: now - 5,
    exp: now + 300,
  });

  const ok = verifyWispTicket(validTicket);
  assert.equal(ok.ok, true);
  assert.equal(ok.user.username, "alice");

  // Tampered secret
  const badSig = makeTicket(
    { uid: "user-123", usr: "alice", iat: now, exp: now + 300 },
    "wrong-secret-0123456789abcdef0123456789abcdef",
  );
  assert.equal(verifyWispTicket(badSig).ok, false);

  // Expired ticket
  const expired = makeTicket({ uid: "user-123", usr: "alice", iat: now - 400, exp: now - 10 });
  assert.equal(verifyWispTicket(expired).reason, "ticket_expired");

  // Admin kill-switch revocation
  revokeUser("user-123");
  assert.equal(verifyWispTicket(validTicket).reason, "user_revoked");
});

test("Origin check prevents cross-site WebSocket hijacking (CSWSH)", () => {
  assert.equal(isOriginAllowed({ headers: { origin: "http://localhost:8001" } }), true);
  assert.equal(isOriginAllowed({ headers: { origin: "https://evil.example.com" } }), false);
  assert.equal(isOriginAllowed({ headers: {} }), false);
});

test("Wisp v1 binary protocol round-trip encode/decode", () => {
  const cont = parsePacket(encodeContinue(0, 128));
  assert.equal(cont.ok, true);
  assert.equal(cont.packet.type, PACKET_TYPE.CONTINUE);
  assert.equal(cont.packet.streamId, 0);
  assert.equal(cont.packet.bufferRemaining, 128);

  const data = parsePacket(encodeData(7, Buffer.from("hello")));
  assert.equal(data.ok, true);
  assert.equal(data.packet.streamId, 7);
  assert.equal(data.packet.data.toString("utf8"), "hello");

  const close = parsePacket(encodeClose(7, CLOSE_REASON.REFUSED_BY_POLICY));
  assert.equal(close.ok, true);
  assert.equal(close.packet.reason, CLOSE_REASON.REFUSED_BY_POLICY);
});

test("SlidingWindowLimiter enforces per-minute stream-open caps", () => {
  const limiter = new SlidingWindowLimiter(60_000, 3);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
});
