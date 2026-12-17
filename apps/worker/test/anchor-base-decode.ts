// Test helper: the fields of a signed EIP-1559 transaction (type 2), decoded by a plain RLP reader.
type Rlp = Uint8Array | Rlp[];

const read = (b: Uint8Array, at: number): { item: Rlp; end: number } => {
  const p = b[at] ?? 0;
  const len = (n: number, from: number) => b.subarray(from, from + n).reduce((a, x) => a * 256 + x, 0); // prettier-ignore
  if (p < 0x80) return { item: b.subarray(at, at + 1), end: at + 1 };
  if (p <= 0xb7) return { item: b.subarray(at + 1, at + 1 + p - 0x80), end: at + 1 + p - 0x80 };
  if (p <= 0xbf) {
    const n = len(p - 0xb7, at + 1);
    const s = at + 1 + p - 0xb7;
    return { item: b.subarray(s, s + n), end: s + n };
  }
  const [s, n] = p <= 0xf7 ? [at + 1, p - 0xc0] : [at + 1 + p - 0xf7, len(p - 0xf7, at + 1)];
  const items: Rlp[] = [];
  let i = s;
  while (i < s + n) {
    const r = read(b, i);
    items.push(r.item);
    i = r.end;
  }
  return { item: items, end: s + n };
};

const uint = (x: Rlp | undefined): bigint =>
  x instanceof Uint8Array ? x.reduce((a, v) => (a << 8n) | BigInt(v), 0n) : -1n;

export const decodeEip1559 = (raw: string) => {
  const b = Uint8Array.from(Buffer.from(raw.slice(2), "hex"));
  if (b[0] !== 2) throw new Error("not type 2");
  const f = read(b, 1).item as Rlp[];
  const data = f[7];
  return {
    nonce: uint(f[1]),
    tip: uint(f[2]),
    maxFee: uint(f[3]),
    gas: uint(f[4]),
    data: data instanceof Uint8Array ? `0x${Buffer.from(data).toString("hex")}` : "",
  };
};
