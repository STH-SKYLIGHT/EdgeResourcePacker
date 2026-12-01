import test from "node:test";
import assert from "node:assert/strict";
import { htmlReferences, cssReferences, scriptReferences, rewriteScript, jsonReferences } from "../dependencies.mjs";
import { allocatePaths, rewriteHtml, rewriteCss } from "../archive.js";
import { DOMParser } from "linkedom";

test("发现 HTML / CSS 引用，尊重 base，不抓导航和 data URI", () => {
  const html = '<html><head><base href="/static/"><link rel="stylesheet" href="a.css"></head><body><img data-src="one.png" srcset="two.png 1x, three.png 2x"><a href="/logout">link</a><style>.x{background:url(bg.svg)}</style></body></html>';
  assert.deepEqual(new Set(htmlReferences(html, "https://example.test/page")), new Set([
    "https://example.test/static/a.css", "https://example.test/static/one.png", "https://example.test/static/two.png",
    "https://example.test/static/three.png", "https://example.test/static/bg.svg"
  ]));
  assert.deepEqual(cssReferences('@import "a.css";b{src:url(../f.woff2);background:url(data:image/png;base64,abc)}', 'https://example.test/css/main.css'),
    ["https://example.test/css/a.css", "https://example.test/f.woff2"]);
});

test("静态/动态模块、Vite 依赖表和转义字符串正确发现并改写", async () => {
  const source = 'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/lazy.js"])))=>i.map(i=>d[i]);import "./core.js"; const load=()=>import("./lazy.js"); const image="/img/a\\u002epng"; const untouched="hello";';
  const { references, parseFailed } = scriptReferences(source, "https://example.test/assets/main.js", "https://example.test/");
  assert.equal(parseFailed, false);
  assert.deepEqual(new Set(references.map(ref => ref.url)), new Set([
    "https://example.test/assets/lazy.js", "https://example.test/assets/core.js", "https://example.test/img/a.png"
  ]));
  const paths = await allocatePaths([...new Set(references.map(ref => ref.url))].map(url => ({ url })));
  const rewritten = rewriteScript(source, references, paths);
  assert.match(rewritten, /m\.f=\["site\/https_example.test\/assets\/lazy.js"\]/);
  assert.match(rewritten, /import\("\/site\/https_example.test\/assets\/lazy.js"\)/);
  assert.match(rewritten, /const untouched="hello"/);
});

test("保留不完整/未知脚本语法并报告，不破坏源文件", () => {
  assert.equal(scriptReferences("function (", "https://example.test/a.js", "https://example.test/").parseFailed, true);
});

test("跳过下载文件名与扩展名常量；数据文件采用页面相对路径", () => {
  const text = 'const file="result.png", accept=".jpg,.png", data="data/operator.json"; fetch("config.json"); new URL("shader.wasm",import.meta.url);';
  assert.deepEqual(scriptReferences(text, 'https://example.test/assets/a.js', 'https://example.test/').references.map(ref => ref.url), [
    'https://example.test/data/operator.json', 'https://example.test/config.json', 'https://example.test/assets/shader.wasm'
  ]);
  assert.deepEqual(new Set(jsonReferences('{"items":[{"src":"/a.png"},{"url":"https://cdn.test/b.webp"},{"exportName":"save.png"}]}', 'https://example.test/api/items')),
    new Set(['https://example.test/a.png', 'https://cdn.test/b.webp']));
});

test("查询参数以及文件/目录名称冲突有不同输出路径", async () => {
  const urls = ["https://example.test/a", "https://example.test/a/b.js", "https://example.test/x.png?q=1", "https://example.test/x.png?q=2"];
  const paths = await allocatePaths(urls.map(url => ({ url })));
  assert.equal(new Set(paths.values()).size, urls.length);
  assert.notEqual(paths.get(urls[0]), "site/https_example.test/a");
});

test("SPA 根路径与子路由使用相同模块地址，防止 Vue 等运行时重复加载", () => {
  globalThis.DOMParser = DOMParser;
  const paths = new Map([['https://example.test/assets/main.js', 'site/https_example.test/assets/main.js'],
    ['https://example.test/assets/bg.png', 'site/https_example.test/assets/bg.png']]);
  const html = rewriteHtml('<html><head><script src="/assets/main.js"></script></head><body></body></html>',
    'https://example.test/deep/page', 'site/https_example.test/deep/page.html', paths, true);
  assert.ok(html.includes('src="/site/https_example.test/assets/main.js"'));
  assert.equal(rewriteCss('x{background:url(bg.png)}', 'https://example.test/assets/main.css', '', paths, true),
    'x{background:url("/site/https_example.test/assets/bg.png")}');
});
