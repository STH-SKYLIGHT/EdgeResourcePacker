# EdgeResourcePacker

网页前端资源打包工具，提供两个独立入口：

- **Edge F12 扩展**：收集已加载资源，导出 ZIP，无需依赖或构建。
- **命令行自动抓取**：独立无头 Edge 运行网页，加载脚本、滚动页面、补抓懒加载模块与静态依赖，提供本地预览和断网验证。开发助手可以直接调用。

## 自动抓取

需要 Node.js 22+ 和已安装的 Microsoft Edge。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
node cli.mjs capture https://example.com/ --out downloads/example --verify
node cli.mjs serve --dir downloads/example --port 8000
```

打开 `http://127.0.0.1:8000/`。示例：抓取素材生成页面并补充依赖：

```powershell
node cli.mjs capture https://rahoo.online/ --out downloads/rahoo --visit /design-tool --verify
```

`--visit` 可重复；`--click 'CSS选择器'` 指定要展开的控件；`--resume` 继续旧归档；`--source-maps` 获取脚本声明的公开源码映射；`--temp` 指定浏览器临时目录；`--zip` 另存 ZIP。完整参数：`node cli.mjs --help`。

输出保留资源域名与目录、被改写文件的原始响应、资源清单及 SHA-256、DOM 快照和截图。本地预览服务支持 SPA 路由、统一模块地址和已捕获 GET / HEAD 响应快照回放。`--verify` 使用新浏览器窗口禁止外网，报告本地缺失、远程请求和脚本错误。

默认最多 2000 个资源、300 MiB 响应体、40 MiB 单响应体、4 个并发补抓请求，均有明确限制。原始副本、截图及 ZIP 另占磁盘空间。

## F12 扩展

1. 下载本仓库 ZIP 并解压。
2. 打开 `edge://extensions/`，开启开发人员模式。
3. 加载包含 `manifest.json` 的文件夹。
4. 打开网页与 F12，选择“资源打包”面板。
5. 点击“刷新网页并收集”，待加载后点击“打包 ZIP”。

只有命令行需要 `npm ci`，扩展本身依旧零依赖。扩展仅收集浏览器已加载资源；自动补抓与模拟加载由命令行完成。更多用法见 [安装说明](安装说明.md)。

## 边界与验证

抓取的是公开发布的前端与响应数据，不是后台源码、服务器目录或未公开源文件。不使用个人浏览器配置，不读取个人 Cookie，不自动点击未知按钮，页面 POST 等写入请求被阻止。动态拼接网址、第三方拒绝访问、登录与后端运算可能无法离线复现，缺失会记录在清单中。

```powershell
npm.cmd test
node cli.mjs verify --dir downloads/example --visit /design-tool
```

测试覆盖 HTML/CSS/JS 引用、Vite 依赖表、路径冲突、SPA 模块一致性和本地回放服务。断网预览检查仅代表已访问页面，不保证网站所有交互都可离线使用。抓取结果与 `node_modules` 不纳入仓库。
