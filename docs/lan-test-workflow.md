# dev-test 局域网测试

本说明用于让同一 Wi-Fi 下的同事访问当前 `dev-test` 分支运行的 Delegate。本地 LAN 栈只适合受控网络，不能通过路由器端口转发到公网。

## 前置条件

- 宿主机已连接目标 Wi-Fi，例如 BIFNC。
- Docker Desktop 正在运行。
- 当前工作树位于 `dev-test` 分支。
- `Delegate/.env` 只保存在宿主机，不复制给同事。
- 测试使用虚构数据和测试凭据，不使用生产数据库。

检查分支和 Docker：

```bash
cd /Users/xulvheng/workspace/LocalDelegate/Delegate
git branch --show-current
docker compose version
```

LAN 脚本会拒绝非 `dev-test` 分支。若确实需要临时测试其他分支，显式设置 `LAN_ALLOW_OTHER_BRANCH=true`，并在测试记录中写明实际分支。

## 首次启动

在 `Delegate/` 根目录执行：

```bash
pnpm docker:bootstrap:lan
```

该命令会构建当前 commit 的应用、Worker 和 OpenViking 镜像，执行本地迁移和 seed，然后启动 Web、Worker、Workflow Runner 与 OpenViking。它不会启动 Telegram bot、Matrix bridge 或 Compute Broker，因此首次启动不依赖 MinIO 和 Playwright 镜像。

需要测试 Compute Broker 时，先确认 Docker 能拉取 MinIO 和 Playwright 镜像，再执行：

```bash
pnpm docker:up:lan:full
```

Compute Broker 仍只在 Compose 网络中可访问，不会发布到 BIFNC Wi-Fi。

脚本会优先探测 macOS 的 `en0`、`en1`，Linux 使用 `hostname -I`。需要指定 BIFNC 网卡地址时可以显式设置：

```bash
LAN_BIND_IP=192.168.1.42 pnpm docker:bootstrap:lan
```

启动输出会打印三个地址：

```text
Site       http://<LAN_IP>:3000
Dashboard  http://<LAN_IP>:3001
Reps       http://<LAN_IP>:3002
```

LAN 测试账号入口如下。这里按用户要求配置了 Owner 10 个、访客 10 个，共 20 个账号。

```text
Owner 测试账号    http://<LAN_IP>:3001/dev-test/accounts
访客测试账号      http://<LAN_IP>:3002/dev-test/accounts
```

Owner 入口选择账号后会登录 Dashboard，并为每个 Owner 显示独立的测试 Representative。访客入口选择账号后会返回 `lin-founder-rep`，访客身份、公共聊天 Cookie 和历史会话按账号隔离。两个入口分别设置 Cookie，是因为当前 LAN 方案使用 3001 和 3002 两个端口，浏览器 Cookie 不能跨端口共享。

账号页只在 `NODE_ENV=development`、LAN Compose 的 `DELEGATE_TEST_ACCOUNTS_ENABLED=true` 和配置的 LAN Host 同时满足时存在。账号页按你的决定不再增加二次访问口令，因此只应在受控的 BIFNC Wi-Fi 使用。BIFNC 上的其他设备如果能访问该地址，也能选择测试账号，测试结束请停止栈。

同事优先访问公开代表页面：

```text
http://<LAN_IP>:3002/reps/<slug>
```

## 日常启动和停止

代码或配置更新后：

```bash
pnpm docker:up:lan
pnpm docker:ps:lan
```

查看日志：

```bash
pnpm docker:logs:lan
```

测试结束后停止容器并保留测试数据卷：

```bash
pnpm docker:down:lan
```

不要使用 `docker compose down -v`，除非已经确认可以删除本次 LAN 测试数据。

## 验证步骤

先在宿主机验证：

```bash
LAN_IP="$(ipconfig getifaddr en0)"
curl -fsS "http://${LAN_IP}:3002" >/dev/null
curl -fsS "http://${LAN_IP}:3001/health" >/dev/null
```

然后让同事在同一 BIFNC Wi-Fi 中打开 `reps` 地址。若宿主机请求成功、同事请求失败，优先检查：

1. 两台设备是否位于同一网段。
2. BIFNC 是否开启了客户端隔离。
3. macOS 防火墙或 Docker Desktop 是否阻止入站连接。
4. `LAN_BIND_IP` 是否选择了 Wi-Fi 地址，而不是 VPN 或 Docker 网桥地址。

检查内部端口没有被 LAN 发布：

```bash
docker compose -p delegate-dev-test -f compose.yml -f compose.local.yml -f compose.lan.yml ps
```

标准 LAN 栈只应发布 3000、3001、3002。PostgreSQL、MinIO、OpenViking、conversation-worker、workflow-runner 和 compute-broker 应该没有宿主机端口。

## 安全边界

- Dashboard 仍然要求登录。开发认证只适用于可信 Wi-Fi，测试结束后应停止栈。
- Compute Broker 挂载 Docker socket，不能向局域网发布 4010 端口。
- 不开启真实支付、Telegram bot、Matrix bridge 或外部 Webhook。
- 公开聊天会调用本机配置的模型 Provider。测试前确认 API key、模型、调用上限和费用范围。
- 不把 `.env`、访客 Cookie、Owner 会话或模型 key 交给同事。
- 只向同事分享两个测试账号 URI，不分享浏览器 Cookie、Owner 会话、session secret 或模型 key。
- `.local/lan-test.env` 保存 LAN 专用随机 `DELEGATE_AUTH_SESSION_SECRET` 和 `REP_PUBLIC_CHAT_SESSION_SECRET`，该文件被 Git 忽略，不应复制给同事。
- Reps 的 BIFNC HTTP 测试由显式 `DELEGATE_ALLOW_INSECURE_PUBLIC_CHAT_COOKIE=true` 允许非 Secure Cookie，只有 LAN Compose 注入该开关。生产和其他启动方式仍使用 Secure Cookie。
- LAN IP 变化后重新运行 `pnpm docker:up:lan`，不要继续使用旧地址。

## 版本记录

每次启动脚本会输出当前分支、commit 短 SHA、Compose project 和镜像 tag。测试记录应保留这些信息，以便确认同事测试的是哪个 `dev-test` 版本。
