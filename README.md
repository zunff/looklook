# looklook

## 当前账号与房间管理

- 首页 `/` 展示全部长期密码房间；房间不会自动过期。
- `/account` 提供注册、登录、我的房间及管理员管理页。登录 Cookie 为 HttpOnly / SameSite=Lax，HTTPS 下 Secure，固定有效期 30 天，退出后在数据库撤销。
- 配置 `.env.example` 中的 `DB_*` 后启用 MySQL 账号功能；不需要 Next.js。使用独立数据库和最小权限数据库账号。
- 数据表 `users`、`sessions`、`room_owners`、`room_data`、`migrations` 自动创建。密码用带随机 salt 的 scrypt 哈希，会话仅保存 token 哈希。
- 首次启动将旧 `data/rooms.json` 一次性导入数据库，保留房间号、密码哈希和房主凭证；迁移标记防止已删除房间重新导入。JSON 文件保留为兼容备份，启用数据库后以数据库为准。
- 旧房间必须在原房主浏览器登录，通过「认领本浏览器原有的房间」绑定账号。观众密码不能认领房主身份。绑定后房主 WebSocket 还需有效的所有者/管理员登录会话。
- 普通账号只能删除自己的房间，管理员可查看和删除全部房间。删除要求输入房间码确认；批量删除要求输入 DELETE。删除会断开房主、全部观众，并撤销房间的解锁凭证。
- 初始管理员通过受保护的 `BOOTSTRAP_ADMIN_USER` / `BOOTSTRAP_ADMIN_PASSWORD` 初始化（密码至少12位），成功后应从环境文件移除；不会自动把第一个注册账号设为管理员。
- 每个房间最多4个观众，房主可逐个踢出；P2P 上传带宽随人数增长。

下面保留早期设计和排障资料；其中关于临时房间、单观众、iOS 原生视频全屏的描述已被当前实现取代。

一对一私密同屏观看 **+ 双向语音**。房主在自己电脑上播视频（腾讯视频 / 芒果TV / 任何人网页），
把那个浏览器标签页的画面和声音通过 WebRTC **点对点直连**推到对方浏览器。
对方只需要打开你的网站链接，**不用登录任何视频平台，也不用装插件**。手机、平板都能看。

## 为什么是这个方案

「一起看」有两条完全不同的技术路线：

| 路线 | 原理 | 对方要什么 |
|---|---|---|
| 同步进度（Teleparty 那类） | 两边各自播，只同步 play/pause/seek | 自己的会员账号，还要打开源站 |
| **共享画面（本项目）** | 房主播，画面实时转给对方 | 什么都不用 |

需求是「只有一个人有会员、对方只上我们自己的网站」，所以只能走第二条。

因为只有 **1 个观众**，这件事比 watch party 简单一个数量级：不需要转码、不需要 SFU、
不需要 CDN，`RTCPeerConnection` 直连就够，延迟 100–300ms，服务器几乎零带宽。

---

## 先做这一步，30 秒

**用你的会员账号在 Chrome 里播一段正片，按 `⌘⇧4` 截一张图，看视频区域是「有画面」还是「一片黑」。**

- **有画面** → 继续往下走，方案可行。
- **一片黑** → 平台的 DRM 禁止了屏幕捕获，`getDisplayMedia` 拿到的会是黑帧。
  这套方案救不了，得换虚拟浏览器方案（Neko）。别浪费时间往下配。

要测**会员专属内容**，免费内容和会员内容走的是不同加密管道。免费能录不代表会员能录。

---

## 技术栈

**React 19 + Vite + TypeScript + Tailwind CSS v4**，组件层是 shadcn 的做法
（Radix 原语 + 本地组件文件），服务端是纯 Node，没有 Next.js。

不引 Next.js 是刻意的：这个应用的服务端逻辑是「一条 WebSocket 长连接 + 进程内房间 Map +
静态文件」，Next 的 App Router / RSC / Route Handler 全是围绕无状态请求-响应设计的，
Route Handler 在 serverless 下不支持 WebSocket upgrade；要支持就得挂 custom server，
等于放弃 Next 的构建管线。而且线上那台机器只有 1.6G 内存，Next 构建期峰值很容易 OOM。
Vite 只负责前端，产物还是普通静态文件，部署方式没有变化。

TypeScript 的价值集中在这里：**信令协议**横跨服务端和两个前端，字段对不齐就是静默故障。
协议定义在 `src/shared/protocol.ts`，三端共用，改一处编译器会告诉你另外两处哪里崩了。

分层约定：

- `src/session/` —— **跟 React 无关**的会话控制器。WebRTC、信令、采集、播放状态都在这里，
  对外只暴露 `subscribe()` / `getSnapshot()`，页面用 `useSyncExternalStore` 订阅。
- `src/pages/` —— 四个页面各自的组件，只做渲染，不碰 `RTCPeerConnection`。
- `src/ui/` —— 通用组件（Button / Dialog / Switch / Slider / Toast），shadcn 风格。
- `src/client/` —— 纯逻辑与浏览器 API 封装（PeerLink、信令、麦克风、采集诊断、缓冲）。

这样拆的好处：改样式不会碰到 WebRTC 生命周期，调 RTC 也不用读 JSX。

## 快速开始

```bash
pnpm install
pnpm build
cp .env.example .env
pnpm start
```

打开 http://localhost:8080/host

1. 点「创建房间」，复制链接
2. 点「选择标签页并开始」，选中正在播视频的那个 Chrome 标签页
   - **务必勾选左下角「同时分享标签页音频」**，否则对方听不到声音
3. 把链接发给对方，他打开后点「进入观看」
4. 需要说话时各自点麦克风按钮

> 选中的标签页可以切到后台，`getDisplayMedia` 不会因此中断。但别关掉那个标签页。

开发时先 `pnpm build` 跑一次（生成 `dist/server`），之后 `pnpm dev` 会同时起
Vite 开发服务器（`:5173`，带 HMR）和 `node --watch dist/server/index.js`（`:8080`），
Vite 把 `/api` 和 `/signal` 代理到后端。只改前端时不需要重新构建。

---

## 让源视频真正暂停 / 继续（可选扩展）

屏幕共享本身是一路 `MediaStream`。暂停本地这路流不会让源站停下来 ——
观众看到的只是卡住的最后一帧，源站其实还在往前播，两边就对不上了。
所以「真正暂停」只能由**房主浏览器里的扩展**去调用源标签页里 `<video>` 的
`pause()` / `play()`。

这个能力放在 `extensions/source-control/`，是一个 MV3 unpacked 扩展（Chrome / Edge 通用），
装不装都不影响原有共享、语音、聊天和摄像头。

### 安装（开发者模式）

1. `pnpm build && pnpm start`，确认 looklook 已经能打开（例如 http://localhost:8080/host）。
2. Chrome 打开 `chrome://extensions`（Edge 是 `edge://extensions`），打开右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选择本仓库的 `extensions/source-control` 目录。
4. 不需要打包、不需要构建步骤；改完扩展代码在扩展页点一下刷新即可。

### 配对（明确选两个标签页）

1. 在浏览器里打开 looklook 房主页 `/host`，再打开一个正在播视频的标签页（源站）。
2. 点浏览器工具栏里的「looklook 源视频控制」图标。
3. 在弹窗里分别选择：
   - **looklook 房主页**：只列出路径为 `/host` 的标签页；
   - **源标签页**：任意 http(s) 网页，排除 looklook 自己和房主页本身。
4. 点「配对并授权」。Chrome/Edge 会弹出站点访问权限，点允许。
   - 权限提示偶尔会把弹窗关掉；重新打开弹窗、再点一次「配对并授权」即可（已授权的站点不会再提示）。
5. 回到房主页，右上角状态变成「源视频播放中」，画面左上角出现「⏸ 暂停源视频」。
6. 观众端播放条上的 ⏸ 按钮现在控制的是**房主的源站视频**，不再是本地画面。

### 配对会记住（不用每次重配）

配对成功后扩展把「哪两个站点」记在 `storage.local` 里（只记 origin，不记 tabId ——
tabId 每次开新标签页都会变）。之后浏览器重启、service worker 被回收、房主页关掉再开，
只要**同时开着一个 `/host` 页和上次那个源站点**，扩展会自动按原来的规则重建配对
（仍然要求这两个站点还在已授权范围里，没权限就老老实实等用户点配对）。

点扩展弹窗里的「解除配对」会把这个记忆一起清掉，下次不会再自动接上。

### 权限与边界

- `permissions`: `scripting`、`storage`、`tabs`（`tabs` 只用来读标题/URL 给弹窗列表，不能读网页内容）。
- `optional_host_permissions`: 只在点「配对」时申请**选中的那两个站点**，不声明全站 host 权限，
  也没有任何常驻的全站 `content_scripts`。
- 桥接脚本只通过 `scripting.executeScript` 注入到配对的**那一个** `/host` 标签页；
  后台校验 `tab id + 顶层 frame + 精确 origin + /host` 之后才接受指令。
- 指令只有 `pause` / `play` / `toggle` 三种，不能传任意 JS、选择器或 URL；
  不会读取媒体数据，也不会绕过 DRM。源标签页里找的是**可见面积最大的 `<video>`**。
- `play()` 被自动播放策略拒绝时会如实报错，不会假装已经播放。
- 关闭房主页或源标签页会自动清理配对；房主页离开 `/host` 也会解除绑定；
  房主页刷新后扩展会自动重新注入桥接脚本。
- 跨域 iframe 里的播放器：扩展只会注入到已授权的 frame。没授权时界面会明确显示
  「源控制不支持这个播放器」，而不是假装成功。需要支持时在扩展详情 →
  「网站访问权限」→ 添加该嵌入站点的 origin，然后重新配对。

### 状态是权威的

- 房主端收到扩展确认后才广播 `playback-state`；观众端收到广播后才改按钮，
  请求期间只显示「等待房主确认」，**不会提前显示已暂停**。
- 观众可以发暂停请求，但只有房主端会真的执行，并且有节流（观众侧至少间隔 1 秒，
  扩展后台还有 500ms 最小间隔和 10 秒窗口上限），只接受房间里已知的观众。
- 没连扩展时，房主端和观众端都会显示明确的「源控制不可用」，
  **不会**去暂停本地 `MediaStream` 来伪造暂停效果。
- ⟳「追上最新」仍然只调整本地接收缓冲，不会顺手把源站视频恢复播放；两者互相独立。

---

## 为什么「共享屏幕」没有声音

这是最常见的踩坑点，而且**不是代码问题**。

Chrome 在 macOS 上的规则（截至 Chrome 14x）：

| 你共享的对象 | 能不能拿到网页声音 |
|---|---|
| **Chrome 标签页** | ✅ 能 —— 但必须勾选「同时分享标签页音频」 |
| 窗口 | ❌ 拿不到 |
| 整个屏幕 | ❌ 拿不到（要 Chrome 141+ 且 macOS 14.2+，靠 Core Audio taps，一般人没有） |

Chrome 官方文档写得很直白：**标签音频的选项只出现在「Chrome 标签页」这一栏里，
「整个屏幕」那一栏根本没有这个选项。** 而且那个勾选框不一定默认勾上 ——
不勾就得到一个**零音频轨道的流，不报错，只是安静**。

所以应用做了两层显式诊断（`src/client/capture-audio.ts`）：

1. **采集完成后立刻**读 `videoTrack.getSettings().displaySurface` 和音频轨道数：
   - 选了窗口/屏幕 → 直接告诉你「这种模式拿不到网页声音，请改选标签页」
   - 选了标签页但没有音频轨 → 直接告诉你「没勾『同时分享标签页音频』」
2. **运行中持续检测**。房主页有「共享音量」电平条，实时显示采集流里到底有没有声音。
   如果画面在播但连续 15 秒数字静音，会提示去检查标签页是不是被静音了。

对方说「没声音」的时候，先看房主页那条电平条平不平 —— 一眼就知道问题在采集端还是传输端。

---

## 语音

画面和语音是**两条独立的 RTCPeerConnection**，不在一条连接里。

拆开的理由：语音是双向的、画面是单向的，混在一起方向管理很别扭；而且语音重协商失败
不该把画面搞黑。代价是每次会话多一次 ICE 协商，可以忽略。

```
media 通道  房主 ──视频 + 标签页音频──▶ 每个观众（各一条）
voice 通道  房主 ◀──────── 麦克风 ──────▶ 观众
camera 通道 房主/观众 ◀──── 摄像头 ────▶ 房主/观众（任意两人之间各一条）
```

摄像头和语音都是**全互连**的：房间最多 1 房主 + 4 观众，任意两个人之间只有一条
camera 连接（外加一条 voice 连接），谁开摄像头/麦克风就只在那些连接上加一路小流
（摄像头 700kbps–1.2Mbps，语音约 40kbps）。观众之间的信令由服务端按 `to`
点对点转发（房主的信令也走同一条机制）。

关键实现点：

- **采集约束完全相反**。标签页音频要 `echoCancellation/noiseSuppression/autoGainControl` 全 `false`
  （否则音乐和人声会被当会议通话处理）；麦克风要全 `true`（否则房主外放的声音会被收进去形成回声）。
- **静音不重协商**。切换 `track.enabled = false` 就够了，不需要动 SDP。
- **完美协商（perfect negotiation）**。观众开麦时也要主动发起 offer，所以两侧可能撞车；
  观众一侧是 `polite`，冲突时回滚自己、接受房主的 offer。
- **现在是人人都能听见人人**：观众开麦之后，房主和其他观众都能听到（不只是房主）。
  一个人一路：桌面 / Android 用 `<audio>` 播，iOS 直接接进 Web Audio 图（见下面「音量」那节）。
- **三个人以上一定要戴耳机**。外放时每个人的麦克风都会把别人的声音收进去，
  回声消除只能处理一部分，人越多越糊。

### 音量：iOS 上为什么不碰媒体元素

`HTMLMediaElement.volume` 在 iOS Safari 里是只读的，赋值被静默忽略。而媒体元素里放的是
WebRTC 远端流时还有第二个坑：`createMediaElementSource()` 拿不到声音（WebKit 里远端流的
音频不走元素那条管线），于是「接进增益图调音量」的结果是**直接没声**，而且往往要手动切
一次后台再回来才恢复。

所以 iOS 上干脆不碰元素，而是把 `MediaStream` 直接接进增益图（`src/client/volume-gain.ts`）：

| | 桌面 / Android | iOS |
| --- | --- | --- |
| 听到的声音（对方语音 / 视频） | 媒体元素 `.volume` | `MediaStream → GainNode → destination`，元素 `muted` 只当屏幕用 |
| 我说话的声音（对方听到的） | `createMediaStreamSource → GainNode → MediaStreamDestination`（`src/client/mic.ts`） | 同上 |

这条路顺带绕开了移动端的自动播放限制：上下文在手势里 `resume()` 过之后就能一直播，
不用再指望「先创建的 `<audio>` 等着被解锁」。代价是上下文没起来之前声音得继续走元素，
所以：

- 任何一次 `pointerdown` / `touchend` 都会顺手把上下文拉起来（`src/ui/use-web-audio.ts`）；
  没起来就一直试，图跑起来了才把声音整体切过去（`routed`）；
- **元素播放这条路也要自己重试**：`<audio>` 的 `play()` 在语音到达那一刻多半会被自动
  播放策略拒掉，如果只有角落那个小喇叭能恢复，用户根本不知道要点 —— 所以现在页面上
  随便点一下都会把每一路语音再播一次（`RemoteVoices` 里的手势重试）；
- 切后台、来电之后上下文会被系统挂起，`visibilitychange` 回来时 resume **并重建整张图**
  （iOS 上旧的源节点经常再也出不了声，这就是「切一次后台才有声音」的来源）；
- 两条路都是「能听到」优先：图起不来就用元素（系统音量键），元素被拦就等下一次手势。

一个页面只用两三个 `AudioContext`：输出增益一个，说话检测（`SpeechDuck`）一个，
麦克风处理一个。iOS 给的数量有限，一路语音开一个很容易把输出那条挤掉 —— 那同样表现为
「突然没声音」。电平表也复用所在链路的上下文。

两个值分别存在 `looklook.volume` 和 `looklook.micGain`，下次进来不用重调。

**麦克风增益 ≠ 降噪。** 调到 100% 以上会把底噪一起放大，真正的约束在采集时：
`echoCancellation / noiseSuppression / autoGainControl` 全开，外加 Chrome 支持的
`voiceIsolation`（不支持的浏览器直接忽略这个约束）。

### 对方说话时自动压低视频

观众端拿对方语音流喂一个 `AnalyserNode`（只接分析器，不接 destination，否则自己听到回声），
`SpeechGate` 用带滞回的能量判决出「在说话 / 安静」，再把画面的增益乘到 0.22，
对方停下 500ms 后 240ms 斜坡恢复。开关在音量浮层里，存 `looklook.duck`。

压低的是「画面那一路」，语音那一路不跟着变（iOS 上是 `setStreamFactor` 按流分别调）。

房主端不做这件事：房主听到的视频声来自被共享的标签页本身，不经过我们的页面，压不了。

### 两个踩过的坑

1. **房主端也需要一个 `<audio>` 来播放对方的声音。** 一开始只在观众端放了
   `<audio id="remote-voice">`，房主的 `onTrack` 什么也没做 —— 轨道收到了，
   但没有播放载体，表现就是「我听不到对方说话」。
2. **不能在对方上线之前发 offer。** 信令服务器只是往对端的 socket 转发，对端还没连上时
   消息会被直接丢掉，而且**不会补发**。如果房主先开麦、对方后进房间，那个 offer
   就永远消失了。所以所有出站轨道都要等 `peerOnline` 之后再 `resyncOutbound()`。
3. **iOS 上别用 `createMediaElementSource()` 接远端流。** 元素里放的是 WebRTC 流时这个
   节点拿不到声音，接上去反而把声音接没了，而且只有切一次后台才恢复 —— 看着像「自动播放
   被拦」，其实是这条链路压根不通。iOS 上老老实实 `createMediaStreamSource(stream)`。

顺带一提，`display: none` 的 `<audio>` 在 Chrome 里能播，但为了稳妥（也方便以后加音量条）
这里用的是「渲染但不可见」的写法。

---

## 弹幕浮窗（在别的窗口看片时）

房主如果在**别的窗口**里看片（芒果TV 客户端、另一个浏览器窗口），looklook 这个页面
挂在后台，画面上的弹幕就看不见了。网页没法往别人的窗口上画东西（浏览器安全模型），
所以这里把弹幕搬进一个独立小窗口：

- 播放条上的「弹幕浮窗」按钮 → Document Picture-in-Picture 窗口，**系统级置顶**，
  可以拖到视频窗口上面；浏览器本体最小化/后台不影响采集和弹幕。
- 只有桌面版 Chrome / Edge 116+ 支持，不支持时按钮不显示。
- 关掉「弹幕」开关时浮窗也一起停，不会出现画面里没有、浮窗里还在飘。
- 样式是内联写死的，不依赖主文档 CSS（PiP 是独立文档，复用样式表容易 404）。

⚠️ 共享**窗口**时别把那个窗口最小化 —— Chrome 会停止输出画面（黑屏）；
共享**标签页**则随便切。

## 聊天里的名字

聊天和弹幕记录会带上「谁说的」：

- 登录用户用账号名（服务端按 cookie 里的会话查出来，**名字在服务端盖**，客户端自己发的
  `name` 会被覆盖，不能冒充别人）
- 没登录的观众显示 `游客 xxxx`（xxxx 是服务端分配的 viewerId 前 4 位），房主显示 `房主`
- 自己发的消息不显示名字；历史记录存在 localStorage 里，老记录没有名字会补成「游客」
- **观众之间也互通**：观众发的聊天和弹幕，房主和同房间的其它观众都会收到
  （不回给自己，本地已经先加过一条）。服务端会再验一次长度和类型 ——
  客户端截断只是体验，不能当信任边界

## 观众端的空状态

观众进房间时对方可能还没开始共享。这时候**不摆一块纯黑的 `<video>`**（以前是一整屏黑，
看着像播放器坏了），而是一张占位卡片：图标 + 「对方还没开始共享」+ 房间码。
`state.hasMedia` 一变，占位退场、画面淡入，不需要刷新。

## 摄像头

每个人都可以单独开关自己的摄像头，**所有其他人都能看到**（房主和观众一样）：
显在角落的画中画里，本地自拍做了镜像。

多个人同时开摄像头时，小窗左上角显示当前看的是谁（`房主` / `观众 3f2a` / `我`），
**点它就换下一位**；当前看的那位关了摄像头或离开，小窗自动落到还开着的下一位，不会留空框。

带宽：小窗是低码率的小流（房主 ↔ 观众 1.2Mbps，观众之间 700kbps），
一个 5 人房间（1 房主 + 4 观众）里，每个人上行最多再发 4 路小窗。

它同样是一条独立的 `RTCPeerConnection`（第三个通道），理由是：

- 摄像头是**画中画小窗**，不该跟屏幕共享抢码率 —— 所以单独设了 `maxBitrate 1.2Mbps / 24fps`，
  而屏幕共享是 8Mbps / 30fps
- 开关摄像头只切 `track.enabled`，不重新协商：关掉时对端收到黑帧，小窗直接收掉，
  不留「摄像头已关」的空框
- **轨道存在 ≠ 有画面**。对端没开摄像头时，协商出来的接收轨道照样在（Safari 上就是
  一个一直黑着的 `<video>`），所以小窗默认按「关」处理：只有真的收到帧（track 触发
  `unmute`）或者对方明确发来 `camera-state {on:true}` 才显示，`mute / ended` 立刻收掉。
  `camera-state` 只是通知，对方页面挂起/关页面/链路抖动时等不到，所以两端在
  `viewer-online` / `host-online` 时都会补发一次自己的摄像头状态
- 摄像头关了不影响画面，画面断了也不影响摄像头

### 画中画怎么用

- **可以拖**：按住对方摄像头的小窗拖到任意位置，拖出屏幕会被夹回边界内
  （第一次按下时会把它从 `right/bottom` 锚定改写成 `left/top`，否则一拖就跳）
- **可以藏**：右上角 `×` 收起，浮动栏会出现 `👁` 入口随时叫回来
- **全屏时只留对方**：进入全屏后自己的小窗自动收掉，对方的浮窗继续浮在画面上
- **多路可切换**：标签按「最近开摄像头的排前面」排，房主的本地自拍永远是 `我`
- **可以跨标签页**（房主端最需要）：点小窗上的 `⧉` 弹到**操作系统的原生画中画窗口**。
  DOM 里的浮层会跟着标签页一起被切走，原生 PiP 是独立的置顶窗口 ——
  你可以切到芒果TV 那个标签页看片，同时盯着对方的画面。

原生 PiP 需要 Chrome 116+ / Safari 13+，不支持的浏览器上 `⧉` 按钮会自动隐藏。

一个踩过的坑：判断「这条连接是否已经在发某个轨道」不能只看 `pc.getSenders().length`。
**一条只收不发的 transceiver 同样会有 sender 对象**，在它上面 `replaceTrack` 不会真的
把媒体发出去（方向没变）。正确做法是看有没有 sender 真的持有同类轨道 —— 没有就
`addTrack`（新增一条 m-line 并重协商），有才 `replaceTrack`（瞬时、不重协商）。
封装在 `PeerLink.sendTrack()` 里。

---

## 聊天 / 弹幕 / 表情

文字消息直接复用既有的信令 WebSocket（服务端原样转发），**不需要任何额外通道或存储服务**。

- **聊天**：观众端点浮动栏的 💬 打开面板（手机上变成底部抽屉），房主端是页面里的一张卡片
- **弹幕**：勾上「弹幕」后，消息会从右往左飘过画面。随机分配轨道，长文本飘得快一点避免同屏堆积
- **表情**：40 个常用 emoji 的面板；纯表情的消息会放大显示
- **历史记录**：存在 `localStorage`，按房间号隔离，刷新页面还在；往上翻的时候不会强制滚到底

安全上只有一条要紧的：**聊天内容全程用 `textContent` 拼 DOM，绝不拼 HTML**。
消息来自对端，等于不可信输入。测试里专门发了一段 `<img src=x onerror=alert(1)>`
验证它会被当纯文本渲染。另外对端可以自己改客户端乱发字段，所以 `receive()` 里
对文本长度和时间戳都做了兜底。

---

## 固定房间

「创建房间」生成的是一次性房间（6 位随机码、12 小时回收）。想要每天都进同一个房间，
用房主页的 **固定房间** 表单：

- 房间名就是链接里的那一段（`/w/our-room`），固定不变
- 进入需要密码，`scrypt` 加盐哈希存盘，服务端只存哈希
- 服务端把房间写进 `data/rooms.json`，重启不丢；固定房间永不回收
- 观众第一次输密码后勾选「记住」，以后打开链接直接进，不再问
- 聊天记录按房间号存在浏览器本地，所以每天的聊天都还在

**聊天记录存在各自的浏览器里**，不是服务端。两台设备各存各的，换设备或清缓存就没了 ——
两个人固定用各自的手机/电脑，这个取舍是合适的；要多人多设备同步才需要上数据库。

解锁流程：`POST /api/room/:id/unlock` 校验密码 → 发一个 24 小时有效的 token →
观众用这个 token 连 WebSocket。密码本身不会出现在 URL 里。

---

## 自制播放器

**不能用原生 `<video controls>`。** 手机上点原生全屏按钮会交给系统播放器 ——
那是一个独立进程，我们的弹幕、聊天、摄像头浮层**全部消失**，什么都操作不了。

所以控制条是自己画的：

- 播放/暂停（实时流不能拖动进度，`duration` 是 `Infinity`，所以没有进度条）
- 弹幕开关（和聊天面板里的那个双向同步）
- 横屏、全屏
- 点画面隐藏全部浮层，再点回来

`enterLandscape()` 是先全屏再 `screen.orientation.lock('landscape')` ——
方向锁定只在全屏下被允许。iOS Safari 没有这个 API，会降级提示手动旋转。

---

## 手机适配

- 观众端全功能支持 iOS Safari / Android Chrome：全屏、横屏、麦克风、摄像头、安全区（刘海/home 条）。
- **横屏按钮**：先全屏（方向锁定只在全屏下被允许），再 `screen.orientation.lock('landscape')`。
  Android Chrome 支持；**iOS Safari 没有这个 API**，会提示用户手动把手机横过来。
- 触屏没有 hover，浮动工具栏强制常显，否则用户根本发现不了麦克风按钮。
- iOS Safari 不支持 `documentElement.requestFullscreen`，退回 `video.webkitEnterFullscreen()`。
- **房主端只能在桌面用**。手机浏览器没有 `getDisplayMedia`，页面会直接给出提示并禁用按钮。

---

## 浏览器要求（很重要）

**房主端只能用 Chrome 或 Edge。** Safari 和 Firefox 的 `getDisplayMedia`
根本不支持标签页音频 —— 它们的选择框里只有「屏幕」和「窗口」两栏，
所以你永远找不到「同时分享标签页音频」那个勾选框。这不是配置问题，是浏览器能力问题。

观众端无所谓，Safari / 手机浏览器都行（观众不采集任何东西）。

应用会检测浏览器并直接给出提示，不会让你对着一个没有声音的画面猜半天。

### 一个曾经踩过的坑

```js
// ❌ 千万别这么写
getDisplayMedia({ preferCurrentTab: true })
```

`preferCurrentTab` 不是「引导用户去选标签页」，而是**强制锁定当前标签页**。
加上它之后 Chrome 会跳过完整选择器，只弹一个「允许查看此标签页」的一键确认框 ——
用户根本没有机会选中视频网站那个标签页。

想引导用户选标签页，正确做法是 `video: { displaySurface: 'browser' }`（只是预选某一栏，
不限制可选范围），再用 `selfBrowserSurface: 'exclude'` 把房主端自己从列表里藏掉。

---

## 部署到服务器

```bash
# 首次（装 node、pnpm、systemd、nginx）
DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh --bootstrap

# 以后每次改完
DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh
```

**构建在本地做，服务器只收 `dist/`。** 线上那台机器 1.6G 内存跑 tsc 容易 OOM，
而且线上不需要 TypeScript、不需要 devDependencies、不需要源码。

线上形态：

```
公网 443 (nginx + Let's Encrypt)
        └── 反代 → 127.0.0.1:8080 (node, systemd 托管)
```

- Node 只绑 `127.0.0.1`，公网只能经 nginx 进来（安全组不用额外放行 8080）
- nginx 里为 `/signal` 透传 `Upgrade`，`proxy_read_timeout` 拉到 1 小时，
  否则信令连接会被 nginx 60 秒掐断
- systemd unit 里 `MemoryMax=256M`，防止拖垮同机的 mysql
- 服务器上 `pnpm install --prod` 只装 `ws` 一个包

改完 nginx 配置记得 `nginx -t && systemctl reload nginx`。

---

## 让对方能访问到

`getDisplayMedia` 和 WebSocket 都需要**安全上下文**：`localhost` 例外，
其他情况必须是 `https://`。

### Cloudflare Tunnel

```bash
brew install cloudflared
cloudflared tunnel --url http://localhost:8080
```

### 独立子域名（nginx + Let's Encrypt）

不占用根域名的话，给它单独开一个子域名（示例用 `look.example.com`）：

1. **DNS**：加一条 **A 记录**，主机记录 = `look`，记录值 = **服务器公网 IP**（不是 CNAME 到根域名，直接 A 最省事），TTL 600。
2. **安全组**：确认 80 和 443 对外放行（80 只在签证书时用得上）。
3. **签证书 + 装 nginx 配置**：

```bash
DOMAIN=look.example.com ./deploy/setup-domain.sh
```

脚本会先确认域名真的解析到这台机器（不然签出一张废证书），再写一个只监听 80 的临时
server 块给 Let's Encrypt 验证，签完证书渲染 `deploy/nginx-looklook.conf`
（WebSocket 反代 + 80 跳 443）并 reload。**幂等**，重复跑只是续期。

4. **之后的部署带上域名**：`DOMAIN=look.example.com ./deploy/deploy.sh`。
   部署时也会按 `$DOMAIN` 重新渲染 nginx 配置；证书还没签时会自动跳过那一步。
5. 换域名后根域名的 443 会没有 server 块（证书对不上），部署脚本会顺手装一条
   301 跳转到新域名（`deploy/nginx-root-redirect.conf`）。不想要就 `ROOT_DOMAIN= DOMAIN=... ./deploy/deploy.sh`。

> 注意：房间号 / hostKey 存在 **localStorage** 里，而 localStorage 是按域名隔离的 ——
> 换域名之后房主端会当成新页面，需要**重新创建房间**（老房间在服务器上还在，
> 但拿不到原来的 hostKey 就认领不了）。

### Tailscale

只给一个人看的话，`tailscale serve` 最省心，完全不经过第三方 CDN。缺点是对方也得装。

---

## TURN：跨网失败时的必需品

**作用**：WebRTC 默认让两端直连（打洞）。但对称 NAT、运营商级 NAT、企业防火墙、
部分 4G/5G 网络下打不通，大约占 **15%** 的场景 —— 表现就是「一直卡在连接中」，
双方都显示不出画面。这时需要一台公网服务器做**中继**：媒体流走
`你 → TURN → 对方`，虽然多一跳、吃服务器带宽，但一定能通。

只有这一个用户对的时候，TURN 平时用不上；但它就是那 15% 的保险。

### 装（Ubuntu）

Docker Hub 在国内机器上经常拉不动，直接用 apt：

```bash
apt install -y coturn
cp deploy/turnserver.conf.example /etc/turnserver.conf   # 改里面的 IP 和密码
sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
systemctl enable --now coturn
```

两个容易漏的点：

1. **云服务器的公网 IP 通常不在网卡上**（网卡是 `172.x` 私网），
   必须写 `external-ip=公网IP/私网IP`，否则 coturn 会对外发布一个连不到的地址。
2. **必须放行安全组**。本机 `ufw` 关着也不代表能通 —— 云厂商的安全组是独立的一层：

   | 端口 | 协议 | 用途 | 能不能不填 |
   |---|---|---|---|
   | 22 | TCP | SSH 部署 | 不能（建议只放行自己的 IP） |
   | 80 | TCP | Let's Encrypt 验证 + 跳 https | 不能 |
   | 443 | TCP | 网站 / WebSocket 信令 | 不能 |
   | 3478 | UDP | TURN / STUN 信令 | 用自建 coturn 时必须 |
   | 3478 | TCP | TURN over TCP（UDP 被墙时兜底） | 用自建 coturn 时必须 |
   | 49160-49200 | UDP | TURN 中继端口段 | 用自建 coturn 时必须 |

   8080 不用放行：服务只监听 `127.0.0.1:8080`，由 nginx 反代。

验证：本机 `turnutils_uclient -u looklook -w 密码 -p 3478 127.0.0.1` 能跑通只说明
认证没问题；**能否从外网连通必须单独验**（发一个 STUN Binding 到公网 IP:3478，
有响应才算通）。

然后写进 `.env`：

```env
ICE_SERVERS=[{"urls":["stun:stun.l.google.com:19302"]},{"urls":["turn:1.2.3.4:3478?transport=udp","turn:1.2.3.4:3478?transport=tcp"],"username":"looklook","credential":"换个强密码"}]
```

重启服务生效。TURN 中继会吃服务器带宽 —— 1080p 约 6 Mbps/个会话。

### 不想自建：用 Cloudflare Realtime TURN（不用开任何端口）

自建 coturn 的麻烦在于**云厂商安全组**：3478/udp、3478/tcp、49160-49200/udp 少放行一条，
TURN 就等于不存在 —— 表现正是「弹幕正常、画面永远黑」。托管服务可以完全跳过这一步：

1. Cloudflare 控制台 → Realtime → TURN → 新建一个 key（拿到 Key ID 和 API Token）。
2. 服务器 `.env` 里填：

```env
CF_TURN_KEY_ID=你的_key_id
CF_TURN_API_TOKEN=你的_api_token
```

3. 重启服务。之后 `/api/ice` 会自动把 Cloudflare 的中继拼在 STUN 后面，
   `/api/health` 的 `turn` 字段从 `static` 变成 `cloudflare`。

实现上（`src/server/turn.ts`）：API Token 只留在服务器，浏览器拿到的是服务器
现换的**短期凭证**（默认 6 小时，带缓存和提前续期，同一时刻只发一次请求）。
拿不到新凭证时继续用旧的，绝不会因为 Cloudflare 抽风把 STUN 也一起丢了。

> Cloudflare 免费额度/计费以它当期政策为准；这条路的流量会走 Cloudflare 的中继。

---

## 排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 对方看到黑屏，房主预览正常 | DRM 截录屏防护 | 这条路线走不通，见上面「先做这一步」 |
| 对方没声音 | 没勾选「同时分享标签页音频」 | 重新选一次标签页，勾上那个勾选框 |
| 对方没声音，房主的「共享音量」条也是平的 | 共享了窗口或整个屏幕 | macOS 上只有「标签页」能带音频，重新选（房主页会直接给出这个提示） |
| 共享音量条在动，但对方还是没声音 | 传输侧问题 | 看观众端码率；确认没被系统静音、`<video>` 没被暂停 |
| 对方听到自己的回声 | 房主外放，麦克风把播放声音收了进去 | 双方戴耳机；或房主静音 |
| 卡在「连接中」 | NAT 打洞失败 | 配 TURN（见上） |
| 画面糊 | 码率被压低 | 房主端看「发送码率」，1080p 正常 4–8 Mbps |
| 「已在另一个页面打开」 | 同一个房间只能有一个观众 | 关掉另一个标签页再刷新 |
| `getDisplayMedia` 报 NotAllowedError | 页面不是 https/localhost | 用 Cloudflare Tunnel 或 Tailscale |
| 暂停按钮显示「源控制未连接」 | 扩展没装 / 没配对 / 站点权限被撤销 | 打开扩展弹窗重新配对并允许访问两个站点 |
| 暂停按钮显示「源控制不支持」 | 源标签页里没有可见的 HTML5 `<video>`，或画面在未授权的跨域 iframe 里 | 确认是 HTML5 播放器；给嵌入站点单独授权后重新配对 |
| 观众点暂停没反应 | 房主扩展没连上，或请求被节流 | 看房主页右上角「源控制」状态；隔一秒再点 |
| 扩展提示「浏览器内部页面」 | 源标签页是 `chrome://` 或扩展商店 | 换成普通 http(s) 视频页面 |
| 配对后房主页显示「桥接未连接」 | `/host` 页面在扩展重载前就开着，或站点权限没给 | 刷新 `/host`，或在弹窗里点「刷新」/重新配对 |

浏览器控制台里可以跑 `looklookDebug()` 看当前状态（通道状态、收到的轨道数、视频尺寸等）。

---

## 结构

```
src/shared/protocol.ts       信令协议（浏览器端和服务端共用）
src/server/index.ts          HTTP 静态服务 + WebSocket 信令 + 房间管理（唯一依赖 ws）
src/server/accounts.ts       账号 / 会话 / 房间归属（MySQL）

src/app/                     Vite 多页入口：index / host / watch / account 的 html + tsx
src/pages/                   React 页面：home / host / watch / account
src/components/              业务组件：顶栏账号、聊天面板、弹幕层、电平表、状态胶囊
src/ui/                     shadcn 风格通用组件（Radix 原语 + cva + cn）
src/styles/globals.css      设计令牌（@theme）+ Tailwind 入口 + 弹幕动画

src/session/host-session.ts  房主端会话：采集、每个观众三条 PeerConnection、源控制
src/session/viewer-session.ts 观众端会话：收画面、双向语音/摄像头、密码与重连
src/session/chat-store.ts    聊天记录 + localStorage 持久化（纯数据）
src/session/account*.ts      账号状态（一份缓存，顶栏和账号页共用）

src/client/rtc.ts            PeerLink：一条 PC = 一个通道，完美协商 + 统计
src/client/signaling.ts      带重连的 WebSocket 客户端
src/client/mic.ts            麦克风采集
src/client/camera.ts         摄像头采集（画中画，低码率）
src/client/audio-level.ts    实时音量分析（电平条 + 静音检测共用，可复用别人的上下文）
src/client/volume-gain.ts    输出音量：iOS 上把 MediaStream 接进 GainNode 当混音台
src/client/speech-duck.ts    对方语音流上挂分析器，检测到说话就让视频让路
src/ui/use-web-audio.ts      手势/回到前台时解锁 + 重建音频图
src/client/speech-gate.ts    「说话 / 安静」判决器（纯逻辑，带单测）
src/client/capture-audio.ts  采集音频诊断：区分「没轨道」/「选错共享对象」/「静音」
src/client/source-control.ts 房主页 ↔ 源控制扩展桥接的页面侧客户端
public/                       Vite publicDir（构建时原样拷进 dist/public）
extensions/source-control/    MV3 扩展：弹窗配对 + 后台注入 + /host 桥接（不参与构建）
deploy/                       systemd unit / nginx 配置 / 部署脚本
```

信令协议极简，服务端不解析 SDP，只按 `channel` 原样转发：

```
host  ──offer/answer/ice(media|voice)──▶ server ──▶ viewer
```

房间状态全在内存里，重启服务房间就没了；房间凭证和归属写到 MySQL（配了 `DB_HOST` 时）。

---

## 一些实现细节

- **`contentHint = 'motion'`**：影视内容优先保流畅度，掉帧比掉分辨率更难受。
- **`degradationPreference = 'maintain-resolution'`**：网络变差时降帧率而不是降分辨率，
  不然字幕会糊成一片。
- **`monitorTypeSurfaces: 'exclude'`**：禁止共享整块屏幕，避免误把桌面、微信通知露出去。
- **4002 不重连**：被同角色的另一个连接顶掉时如果还重连，两个设备会无限互相踢。
- **`looklookDebug()`**：浏览器控制台里的只读快照，排查用，刻意不暴露 `hostKey`。

---

## 边界

这是给**一个人**在私密房间里实时观看用的：画面不落盘、不产生可分发的副本、
房间靠随机码保护、没有公开列表。

不要做成公开房间、不要录制存档、不要转播 —— 那就从「私人观看」变成「向公众传播」了，
性质完全不同。也正因为如此，本方案刻意**不做** m3u8 抓流和 DRM 解密。
