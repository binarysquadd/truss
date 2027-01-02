// Writes files into a tar archive as they arrive, so a large export never sits in memory.
import { once } from "node:events";

const BLOCK = 512;

function header(name, size, type) {
  const block = Buffer.alloc(BLOCK);
  block.write(Buffer.from(name).subarray(0, 100).toString("latin1"), 0, "latin1");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write("ustar\0" + "00", 257);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

// A length-prefixed record that counts itself, as the pax format asks for.
function record(key, value) {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + String(rest).length;
  length = rest + String(length).length;
  return `${length} ${key}=${value}\n`;
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

const write = async (out, chunk) => {
  if (out.destroyed) throw new Error("The download was cancelled.");
  if (chunk.length && !out.write(chunk)) await Promise.race([once(out, "drain"), once(out, "close")]);
};

export async function addTarFile(out, name, size, content) {
  // Long names, names outside plain text and files over 8 GB need an extra header.
  const extra = Buffer.from(record("path", name) + record("size", size));
  await write(out, header("PaxHeader", extra.length, "x"));
  await write(out, Buffer.concat([extra, padding(extra.length)]));
  await write(out, header(name, Math.min(size, 0o77777777777), "0"));
  let written = 0;
  for await (const chunk of content) {
    written += chunk.length;
    await write(out, chunk);
  }
  if (written !== size) throw new Error(`${name} changed while it was being exported.`);
  await write(out, padding(size));
}

export const endTar = (out) => out.end(Buffer.alloc(BLOCK * 2));
