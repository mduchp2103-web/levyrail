/**
 * The bytes of a body, at most `limit` of them, in one buffer that grows. A list of the pieces would
 * cost far more than their bytes when they are tiny (C14-R7-1). The stream is cancelled as soon as it goes
 * over, so a rejected request never sits in memory whole. Null when too large. The answer is a view of a buffer
 * that may be longer: decode or copy it, do not keep it.
 */
export async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  let buffer = new Uint8Array(Math.min(limit, 1_024));
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return buffer.subarray(0, size);
    const end = size + value.byteLength;
    if (end > limit) {
      await reader.cancel();
      return null;
    }
    if (end > buffer.byteLength) {
      const wider = new Uint8Array(Math.min(limit, Math.max(end, 2 * buffer.byteLength)));
      wider.set(buffer.subarray(0, size));
      buffer = wider;
    }
    buffer.set(value, size);
    size = end;
  }
}
