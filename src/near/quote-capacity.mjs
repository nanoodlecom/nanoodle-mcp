import { isIP } from "node:net";

export const MAX_OPEN_NEAR_QUOTES = 1000;
export const RETAIN_NEAR_QUOTE_MS = 3_600_000;
export const PAYMENT_WATCH_META = "paymentWatch";
/**
 * Unpaid quotes one client may hold, and quote requests it may have in
 * progress at once, while the server is busy. Quotes are free, so without
 * these one anonymous client could fill the server-wide cap (or every deposit
 * amount at one price) and turn everyone else away until its quotes expired.
 * A quiet server limits nobody, so callers who share an address (NAT, a hosted
 * MCP client's egress) are not turned away when there is room for them.
 */
export const MAX_OPEN_NEAR_QUOTES_PER_CLIENT = 20;
export const MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT = 4;
/**
 * Busy: a quarter of the open quotes, or of the 999 deposit amounts one price
 * offers (counted over every price of the asset), in use.
 */
export const NEAR_QUOTES_BUSY_SHARE = 4;
/**
 * Once busy, one client's share shrinks as the server fills: the room left is
 * shared as if this many more clients wanted it, down to one quote each. So the
 * last quotes go to many clients, not to the few that asked first.
 */
export const NEAR_QUOTES_ROOM_CLIENTS = 64;
/** Busy: half of the 16 quotes the refund-funding admission queue holds (src/near/funding.mjs). */
export const NEAR_QUOTE_REQUESTS_BUSY = 8;
/**
 * Quote requests let into that queue at once (well under its 16), and how many
 * more may wait their turn in the NEAR gate's fair line in front of it.
 */
export const NEAR_QUOTE_FUNDING_WINDOW = 4;
export const NEAR_QUOTE_LINE = 64;
/** An IPv6 /48 may hold this many clients' share of unpaid quotes: one subscriber has 65,536 /64s. */
export const NEAR_QUOTE_BLOCK_SHARE = 4;

function plainAddress(text) {
  if (typeof text !== "string") return null;
  let a = text.trim().toLowerCase();
  // Some proxies write the hop with its port: 203.0.113.9:5555 or [2001:db8::1]:443.
  const port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(a) || /^\[([^\]]+)\](?::\d{1,5})?$/.exec(a);
  if (port) a = port[1];
  if (a.startsWith("::ffff:") && isIP(a.slice(7)) === 4) a = a.slice(7);
  return isIP(a) ? a : null;
}

/** This host or a private network: where the operator's own reverse proxy sits. */
function localAddress(a) {
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168);
  }
  return a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
}

/** The /64 an IPv6 address belongs to: what one subscriber is usually given. */
function ipv6Block(a) {
  const [head, tail = ""] = a.split("::");
  const left = head ? head.split(":") : [], right = a.includes("::") && tail ? tail.split(":") : [];
  if (right.some(g => g.includes(".")) || left.some(g => g.includes("."))) return a; // embedded IPv4: keep whole
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/**
 * Who a quote counts against: the TCP peer, or, when the peer is a reverse
 * proxy on this host or a private network, the last X-Forwarded-For hop (the
 * address that proxy saw; earlier hops are the caller's own claim). A hop the
 * proxy wrote that is not an address (such as "unknown") is still one client.
 * Returns null for a local caller, or a local proxy that names nobody: then
 * only the server-wide cap applies. The key is kept in memory only, never
 * stored or logged.
 */
export function nearQuoteClient(remoteAddress, forwardedFor) {
  let a = plainAddress(remoteAddress);
  if (a && localAddress(a)) {
    const hop = typeof forwardedFor === "string" ? forwardedFor.split(",").at(-1).trim().toLowerCase() : "";
    a = plainAddress(hop);
    if (!a && hop) return "hop:" + hop.slice(0, 64);
  }
  if (!a || localAddress(a)) return null;
  return isIP(a) === 6 ? ipv6Block(a) : a;
}

/**
 * What one client's unpaid quotes count against, with how many clients' share
 * each may hold: the client itself and, for an IPv6 /64, the /48 around it.
 */
export function nearQuoteScopes(client) {
  if (typeof client !== "string" || !client) return [];
  const v6 = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(client);
  return v6 ? [{ key: client, share: 1 }, { key: `${v6[1]}:${v6[2]}:${v6[3]}::/48`, share: NEAR_QUOTE_BLOCK_SHARE }] : [{ key: client, share: 1 }];
}

export function nearPaymentWatchCoverage(cursor, required = false) {
  if (Number.isSafeInteger(cursor?.coveredThroughMs) && cursor.coveredThroughMs >= 0) return cursor.coveredThroughMs;
  // An old or absent cursor supplies no proof when the writer requires it.
  return required || cursor?.coveredThroughMs !== undefined ? -Infinity : Infinity;
}

export function countOpenNearQuotes(quotes, now) {
  let count = 0;
  for (const quote of quotes) if (quote.status === "pending" && now <= quote.expiresAt) count++;
  return count;
}

export function holdsNearQuoteAmount(quote, now, retainMs, coveredThroughMs = Infinity) {
  const deadline = quote.expiresAt + retainMs;
  return (quote.status === "pending" || quote.status === "expired") && !quote.payTx
    && (now <= deadline || coveredThroughMs <= deadline);
}

export function heldNearQuoteAmounts(quotes, asset, now, retainMs, { coveredThroughMs, additionallyHeld } = {}) {
  const amounts = new Set();
  for (const quote of quotes) {
    if ((quote.asset === "usdc" ? "usdc" : "near") === asset
      && (holdsNearQuoteAmount(quote, now, retainMs, coveredThroughMs) || additionallyHeld?.(quote.id))) {
      amounts.add(quote.amountYocto);
    }
  }
  return amounts;
}
