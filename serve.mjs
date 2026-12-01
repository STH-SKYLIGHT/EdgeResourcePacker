import http from "node:http";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";

export async function startServer(directory, port = 0) {
  const root = path.resolve(directory);
  const manifest = JSON.parse(await readFile(path.join(root, "export-manifest.json"), "utf8"));
  const byPath = new Map(manifest.files.map(file => ["/" + file.path, file]));
  const byUrl = new Map(manifest.files.map(file => [file.url, file]));
  for (const [alias, target] of Object.entries(manifest.aliases || {})) if (byUrl.has(target)) byUrl.set(alias, byUrl.get(target));
  const mappings = JSON.stringify(Object.fromEntries([...byUrl].map(([url, file]) => [url, "/" + file.path.split("/").map(encodeURIComponent).join("/")])));
  const replayScript = `(() => {
    const mapping = ${mappings};
    const remap = (value, method) => {
      if (!['GET','HEAD'].includes(String(method || 'GET').toUpperCase())) return value;
      try { const url = new URL(value, location.href); url.hash = ''; return mapping[url.href] || value; } catch { return value; }
    };
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
      const url = input instanceof Request ? input.url : String(input);
      const local = remap(url, init?.method || (input instanceof Request ? input.method : 'GET'));
      if (local !== url) input = input instanceof Request ? new Request(new URL(local, location.href), input) : local;
      return originalFetch.call(this, input, init);
    };
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) { return open.call(this, method, remap(String(url), method), ...rest); };
  })();`;
  const server = http.createServer(async (request, response) => {
    try {
      if (!["GET", "HEAD"].includes(request.method)) { response.writeHead(405).end(); return; }
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === "/__resource_packer__/replay.js") {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(replayScript); return;
      }
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === "/") pathname = "/" + manifest.entryFile;
      let record = byPath.get(pathname) || byUrl.get(new URL(url.pathname + url.search, manifest.pageUrl).href);
      if (!record && !path.extname(pathname) && request.headers.accept?.includes("text/html")) record = byPath.get("/" + manifest.entryFile);
      if (!record) { response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("资源未被归档"); return; }
      const file = path.resolve(root, record.path);
      const relative = path.relative(root, file);
      if (relative.startsWith("..") || path.isAbsolute(relative)) { response.writeHead(403).end(); return; }
      const info = await stat(file);
      let body;
      if (/text\/html|application\/xhtml/.test(record.mime)) {
        const html = await readFile(file, "utf8");
        const bootstrap = '<script src="/__resource_packer__/replay.js"></script>';
        body = Buffer.from(/<head[\s>]/i.test(html) ? html.replace(/<head[^>]*>/i, match => match + bootstrap) : bootstrap + html);
      }
      response.writeHead(200, {
        "Content-Type": record.mime || "application/octet-stream",
        "Content-Length": body ? body.length : info.size,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*"
      });
      if (request.method === "HEAD") response.end();
      else if (body) response.end(body);
      else createReadStream(file).on("error", () => response.destroy()).pipe(response);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return { server, manifest, url: `http://127.0.0.1:${server.address().port}/` };
}
