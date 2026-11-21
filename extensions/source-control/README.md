# looklook 源视频控制扩展

让 looklook 房主端和观众端的暂停按钮真正控制**房主浏览器里源站标签页的 `<video>`**。

屏幕共享是一路 `MediaStream`，暂停它只会让观众看到卡住的最后一帧，源站其实还在播。
这个扩展用 `chrome.scripting.executeScript` 在**用户明确选中的源标签页**里找到可见面积
最大的 `<video>`，执行 `pause()` / `play()`，再把真实状态读回来。

## 安装（unpacked）

1. 先启动 looklook，打开房主页（例如 `http://localhost:8080/host`）。
2. Chrome 打开 `chrome://extensions`（Edge 是 `edge://extensions`），启用「开发者模式」。
3. 「加载已解压的扩展程序」→ 选择本目录 `extensions/source-control`。
4. 改完代码在扩展页点刷新即可；扩展不参与 `pnpm build`。

## 配对

1. 同时打开 looklook 的 `/host` 页面和正在播放视频的源站标签页。
2. 点工具栏里的扩展图标。
3. 在弹窗里：
   - 「looklook 房主页」：只列出路径精确为 `/host` 的标签页；
   - 「正在播放视频的源标签页」：任意 http(s) 页面，排除 looklook 自己的页面。
4. 点「配对并授权」，在浏览器提示里允许访问这两个站点。
   - 权限提示可能关掉弹窗；重新打开再点一次即可，已授权不会重复提示。
5. 回房主页：右上角出现「源视频播放中」，画面左上角出现「⏸ 暂停源视频」。

关闭房主页或源标签页会自动清理配对；房主页离开 `/host` 会解除绑定；
房主页刷新后扩展会自动把桥接脚本重新注入。

## 权限

- `scripting`：在选中的标签页里执行受控函数。
- `storage`：用 `storage.session` 保存「房主页 + 源标签页」配对。
- `tabs`：只用于弹窗列表里的标题 / URL，不读取网页内容。
- `optional_host_permissions`：只在点「配对」时申请**选中的两个 origin**；
  没有全站 `host_permissions`，也没有常驻的全站 `content_scripts`。

## 安全边界

- 桥接脚本只注入到配对的那一个 `/host` 标签页；后台校验
  `tab id + 顶层 frameId + 精确 origin + /host` 才接受指令。
- 指令只有 `pause` / `play` / `toggle`，不接受任意 JS、选择器或 URL；
  不读取媒体数据，不绕过 DRM。
- `play()` 被自动播放策略拒绝时如实报错，不假装成功。
- 状态由扩展读回后推给房主页，房主页只广播这份权威状态；观众端在收到确认前
  不会把按钮显示成「已暂停」。

## 跨域 iframe

`allFrames` 只会注入到扩展已有权限的 frame。如果视频在未授权的跨域 iframe 里，
界面会明确显示「源控制不支持」而不是假装成功。要支持时在扩展详情 →
「网站访问权限」→ 添加嵌入站点的 origin，然后重新配对。