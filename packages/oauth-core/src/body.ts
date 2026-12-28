/**
 * The text of an answer, read up to `maxBytes`: at the first piece that passes the limit the rest is
 * left unread and the connection let go, so an endless or highly compressed body cannot fill the
 * memory (F16-56). The cut text is always longer than the limit: the caller compares and refuses.
 */
export async function textUpTo(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; size <= maxBytes;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text.padEnd(maxBytes + 1);
}
