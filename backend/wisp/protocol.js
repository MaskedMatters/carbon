// Wisp v1 binary protocol parser and encoder
// Packet layout (all multi-byte integers are little-endian):
//   [0]    uint8   type
//   [1..4] uint32  streamId
//   [5..]  bytes   payload

export const PACKET_TYPE = Object.freeze({
  CONNECT: 0x01,
  DATA: 0x02,
  CONTINUE: 0x03,
  CLOSE: 0x04,
  INFO: 0x05,
});

export const STREAM_TYPE = Object.freeze({
  TCP: 0x01,
  UDP: 0x02,
});

export const CLOSE_REASON = Object.freeze({
  UNKNOWN: 0x01,
  VOLUNTARY: 0x02,
  UNEXPECTED_NETWORK_ERROR: 0x03,
  INVALID_INFO: 0x04,
  REFUSED_BY_POLICY: 0x41,
  DESTINATION_UNREACHABLE: 0x42,
  CONNECTION_TIMED_OUT: 0x43,
  THROTTLED: 0x44,
  PROTOCOL_ERROR: 0x47,
});

export function parsePacket(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 5) {
    return { ok: false, error: "Packet shorter than 5-byte Wisp header." };
  }

  const type = buf.readUInt8(0);
  const streamId = buf.readUInt32LE(1);
  const payload = buf.subarray(5);

  if (type === PACKET_TYPE.CONNECT) {
    if (payload.length < 4) {
      return { ok: false, error: "CONNECT packet payload too short." };
    }
    const streamType = payload.readUInt8(0);
    const port = payload.readUInt16LE(1);
    const hostname = payload.subarray(3).toString("utf8");
    return {
      ok: true,
      packet: { type, streamId, streamType, port, hostname },
    };
  }

  if (type === PACKET_TYPE.DATA) {
    return {
      ok: true,
      packet: { type, streamId, data: payload },
    };
  }

  if (type === PACKET_TYPE.CONTINUE) {
    if (payload.length < 4) {
      return { ok: false, error: "CONTINUE packet payload too short." };
    }
    const bufferRemaining = payload.readUInt32LE(0);
    return {
      ok: true,
      packet: { type, streamId, bufferRemaining },
    };
  }

  if (type === PACKET_TYPE.CLOSE) {
    const reason = payload.length >= 1 ? payload.readUInt8(0) : CLOSE_REASON.UNKNOWN;
    return {
      ok: true,
      packet: { type, streamId, reason },
    };
  }

  if (type === PACKET_TYPE.INFO) {
    return {
      ok: true,
      packet: { type, streamId, payload },
    };
  }

  return { ok: false, error: `Unknown Wisp packet type: 0x${type.toString(16)}` };
}

export function encodeContinue(streamId, bufferRemaining) {
  const buf = Buffer.allocUnsafe(9);
  buf.writeUInt8(PACKET_TYPE.CONTINUE, 0);
  buf.writeUInt32LE(streamId >>> 0, 1);
  buf.writeUInt32LE(bufferRemaining >>> 0, 5);
  return buf;
}

export function encodeData(streamId, chunk) {
  const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const buf = Buffer.allocUnsafe(5 + data.length);
  buf.writeUInt8(PACKET_TYPE.DATA, 0);
  buf.writeUInt32LE(streamId >>> 0, 1);
  data.copy(buf, 5);
  return buf;
}

export function encodeClose(streamId, reason = CLOSE_REASON.VOLUNTARY) {
  const buf = Buffer.allocUnsafe(6);
  buf.writeUInt8(PACKET_TYPE.CLOSE, 0);
  buf.writeUInt32LE(streamId >>> 0, 1);
  buf.writeUInt8(reason & 0xff, 5);
  return buf;
}
