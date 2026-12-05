# antigravity-keepalive

让 Antigravity 的长任务不再被中途掐断，并保证重启后黑曜棱镜（Obsidian Prism）仍然生效。

[English](README.md)

## 要解决的两个问题

这两个问题看起来无关，其实是同一类。

**长任务会被掐断。** 生成过程只要静默大约 35 秒，中间链路就会把连接丢掉。回答到一半断掉，只能重来。账号和模型都没问题。

**黑曜棱镜会消失。** 棱镜是通过 Chrome DevTools 协议注入界面的，这要求 Antigravity 启动时带 `--remote-debugging-port=0` 参数。只要用别的方式启动——普通快捷方式、启动脚本、自动更新后的重启——注入就会静默失败。界面变回原样，而且没有任何提示。

## 工作原理

在本机和模型端点之间放一个中继：

```
Antigravity  ->  127.0.0.1:18765/keepalive  ->  你的代理  ->  模型端点
                        |
                   每静默 35 秒
                   发一次 HTTP/2 PING
```

中继向模型端点建立**一条** HTTP/2 连接，所有请求都走它。当这条连接静默满 35 秒时，中继就在**同一条连接**上发一个 HTTP/2 PING 并等待 ACK。连接上一直有流量，中间链路就不会判定它已死亡。

这里的关键是 PING 属于连接层帧，而不是一个新请求。新请求会被服务端看作额外流量，PING 不产生任何业务副作用。

supervisor 进程负责保活两样东西，并且会带好正确的环境变量去启动棱镜的 watcher：

```
supervisor
    |-- 中继 (127.0.0.1:18765)
    |-- 棱镜 watcher（继承 CLOUD_CODE_URL）
             |-- 重启 Antigravity（继承 CLOUD_CODE_URL，并带上 --remote-debugging-port=0）
```

环境变量只能从父进程传给子进程。棱镜 watcher 重启 Antigravity 时用的是它自己的环境，所以 watcher 本身必须带着 `CLOUD_CODE_URL` 启动。这正是需要 supervisor 的原因——而不是两个互不相干的后台任务。

## 环境要求

- Windows 10 或 11
- Node.js 20 及以上
- 已安装 Antigravity
- 一个能访问模型端点的本地 HTTP 代理（Clash、v2rayN、sing-box 等任何提供 HTTP 或混合端口的客户端）

黑曜棱镜是可选的。没装它，保活功能照样可用。

## 安装

```bat
git clone https://github.com/geli55958/antigravity-keepalive.git
cd antigravity-keepalive
node src\cli.mjs doctor
```

`doctor` 会逐项检查并告诉你缺了什么。在继续之前先把报出来的问题解决掉。

然后启动 supervisor 并拉起应用：

```bat
node src\cli.mjs start
node src\cli.mjs launch
```

想要开机自动启动 supervisor：

```bat
node src\cli.mjs install
```

## 命令

| 命令 | 作用 |
|---|---|
| `start` | 在后台启动 supervisor（中继 + 棱镜 watcher） |
| `launch` | 带调试端口和保活端点启动 Antigravity |
| `status` | 查看当前有哪些进程在跑 |
| `doctor` | 检查环境并报告问题 |
| `install` | 把 supervisor 加入 Windows 启动文件夹 |
| `uninstall` | 移除开机自启项 |
| `stop` | 停止 supervisor、中继，以及它自己启动的 Prism watcher |

## 可选参数

| 参数 | 默认值 | 含义 |
|---|---|---|
| `--port <n>` | `18765` | 中继监听端口 |
| `--proxy-port <n>` | 自动探测 | 你的本地代理端口，从系统设置读取 |
| `--app <路径>` | 自动探测 | `Antigravity.exe` 的路径 |
| `--state-dir <目录>` | `%LOCALAPPDATA%\antigravity-keepalive` | 日志和 pid 文件的位置 |
| `--no-watcher` | 关 | 不接管棱镜 watcher |
| `--no-color` | 关 | 关闭彩色输出 |

路径和代理端口都是自动探测的。只有探测结果不对时才需要手动指定。

## 验证是否生效

发一个生成时间超过 35 秒的任务，然后看日志：

```bat
type "%LOCALAPPDATA%\antigravity-keepalive\keepalive.log"
```

找 `generation` 那行，看 `pings=` 是否大于 0：

```
[2026-12-04T12:20:53.927Z] request 4 generation HTTP 200 48210ms bytes=91240 max_gap_ms=38200 pings=3
```

`pings=3` 表示静默期间保活了三次。短任务出现 `pings=0` 是正常的——没有静默到需要发 PING。

## 排查

**`doctor` 提示模型端点不可达。**
代理没运行，或者端口不对。确认代理客户端里的端口和 `doctor` 报告的一致；不一致就传 `--proxy-port <n>`。

**棱镜仍然不出现。**
先看 `status`——如果 `debug port` 显示 `none`，说明 Antigravity 不是通过本工具启动的。关掉它，执行 `node src\cli.mjs launch`。另外确认棱镜本身装好了，本项目不负责安装它。

**双击 VBS 之后毫无反应。**
`.vbs` 文件必须是纯 ASCII。VBScript 按系统 ANSI 代码页解析源文件，含非 ASCII 字符的 UTF-8 文件会被当成非法语法，`wscript` 会在后台弹一个模态错误框并一直等点击。如果你改动了这两个文件，请保持纯 ASCII。

**中继端口被占用。**
18765 上有别的程序。给 `start` 和 `launch` 都传 `--port <n>`，换一个空闲端口。

**`status` 或 `doctor` 提示 watcher「not started by this supervisor」。**
说明另一份安装（或本工具的旧副本）已经在跑 Prism watcher。本 supervisor 不会再起第二个——两个 watcher 会抢着重启应用；也不会停掉不是自己启动的那个。如果你想让本实例接管 watcher，先把另一份的 supervisor 停掉。

**重启之后棱镜不再注入。**
watcher 是用它自己的环境变量重启 Antigravity 的。如果它是本 supervisor 之外启动的，那份环境里既没有 `CLOUD_CODE_URL` 也没有调试端口，两个功能都会失效。让本 supervisor 接管 watcher 即可。

## 实现细节

`src/relay.mjs` 是核心。它接收请求，通过你的代理用 `CONNECT` 建立隧道，自己完成 TLS 握手并通过 ALPN 协商 `h2`，然后在这条 socket 上的 HTTP/2 会话里转发请求。一个定时器监视静默时长；连接空闲满 `idleMs` 时调用 `session.ping()`，并在 `ackMs` 内等待 ACK。PING 失败会直接拆掉请求，而不是让它悬着。

中继还会拒绝不带预期 `Host` 头、或带 `Origin` 头的请求，所以浏览器页面无法把它当成开放代理使用。路径前缀默认是随机的，同样是出于这个考虑。

`src/supervisor.mjs` 每 5 秒巡检一次：中继端口不再响应就重启中继，自己启动的 watcher 的 pid 消失就重启 watcher。它把 `CLOUD_CODE_URL` 传给两个子进程，这样它们拉起的任何进程都会继承。

watcher 的归属由本实例的 `--state-dir` 下的 `watcher.pid` 记录。Prism 自己写的那个 pid 文件是全局共享路径，只能用来判断「有没有别的 watcher 在跑」，不能用来决定停谁——否则两份安装会互相杀对方的 watcher。

## 测试

```bat
node --test
```

中继测试会起一个假的上下游：静默 400 毫秒就断开连接，行为和真实端点一致。然后断言开启 PING 时响应能完整返回，关闭 PING 时响应会被掐断。

## 许可证

MIT
