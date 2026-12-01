import { DOMParser } from "linkedom";
import { parse } from "acorn";
import { ancestor } from "acorn-walk";
import { normalizeUrl } from "./collector.js";

const assetPattern = /\.(?:m?js|cjs|css|wasm|json|png|jpe?g|webp|gif|svg|ico|avif|bmp|woff2?|ttf|otf|eot|mp3|ogg|wav|mp4|webm|glb|gltf|bin)(?:[?#][^\s]*)?$/i;

export function kindOf(entry) {
  const mime = (entry.mime || "").split(";")[0].toLowerCase();
  const path = new URL(entry.url).pathname;
  if (mime === "text/html" || mime === "application/xhtml+xml" || entry.type === "document") return "html";
  if (mime === "text/css" || /\.css$/i.test(path)) return "css";
  if (/javascript|ecmascript/.test(mime) || /\.(?:m?js|cjs)$/i.test(path)) return "js";
  if (mime === "application/json" || /\.json$/i.test(path)) return "json";
  return "binary";
}

function resolve(value, base) {
  if (typeof value !== "string" || !value.trim() || /^(?:#|data:|blob:|javascript:|mailto:|tel:)/i.test(value.trim())) return null;
  try { return normalizeUrl(new URL(value, base).href); } catch { return null; }
}

export function cssReferences(text, base) {
  const refs = [];
  for (const match of text.matchAll(/url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s)'"\r\n]+))\s*\)|@import\s+["']([^"']+)["']/gi)) {
    const url = resolve(match[1] ?? match[2] ?? match[3] ?? match[4], base);
    if (url) refs.push(url);
  }
  return refs;
}

export function htmlReferences(text, pageUrl) {
  const doc = new DOMParser().parseFromString(text, "text/html");
  const base = resolve(doc.querySelector("base[href]")?.getAttribute("href"), pageUrl) || pageUrl;
  const refs = [];
  const add = value => { const url = resolve(value, base); if (url) refs.push(url); };
  for (const node of doc.querySelectorAll("script[src],img,source,video,audio,iframe[src],embed[src],object[data],link[href],image,use")) {
    if (node.tagName === "LINK" && !/stylesheet|icon|preload|modulepreload|manifest/i.test(node.getAttribute("rel") || "")) continue;
    for (const key of ["src", "poster", "data", "href", "xlink:href", "data-src"]) add(node.getAttribute(key));
    const srcset = node.getAttribute("srcset") || node.getAttribute("data-srcset");
    if (srcset && !srcset.includes("data:")) for (const part of srcset.split(",")) add(part.trim().split(/\s+/)[0]);
  }
  for (const node of doc.querySelectorAll("style,[style]")) refs.push(...cssReferences(node.tagName === "STYLE" ? node.textContent : node.getAttribute("style"), base));
  return [...new Set(refs)];
}

// Vite 的依赖表相对站点根目录；一般模块导入相对脚本文件。
export function scriptReferences(text, scriptUrl, pageUrl) {
  let tree;
  try { tree = parse(text, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true }); }
  catch { return { references: [], parseFailed: true }; }
  const references = [];
  ancestor(tree, {
    Literal(node, _state, parents) {
      if (typeof node.value !== "string") return;
      const value = node.value;
      const parent = parents.at(-2);
      const isImport = parent?.type === "ImportExpression" || parent?.type === "ImportDeclaration" ||
        parent?.type === "ExportAllDeclaration" || parent?.type === "ExportNamedDeclaration";
      const pathLike = /^(?:https?:\/\/|\/|\.\.?\/|assets\/|static\/|fonts\/|images\/|data\/)/i.test(value);
      const fetchArgument = parent?.type === "CallExpression" && parent.callee?.name === "fetch" && parent.arguments[0] === node;
      const moduleUrl = parent?.type === "NewExpression" && parent.callee?.name === "URL" && parent.arguments[0] === node;
      if (!isImport && (!assetPattern.test(value) || !pathLike && !fetchArgument && !moduleUrl)) return;
      if (isImport && !pathLike) return; // 裸模块名称由 import map / 已加载的网络记录处理。
      const viteTable = parents.some(p => p.type === "VariableDeclarator" && p.id?.name === "__vite__mapDeps");
      const siteRelative = viteTable || fetchArgument || /^(?:assets|static|fonts|images|data)\//.test(value);
      const base = siteRelative ? new URL(".", pageUrl).href : scriptUrl;
      const url = resolve(value, base);
      if (url) references.push({ url, value, start: node.start, end: node.end, viteTable });
    }
  });
  return { references, parseFailed: false };
}

export function jsonReferences(text, url) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const refs = new Set(), stack = [data];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string" && /^(?:https?:\/\/|\/|\.\.?\/)/.test(value) && assetPattern.test(value)) {
      const target = resolve(value, url); if (target) refs.add(target);
    } else if (value && typeof value === "object") stack.push(...Object.values(value));
  }
  return [...refs];
}

export function rewriteScript(text, refs, paths) {
  for (const ref of [...refs].sort((a, b) => b.start - a.start)) {
    const local = paths.get(ref.url);
    if (!local) continue;
    const hash = new URL(ref.value, ref.url).hash;
    const value = (ref.viteTable ? "" : "/") + local.split("/").map(encodeURIComponent).join("/") + hash;
    text = text.slice(0, ref.start) + JSON.stringify(value) + text.slice(ref.end);
  }
  return text;
}
