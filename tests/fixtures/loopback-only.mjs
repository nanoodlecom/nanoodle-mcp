// A Node --import hook for a server a test spawns: every fetch and socket to a host other than
// this machine's loopback is refused and written to stderr as EGRESS_BLOCKED, so a test that
// starts the real binary can never reach a real host, and can assert that it did not try to.
import net from "node:net";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const realFetch = globalThis.fetch;
globalThis.fetch = async function loopbackFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (!LOOPBACK.has(url.hostname)) {
    process.stderr.write(`EGRESS_BLOCKED fetch ${url.hostname}\n`);
    throw new TypeError(`egress refused by the test: ${url.hostname}`);
  }
  return realFetch(input, init);
};
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function loopbackConnect(...args) {
  const o = args[0];
  if (o && typeof o === "object" && o.path) return realConnect.apply(this, args);
  const host = o && typeof o === "object" ? (o.host || "localhost") : (typeof args[1] === "string" ? args[1] : "localhost");
  if (!LOOPBACK.has(host)) {
    process.stderr.write(`EGRESS_BLOCKED socket ${host}\n`);
    process.nextTick(() => this.destroy(new Error(`egress refused by the test: ${host}`)));
    return this;
  }
  return realConnect.apply(this, args);
};
