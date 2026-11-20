# looklook

一对一私密同屏观看。房主在自己电脑上播视频（腾讯视频 / 芒果TV / 任何人网页），
把那个浏览器标签页的画面和声音通过 WebRTC **点对点直连**推到对方浏览器。
对方只需要打开你的网站链接，**不用登录任何视频平台，也不用装插件**。

## 为什么是这个方案

「一起看」有两条完全不同的技术路线：

| 路线 | 原理 | 对方要什么 |
|---|---|---|
| 同步进度（Teleparty 那类） | 两边各自播，只同步 play/pause/seek | 自己的会员账号，还要打开源站 |
| **共享画面（本项目）** | 房主播，画面实时转给对方 | 什么都不用 |

你的需求是「只有一个人有会员、对方只上我们自己的网站」，所以只能走第二条。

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

## 快速开始

```bash
npm install
cp .env.example .env
npm start
```

打开 http://localhost:8080/host

1. 点「创建房间」，复制链接
2. 点「选择标签页并开始」，选中正在播视频的那个 Chrome 标签页
   - **务必勾选左下角「同时分享标签页音频」**，否则对方听不到声音
3. 把链接发给对方，他打开后点「进入观看」

> 选中的标签页可以切到后台，`getDisplayMedia` 不会因此中断。
> 但别关掉那个标签页，也别全屏到把 Chrome 窗口隐藏后再选窗口共享。

---

## 部署到服务器

```bash
# 首次（装 node、配 nginx、配 systemd）
DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh --bootstrap

# 以后每次改完代码
DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh
```

部署脚本做的事：rsync 同步 → `npm install` → 写 systemd unit → 重启 → 健康检查。
幂等，可以反复跑；`--dry-run` 只打印会同步什么。

线上形态：

```
公网 443 (nginx + Let's Encrypt)
        └── 反代 → 127.0.0.1:8080 (node, systemd 托管)
```

- Node 只绑 `127.0.0.1`，公网只能经 nginx 进来（安全组不用额外放行 8080）
- nginx 里为 `/signal` 透传 `Upgrade`，并把 `proxy_read_timeout` 拉到 1 小时，
  否则信令连接会被 nginx 60 秒掐断
- systemd unit 里 `MemoryMax=256M`，防止它拖垮同机的 mysql

改完 nginx 配置记得 `nginx -t && systemctl reload nginx`。

---

## 让对方能访问到

`getDisplayMedia` 和 WebSocket 都需要**安全上下文**：`localhost` 例外，
其他情况必须是 `https://`。

### 最简单：Cloudflare Tunnel

```bash
brew install cloudflared
cloudflared tunnel --url http://localhost:8080
```

它会输出一个 `https://xxx.trycloudflare.com` 的地址，直接用这个地址就行。
缺点：每次重启换域名，且流量经过 Cloudflare。

### 或者：有公网 IP 的 VPS + Caddy

```caddyfile
look.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

注意 WebSocket 需要透传，Caddy 默认就支持。

### 或者：Tailscale

只给一个人看的话，`tailscale serve` 是最省心的，而且完全不经过第三方 CDN。
缺点是对方也得装 Tailscale。

---

## TURN：跨网失败时的必需品

WebRTC 直连成功率大约 **85%**。剩下的情况（双方都在运营商级 NAT 后面、企业网络、
某些 4G/5G），必须先经过 TURN 服务器中继才能连通 —— 表现是「一直卡在连接中」。

```bash
# 在公网 VPS 上
PUBLIC_IP=1.2.3.4 TURN_PASSWORD=换个强密码 docker compose up -d
```

开放端口：`3478/udp`、`3478/tcp`、`49160-49200/udp`。

然后把 TURN 写进 `.env`：

```env
ICE_SERVERS=[{"urls":["stun:stun.l.google.com:19302"]},{"urls":["turn:1.2.3.4:3478?transport=udp","turn:1.2.3.4:3478?transport=tcp"],"username":"looklook","credential":"换个强密码"}]
```

重启服务生效。TURN 中继会吃服务器带宽 —— 1080p 约 6 Mbps/人。

**不想自建**的话，Cloudflare Calls 和 LiveKit Cloud 都有免费额度，把它们的
TURN 凭据填进 `ICE_SERVERS` 即可。

---

## 排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 对方看到黑屏，但你自己预览正常 | DRM 截录屏防护 | 这条路线走不通，见上面「先做这一步」 |
| 对方没声音 | 没勾选「同时分享标签页音频」 | 重新选一次标签页，勾上那个勾选框 |
| 声音发闷、忽大忽小 | 浏览器把音频当会议通话处理了 | 已默认关闭三个处理项；若仍如此，检查是不是共享了整个桌面而不是标签页 |
| 卡在「连接中」 | NAT 打洞失败 | 配 TURN（见上） |
| 画质糊 | 码率被压低 | 房主端看「发送码率」，正常 1080p 应在 4–8 Mbps。低于 2 Mbps 多半是上行不够或触发了带宽自适应 |
| 延迟 1 秒以上 | 走成了 TURN 中继且链路远 | 换近一点的 TURN 节点，或改用 Tailscale 直连 |
| `getDisplayMedia` 报 NotAllowedError | 页面不是 https/localhost | 用 Cloudflare Tunnel 或 Tailscale |
| 房主刷新页面后对方没画面 | 采集流需要重新授权 | 重新点「选择标签页并开始」 |

---

## 结构

```
server/index.js      HTTP 静态服务 + WebSocket 信令 + 房间管理（唯一依赖 ws）
public/index.html     落地页
public/host.html      房主端：创建房间 / 采集 / 预览 / 实时码率
public/host.js        采集 + offer 端 WebRTC
public/watch.html     观众端：全屏播放器
public/watch.js       接流 + answer 端 WebRTC
```

信令协议极简，就是原样转发：

```
host   ──offer──▶  server  ──▶  viewer
host   ◀─answer──  server  ◀──  viewer
双方    ◀─ice────▶  server  ◀─▶ 双方
```

房间状态全在内存里，重启服务房间就没了。房间码 12 小时无活动自动回收。

---

## 一些实现细节

- **`contentHint = 'motion'`**：影视内容优先保流畅度，掉帧比掉分辨率更难受。
- **`degradationPreference = 'maintain-resolution'`**：网络变差时降帧率而不是降分辨率，
  不然字幕会糊成一片。
- **`monitorTypeSurfaces: 'exclude'`**：禁止共享整块屏幕，避免误把桌面、微信通知露出去。
- **800ms 等待 ICE**：收集到第一批候选再发 offer，协商明显更快。
- **重协商**：连接 `failed` 时观众会发 `renegotiate`，房主重建 PeerConnection 重试一次。

---

## 边界

这是给**一个人**在私密房间里实时观看用的：画面不落盘、不产生可分发的副本、
房间靠随机码保护、没有公开列表。

不要做成公开房间、不要录制存档、不要转播 —— 那就从"私人观看"变成"向公众传播"了，
性质完全不同。也正因为如此，本方案刻意**不做** m3u8 抓流和 DRM 解密。
