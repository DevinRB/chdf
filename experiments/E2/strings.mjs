// Many UTF-8 strings to JS strings with one TextDecoder call instead of one per
// string. Both Arrow libraries, and rowbinary.mjs, call TextDecoder per value;
// in a browser that call is the cost of the whole "values" stage. This is what
// a Table could do instead, on top of either binary codec.
//
// One decode of the concatenated bytes, then String.prototype.slice per value.
// A slice needs UTF-16 offsets, counted from the lead bytes while scanning.
// That is exact only when every string is valid UTF-8 on its own, which holds
// when the concatenation is valid (the decode is `fatal`) and no string starts
// with a continuation byte. Otherwise each string is decoded on its own, with
// replacement characters, exactly as before.

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenient = new TextDecoder("utf-8", { ignoreBOM: true });

function slices(big, ends) {
  const out = new Array(ends.length);
  let from = 0;
  for (let i = 0; i < ends.length; i++) out[i] = big.slice(from, (from = ends[i]));
  return out;
}

/** Strings laid end to end, as Arrow has them: string i is values[offsets[i] .. offsets[i + 1]]. */
export function stringsFromOffsets(values, offsets, n) {
  const ends = new Uint32Array(n);
  let units = 0;
  let ok = true;
  for (let i = 0; i < n; i++) {
    const stop = offsets[i + 1];
    let j = offsets[i];
    if (j < stop && (values[j] & 0xc0) === 0x80) ok = false;
    for (; j < stop; j++) {
      const c = values[j];
      units += (c < 0x80 || c >= 0xc0) + (c >= 0xf0);
    }
    ends[i] = units;
  }
  if (ok) {
    try {
      return slices(strict.decode(values.subarray(offsets[0], offsets[n])), ends);
    } catch {
      // Not valid UTF-8 as a whole: fall through.
    }
  }
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = lenient.decode(values.subarray(offsets[i], offsets[i + 1]));
  return out;
}

/** Strings scattered through a payload, as RowBinary has them: [start, length] pairs. */
export function stringsFromPairs(bytes, pairs) {
  const n = pairs.length / 2;
  let total = 0;
  for (let i = 1; i < pairs.length; i += 2) total += pairs[i];
  const flat = new Uint8Array(total);
  const offsets = new Uint32Array(n + 1);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const start = pairs[2 * i];
    const stop = start + pairs[2 * i + 1];
    for (let j = start; j < stop; j++) flat[k++] = bytes[j];
    offsets[i + 1] = k;
  }
  return stringsFromOffsets(flat, offsets, n);
}
