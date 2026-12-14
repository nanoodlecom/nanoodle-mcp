// A bounded transport for read-only probes, including catalogs and RPC bodies.
import { readBoundedBody } from "./bounded-response.mjs";

export function createProbeFetch({ fetch = globalThis.fetch, timeoutMs = 12_000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return async (url, init = {}) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const res = await fetch(url, { ...init, signal, redirect: "error" });
    if (!res.body) return res;
    const bytes = await readBoundedBody(res, maxBytes, signal);
    return new Response(bytes, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}
