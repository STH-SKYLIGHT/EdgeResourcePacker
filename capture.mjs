import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, rm, mkdtemp } from "node:fs/promises";
import { chromium } from "playwright-core";
import { DOMParser } from "linkedom";
import { allocatePaths, rewriteCss, rewriteHtml, makeZip } from "./archive.js";
import { normalizeUrl } from "./collector.js";
import { kindOf, htmlReferences, cssReferences, scriptReferences, rewriteScript, jsonReferences } from "./dependencies.mjs";
import { startServer } from "./serve.mjs";

const MiB = 1024 * 1024;
globalThis.DOMParser = DOMParser;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function launch(options, temporary) {
  return chromium.launch({
    ...(options.browser ? { executablePath: path.resolve(options.browser) } : { channel: options.channel || "msedge" }),
    headless: true,
    timeout: 30000,
    downloadsPath: temporary,
    env: { ...process.env, TMP: temporary, TEMP: temporary, TMPDIR: temporary }
  });
}

export async function capture(options) {
  const source = normalizeUrl(options.url);
  if (!source) throw new Error("需要一个 http 或 https 网页地址。");
  const output = path.resolve(options.out);
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length && !options.resume) throw new Error("输出文件夹不是空的，请换一个目录或用 --resume 继续已有归档。");
  const tempRoot = path.resolve(options.temp || path.join(output, "..", ".browser-temp"));
  await mkdir(tempRoot, { recursive: true });
  const temporary = await mkdtemp(path.join(tempRoot, "capture-"));
  const entries = new Map(), aliases = new Map(), failures = new Map(), attempted = new Set();
  const discovered = new Map(), warnings = [], pending = new Set(), pages = [];
  const maxFiles = options.maxFiles || 2000, maxBytes = (options.maxMb || 300) * MiB;
  const maxFile = (options.maxFileMb || 40) * MiB, timeout = options.timeout || 30000;
  let total = 0, finalUrl = source, browser;
  if (options.resume) {
    const old = JSON.parse(await readFile(path.join(output, "export-manifest.json"), "utf8"));
    if (old.requestedUrl !== source) throw new Error("续抓地址与旧归档不一致。");
    for (const file of old.files) {
      const name = path.resolve(output, file.originalPath || file.path);
      const relative = path.relative(output, name);
      if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("归档路径不合法。");
      const bytes = await readFile(name);
      if (digest(bytes) !== file.originalSha256) throw new Error("原始归档内容已更改：" + file.path);
      entries.set(file.url, { url: file.url, bytes, mime: file.mime, via: file.via, type: "resumed" });
      total += bytes.length;
    }
    for (const [alias, target] of Object.entries(old.aliases || {})) aliases.set(alias, target);
    pages.push(...old.pages);
  }
  const allowed = url => !!url && (!options.sameOrigin || new URL(url).origin === new URL(source).origin);
  const addFailure = (url, reason) => { if (!entries.has(url)) failures.set(url, { url, reason }); };
  function save(url, bytes, mime, type, via) {
    url = normalizeUrl(url);
    if (!allowed(url) || entries.has(url)) return;
    if (entries.size >= maxFiles || bytes.length > maxFile || total + bytes.length > maxBytes) {
      addFailure(url, "超过文件数、单文件或总容量限制"); return;
    }
    total += bytes.length;
    entries.set(url, { url, bytes, mime: mime || "application/octet-stream", type, via });
    failures.delete(url);
  }
  function enqueue(url, from) {
    if (!allowed(url) || entries.has(url) || attempted.has(url)) return;
    if (discovered.size >= maxFiles * 4) { if (!warnings.includes("依赖发现达到上限")) warnings.push("依赖发现达到上限"); return; }
    if (!discovered.has(url)) discovered.set(url, from);
  }
  async function drain() { while (pending.size) await Promise.allSettled([...pending]); }

  try {
    browser = await launch(options, temporary);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", route => {
      const request = route.request();
      if (!["GET", "HEAD"].includes(request.method())) return route.abort();
      return route.continue();
    });
    context.on("response", response => {
      const task = (async () => {
        const request = response.request(), url = normalizeUrl(response.url());
        if (request.method() !== "GET" || !allowed(url) || entries.has(url)) return;
        if (response.status() === 206 || response.status() === 204) return;
        if (response.status() < 200 || response.status() >= 300) { if (response.status() >= 400) addFailure(url, `HTTP ${response.status()}`); return; }
        const headers = response.headers();
        if (+headers["content-length"] > maxFile) { addFailure(url, "单文件超过限制"); return; }
        try {
          save(url, await response.body(), headers["content-type"], request.resourceType(), "browser");
          let previous = request.redirectedFrom();
          while (previous) { aliases.set(normalizeUrl(previous.url()), url); previous = previous.redirectedFrom(); }
        } catch (error) { addFailure(url, error.message); enqueue(url, "browser-response-retry"); }
      })();
      pending.add(task);
      void task.finally(() => pending.delete(task));
    });
    const page = await context.newPage();
    page.on("pageerror", error => { if (warnings.length < 80) warnings.push("原站脚本错误：" + error.message); });
    async function visit(url) {
      console.log("加载页面：" + url);
      try { await page.goto(url, { waitUntil: "domcontentloaded", timeout }); }
      catch (error) { warnings.push("页面导航：" + error.message); }
      await page.waitForTimeout(options.wait || 4000);
      if (options.scroll !== false) {
        for (let i = 0; i < 12; i++) {
          const done = await page.evaluate(() => {
            window.scrollBy(0, innerHeight * .8);
            return scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
          });
          await page.waitForTimeout(180);
          if (done) break;
        }
        await page.evaluate(() => scrollTo(0, 0));
      }
      for (const selector of options.click || []) {
        try { await page.locator(selector).first().click({ timeout: 3000 }); await page.waitForTimeout(600); }
        catch (error) { warnings.push(`未能点击 ${selector}：${error.message}`); }
      }
      await page.waitForTimeout(600);
      const current = normalizeUrl(page.url());
      if (!current) throw new Error("页面未成功打开，无法获取入口。");
      const html = await page.content();
      pages.push({ url: current, title: await page.title() });
      for (const dependency of htmlReferences(html, current)) enqueue(dependency, current);
      const rendered = `rendered-${pages.length}.html`;
      await writeFile(path.join(output, rendered), html);
      await page.screenshot({ path: path.join(output, `preview-${pages.length}.png`), timeout: 15000 }).catch(error => warnings.push("截图：" + error.message));
      await drain();
      return current;
    }
    finalUrl = await visit(source);
    for (const extra of options.visit || []) await visit(new URL(extra, finalUrl).href);
    await drain();
    if (!entries.has(finalUrl)) enqueue(finalUrl, "entry");

    const scanned = new Set();
    function discover() {
      for (const entry of entries.values()) {
        if (scanned.has(entry.url)) continue;
        scanned.add(entry.url);
        const kind = kindOf(entry);
        if (kind === "binary") continue;
        const text = entry.bytes.toString("utf8");
        let refs = [];
        if (kind === "html") refs = htmlReferences(text, entry.url);
        else if (kind === "css") refs = cssReferences(text, entry.url);
        else if (kind === "json") refs = jsonReferences(text, entry.url);
        else if (kind === "js") {
          const result = scriptReferences(text, entry.url, finalUrl);
          entry.scriptRefs = result.references;
          if (result.parseFailed) warnings.push("脚本语法未识别，保留原文：" + entry.url);
          refs = result.references.map(ref => ref.url);
          if (options.sourceMaps) for (const match of text.matchAll(/[#@]\s*sourceMappingURL=([^\s*]+)/g)) {
            try { const url = normalizeUrl(new URL(match[1], entry.url).href); if (url) refs.push(url); } catch {}
          }
        }
        for (const url of refs) enqueue(url, entry.url);
      }
    }
    async function fetchDependency(url) {
      attempted.add(url);
      let response;
      try {
        response = await context.request.get(url, { timeout, headers: { Referer: finalUrl }, maxRedirects: 8 });
        if (!response.ok() || response.status() === 206 || response.status() === 204) throw new Error(`HTTP ${response.status()}`);
        const headers = response.headers();
        if (+headers["content-length"] > maxFile) throw new Error("单文件超过限制");
        const bytes = await response.body(), target = normalizeUrl(response.url());
        if (/text\/html/.test(headers["content-type"] || "") && /\.[a-z0-9]+$/i.test(new URL(url).pathname) && !/\.html?$/i.test(new URL(url).pathname))
          throw new Error("服务器返回 HTML 回退页，并非所请求资源");
        save(target, bytes, headers["content-type"], "dependency", "dependency");
        if (target !== url) aliases.set(url, target);
      } catch (error) { addFailure(url, error.message); }
      finally { await response?.dispose(); }
    }
    for (let round = 0; round < 24; round++) {
      discover();
      const queue = [...discovered.keys()].filter(url => !entries.has(url) && !attempted.has(url));
      if (!queue.length || entries.size >= maxFiles || total >= maxBytes) break;
      console.log(`补抓第 ${round + 1} 轮：${queue.length} 项；已有 ${entries.size} 项 / ${(total / MiB).toFixed(1)} MiB`);
      let next = 0;
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < queue.length && entries.size < maxFiles && total < maxBytes) await fetchDependency(queue[next++]);
      }));
    }
    await drain();
    await context.close();
    const saved = [...entries.values()].sort((a, b) => a.url.localeCompare(b.url));
    const paths = await allocatePaths(saved);
    for (const [alias, target] of aliases) if (paths.has(target)) paths.set(alias, paths.get(target));
    const entryFile = paths.get(finalUrl);
    if (!entryFile) throw new Error("未取得入口 HTML，请查看目标网站连接情况。");
    const records = [], filesForZip = [];
    for (const entry of saved) {
      const local = paths.get(entry.url), kind = kindOf(entry), original = entry.bytes;
      let bytes = original;
      try {
        const text = kind === "binary" ? "" : original.toString("utf8");
        if (kind === "html") bytes = Buffer.from(rewriteHtml(text, entry.url, local, paths, true));
        else if (kind === "css") bytes = Buffer.from(rewriteCss(text, entry.url, local, paths, true));
        else if (kind === "js") bytes = Buffer.from(rewriteScript(text, entry.scriptRefs || [], paths));
      } catch (error) { warnings.push(`引用改写失败 ${entry.url}：${error.message}`); }
      await mkdir(path.dirname(path.join(output, local)), { recursive: true });
      await writeFile(path.join(output, local), bytes);
      let originalPath;
      if (!bytes.equals(original)) {
        originalPath = "originals/" + local;
        await mkdir(path.dirname(path.join(output, originalPath)), { recursive: true });
        await writeFile(path.join(output, originalPath), original);
      }
      records.push({ url: entry.url, path: local, mime: entry.mime, bytes: bytes.length, via: entry.via,
        sha256: digest(bytes), originalSha256: digest(original), ...(originalPath ? { originalPath } : {}) });
      if (options.zip) {
        filesForZip.push({ path: local, bytes });
        if (originalPath) filesForZip.push({ path: originalPath, bytes: original });
      }
    }
    for (const url of discovered.keys()) if (!paths.has(url) && !failures.has(url)) addFailure(url, "未完成：达到递归或容量限制");
    const manifest = { version: 2, exportedAt: new Date().toISOString(), pageUrl: finalUrl, requestedUrl: source, entryFile,
      pages, aliases: Object.fromEntries(aliases), bytes: total, files: records, failures: [...failures.values()], warnings,
      limits: { maxFiles, maxBytes, maxFile }, browser: "isolated-headless", rewriteReferences: true };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
    await writeFile(path.join(output, "export-manifest.json"), manifestBytes);
    const info = `公开网页前端归档\n入口：${entryFile}\n成功 ${records.length} 项，失败/跳过 ${failures.size} 项。\n\n` +
      `使用 EdgeResourcePacker：node cli.mjs serve --dir "${output}" --port 8000\n` +
      "然后访问 http://127.0.0.1:8000/ 。不要双击 HTML，模块与 WASM 需要 HTTP。\n" +
      "site/ 为改写静态引用的副本；originals/ 保留被改写文件的原始响应；rendered-*.html 是加载后的 DOM 快照。\n" +
      "未改写的文件本身就是原始响应。资源清单、SHA-256、失败和脚本错误见 export-manifest.json。\n" +
      "仅取得公开前端，不包含服务端源码。远程 API、需登录资源与运行时拼接的未知资源可能仍依赖原站。\n";
    await writeFile(path.join(output, "打开说明.txt"), info);
    if (options.zip) {
      filesForZip.push({ path: "export-manifest.json", bytes: manifestBytes }, { path: "打开说明.txt", bytes: Buffer.from(info) });
      await writeFile(output + ".zip", Buffer.from(await makeZip(filesForZip).arrayBuffer()));
    }
    console.log(JSON.stringify({ output, entryFile, resources: records.length, MiB: +(total / MiB).toFixed(2), failures: failures.size }));
  } finally {
    await browser?.close();
    await rm(temporary, { recursive: true, force: true });
  }
  if (options.verify) await verify({ ...options, dir: output });
}

export async function verify(options) {
  const directory = path.resolve(options.dir);
  const temporaryRoot = path.resolve(options.temp || path.join(directory, "..", ".browser-temp"));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(path.join(temporaryRoot, "verify-"));
  const host = await startServer(directory), missing = [], external = [], errors = [];
  let browser;
  try {
    browser = await launch(options, temporary);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    await context.route("**/*", route => {
      const url = route.request().url();
      if (new URL(url).origin !== new URL(host.url).origin) { external.push(url); return route.abort(); }
      return route.continue();
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push({ page: page.url(), message: error.message, stack: error.stack }));
    page.on("response", response => { if (response.status() >= 400) missing.push(response.url()); });
    await page.goto(host.url, { waitUntil: "domcontentloaded", timeout: options.timeout || 30000 });
    await page.waitForTimeout(options.wait || 5000);
    const title = await page.title(), text = (await page.locator("body").innerText()).slice(0, 12000);
    await page.screenshot({ path: path.join(directory, "preview-offline.png"), timeout: 15000 });
    const checkedPages = [{ url: host.url, title, textLength: text.length }];
    for (const extra of options.visit || []) {
      const local = new URL(extra, host.url); local.host = new URL(host.url).host; local.protocol = "http:";
      await page.goto(local.href, { waitUntil: "domcontentloaded", timeout: options.timeout || 30000 });
      await page.waitForTimeout(options.wait || 4000);
      const pageText = await page.locator("body").innerText();
      checkedPages.push({ url: local.href, title: await page.title(), textLength: pageText.length, text: pageText.slice(0, 5000) });
      await page.screenshot({ path: path.join(directory, `preview-offline-${checkedPages.length}.png`), timeout: 15000 });
    }
    const result = { title, text, checkedPages, localMissing: [...new Set(missing)], blockedRemoteRequests: [...new Set(external)], scriptErrors: [...new Set(errors)] };
    await writeFile(path.join(directory, "offline-check.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ offline: true, title, textLength: text.length, localMissing: result.localMissing.length,
      blockedRemote: result.blockedRemoteRequests.length, scriptErrors: result.scriptErrors.length }));
  } finally {
    await browser?.close();
    await new Promise(resolve => host.server.close(resolve));
    await rm(temporary, { recursive: true, force: true });
  }
}
