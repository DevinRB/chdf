// Walks the framing of an Arrow IPC stream without decoding it, and says how
// the stream ends. This is the check O-10 asks about, written out: a stream is
// complete only when its messages are followed by the end-of-stream marker
// (continuation 0xFFFFFFFF, then a zero length) and nothing else.
//
// walkArrowStream(bytes) -> { messages, end, at }
//   end: "eos"       the marker follows the last message and ends the payload
//        "boundary"  the payload ends exactly after a message, with no marker
//        "partial"   the payload ends inside a message or inside the marker
//        "invalid"   what follows a message is not a message: no continuation
//                    word, a negative length, or bytes after the marker
//   at:  the offset where the walk stopped

const KIND = ["none", "schema", "dictionary", "batch", "tensor", "sparse"];

export function walkArrowStream(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.length;
  const messages = [];
  let p = 0;
  for (;;) {
    if (p === size) return { messages, end: "boundary", at: p };
    if (p + 8 > size) return { messages, end: "partial", at: p };
    if (view.getUint32(p, true) !== 0xffffffff) return { messages, end: "invalid", at: p };
    const metaLength = view.getInt32(p + 4, true);
    if (metaLength === 0) return { messages, end: p + 8 === size ? "eos" : "invalid", at: p };
    if (metaLength < 0) return { messages, end: "invalid", at: p };
    const meta = p + 8;
    if (meta + metaLength > size) return { messages, end: "partial", at: p };
    // The flatbuffer `Message` table: field 1 is the header type, field 3 the body length.
    const table = meta + view.getUint32(meta, true);
    const vtable = table - view.getInt32(table, true);
    const field = (i) => (4 + 2 * i < view.getUint16(vtable, true) ? view.getUint16(vtable + 4 + 2 * i, true) : 0);
    const kind = field(1) ? view.getUint8(table + field(1)) : 0;
    const bodyLength = field(3) ? Number(view.getBigInt64(table + field(3), true)) : 0;
    const next = meta + metaLength + bodyLength;
    if (bodyLength < 0 || next > size) return { messages, end: "partial", at: p };
    messages.push({ at: p, kind: KIND[kind] ?? String(kind), metaLength, bodyLength, next });
    p = next;
  }
}

/** The check a reader would be tempted to write instead: do the last eight bytes look like the marker? */
export const endsWithMarker = (bytes) => {
  const n = bytes.length;
  if (n < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[n - 8 + i] !== (i < 4 ? 0xff : 0)) return false;
  return true;
};
