// Log file inspection at the header/statistics level: tlog packet
// splitting, ULog header + message-format definitions, DataFlash FMT
// definitions and message counts. Payload decoding is deliberately out of
// scope (that belongs to the mavlink module / a full log parser); these
// functions answer "what is in this file" without decoding fields.

// --------------------------------------------------------------------- tlog

export interface TlogMessage {
  /** Microseconds since epoch (tlog record timestamp). */
  timestampUs: number;
  msgid: number;
  sysid: number;
  compid: number;
  /** MAVLink protocol version of the packet: 1 or 2. */
  version: 1 | 2;
  /** Total packet length in bytes, header + payload + checksum. */
  packetLength: number;
  /**
   * Byte offset of the MAVLink packet itself in the file (i.e. just after
   * the 8-byte timestamp). Replay one frame with
   * bytes.subarray(offset, offset + packetLength) — see tlogPacket().
   */
  offset: number;
  /** Byte offset of the record's 8-byte timestamp (= offset - 8). */
  recordOffset: number;
}

export interface TlogResult {
  messages: TlogMessage[];
  stats: {
    count: number;
    firstTimestampUs: number | null;
    lastTimestampUs: number | null;
    durationUs: number;
    byMsgid: Record<number, number>;
    bySysid: Record<number, number>;
    /** Bytes skipped while resynchronising on garbage / bad records. */
    skippedBytes: number;
    /** True when the file ends mid-record. */
    truncated: boolean;
  };
}

/**
 * Optional injected header parser: given the raw packet bytes (starting at
 * the MAVLink magic), return msgid/sysid/compid/version/packetLength, or
 * null if the bytes are not a valid packet. Lets the integrator reuse the
 * mavlink module instead of the built-in header reader.
 */
export type PacketHeaderParser = (
  packet: Uint8Array,
) => { msgid: number; sysid: number; compid: number; version: 1 | 2; packetLength: number } | null;

function readPacketHeader(packet: Uint8Array) {
  if (packet.length < 2) return null;
  const magic = packet[0];
  const payloadLen = packet[1];
  if (magic === 0xfe) {
    // MAVLink v1: magic len seq sysid compid msgid payload cksum(2)
    const packetLength = 6 + payloadLen + 2;
    if (packet.length < packetLength) return null;
    return {
      msgid: packet[5],
      sysid: packet[3],
      compid: packet[4],
      version: 1 as const,
      packetLength,
    };
  }
  if (magic === 0xfd) {
    // MAVLink v2: magic len incompat compat seq sysid compid msgid(3 LE)
    // payload cksum(2) [signature(13) if incompat & 0x01]
    if (packet.length < 10) return null;
    const signed = (packet[2] & 0x01) !== 0;
    const packetLength = 10 + payloadLen + 2 + (signed ? 13 : 0);
    if (packet.length < packetLength) return null;
    return {
      msgid: packet[7] | (packet[8] << 8) | (packet[9] << 16),
      sysid: packet[5],
      compid: packet[6],
      version: 2 as const,
      packetLength,
    };
  }
  return null;
}

/**
 * Split a .tlog: repeated records of an 8-byte big-endian microsecond
 * timestamp followed by one MAVLink packet. Checksums are not verified
 * (header-level split only); garbage between records is skipped and
 * counted in stats.skippedBytes.
 */
export function parseTlog(
  bytes: Uint8Array,
  parser: PacketHeaderParser = readPacketHeader,
): TlogResult {
  const messages: TlogMessage[] = [];
  const byMsgid: Record<number, number> = {};
  const bySysid: Record<number, number> = {};
  let skippedBytes = 0;
  let truncated = false;
  let offset = 0;

  while (offset < bytes.length) {
    if (bytes.length - offset < 9) {
      truncated = true;
      skippedBytes += bytes.length - offset;
      break;
    }
    // Timestamp: 8-byte big-endian unsigned microseconds. Values exceed
    // 2^53 only for absurd dates, so Number arithmetic is exact here.
    let timestampUs = 0;
    for (let i = 0; i < 8; i++) timestampUs = timestampUs * 256 + bytes[offset + i];

    const header = parser(bytes.subarray(offset + 8));
    if (!header || offset + 8 + header.packetLength > bytes.length) {
      // Not a packet at this offset (or file ends mid-packet): resync by
      // scanning for the next plausible record boundary one byte at a time.
      if (header && offset + 8 + header.packetLength > bytes.length) {
        truncated = true;
        skippedBytes += bytes.length - offset;
        break;
      }
      skippedBytes += 1;
      offset += 1;
      continue;
    }
    messages.push({
      timestampUs,
      ...header,
      offset: offset + 8,
      recordOffset: offset,
    });
    byMsgid[header.msgid] = (byMsgid[header.msgid] ?? 0) + 1;
    bySysid[header.sysid] = (bySysid[header.sysid] ?? 0) + 1;
    offset += 8 + header.packetLength;
  }

  const first = messages.length ? messages[0].timestampUs : null;
  const last = messages.length ? messages[messages.length - 1].timestampUs : null;
  return {
    messages,
    stats: {
      count: messages.length,
      firstTimestampUs: first,
      lastTimestampUs: last,
      durationUs: first !== null && last !== null ? last - first : 0,
      byMsgid,
      bySysid,
      skippedBytes,
      truncated,
    },
  };
}

/**
 * Raw MAVLink packet bytes for one parsed tlog message (a view into
 * `bytes`, without the 8-byte timestamp) — feed to a MavlinkParser for
 * frame-by-frame replay.
 */
export function tlogPacket(bytes: Uint8Array, message: TlogMessage): Uint8Array {
  return bytes.subarray(message.offset, message.offset + message.packetLength);
}

export interface TlogFrame {
  message: TlogMessage;
  /** Raw MAVLink packet bytes (view into the source buffer). */
  packet: Uint8Array;
}

/**
 * Parse a .tlog into replayable frames in file order. A player can step
 * through frames[i].packet (play/pause/seek by index or timestampUs)
 * instead of pushing the whole timestamped file into a parser at once.
 */
export function tlogFrames(bytes: Uint8Array, parsed: TlogResult = parseTlog(bytes)): TlogFrame[] {
  return parsed.messages.map((message) => ({ message, packet: tlogPacket(bytes, message) }));
}

// --------------------------------------------------------------------- ULog

export interface UlogStats {
  valid: boolean;
  error?: string;
  version: number;
  /** Logger start timestamp, microseconds (from the 16-byte file header). */
  timestampUs: number;
  /** Message format definitions ('F' records) in the definitions section. */
  formatCount: number;
  formats: string[];
  infoCount: number;
  paramCount: number;
  /** Records after the definitions section, by type letter. */
  dataMessagesByType: Record<string, number>;
  dataMessageCount: number;
  truncated: boolean;
}

const ULOG_MAGIC = [0x55, 0x4c, 0x6f, 0x67, 0x01, 0x12, 0x35]; // "ULog" 0x01 0x12 0x35

/**
 * ULog header/statistics: validates the magic, reads version + start
 * timestamp, walks the definitions section collecting format names, info
 * and parameter counts, then counts data-section records by type.
 * Does not decode logged data fields.
 */
export function ulogHeaderStats(bytes: Uint8Array): UlogStats {
  const base: UlogStats = {
    valid: false,
    version: 0,
    timestampUs: 0,
    formatCount: 0,
    formats: [],
    infoCount: 0,
    paramCount: 0,
    dataMessagesByType: {},
    dataMessageCount: 0,
    truncated: false,
  };
  if (bytes.length < 16) return { ...base, error: "file shorter than ULog header" };
  for (let i = 0; i < ULOG_MAGIC.length; i++) {
    if (bytes[i] !== ULOG_MAGIC[i]) return { ...base, error: "bad ULog magic" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stats: UlogStats = {
    ...base,
    valid: true,
    version: bytes[7],
    timestampUs: Number(view.getBigUint64(8, true)),
  };

  // Records: uint16 LE size (payload only), uint8 type, payload.
  let offset = 16;
  let inDataSection = false;
  const decoder = new TextDecoder();
  while (offset + 3 <= bytes.length) {
    const size = view.getUint16(offset, true);
    const type = String.fromCharCode(bytes[offset + 2]);
    const payloadStart = offset + 3;
    if (payloadStart + size > bytes.length) {
      stats.truncated = true;
      break;
    }
    // 'A' (add logged message) opens the data section; everything before
    // it is definitions. 'D' (parameter default) can appear in either.
    if (type === "A") inDataSection = true;
    if (!inDataSection) {
      if (type === "F") {
        stats.formatCount++;
        const text = decoder.decode(bytes.subarray(payloadStart, payloadStart + size));
        const name = text.split(":")[0].trim();
        if (name) stats.formats.push(name);
      } else if (type === "I" || type === "M") {
        stats.infoCount++;
      } else if (type === "P" || type === "D") {
        stats.paramCount++;
      }
    } else {
      stats.dataMessagesByType[type] = (stats.dataMessagesByType[type] ?? 0) + 1;
      stats.dataMessageCount++;
    }
    offset = payloadStart + size;
  }
  if (offset < bytes.length && !stats.truncated && bytes.length - offset > 0) {
    // Trailing bytes too short for a record header.
    if (bytes.length - offset < 3) stats.truncated = true;
  }
  return stats;
}

// ---------------------------------------------------------------- DataFlash

export interface DataflashFormat {
  id: number;
  name: string;
  format: string;
  labels: string[];
  /** Total message length in bytes including the 3-byte header. */
  length: number;
}

export interface DataflashStats {
  /** FMT definitions found, in order of first appearance. */
  formats: DataflashFormat[];
  /** Message counts keyed by format name (unknown ids as `id:<n>`). */
  messageCounts: Record<string, number>;
  totalMessages: number;
  /** Bytes skipped while resynchronising (unknown id / bad header). */
  skippedBytes: number;
  truncated: boolean;
}

const DF_HEADER1 = 0xa3;
const DF_HEADER2 = 0x95;
const DF_FMT_ID = 128;
const DF_FMT_LENGTH = 89; // 3 header + 1 type + 1 length + 4 name + 16 format + 64 labels

function readCString(bytes: Uint8Array, start: number, maxLen: number): string {
  let end = start;
  while (end < start + maxLen && bytes[end] !== 0) end++;
  return new TextDecoder().decode(bytes.subarray(start, end));
}

/**
 * DataFlash (.bin) statistics: scans for 0xA3 0x95 headers, learns message
 * lengths from FMT definitions (id 128), and counts messages by name.
 * Messages whose id has no FMT yet cannot be sized, so the scanner
 * resynchronises byte-by-byte past them (counted in skippedBytes).
 * Field values are not decoded.
 */
export function dataflashStats(bytes: Uint8Array): DataflashStats {
  const formats: DataflashFormat[] = [];
  const byId = new Map<number, DataflashFormat>();
  const messageCounts: Record<string, number> = {};
  let totalMessages = 0;
  let skippedBytes = 0;
  let truncated = false;
  let offset = 0;

  while (offset < bytes.length) {
    if (bytes.length - offset < 3) {
      truncated = true;
      skippedBytes += bytes.length - offset;
      break;
    }
    if (bytes[offset] !== DF_HEADER1 || bytes[offset + 1] !== DF_HEADER2) {
      skippedBytes++;
      offset++;
      continue;
    }
    const id = bytes[offset + 2];
    if (id === DF_FMT_ID) {
      if (offset + DF_FMT_LENGTH > bytes.length) {
        truncated = true;
        skippedBytes += bytes.length - offset;
        break;
      }
      const format: DataflashFormat = {
        id: bytes[offset + 3],
        length: bytes[offset + 4],
        name: readCString(bytes, offset + 5, 4),
        format: readCString(bytes, offset + 9, 16),
        labels: readCString(bytes, offset + 25, 64).split(",").filter(Boolean),
      };
      if (!byId.has(format.id)) formats.push(format);
      byId.set(format.id, format);
      messageCounts.FMT = (messageCounts.FMT ?? 0) + 1;
      totalMessages++;
      offset += DF_FMT_LENGTH;
      continue;
    }
    const known = byId.get(id);
    if (!known || known.length < 3) {
      // Unknown message: cannot know its length; resync.
      skippedBytes++;
      offset++;
      continue;
    }
    if (offset + known.length > bytes.length) {
      truncated = true;
      skippedBytes += bytes.length - offset;
      break;
    }
    messageCounts[known.name] = (messageCounts[known.name] ?? 0) + 1;
    totalMessages++;
    offset += known.length;
  }

  return { formats, messageCounts, totalMessages, skippedBytes, truncated };
}
