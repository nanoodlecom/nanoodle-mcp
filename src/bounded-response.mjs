// Count bytes after HTTP decompression. Never rely on a proxy's Content-Length,
// and don't let a stuck canceller keep the caller waiting past its deadline.
export async function readBoundedBody(response, maxBytes, signal) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw TypeError("Invalid response byte limit");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let bytes = new Uint8Array(0), length = 0;
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return bytes.subarray(0, length);
      const needed = length + value.byteLength;
      if (needed > maxBytes) throw new RangeError("probe-response-too-large");
      // Bound allocation even for millions of tiny chunks.
      if (needed > bytes.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(needed, bytes.length * 2)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, length);
      length = needed;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function readBoundedText(response, maxBytes, signal) {
  // Some injected transports expose a pre-buffered text() only.
  if (response.body === undefined) {
    const text = await response.text();
    signal?.throwIfAborted();
    if (Buffer.byteLength(text) > maxBytes) throw new RangeError("probe-response-too-large");
    return text;
  }
  return new TextDecoder().decode(await readBoundedBody(response, maxBytes, signal));
}
