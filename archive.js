const encoder = new TextEncoder();
const mimeExtensions = {
  "text/html": "html", "application/xhtml+xml": "html", "text/css": "css",
  "application/javascript": "js", "text/javascript": "js", "application/json": "json",
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/svg+xml": "svg", "image/x-icon": "ico", "font/woff": "woff", "font/woff2": "woff2",
  "application/wasm": "wasm", "text/plain": "txt", "video/mp4": "mp4", "audio/mpeg": "mp3"
};

export function safePart(value) {
  let part;
  try { part = decodeURIComponent(value); } catch { part = value; }
  part = part.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_").slice(0, 100).replace(/[. ]+$/g, "");
  if (!part || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) part = "_" + part;
  return part;
}

function suffix(path, value) {
  const slash = path.lastIndexOf("/"), dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(0, dot) + value + path.slice(dot) : path + value;
}

export async function allocatePaths(entries) {
  const paths = new Map(), used = new Set(), candidates = [], directories = new Set();
  for (const entry of entries) {
    const url = new URL(entry.url);
    const parts = url.pathname.split("/").filter(Boolean).map(safePart);
    if (url.pathname.endsWith("/") || !parts.length) parts.push("index.html");
    else if (!/\.[a-z0-9]{1,12}$/i.test(parts.at(-1))) {
      const extension = mimeExtensions[(entry.mime || "").split(";")[0].toLowerCase()] ||
        (entry.type === "document" ? "html" : entry.type === "script" ? "js" : entry.type === "stylesheet" ? "css" : "");
      if (extension) parts[parts.length - 1] += "." + extension;
    }
    let path = "site/" + safePart(url.protocol.slice(0, -1) + "_" + url.host) + "/" + parts.join("/");
    if (url.search) {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(url.search)));
      path = suffix(path, "__q_" + [...hash.slice(0, 6)].map(b => b.toString(16).padStart(2, "0")).join(""));
    }
    candidates.push([entry.url, path]);
    const folders = path.split("/");
    folders.pop();
    while (folders.length) { directories.add(folders.join("/").toLowerCase()); folders.pop(); }
  }
  for (let [url, path] of candidates) {
    const base = path;
    let n = 1;
    while (used.has(path.toLowerCase()) || directories.has(path.toLowerCase())) path = suffix(base, "__" + n++);
    used.add(path.toLowerCase());
    paths.set(url, path);
  }
  return paths;
}

export function relativeReference(from, to) {
  const parent = from.split("/").slice(0, -1), target = to.split("/");
  while (parent.length && target.length && parent[0] === target[0]) { parent.shift(); target.shift(); }
  return "../".repeat(parent.length) + target.map(encodeURIComponent).join("/");
}

export function localReference(value, baseUrl, currentPath, paths, absolute = false) {
  if (!value || /^\s*(?:#|data:|blob:|javascript:|mailto:|tel:)/i.test(value)) return value;
  try {
    const url = new URL(value, baseUrl), hash = url.hash;
    url.hash = "";
    const target = paths.get(url.href);
    return target ? (absolute ? "/" + target.split("/").map(encodeURIComponent).join("/") : relativeReference(currentPath, target)) + hash : url.href + hash;
  } catch { return value; }
}

export function rewriteCss(text, baseUrl, currentPath, paths, absolute = false) {
  const rewrite = value => localReference(value, baseUrl, currentPath, paths, absolute);
  return text.replace(/url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s)'"\r\n]+))\s*\)/gi,
    (all, double, single, bare) => "url(" + JSON.stringify(rewrite(double ?? single ?? bare)) + ")")
    .replace(/(@import\s+)(["'])(.*?)\2/gi, (all, prefix, quote, value) => prefix + JSON.stringify(rewrite(value)));
}

export function rewriteHtml(text, baseUrl, currentPath, paths, absolute = false) {
  const document = new DOMParser().parseFromString(text, "text/html");
  const base = document.querySelector("base[href]");
  if (base) { try { baseUrl = new URL(base.getAttribute("href"), baseUrl).href; } catch {} }
  // A saved page has no original CSP response headers. Meta CSP and integrity hashes would reject rewritten local assets.
  document.querySelectorAll('base[href], meta[http-equiv="Content-Security-Policy" i]').forEach(e => e.remove());
  const charset = document.querySelector("meta[charset]") || document.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  if (!charset.parentNode) document.head.prepend(charset);
  document.querySelectorAll('meta[http-equiv="Content-Type" i]').forEach(e => e.setAttribute("content", "text/html; charset=utf-8"));
  for (const node of document.querySelectorAll("[src], [href], [poster], [data], [srcset], [style], style")) {
    for (const attribute of ["src", "href", "poster", "data"]) {
      if (!node.hasAttribute(attribute) || attribute === "data" && node.tagName !== "OBJECT") continue;
      const original = node.getAttribute(attribute);
      const replacement = localReference(original, baseUrl, currentPath, paths, absolute);
      node.setAttribute(attribute, replacement);
      if (replacement !== original) { node.removeAttribute("integrity"); node.removeAttribute("crossorigin"); }
    }
    if (node.hasAttribute("srcset") && !node.getAttribute("srcset").includes("data:")) {
      node.setAttribute("srcset", node.getAttribute("srcset").split(",").map(candidate => {
        const [url, ...descriptor] = candidate.trim().split(/\s+/);
        return [localReference(url, baseUrl, currentPath, paths, absolute), ...descriptor].join(" ");
      }).join(", "));
    }
    if (node.hasAttribute("style")) node.setAttribute("style", rewriteCss(node.getAttribute("style"), baseUrl, currentPath, paths, absolute));
    if (node.tagName === "STYLE") node.textContent = rewriteCss(node.textContent, baseUrl, currentPath, paths, absolute);
  }
  return "<!doctype html>\n" + document.documentElement.outerHTML;
}

export function contentBytes(content, encoding) {
  if (!encoding) return encoder.encode(content);
  if (encoding !== "base64") throw new Error("不支持的内容编码：" + encoding);
  const binary = atob(content), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1;
  return n >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 255] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}

// Standard ZIP with UTF-8 paths and stored entries; no external library or server is needed.
export function makeZip(files) {
  if (files.length > 65535) throw new Error("ZIP 文件条目过多。");
  const parts = [], directory = [];
  let offset = 0, directorySize = 0;
  const now = new Date();
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  const date = Math.max(0, Math.min(127, now.getFullYear() - 1980)) << 9 | now.getMonth() + 1 << 5 | now.getDate();
  for (const { path, bytes } of files) {
    const name = encoder.encode(path);
    if (name.length > 65535 || bytes.length > 0xffffffff || offset + bytes.length + name.length + 30 > 0xffffffff)
      throw new Error("文件超过此简单版 ZIP 的大小限制。");
    const crc = crc32(bytes), local = new Uint8Array(30), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, 0x800, true);
    l.setUint16(10, time, true); l.setUint16(12, date, true); l.setUint32(14, crc, true);
    l.setUint32(18, bytes.length, true); l.setUint32(22, bytes.length, true); l.setUint16(26, name.length, true);
    parts.push(local, name, bytes);
    const central = new Uint8Array(46), c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
    c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    directory.push(central, name);
    directorySize += central.length + name.length;
    offset += local.length + name.length + bytes.length;
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, directorySize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], { type: "application/zip" });
}
