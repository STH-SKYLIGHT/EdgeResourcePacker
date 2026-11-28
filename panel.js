import { Collector, readContent } from "./collector.js";
import { allocatePaths, contentBytes, makeZip, rewriteCss, rewriteHtml, safePart } from "./archive.js";

const $ = id => document.getElementById(id);
const MAX_FILE = 32 * 1024 * 1024, MAX_TOTAL = 200 * 1024 * 1024;
let busy = false, renderTimer, downloadUrl;
const collector = new Collector(chrome.devtools, () => {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 120);
});

function render() {
  const entries = collector.snapshot($("thirdParty").checked);
  $("summary").textContent = `${entries.length} 项资源 · ${collector.pageUrl ? new URL(collector.pageUrl).host : "等待页面地址"}` +
    (collector.truncated ? " · 已达到 5000 项上限" : "");
  $("export").disabled = busy || !entries.length;
  const rows = document.createDocumentFragment();
  for (const entry of entries.slice(0, 250)) {
    const row = document.createElement("tr"), type = document.createElement("td"), url = document.createElement("td");
    type.textContent = entry.mime || entry.type || "资源";
    type.title = type.textContent;
    url.textContent = url.title = entry.url;
    row.append(type, url);
    rows.append(row);
  }
  if (entries.length > 250) {
    const row = document.createElement("tr"), cell = document.createElement("td");
    cell.colSpan = 2;
    cell.textContent = `列表仅预览前 250 项，导出包含全部 ${entries.length} 项。`;
    row.append(cell); rows.append(row);
  }
  $("resources").replaceChildren(rows);
}

function setBusy(value) {
  busy = value;
  for (const id of ["scan", "reload", "export", "preserve", "thirdParty", "rewrite"]) $(id).disabled = value;
  if (!value) render();
}

async function exportZip() {
  if (busy) return;
  const entries = collector.snapshot($("thirdParty").checked), pageUrl = collector.pageUrl;
  if (!entries.length) return;
  const generation = collector.generation, rewrite = $("rewrite").checked;
  const saved = [], failures = [];
  let next = 0, completed = 0, total = 0;
  setBusy(true);
  try {
    async function worker() {
      while (next < entries.length) {
        if (collector.generation !== generation) return;
        const entry = entries[next++];
        try {
          const { content, encoding } = await readContent(entry);
          const estimatedSize = encoding === "base64" ? Math.ceil(content.length * .75) : content.length;
          if (estimatedSize > MAX_FILE) throw new Error("单文件超过 32 MiB，已跳过。");
          const bytes = contentBytes(content, encoding);
          if (bytes.length > MAX_FILE) throw new Error("单文件超过 32 MiB，已跳过。");
          if (total + bytes.length > MAX_TOTAL) throw new Error("累计内容超过 200 MiB，已跳过。");
          total += bytes.length;
          saved.push({ ...entry, bytes });
        } catch (error) { failures.push({ url: entry.url, reason: error.message }); }
        $("status").textContent = `读取 ${++completed}/${entries.length}，已取得 ${(total / 1048576).toFixed(1)} MiB…`;
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
    if (collector.generation !== generation) throw new Error("导出期间网页发生跳转，请等待页面稳定后重新打包。");
    if (!saved.length) throw new Error("没有取得可导出的内容，请刷新网页后重试。");
    saved.sort((a, b) => a.url.localeCompare(b.url));
    const paths = await allocatePaths(saved);
    const files = [], records = [], decoder = new TextDecoder("utf-8", { fatal: true });
    for (const entry of saved) {
      const path = paths.get(entry.url);
      let bytes = entry.bytes, note;
      if (rewrite) {
        try {
          const mime = (entry.mime || "").split(";")[0];
          const html = mime === "text/html" || entry.type === "document" || /\.html?$/i.test(path);
          const css = mime === "text/css" || entry.type === "stylesheet" || /\.css$/i.test(path);
          if (html || css) {
            const text = decoder.decode(bytes);
            const converted = html ? rewriteHtml(text, entry.url, path, paths) : rewriteCss(text, entry.url, path, paths);
            const replacement = new TextEncoder().encode(converted);
            if (total - bytes.length + replacement.length > MAX_TOTAL) throw new Error("引用改写后超过大小限制");
            total += replacement.length - bytes.length;
            bytes = replacement;
          }
        } catch (error) { note = "保留原内容，未改写引用：" + error.message; }
      }
      files.push({ path, bytes });
      records.push({ url: entry.url, path, bytes: bytes.length, mime: entry.mime || "", ...(note ? { note } : {}) });
      entry.bytes = null;
    }
    const index = {
      exportedAt: new Date().toISOString(), pageUrl, entryFile: paths.get(pageUrl) || null,
      rewriteReferences: rewrite, collectorLimitReached: collector.truncated,
      files: records, failures
    };
    const info = `网页资源打包\n\n页面：${pageUrl}\n入口：${index.entryFile || "请在 site 目录查找 HTML 文件"}\n成功：${records.length} 项；失败：${failures.length} 项。\n\n` +
      "仅包含浏览器提供的资源。资源网址与失败原因见 export-manifest.json。\n" +
      "这是前端资源副本，不包含后台源码。API、登录、动态 JS 导入、未加载文件及视频分片可能不完整。\n" +
      "简单页面可直接打开 HTML；包含模块脚本的页面通常需要本地 HTTP 服务。\n" +
      "可在此文件夹运行 python -m http.server 8000 --bind 127.0.0.1，然后通过 localhost:8000 访问入口。\n" +
      "ZIP 使用存储模式，不额外压缩。网址或资源可能包含页面中的个人信息，请按需保管。\n";
    files.push({ path: "export-manifest.json", bytes: new TextEncoder().encode(JSON.stringify(index, null, 2)) });
    files.push({ path: "打开说明.txt", bytes: new TextEncoder().encode(info) });
    $("status").textContent = "正在打包 ZIP…";
    await new Promise(resolve => setTimeout(resolve, 0));
    const zip = makeZip(files);
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    const thisUrl = downloadUrl = URL.createObjectURL(zip);
    const link = document.createElement("a");
    link.href = thisUrl;
    link.download = safePart(pageUrl ? new URL(pageUrl).host : "web-resources") + "_" + Date.now() + ".zip";
    document.body.append(link);
    link.click(); link.remove();
    setTimeout(() => { URL.revokeObjectURL(thisUrl); if (downloadUrl === thisUrl) downloadUrl = null; }, 60000);
    $("status").textContent = `已发起 ZIP 下载：${records.length} 项，${(zip.size / 1048576).toFixed(1)} MiB。` +
      (failures.length ? `另有 ${failures.length} 项未取得，原因见压缩包内清单。` : "");
  } catch (error) { $("status").textContent = "导出失败：" + error.message; }
  finally { setBusy(false); }
}

$("scan").addEventListener("click", () => { collector.scan(); $("status").textContent = "已请求更新资源列表。"; });
$("reload").addEventListener("click", () => {
  $("status").textContent = "正在刷新网页；加载完成后可滚动页面，再点击打包。";
  chrome.devtools.inspectedWindow.reload({ ignoreCache: true });
});
$("preserve").addEventListener("change", () => { collector.preserve = $("preserve").checked; });
$("thirdParty").addEventListener("change", render);
$("export").addEventListener("click", exportZip);
window.addEventListener("unload", () => { collector.stop(); if (downloadUrl) URL.revokeObjectURL(downloadUrl); });
collector.start();
