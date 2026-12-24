/**
 * The ERC-8021 suffix that may follow a Base anchor record (ADR-035 §5, amending ADR-023 §4.2 and
 * §5.1). After the 44-byte `LRA1` record, the transaction's data is either nothing or exactly one
 * well-formed Schema 2 suffix that ends the data:
 *
 *   CBOR map ‖ its length (2 bytes, big-endian) ‖ schema id `0x02` ‖ `0x8021` eight times
 *
 * The suffix must start right after the record, so two suffixes, garbage before a suffix and
 * garbage after one are all refused. Its codes are not checked: a suffix attributes, it proves
 * nothing, and the record is what the verifier checks (ADR-019a §4(b)). The reader is lenient where RFC
 * 8949 is strict but nothing is at stake (non-minimal lengths, unknown keys with any value): the
 * record is compared exactly, and the suffix only has to be one Schema 2 map that ends the data. The same rule as
 * sdks/python/src/levyrail/_erc8021.py; tests/contract/vectors/anchor-suffix.json holds the cases.
 */

/** `0x8021` eight times: the marker that ends an ERC-8021 suffix. */
const MARKER = "80218021802180218021802180218021";
const MAX_DEPTH = 16;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Item =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "array"; readonly items: readonly Item[] }
  | { readonly kind: "map"; readonly entries: readonly (readonly [Item, Item])[] }
  | { readonly kind: "other" };

/** One definite-length CBOR item (RFC 8949) at `pos`, and where it ends; throws when malformed. */
const item = (b: Uint8Array, pos: number, depth: number): [Item, number] => {
  if (depth > MAX_DEPTH || pos >= b.length) throw new Error("cbor");
  const head = b[pos] as number;
  const major = head >> 5;
  const info = head & 31;
  let p = pos + 1;
  let arg = 0n;
  if (info < 24) arg = BigInt(info);
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (p + size > b.length) throw new Error("cbor");
    for (let i = 0; i < size; i++) arg = (arg << 8n) | BigInt(b[p + i] as number);
    p += size;
  } else throw new Error("cbor"); // reserved values and indefinite lengths
  const count = (): number => {
    if (arg > BigInt(b.length - p)) throw new Error("cbor");
    return Number(arg);
  };
  switch (major) {
    case 0:
    case 1:
      return [{ kind: "other" }, p];
    case 2:
      return [{ kind: "other" }, p + count()];
    case 3: {
      const n = count();
      return [{ kind: "text", text: UTF8.decode(b.subarray(p, p + n)) }, p + n];
    }
    case 4: {
      const n = count();
      const items: Item[] = [];
      for (let i = 0; i < n; i++) {
        const [it, end] = item(b, p, depth + 1);
        items.push(it);
        p = end;
      }
      return [{ kind: "array", items }, p];
    }
    case 5: {
      const n = count();
      const entries: [Item, Item][] = [];
      for (let i = 0; i < n; i++) {
        const [k, kEnd] = item(b, p, depth + 1);
        const [v, vEnd] = item(b, kEnd, depth + 1);
        entries.push([k, v]);
        p = vEnd;
      }
      return [{ kind: "map", entries }, p];
    }
    case 6: {
      const [, end] = item(b, p, depth + 1);
      return [{ kind: "other" }, end];
    }
    default:
      return [{ kind: "other" }, p];
  }
};

/** The Schema 2 map: text keys, each once; `a` and `w` texts; `s` an array of texts. */
const isSchema2Map = (top: Item): boolean => {
  if (top.kind !== "map") return false;
  const keys = new Set<string>();
  for (const [k, v] of top.entries) {
    if (k.kind !== "text" || keys.has(k.text)) return false;
    keys.add(k.text);
    if ((k.text === "a" || k.text === "w") && v.kind !== "text") return false;
    if (k.text === "s" && (v.kind !== "array" || v.items.some((i) => i.kind !== "text")))
      return false;
  }
  return true;
};

/**
 * Whether `tail` (lower-case hex, no `0x`) is exactly one well-formed Schema 2 suffix, starting at
 * its first byte and ending at its last.
 */
export const isErc8021Suffix = (tail: string): boolean => {
  if (!/^([0-9a-f]{2})*$/.test(tail) || !tail.endsWith(MARKER)) return false;
  // no Node global: the SDK also runs in browsers and edge runtimes
  const b = Uint8Array.from({ length: tail.length / 2 }, (_, i) =>
    parseInt(tail.slice(2 * i, 2 * i + 2), 16),
  );
  const end = b.length - MARKER.length / 2;
  if (end < 3 || b[end - 1] !== 2) return false;
  const size = ((b[end - 3] as number) << 8) | (b[end - 2] as number);
  // the map fills everything before its length: nothing may sit between the record and it
  if (end - 3 !== size) return false;
  try {
    const map = b.subarray(0, size);
    const [top, stop] = item(map, 0, 0);
    return stop === map.length && isSchema2Map(top);
  } catch {
    return false;
  }
};

/**
 * Whether a Base transaction's data holds `record` (from `evmAnchorData`): the record alone, or the
 * record followed by exactly one ERC-8021 suffix (ADR-035 §5). Both are lower-case `0x` hex.
 */
export const anchorDataHolds = (input: string, record: string): boolean =>
  input === record || (input.startsWith(record) && isErc8021Suffix(input.slice(record.length)));
