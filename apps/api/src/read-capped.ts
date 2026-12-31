/**
 * The bytes of a body, at most `limit` of them, in one buffer that grows. A list of the pieces would
 * cost far more than their bytes when they are tiny (C14-R7-1). The stream is cancelled as soon as it goes
 * over, so a rejected request never sits in memory whole. Null when too large. The answer is a view of a buffer
 * that may be longer: decode or copy it, do not keep it. With `deadlineMs` the whole body must arrive
 * within that time, else the stream is cancelled and the answer is null (W2-3: a body that never
 * comes is as good as unsigned).
 */
export async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number,
  deadlineMs?: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  // The cancel ends the pending read with `done`. Not a `Promise.race` against one long-lived
  // promise: that keeps every piece alive until the end (C14-R7-1).
  const state = { late: false };
  const timer =
    deadlineMs === undefined
      ? undefined
      : setTimeout(() => {
          state.late = true;
          void reader.cancel().catch(() => undefined);
        }, deadlineMs);
  try {
    let buffer = new Uint8Array(Math.min(limit, 1_024));
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (state.late) return null;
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
  } finally {
    clearTimeout(timer);
  }
}
