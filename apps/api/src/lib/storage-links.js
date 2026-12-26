import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getS3BaseUrl, getS3Client } from "./s3.js";
import logger from "./logger.js";

const log = logger.child({ module: "storage-links" });
const PREFIX = "/api/storage/signed";
const REQUEST_HEADERS = ["content-type", "content-length", "range", "if-none-match", "if-modified-since", "if-range"];
const RESPONSE_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"];
const INLINE_TYPES = /^(image\/(png|jpe?g|gif|webp|avif)|video\/|audio\/|text\/plain|application\/pdf)/i;

// Browsers usually cannot reach storage directly, so links go through this API unless STORAGE_PUBLIC_URL is set.
// `path` is only returned for links through this API.
export async function signedLink(req, command, expiresIn) {
  const publicBase = process.env.STORAGE_PUBLIC_URL;
  if (publicBase) return { url: await getSignedUrl(getS3Client(publicBase), command, { expiresIn }) };
  const signed = new URL(await getSignedUrl(getS3Client(), command, { expiresIn }));
  const path = `${PREFIX}${signed.pathname}${signed.search}`;
  const origin = (process.env.TRUSS_PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  return { url: `${origin}${path}`, path };
}

// Resolves a proxied link to its storage address, or null when it is not a signed link.
export function storageTarget(originalUrl, baseUrl) {
  if (!baseUrl || !originalUrl.startsWith(`${PREFIX}/`)) return null;
  const base = new URL(baseUrl);
  let target;
  try { target = new URL(base.origin + originalUrl.slice(PREFIX.length)); } catch { return null; }
  if (target.origin !== base.origin || !target.searchParams.get("X-Amz-Signature")) return null;
  return target;
}

// Storage checks the signature; this only carries the bytes and adds no credentials of its own.
export function signedStorageProxy(req, res, next) {
  if (!req.path.startsWith(`${PREFIX}/`)) return next();
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "ETag, Content-Range, Accept-Ranges");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, PUT");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
    res.setHeader("Access-Control-Max-Age", "3600");
    return res.status(204).end();
  }
  if (!["GET", "HEAD", "PUT"].includes(req.method)) return res.status(405).json({ error: "Method not allowed." });
  const target = storageTarget(req.originalUrl, getS3BaseUrl());
  if (!target) return res.status(403).json({ error: "A signed storage link is required." });

  const headers = {};
  for (const name of REQUEST_HEADERS) if (req.headers[name]) headers[name] = req.headers[name];
  const upstream = (target.protocol === "https:" ? https : http).request(target, { method: req.method, headers });
  upstream.setTimeout(60_000, () => upstream.destroy(new Error("Storage timed out.")));
  upstream.on("response", (reply) => {
    res.status(reply.statusCode);
    for (const name of RESPONSE_HEADERS) if (reply.headers[name]) res.setHeader(name, reply.headers[name]);
    // Uploaded files share the dashboard's origin here, so they must never run as a page.
    res.setHeader("Content-Security-Policy", "sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!INLINE_TYPES.test(reply.headers["content-type"] || "")) res.setHeader("Content-Disposition", "attachment");
    pipeline(reply, res, () => {});
  });
  upstream.on("error", (err) => {
    log.warn({ err: err.message }, "Storage link failed");
    if (!res.headersSent) res.status(502).json({ error: "Storage is not reachable." });
    else res.destroy();
  });
  res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
}
