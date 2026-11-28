export const MAX_RESOURCES = 5000;

export function normalizeUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.hash = "";
    return url.href;
  } catch { return null; }
}

export class Collector {
  constructor(devtools, changed = () => {}) {
    this.devtools = devtools;
    this.changed = changed;
    this.entries = new Map();
    this.pageUrl = "";
    this.preserve = false;
    this.generation = 0;
    this.truncated = false;
    this.onRequest = request => this.addRequest(request);
    this.onNavigate = url => {
      this.generation++;
      if (!this.preserve) {
        this.entries.clear();
        this.truncated = false;
      }
      this.pageUrl = normalizeUrl(url) || "";
      this.changed();
      this.scan();
    };
  }

  start() {
    this.devtools.network.onRequestFinished.addListener(this.onRequest);
    this.devtools.network.onNavigated.addListener(this.onNavigate);
    this.scan();
  }

  stop() {
    this.devtools.network.onRequestFinished.removeListener(this.onRequest);
    this.devtools.network.onNavigated.removeListener(this.onNavigate);
  }

  add(url, source, mime = "", type = "", priority = 0) {
    const key = normalizeUrl(url);
    if (!key || typeof source.getContent !== "function") return;
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= MAX_RESOURCES) { this.truncated = true; this.changed(); return; }
      entry = { url: key, mime, type, sources: [] };
      this.entries.set(key, entry);
    }
    if (mime) entry.mime = mime;
    if (type) entry.type = type;
    entry.sources = entry.sources.filter(s => s.priority !== priority);
    entry.sources.push({ source, priority });
    entry.sources.sort((a, b) => b.priority - a.priority);
    this.changed();
  }

  addRequest(request) {
    if ((request.request?.method || "GET") !== "GET") return;
    const status = request.response?.status;
    // A redirect or failed response is not the resource body at the destination URL.
    if (!((status >= 200 && status < 300 && status !== 204 && status !== 206) || status === 304)) return;
    this.add(request.request?.url, request, request.response?.content?.mimeType,
      request._resourceType || "请求", 1);
  }

  scan() {
    const generation = this.generation;
    this.devtools.inspectedWindow.getResources(resources => {
      if (generation !== this.generation) return;
      for (const resource of resources || []) this.add(resource.url, resource, "", resource.type);
    });
    this.devtools.network.getHAR(har => {
      if (generation !== this.generation) return;
      const entries = har?.entries || [];
      if (!this.pageUrl) {
        const document = entries.find(e => e._resourceType === "document" && normalizeUrl(e.request?.url));
        if (document) this.pageUrl = normalizeUrl(document.request.url);
      }
      for (const request of entries) this.addRequest(request);
    });
    // Read only the top document URL; no page code is injected or modified.
    this.devtools.inspectedWindow.eval("location.href", (value, error) => {
      if (generation !== this.generation || error) return;
      this.pageUrl = normalizeUrl(value) || "";
      this.changed();
    });
  }

  snapshot(includeThirdParty) {
    const origin = this.pageUrl ? new URL(this.pageUrl).origin : null;
    return [...this.entries.values()]
      .filter(e => includeThirdParty || origin && new URL(e.url).origin === origin)
      .map(e => ({ ...e, sources: [...e.sources] }));
  }
}

export async function readContent(entry, timeout = 8000) {
  for (const { source } of entry.sources) {
    const result = await new Promise(resolve => {
      let settled = false;
      const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => finish(null), timeout);
      try {
        source.getContent((content, encoding) => {
          const error = globalThis.chrome?.runtime?.lastError;
          finish(!error && typeof content === "string" ? { content, encoding: encoding || "" } : null);
        });
      } catch { finish(null); }
    });
    if (result) return result;
  }
  throw new Error("浏览器未提供内容或读取超时；请打开此面板后刷新网页再试。");
}
