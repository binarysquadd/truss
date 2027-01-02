// SSRF protection for server-side fetches of user-supplied URLs (webhooks, gateway judge).
// Resolves the host and rejects private/loopback/link-local/metadata addresses so a user
// can't make the server probe internal services (e.g. 169.254.169.254, 127.0.0.1, RFC1918).
//
// assertPublicUrl checks a URL when it is saved. Use fetchPublic for the request itself: it
// checks the address the socket really connects to, so DNS cannot change in between.
import dns from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

// Private, shared, documentation and special ranges, including cloud metadata (169.254.169.254).
const V4_BLOCKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
// Public IPv6 addresses are all in 2000::/3. These parts of it can carry or stand for another address.
const V6_BLOCKS = [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]];
const blockedV4 = new net.BlockList();
for (const [base, bits] of V4_BLOCKS) blockedV4.addSubnet(base, bits, "ipv4");
const publicV6 = new net.BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new net.BlockList();
for (const [base, bits] of V6_BLOCKS) blockedV6.addSubnet(base, bits, "ipv6");
const isBlockedV4 = (ip) => blockedV4.check(ip, "ipv4");
const isBlockedV6 = (ip) => { const x = ip.replace(/%.*$/, ""); return !publicV6.check(x, "ipv6") || blockedV6.check(x, "ipv6"); };

const DNS_TIMEOUT_MS = 5000;
function lookupInTime(host) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The host name took too long to resolve")), DNS_TIMEOUT_MS); });
  return Promise.race([lookup(host, { all: true }), late]).finally(() => clearTimeout(timer));
}

// Private receivers a server administrator allowed for queues and webhooks: "host:port, host:port".
const portOf = (u) => u.port || (u.protocol === "https:" ? "443" : "80");
const isAllowedReceiver = (u) => (process.env.DELIVERY_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).includes(`${u.hostname}:${portOf(u)}`);

// Resolve a bare host (or literal IP) and throw `errMsg` if any address is blocked.
async function assertHostResolvesPublic(host, errMsg) {
  const h = host.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(h) ? [{ address: h, family: net.isIP(h) }] : await lookupInTime(h);
  for (const { address, family } of addrs) {
    if (family === 4 && isBlockedV4(address)) throw new Error(errMsg);
    if (family === 6 && isBlockedV6(address)) throw new Error(errMsg);
  }
}

/** Throws if `raw` isn't a public http(s) URL. Returns the parsed URL on success. */
export async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Invalid URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http/https URLs are allowed");
  await assertHostResolvesPublic(u.hostname, "URL resolves to a private/reserved address");
  return u;
}

/** The same for receivers of queue messages and webhooks, which can be private when an administrator allowed them. */
export async function assertReceiverUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Invalid URL"); }
  if (u.username || u.password) throw new Error("Put credentials in a header, not in the URL");
  if (/^https?:$/.test(u.protocol) && isAllowedReceiver(u)) return u;
  return assertPublicUrl(raw);
}

/** Throws if `host` (a bare hostname or literal IP) resolves to a private/reserved address. */
export async function assertPublicHost(host) {
  if (!host || typeof host !== "string") throw new Error("Invalid host");
  await assertHostResolvesPublic(host, "Host resolves to a private/reserved address");
}

// DNS lookup for sockets that refuses private addresses at connect time.
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return callback(err);
    if (addrs.some(({ address, family }) => (family === 6 ? isBlockedV6(address) : isBlockedV4(address)))) {
      return callback(new Error("URL resolves to a private/reserved address"));
    }
    return options.all ? callback(null, addrs) : callback(null, addrs[0].address, addrs[0].family);
  });
}

/** Request a user-supplied URL. Never follows redirects; the response is cut at maxBytes. */
export async function fetchPublic(raw, { method = "GET", headers = {}, body, timeoutMs = 10_000, maxBytes = 1_000_000, receiver = false } = {}) {
  const url = receiver ? await assertReceiverUrl(raw) : await assertPublicUrl(raw);
  const sent = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(host|content-length)$/i.test(k)));
  if (body != null) sent["Content-Length"] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const options = { method, headers: sent, ...(receiver && isAllowedReceiver(url) ? {} : { lookup: publicLookup }), agent: false, signal: AbortSignal.timeout(timeoutMs) };
    const req = client.request(url, options, (res) => {
      const chunks = [];
      let size = 0;
      const finish = () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8") });
      res.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= maxBytes) { finish(); res.destroy(); }
      });
      res.on("end", finish);
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}
