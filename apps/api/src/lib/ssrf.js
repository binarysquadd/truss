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

function v4ToInt(ip) { return ip.split(".").reduce((a, o) => ((a << 8) + Number(o)) >>> 0, 0); }
function inV4(ip, base, bits) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}
// RFC1918, loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT, reserved.
const V4_BLOCKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
function isBlockedV4(ip) { return V4_BLOCKS.some(([b, n]) => inV4(ip, b, n)); }
function isBlockedV6(ip) {
  const x = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (x === "::1" || x === "::") return true;
  if (/^(fe[89a-f]|fc|fd|ff)/.test(x)) return true;   // link-local, site-local, unique-local, multicast
  if (x.startsWith("64:ff9b:")) return true;          // NAT64 well-known prefix
  // IPv4-mapped (::ffff:a.b.c.d) — run the full v4 blocklist (catches CGNAT/metadata/etc.)
  const m = x.match(/::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (m) return isBlockedV4(m[1]);
  // The same address in hex form, which is how URL() normalises it (::ffff:7f00:1)
  const h = x.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (h) {
    const [hi, lo] = [parseInt(h[1], 16), parseInt(h[2], 16)];
    return isBlockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
  }
  return false;
}

// Resolve a bare host (or literal IP) and throw `errMsg` if any address is blocked.
async function assertHostResolvesPublic(host, errMsg) {
  const h = host.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(h) ? [{ address: h, family: net.isIP(h) }] : await lookup(h, { all: true });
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
export async function fetchPublic(raw, { method = "GET", headers = {}, body, timeoutMs = 10_000, maxBytes = 1_000_000 } = {}) {
  const url = await assertPublicUrl(raw);
  const sent = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(host|content-length)$/i.test(k)));
  if (body != null) sent["Content-Length"] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const options = { method, headers: sent, lookup: publicLookup, agent: false, signal: AbortSignal.timeout(timeoutMs) };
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
