import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { startServer } from "../serve.mjs";

test("本地路由、GET 快照回放、缺失资源与非 GET 请求", async () => {
  const dir = await mkdtemp(path.resolve('.test-temp-'));
  let host;
  try {
    await writeFile(path.join(dir, 'index.html'), '<html><head><title>test</title></head><body>OK</body></html>');
    await writeFile(path.join(dir, 'data.json'), '{"ok":true}');
    await writeFile(path.join(dir, 'export-manifest.json'), JSON.stringify({ pageUrl:'https://example.test/', entryFile:'index.html', files:[
      {url:'https://example.test/',path:'index.html',mime:'text/html'},
      {url:'https://api.example.test/items',path:'data.json',mime:'application/json'}
    ] }));
    host = await startServer(dir);
    const html = await (await fetch(host.url)).text();
    assert.match(html, /<head><script src="\/__resource_packer__\/replay.js"><\/script>/);
    const script = await (await fetch(host.url + '__resource_packer__/replay.js')).text();
    assert.ok(script.includes('https://api.example.test/items'));
    assert.ok(script.includes('XMLHttpRequest.prototype.open'));
    assert.equal((await fetch(host.url + 'design-tool', {headers:{accept:'text/html'}})).status,200);
    assert.equal((await fetch(host.url + 'absent.png')).status,404);
    assert.equal((await fetch(host.url,{method:'POST'})).status,405);
    assert.equal((await fetch(host.url + '__resource_packer__/replay.js',{method:'HEAD'})).status,200);
  } finally {
    if (host) await new Promise(resolve => host.server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
