# 联机抓阄 Cloudflare 部署包

这是一个完整的 Cloudflare Workers + Durable Objects 实时联机抓阄应用。

## 功能

- 进入任何页面前需要访问密码：`88888888`
- 主持人创建房间，获得主持人专属链接和参与者链接
- 参与者用手机或电脑打开链接提交纸条
- 主持人页面实时看到纸团进入瓶子
- 摇瓶时纸团在瓶内打乱，内容在纸团之间随机交换
- 停止摇动后倒出纸团，主持人点击一个纸团显示结果
- 每个房间由 Durable Object 独立保存状态
- WebSocket 实时同步；断线会自动重连

## 部署

1. 安装 Node.js 18 或更高版本。
2. 进入本目录：

```powershell
cd F:\code\抓阄\cloudflare-draw-lots
```

3. 安装依赖：

```powershell
npm install
```

4. 登录 Cloudflare：

```powershell
npx wrangler login
```

5. 部署：

```powershell
npm run deploy
```

部署完成后，Wrangler 会输出一个 `workers.dev` 网址。打开它即可创建房间。

默认访问密码是：

```text
88888888
```

需要修改密码时，编辑 `src/worker.js` 里的 `ACCESS_PASSWORD`。

## 本地预览

```powershell
npm run dev
```

然后打开 Wrangler 输出的本地地址。

## 注意

- 第一次部署 Durable Object 需要 `wrangler.toml` 里的 `new_sqlite_classes` 迁移。
- 免费版 Workers 可以使用 SQLite-backed Durable Objects。
- 如果你想绑定自己的域名，可以在 Cloudflare Dashboard 里给 Worker 添加 Route 或自定义域。
