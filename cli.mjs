#!/usr/bin/env node
import path from "node:path";

const help = `网页资源打包器（Node.js 22+，已安装 Edge）
  node cli.mjs capture https://example.com/ --out downloads/example --verify
  node cli.mjs serve --dir downloads/example --port 8000
  node cli.mjs verify --dir downloads/example

capture：独立无头 Edge 加载页面、滚动触发资源、递归补抓公开静态依赖。
  --visit /editor        额外加载一个页面，可重复；不会自动点击未知操作
  --click '选择器'       显式指定点击元素，可重复（例如只打开资源面板）
  --wait 4000            每页等待毫秒数
  --timeout 30000        单次导航/请求超时毫秒数
  --no-scroll           不模拟滚动
  --same-origin         只归档同源资源
  --source-maps         尝试脚本明确声明的 sourceMappingURL
  --max-files 2000       最多资源数
  --max-mb 300           总响应体 MiB 上限
  --max-file-mb 40       单响应体 MiB 上限
  --temp 路径           浏览器临时目录，默认在输出旁；完成后清理专属子目录
  --browser 路径        自定义 Edge/Chromium 可执行文件
  --channel msedge      浏览器通道
  --verify              归档后禁止外网访问做本地加载检查与截图
  --zip                 额外输出 ZIP（会多占用打包内存）
  --resume              续抓已有归档；检查原始内容哈希后补充资源

serve：仅监听 127.0.0.1；支持原站根路径和前端路由回退。
verify：全新隔离窗口禁止外网，保存 offline-check.json 与截图。
不读取个人浏览器配置、账号或 Cookie，不执行 POST/表单提交，不含服务端源码。
`;

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) { console.log(help); return; }
  const command = args.shift();
  if (!["capture", "serve", "verify"].includes(command)) throw new Error("未知命令：" + command);
  const options = { visit: [], click: [] };
  const numbers = new Map([["wait", "wait"], ["timeout", "timeout"], ["max-files", "maxFiles"],
    ["max-mb", "maxMb"], ["max-file-mb", "maxFileMb"], ["port", "port"]]);
  const strings = new Set(["out", "dir", "temp", "browser", "channel"]);
  while (args.length) {
    const value = args.shift();
    if (!value.startsWith("--") && command === "capture" && !options.url) { options.url = value; continue; }
    const key = value.slice(2);
    if (key === "no-scroll") { options.scroll = false; continue; }
    const flags = { verify: "verify", zip: "zip", resume: "resume", "same-origin": "sameOrigin", "source-maps": "sourceMaps" };
    if (key in flags) { options[flags[key]] = true; continue; }
    if (!strings.has(key) && !numbers.has(key) && !["visit", "click"].includes(key)) throw new Error("未知选项：" + value);
    const next = args.shift();
    if (!next || next.startsWith("--")) throw new Error("缺少选项值：" + value);
    if (numbers.has(key)) {
      const n = Number(next);
      if (!Number.isSafeInteger(n) || n <= 0 || key === "port" && n > 65535) throw new Error("数值无效：" + value);
      options[numbers.get(key)] = n;
    } else if (key === "visit" || key === "click") options[key].push(next);
    else options[key] = next;
  }
  if (command === "capture") {
    if (!options.url || !options.out) throw new Error("capture 需要 URL 和 --out 输出目录。");
    await (await import("./capture.mjs")).capture(options);
  } else {
    if (!options.dir) throw new Error("需要 --dir 归档目录。");
    if (command === "verify") await (await import("./capture.mjs")).verify(options);
    else {
      const { server, url } = await (await import("./serve.mjs")).startServer(options.dir, options.port || 8000);
      console.log(`本地预览：${url}\n目录：${path.resolve(options.dir)}\nCtrl+C 停止。`);
      process.on("SIGINT", () => server.close());
    }
  }
}
main().catch(error => { console.error("失败：" + error.message); process.exitCode = 1; });
