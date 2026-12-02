# 工作区守护进程（workspace-agent）：执行搬进工作区，workspace-service 只管连接与调度

> **状态：设计稿（2026-12-02），未实施。** 评审通过后再动代码。
>
> 关联：[workspace.md](workspace.md)（工作区概念与驱动）、
> [workspace-env-contract.md](workspace-env-contract.md)（驱动抽象；本文落地后取代其中的 `exec` / `fs` 部分）、
> [workspace-local-followups.md](workspace-local-followups.md)（现状速查）、
> [ai-file-manager.md](ai-file-manager.md)（文件业务与 OSS）、
> [workspace-conversation-workdir.md](workspace-conversation-workdir.md)（会话目录）。

## 0. 一句话

**工作区里常驻一个 `workspace-agent`，文件、命令、传输、打包、初始化执行这些脏活全由它做；`workspace-service` 只管连接、生命周期和调度。**

分工用一句话说清：

> service 决定「什么时候、在哪个工作区、按什么顺序做什么」；agent 决定「具体怎么做」。

## 1. 现在的问题

当前容器 / Pod 工作区没有「手」。workspace-service 站在环境外面，所有操作都是隔着一条命令遥控：

- 读文件 = `docker exec` / `kubectl exec` 跑 `cat`、`base64`、`dd`；
- 写文件 = 跑 `mkdir` + 临时文件 + `mv`；
- 列目录 / 搜索 = 跑 `ls`、`find`、`grep`；
- 执行命令 = 跑 `sh -c`，把 stdout / stderr 收完再返回；
- 初始化写技能 = 按 48KB 分批拼 `printf | base64 -d`。

这带来四个结构性问题，不是某一个 bug：

1. **能力被命令行限制**
   - 单次 exec 输出有 64KB 硬上限（`apps/workspace-service/src/workspace/exec/output.ts`），base64 膨胀 4/3，实际只能拿回 48KB；
   - `read-bytes` 现在按 48KB 分片读、拼回来；技能物化按 48KB 分批写；
   - 大文件、二进制、断点续传都没有自然的做法，只能继续加绕路。

2. **没有流式，也没有真正的取消**
   - `exec` 是收完 stdout 才返回，命令跑 5 分钟就等 5 分钟；
   - stdin 只能一次性塞进去，不能交互；
   - 超时只是把本地的流关掉，容器里的进程不保证被杀干净，可能留孤儿。

3. **每一步都贵**
   - 容器里读大文件是 `stat` + 多次分片 exec；写文件是临时文件 + `mv`；
   - 初始化要把多个小文件拼成一批写，只为少几次 `docker exec`；
   - K8s 每条操作还要过 `kubectl` 与 API server。

4. **同一套语义写了两遍**
   - host 用 Node fs（`fs/host-fs.ts`），container / k8s 把每个动作翻译成 shell（`fs/container-fs.ts`）；
   - 列目录、搜索、原子写、越界拦截各写一份，靠一致性测试兜着；
   - 以后加 Windows host、microVM、远程主机，还得再写一套。

另外两条数据面的问题：

- `file-submit` / `file-download` 现在把整个文件读进 service 内存再传 OSS（`packages/ai-data/src/file/file.service.ts`），大文件会把服务当中转站；
- 工作区里的文件预览、下载、上传都受 64KB / 内存中转影响。

**做 daemon 不是为了修 48KB**（昨天已经用分片绕过去了），而是把「隔着命令行遥控」这个结构换掉。

## 2. 目标与非目标

### 2.1 目标

- 文件、命令、传输、打包只有一份实现，host / docker / k8s 共用；
- 大文件走流，不再受单条 exec 输出上限影响；
- 命令执行可流式、可喂 stdin、可精确取消（杀进程组）；
- 初始化、凭据落盘、技能物化都在 agent 里执行，service 不再拼 shell 字符串；
- service 变成「连接 + 调度」：连接池、心跳、重连、生命周期、锁、配额、策略；
- 加一种环境 = 加一种连接方式，不再写一套文件语义；
- 为以后用户自己的设备接入（BYOD）留出连接方向，不要求重写协议。

### 2.2 非目标

- 不把 `ai_files` / OSS 的业务语义搬进 agent：谁、哪个会话、配额、唯一键仍归 service；
- 不改能力对外的名字与入参（`bash`、`file-*`、`credential-*` 仍是原样）；
- 不解决工作区数据持久性：容器 `/workspace` 仍是 tmpfs，重启仍会丢；
- 不做多租户设备市场、设备资源共享；
- v1 不做 k8s 与 BYOD 的实施，只把接口与连接方向留好；
- 工作区预览（[workspace-preview.md](workspace-preview.md)）的端口与进程管理不在本文范围；以后可以让 agent 托管，但 v1 不动；
- 不做「断线续跑」的完整任务系统（见 §5.5）。

## 3. 职责怎么切

### 3.1 agent 做什么（脏活）

| 类别 | 内容 |
| --- | --- |
| 文件 | `list` / `listTree` / `stat` / 读 / 写 / 追加 / 替换 / 删除 / 搜索 / 重命名 / 建目录；路径边界、软链、原子写、流式读写 |
| 命令 | spawn、cwd、env、stdin / stdout / stderr 流、超时、取消（杀进程组）、退出码、输出上限与截断 |
| 传输 | 按预签名 URL 直接拉 / 推 OSS；大文件流式；进度；sha256 校验 |
| 打包 | tar.gz 流式打包 / 解包；路径穿越与软链拦截 |
| 初始化执行 | 装包、写技能、凭据落盘、写 `.billy` 标记；service 给清单与内容，agent 只执行 |
| 沙箱 | host 上的命令用 `sandbox-exec` / `bwrap` 包一层（要先把这块从 kits 抽出来，见 §9.4） |
| 能力上报 | 实测 shell、网络、HOME 可写、能否装全局包、资源限制、平台 |

### 3.2 workspace-service 做什么（连接 + 调度）

| 类别 | 内容 |
| --- | --- |
| 连接 | 每工作区一条 WS、握手、版本校验、心跳、断线重连退避、连接池、健康状态 |
| 生命周期 | `prepare` / `ensure` / 空闲回收 / `dispose`；多副本锁与 `lastUsed` |
| 调度 | 同工作区命令串行、按路径写串行、并发上限、deadline、取消的调度 |
| 策略 | 凭据 gate、`read-only` / `workspace-write`、配额、初始化清单、技能可见性 |
| 业务 | 能力入参校验、错误码、审计、指标、时间线 |

### 3.3 driver 只剩什么

`WorkspaceDriver` 从「执行 + 文件」退化成「环境 + 连接」：

```ts
interface WorkspaceDriver {
  readonly kind: 'host' | 'docker' | 'kubernetes'
  probe(): Promise<{ available: boolean; reason?: string }>
  prepare(ref: DriverRef, config: WorkspaceConfig): Promise<{ ref: DriverRef; started: boolean }>
  /** 起 agent 并返回可连的地址与一次性令牌；已起则复用 */
  startAgent(ref: DriverRef, options: AgentStartOptions): Promise<AgentEndpoint>
  stopAgent(ref: DriverRef): Promise<void>
  dispose(ref: DriverRef, mode: 'stop' | 'purge'): Promise<void>
}
```

`exec` / `fs` 从接口里拿掉；`probe` 变成「runtime 可达 + agent 能握手」。`AgentStartOptions` 带 root、令牌、沙箱模式、fileAccess、连接超时；`AgentEndpoint` 见 §5.3。

### 3.4 三条边界

1. **agent 不碰数据库、不认会话与工作区表**：只认 root、令牌、请求；
2. **service 不碰字节、不拼 shell**：不再出现 `base64`、`tmp + mv`、48KB 分片、`env K=V sh -c`；
3. **能力对外不变**：`bash` / `file-*` 仍是原来的入参与出参，只是底下换了执行方式。

## 4. 总体结构

```
main / agent-runtime（能力调用方）
        │ POST /invoke
        ▼
workspace-service（连接 + 调度）
  解析工作区 → 选 driver → 生命周期 → 锁 / 配额 / 凭据 gate
        │ 每工作区一条 WS（连接池）
        ▼
  link ① listen：service 连进去（host / docker / pod）
  link ② dial：agent 连出来（用户自己的设备，BYOD）
        │
        ▼
workspace-agent（每工作区一个，跑在环境里）
  fs / exec / transfer / pack / setup / 沙箱 / 能力上报
        │
        ▼
工作区目录 + 子进程
```

## 5. 启动与连接

### 5.1 一个工作区一个 agent

统一模型，host 不开特例：

- 一个工作区 = 一个 agent 进程；
- 生命周期跟着工作区：`prepare` 时起，空闲回收时停，`dispose` 时删；
- agent 的身份是 `agentId + workspaceId`，与连接怎么建立无关。

代价：host 上每个活跃工作区一个 Node 进程（几十 MB）。用「懒启动 + 空闲回收停进程」控制；换来崩溃隔离和模型统一。

### 5.2 三种启动方式

| 场景 | 谁启动 | agent 怎么起 | service 怎么连 |
| --- | --- | --- | --- |
| host | service 拉子进程 | `node <agent> --listen 127.0.0.1:0 --root <路径> --workspace <id>`；令牌经环境变量 `BILLY_AGENT_TOKEN` 传入；stdout 打印一行 `{port,pid}` | `ws://127.0.0.1:<port>/agent`，带令牌 |
| docker | service 起容器 + 起 agent | 容器仍 `sleep infinity` 当 PID 1；`prepare` 用 `docker exec -d` 起 agent；镜像内置 `/opt/billy/agent/agent.mjs` | 容器内 `8787` 发布到宿主 `127.0.0.1:<随机>`，service 连宿主端口 |
| k8s（P4） | service 起 Pod + agent | Pod 内 sidecar 或 entrypoint 起 agent；与工作区容器共享 `/workspace` 与网络 | service 连 Pod IP:8787（集群内） |
| 用户设备（P5，BYOD） | 用户安装并启动 | agent `--connect wss://<公网入口>/agent`，主动连出来 | service 不主动连；agent 连进来后注册到连接池 |

**为什么容器不让 agent 当 PID 1**：`/workspace` 是 tmpfs，agent 一崩容器退出、数据全没。保持 `sleep infinity` 当 PID 1，agent 崩了由 service 用 `docker exec -d` 重拉，容器与数据还在。

**为什么容器不主动连出来**：工作区可以配 `containerNetwork=none`（断网），主动外连不可靠。托管环境一律 service 连进去；BYOD 才用主动连出来。

### 5.3 两种连接方向，一套协议

连接层抽象成两种 link：

```ts
type AgentEndpoint =
  | { mode: 'listen'; url: string; token: string }   // service 连进去
  | { mode: 'dial'; agentId: string; token: string } // agent 连出来（BYOD）
```

- `listen`：driver 起好 agent，返回地址与令牌；service 连接。
- `dial`：agent 主动连到公网入口，握手时带 `agentId` / `workspaceId` / 令牌；service 把这个连接登记进池子。
- 握手之后，请求方向、帧格式、方法面完全一样；上层不关心是谁连的谁。

服务侧维护 `workspaceId -> AgentConnection` 的连接池：

- 一条连接 / 工作区 / service 副本；
- 连接前加 per-workspace 锁，避免并发连接风暴；
- 空闲超过 `idleConnectionMs`（默认 5 分钟）关闭连接；工作区本身由回收器处理；
- 断线后下一次请求重连，退避 200ms → 1s → 5s，最多 5 次；仍失败标记 `agent-unavailable`。
- host / docker 仍按现有声明只支持单副本（docker 同宿主多副本需显式开关）；k8s 任意副本都能连 Pod IP；BYOD 的连接只挂在某一个副本上，需要粘性路由或 relay（P5 解决）。

### 5.4 握手与版本

握手（`hello`）带：

```json
{
  "protocolVersion": 1,
  "agentVersion": "2026.12.2+<git sha>",
  "agentId": "agt_xxx",
  "workspaceId": "ws_xxx",
  "root": "/workspace",
  "token": "…",
  "features": { "shell": "sh", "network": "allow", "writeHome": true, "installGlobal": true, "resourceLimits": true, "platform": "linux" }
}
```

- 令牌不对 → `auth-failed`，断开；
- 协议版本不对 → `version-mismatch`，service 按环境处理：
  - host：杀掉旧 agent，用当前 service 内置的 agent 重新拉起；
  - docker / pod：镜像版本与当前 agent 不一致，重建环境（已有镜像比对逻辑可复用）；
- `features` 以 agent 实测为准；建会话前还没有 agent 时，service 仍用配置推导（`features.ts`）做兜底，连接后校正。

### 5.5 连接生命周期与断线语义

```
prepare → startAgent → connect → hello → ready
   → 请求 / 流
   → 空闲 → close（agent 保留，可再连）
   → 回收 / dispose → stopAgent
   → 崩溃 / 断线 → reconnect（退避）→ 失败标记不可用
```

**断线时正在跑的命令怎么办（待拍板，建议 A）**：

- **A. 关连接即杀（5 秒宽限）**：简单、不留孤儿、资源可控；代价是 service 重启或网络抖一下，长命令就没了。
- **B. agent 继续跑、输出缓存、重连后按 `execId` 续上**：抗抖动，但要做任务句柄、输出回放、缓冲上限。
- **C. 默认 A，命令可显式标 `detach` 走 B**。

协议从第一天保留 `execId` 与 `detach` 字段（若按建议 A，v1 只做 A，字段先占位），以后加 B 不算破坏性变更。

**建议先选 A 的理由**：现在 docker exec 断流本来也拿不回输出，长命令的「可续」没有真正兑现；先别为它把协议做成任务系统。

### 5.6 崩溃与回收

| 场景 | 行为 |
| --- | --- |
| host agent 崩 | WS 断开；service 重拉一次；连续失败标记 `agent-unavailable`，不无限重启 |
| host service 重启 | 旧 agent 在无连接 5 分钟后自行退出（`--idle-disconnect-ms`）；新 service 懒启动新 agent。不做 pid 收养，避免误杀 |
| docker agent 崩 | 容器还在，`docker exec -d` 重拉；`/workspace` 数据不受影响 |
| 容器被回收 / 重建 | agent 随之消失；下次 `ensure` 重建容器 + 重跑初始化 |
| 版本升级 | host 重启 agent；docker / pod 重建环境（镜像 tag 比对） |
| 空闲 | 回收器先停 agent，再停环境；host 保留目录，容器数据按原语义清理 |

## 6. 协议

### 6.1 帧格式

一条 WS 连接，控制与数据分开：

- **文本帧**：JSON 控制消息（请求 / 响应 / 事件 / 取消 / 心跳），单帧上限 1 MiB；
- **二进制帧**：`[1 字节通道][4 字节 streamId 大端][数据]`，单帧上限 64 KiB。

通道：

| 通道 | 用途 |
| --- | --- |
| 1 | exec stdout |
| 2 | exec stderr |
| 3 | 文件读（`file.openRead`） |
| 4 | 文件写（`file.openWrite`） |
| 5 | 打包 / 解包数据 |
| 6 | exec stdin |

### 6.2 消息形状

```json
{ "v": 1, "id": "req-1", "method": "fs.stat", "params": { "path": "a.txt" } }
{ "v": 1, "id": "req-1", "ok": true, "result": { "type": "file", "size": 123, "mtime": 1764 } }
{ "v": 1, "id": "req-1", "ok": false, "error": { "code": "not-found", "message": "文件不存在" } }
{ "v": 1, "event": "credit", "streamId": 7, "bytes": 262144 }
{ "v": 1, "event": "progress", "id": "req-2", "done": 1048576, "total": 5242880 }
{ "v": 1, "event": "exit", "execId": "exe-1", "exitCode": 0, "signal": null, "durationMs": 1234 }
{ "v": 1, "cancel": "exe-1" }
```

规则：

- 每个请求一个 `id`，响应原样带回；
- 流式请求的响应先回 `streamId`（exec 回 stdout / stderr / stdin 三个），之后是二进制帧与事件；
- `exec.exit` 是命令结束的唯一信号；流结束不代表进程结束；
- 取消用 `cancel`，agent 杀进程组；
- 心跳用 WS ping/pong（15 秒一次，60 秒无响应断开）。

### 6.3 方法清单

| 方法 | 入参 | 返回 / 流 | 说明 |
| --- | --- | --- | --- |
| `hello` | 握手字段 | `{ok, agentId, features}` | 校验版本与令牌 |
| `health` | — | `{ok, uptimeMs, activeStreams}` | 健康检查 |
| `fs.list` | `path`, `recursive?`, `limit?` | `entries` | 列目录 |
| `fs.listTree` | `path`, `maxDepth`, `excludeDirs` | `entries` | 一次取整棵树 |
| `fs.stat` | `path` | `{type,size,mtime}` | 元信息 |
| `fs.hash` | `path`, `algo?` | `{sha256,bytes}` | 算摘要（提交 / 下载校验用） |
| `fs.read` | `path`, `maxBytes?` | `{text,bytes,truncated}` | 小文本（≤1 MiB）；更大的走 `file.openRead` |
| `fs.readBytes` | `path`, `maxBytes?` | `{base64,bytes}` | 小二进制（≤1 MiB）；更大的走 `file.openRead` |
| `fs.write` | `path`, `content`, `mode?` | `{bytes}` | 小文本，原子写 |
| `fs.writeBytes` | `path`, `base64`, `mode?` | `{bytes}` | 小二进制，原子写 |
| `fs.append` | `path`, `content` | `{bytes}` | 追加 |
| `fs.replace` | `path`, `find`, `replace` | `{replaced}` | 文本替换 |
| `fs.remove` | `path`, `recursive?` | `{}` | 删除 |
| `fs.mkdir` | `path` | `{}` | 建目录 |
| `fs.search` | `path`, `query`, `limit?` | `{paths}` | 文本搜索 |
| `fs.rename` | `from`, `to` | `{}` | 重命名 |
| `file.openRead` | `path`, `offset?`, `length?` | `{streamId,size}` | 流式读 |
| `file.openWrite` | `path`, `size?`, `mode?` | `{streamId}` | 流式写，temp + rename |
| `exec.start` | `command`, `cwd?`, `env?`, `timeoutMs?`, `maxOutputBytes?`, `shell?`, `detach?` | `{execId, stdoutStreamId, stderrStreamId, stdinStreamId}` | 起命令 |
| `exec.cancel` | `execId`, `signal?` | `{}` | 杀进程组 |
| `transfer.pull` | `url`, `path`, `headers?`, `sha256?`, `size?`, `timeoutMs?` | 进度事件 + `{bytes,sha256}` | 从 URL 拉到工作区 |
| `transfer.push` | `path`, `url`, `headers?`, `sha256?` | 进度事件 + `{bytes,sha256}` | 从工作区推到 URL |
| `pack.create` | `path`, `output`, `format`, `excludes?` | 进度 + `{bytes,sha256}` | 打包 |
| `pack.extract` | `archive`, `dest`, `overwrite?` | 进度 + `{entries}` | 解包 |
| `policy.update` | `fileAccess?`, `env?` | `{}` | 会话权限 / 环境变化 |
| `setup.apply` | `plan` | `{done, partial}` | 初始化（P3） |

方法参数里的路径统一是**工作区相对路径**；agent 自己拼 root、自己校验边界。

### 6.4 流与背压

- 每条流有独立窗口，初始 1 MiB；
- 发送方窗口用完就停；接收方消费后发 `credit`（每消费 256 KiB 发一次）；
- 控制帧不受窗口限制；
- 单工作区并发流上限默认 8（service 与 agent 都检查，超了回 `busy`）；
- 写文件时 credit 反映「已落盘」，不是「已收进内存」；
- 读文件时 credit 反映「已写入 WS」，避免 agent 把整个文件读进内存。

### 6.5 错误码

| 错误码 | 含义 |
| --- | --- |
| `unsafe-path` | 越出工作区 / 软链逃逸 |
| `read-only` | 只读工作区拒绝写 |
| `not-found` | 路径不存在 |
| `invalid-input` | 参数不合法 |
| `io-error` | 读写失败 |
| `timeout` | 超时 |
| `cancelled` | 被取消 |
| `busy` | 并发流超限 |
| `unsupported` | 当前环境不支持 |
| `network-unavailable` | 工作区断网，直传不可用 |
| `auth-failed` | 令牌不对 |
| `version-mismatch` | 协议 / 版本不匹配 |
| `connection-lost` | 连接断开，在途请求失败 |
| `agent-unavailable` | agent 连不上 / 连续重启失败 |

与现有 `WorkspaceErrorReason`（`not-found` / `invalid-input` / `unsafe-path` / `runtime-unavailable` / `exec-failed` / `timeout`）保持兼容：service 把 agent 错误翻译成现有能力错误码，新增的码只用于内部排障与重试判断。

### 6.6 重试与幂等

- 读类（`fs.stat` / `fs.list` / `fs.read` / `fs.search`）：可重试一次；断线后由 service 重连再试；
- 写类（`fs.write` / `fs.append` / `fs.replace` / `fs.remove` / `file.openWrite`）：不自动重试，避免重复副作用；
- `exec.start`：不自动重试；是否重跑由上层决定；
- `transfer`：拉 / 推都带 `sha256`，失败重试前先校验目标是否已完整；
- 每个请求带 `id`，agent 日志记 `id + method + 耗时`，排障能对上。

## 7. 数据面

### 7.1 文件读写

- 小文件（≤1 MiB）走 `fs.read` / `fs.write`，JSON 里带内容；
- 更大文件走 `file.openRead` / `file.openWrite`，二进制帧流式传输；service 侧按业务上限（如 `readMaxBytes`）收集，行为与现在一致，只是不再受单条 exec 的 64KB 限制；
- 写一律「同目录临时文件 + rename」，读端只会看到旧版或新版；
- 读支持 `offset` / `length`，以后做断点或分段预览不用改协议；
- 目录树、搜索在 agent 内实现，不再翻译成 `find` / `grep`；
- `fs.hash` 在 agent 内算 sha256，避免 service 为了校验再读一遍。

### 7.2 上传下载与 OSS

**原则：OSS 仍是文件的持久位置，service 仍是业务记录的唯一写方；agent 只搬字节。**

- `file-submit`（工作区 → OSS）：
  1. service 校验路径 / 大小 / 配额，生成预签名 PUT URL（现有 `getPresignedUrl` 已支持）；
  2. 调 agent `transfer.push`，agent 读文件、算 sha256、PUT 到 URL、回报 `bytes/sha256`；
  3. service 写 `ai_files` 行。
- `file-download`（OSS → 工作区）：
  1. service 查 `ai_files` 行，生成预签名 GET URL（现有 `getDownloadUrl` 已支持）；
  2. 调 agent `transfer.pull`，agent 拉取、校验 sha256、原子写入目标路径；
  3. service 回报 bytes / sha256。
- **断网兜底**：工作区 `network: deny` 时 agent 返回 `network-unavailable`；service 走代理模式：从 OSS 读流、经 `file.openWrite` 写进工作区（或反向 `file.openRead` 后 PUT），仍然流式，不整包进内存。
- agent 不持有平台密钥：只拿短时预签名 URL（默认 1 小时）与期望 sha256。

### 7.3 打包与解包

- 格式：`tar.gz`（纯 JS 实现，Windows host 也能跑，不依赖系统 `tar`）；
- `pack.create`：流式打包到目标文件，支持排除目录；完成后返回 `bytes/sha256`；
- `pack.extract`：流式解包到临时目录，校验通过后 rename / 合并到目标：
  - 拒绝绝对路径、`..`、软链 / 硬链逃逸、设备文件、超过条数 / 总大小上限的包；
  - `overwrite=false` 时目标已存在则报错，不静默覆盖；
- 打包 / 解包都走通道 5，进度事件可取消。

### 7.4 与 `file-submit` / `file-download` 的关系

- 业务代码（`packages/ai-data`）仍通过 `WorkspaceFsPort` 取文件；v1 保持现有 Buffer 方法，避免一次改太多；
- `WorkspaceFsPort` 增加 `transferPush` / `transferPull`（动作是「按 URL 推 / 拉」），由 workspace-service 的内部接口实现，`FileService` 不直接碰 agent 客户端；
- `transfer` 只接受 service 生成的预签名 URL；不接受模型传入的任意 URL（防 SSRF）；
- `FileService.submit` / `download` 改成优先走 `transfer`，失败或断网再退回原有的整包路径；
- OSS 的 key、权限、配额、`ai_files` 行仍由 `FileService` 管，agent 不碰。

## 8. 安全边界

### 8.1 端口与令牌

- host：agent 只监听 `127.0.0.1`，随机端口；
- docker：容器内监听 `127.0.0.1:8787`，只发布到宿主 `127.0.0.1:<随机>`；
- k8s：Pod 内监听，靠 NetworkPolicy 限制只有 workspace-service 能访问；
- 令牌每次启动随机生成（32 字节），通过环境变量传给 agent，不写进命令行参数、不写日志、不进 URL query；
- 握手失败直接断开，不暴露内部错误细节。

### 8.2 路径

- 所有路径以工作区 root 为基准解析；
- 拒绝 `..` 逃逸、绝对路径、软链指向 root 外；
- macOS 用 `realpath` 处理 `/tmp` → `/private/tmp` 这类软链；
- `read-only` 模式在 agent 侧强制：写类方法直接返回 `unsafe-path`（或 `read-only`）；
- 用户指定目录（host）同样只允许在 root 内。

### 8.3 命令

- env 通过 spawn 的 `env` 传，不拼进命令字符串，避免引号 / `$` / 换行注入；
- 命令用 `sh -c`（Windows `cmd /c`），shell 类型由 agent 实测上报；
- host 上用系统沙箱包装（`sandbox-exec` / `bwrap`），沙箱不可用仍 fail closed；
- 超时 / 取消 / 断线一律杀**进程组**（POSIX `detached` + `kill(-pid)`，Windows `taskkill /T /F`），不留孤儿；
- 输出按字节截断，带截断标记；截断只影响给模型的文本，不影响流式传输。

### 8.4 凭据

- 凭据来源、解析、授权仍在 service（`credential/gate.ts`、`credential/import.service.ts`）；
- agent 只在初始化时接收「写哪些文件、写什么内容、什么权限」，写到 service 指定的路径；这类写只对初始化计划开放（`setup.apply`），模型的 `fs.*` 能力看不到工作区外的路径；
- 执行时凭据通过 env 注入，agent 不落盘、不记日志；
- 凭据目录（`.ssh` 等）仍在 service 的 denylist 里，agent 侧也做一次路径校验。

### 8.5 用户设备（BYOD，P5）

- 设备在平台安全边界之外：agent 以用户权限运行，平台不能假设沙箱 / 资源限制生效；agent 的路径检查是「防手滑」，不是「防恶意」；
- 设备令牌绑「用户 + 设备」，可撤销；只允许该用户的会话使用；
- 设备只拿预签名 URL 与命令意图，不拿平台密钥；
- 平台侧审计「哪台设备、哪个会话、执行了什么」；
- 设备离线 → 工作区 `offline`，请求快速失败（是否排队见 §13）。

## 9. 代码位置与改动

### 9.1 新增

| 位置 | 内容 |
| --- | --- |
| `apps/workspace-agent/` | agent 进程：入口、WS 服务端、会话、fs / exec / transfer / pack / setup、能力上报 |
| `packages/contracts/src/workspace-agent.ts` | 帧结构、方法入参、错误码、上限、协议版本（先放 contracts，代码量大了再拆包） |
| `apps/workspace-service/src/workspace/agent/` | WS 客户端、连接池、link（listen / dial）、请求与流 API |

### 9.2 改造

| 位置 | 改动 |
| --- | --- |
| `apps/workspace-service/src/workspace/environment/types.ts` | 去掉 `exec` / `fs`；加 `startAgent` / `stopAgent` |
| `.../environment/host.driver.ts` | 只保留目录准备、agent 起停、释放；命令 / 文件逻辑删除 |
| `.../environment/container.driver.ts` | 只保留容器起停、agent 起停、端口发现；文件翻译删除 |
| `.../workspace-runtime.service.ts` | `exec` / `fs` 改为调 agent 客户端；锁、回收、凭据 gate 保留 |
| `.../setup/setup.service.ts` | 装包 / 写技能 / 凭据落盘改调 agent；去掉 `WRITE_CHUNK_CHARS` 分批 |
| `.../capabilities/*` | 对外不变，内部调 runtime 的方式不变 |
| `packages/ai-data/src/file/file.service.ts` | `submit` / `download` 优先走 `transfer`；保留整包兜底 |
| `packages/ai-data/src/file/workspace-fs.port.ts` | 新增 `transferPush` / `transferPull`（P2） |

### 9.3 删除（P1 之后）

- `apps/workspace-service/src/workspace/fs/container-fs.ts`（shell 翻译）
- `apps/workspace-service/src/workspace/fs/host-fs.ts`（Node fs 实现，语义搬进 agent）
- `apps/workspace-service/src/workspace/exec/env.ts`（`env K=V sh -c` 前缀拼接）
- `apps/workspace-service/src/workspace/exec/output.ts` 的容器分支（上限与截断逻辑移进 agent；service 侧只保留一个不区分环境的流收集小工具）
- `apps/workspace-service/src/workspace/setup/shell.ts` 的 exec 版实现（Node fs 版也由 agent 替代）

### 9.4 沙箱与共享代码

host agent 要执行命令，必须复用现有 L1 沙箱（`packages/kits/src/workspace/**`）。**不能把整个 `@repo/kits` 拖进 agent**（它带 Nest 模块）：

- 把沙箱包装抽成小包（如 `packages/workspace-sandbox`），或抽成 `@repo/kits` 的一个无 Nest 依赖子入口；
- agent 启动时由 service 传 `--sandbox seatbelt|bwrap|none`、`--workspace-root`、`--file-access`；
- 沙箱不可用仍 fail closed（与现在一致）。

### 9.5 配置与镜像

新增环境变量（示例）：

```env
WORKSPACE_AGENT_ENABLED=host,docker   # 按 driver 灰度；默认空 = 走旧路径
WORKSPACE_AGENT_BIN=                  # host agent 路径；默认取 service 包内 dist
WORKSPACE_AGENT_PORT=8787             # 容器内监听端口
WORKSPACE_AGENT_CONNECT_TIMEOUT_MS=10000
WORKSPACE_AGENT_IDLE_CONNECTION_MS=300000
WORKSPACE_AGENT_MAX_STREAMS=8
```

镜像：

- `docker/Dockerfile.workspace-image`：加一个构建阶段把 agent 打成单文件（或带最小 `node_modules`），复制到 `/opt/billy/agent/`；
- `docker/Dockerfile.workspace-service`：把 host agent 产物一起打进 service 镜像；
- 注意：新增 `apps/workspace-agent`（以及可能的 `packages/workspace-sandbox`）是 workspace 成员，8 份服务 Dockerfile 的 `COPY .../package.json` 清单都要同步（仓库已有这个约定）。

## 10. 分阶段

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0 | 协议 + agent 骨架 + fs 基础 + exec 基础 + host link + service 客户端；开关默认关 | host 上跑通读写 / 列目录 / 搜索 / 命令；一致性测试可跑 |
| P1 | docker link + 镜像内置 agent + 切换 fs；删 48KB 分片读、48KB 批量写 | host / docker 同一套文件测试全绿；200KB 与 20MB 读写 sha256 一致（200MB 本地基准可选） |
| P2 | exec 流式 + 取消 + 断线杀；`file-submit` / `download` 走 transfer（OSS 直传 + 断网兜底） | 大文件不整包进 service 内存；取消不留孤儿；断线 5 秒内杀进程 |
| P3 | 打包 / 解包；初始化与凭据落盘改走 agent | 解包安全用例全过；技能物化不再分批 |
| P4 | k8s | Pod 内 agent 可连；多副本连接与锁语义验证 |
| P5 | BYOD（单独设计） | 设备配对、主动外连、离线语义、多副本路由 |

每个阶段：

- 按 driver 加开关（`WORKSPACE_AGENT_ENABLED`），旧路径保留，可一键回滚；
- 双跑一段时间：同一请求两边都跑，比对结果（只读操作）；
- 删除旧代码放在阶段验收之后，不提前删。

## 11. 测试与验收

### 11.1 同一套测试跑 host 与 docker

| 用例 | 断言 |
| --- | --- |
| 写后读回 | 中文、emoji、CRLF 完全一致 |
| 原子写 | 并发读不会读到半截；不残留临时文件 |
| 列目录 / 树 | 隐藏文件、空目录、中文名、深度上限、排除目录 |
| 搜索 | 命中路径正确；二进制不崩；无命中返回空 |
| 越界 | `../`、绝对路径、软链逃逸 → `unsafe-path` |
| 删除 | 文件 / 目录递归；不存在不报错 |
| 大文件 | 200KB 与 20MB 读写 sha256 一致；RSS 有界（200MB 本地基准可选） |
| 输出截断 | 按字节截断，中文不乱码 |
| 超时 / 取消 | 进程组被杀，无孤儿 |
| env 注入 | 空格、单引号、`$`、换行不被解释 |
| 并发写同路径 | 串行，最终为最后一次写入 |
| 断线 | 在途请求失败；exec 5 秒内被杀；写不留临时文件 |

### 11.2 其它

- 现有 workspace-service 测试（171 条）全过；
- `pnpm typecheck` / `pnpm test` / `pnpm verify` 全过；
- 性能基线：`fs.stat` / `fs.list` / `fs.read` / `fs.write` / `exec.start` 的 p50 / p95，与现在 `docker exec` 对比，记录在开发日志；
- 安全用例：错误令牌、版本不匹配、路径穿越、软链、命令注入、孤儿进程。

## 12. 风险

| 风险 | 说明 | 应对 |
| --- | --- | --- |
| host 进程数 | 每个活跃工作区一个 Node 进程 | 懒启动 + 空闲回收；观察 RSS，必要时改共享 daemon（但会破坏「一个工作区一个」的统一模型，先不做） |
| 版本耦合 | agent 与 service 协议必须匹配 | 握手校验；host 重启 agent，容器重建；镜像 tag 比对 |
| 镜像构建 | agent 产物要进工作区镜像 | 单独构建阶段；CI 里跑一次镜像冒烟 |
| macOS Docker | 容器 IP 不可直连 | 发布到 `127.0.0.1` 随机端口 |
| K8s 多副本 | 多个副本可能各连一条；BYOD 连接只挂一个副本 | listen 模式任意副本可连 Pod IP，锁跨副本；BYOD 需要粘性或 relay |
| BYOD | 设备在安全边界外、NAT、离线 | 单独设计；令牌可撤销；只给预签名 URL |
| Windows host | 没有 POSIX shell / tar | agent 纯 Node；`cmd`；tar.gz 用 JS 实现；沙箱 `none` |
| 容器数据 | tmpfs，重建即丢 | 文档写清；agent 崩不杀容器；容器回收即丢属既有语义 |
| 依赖 | 新增 `ws` 等 | 锁版本；agent 尽量少依赖 |
| 回滚 | 新旧两套执行路径 | 按 driver 开关；旧路径保留到阶段验收后再删 |
| 文件业务回归 | `file-submit` / `download` 改动面大 | 先保留整包兜底，再切流式；补端到端用例 |

## 13. 待拍板

| # | 问题 | 建议 |
| --- | --- | --- |
| Q1 | 断线语义 A / B / C | **A（5 秒宽限杀）**；协议预留 `execId` / `detach` |
| Q2 | BYOD 是否进 v1 | **不进**；v1 只留 link 的 dial 方向与握手字段，P5 单独设计 |
| Q3 | host 沙箱怎么共享 | 抽小包 / 无 Nest 子入口；不把 `@repo/kits` 拖进 agent |
| Q4 | 打包格式 | **tar.gz**，纯 JS |
| Q5 | 协议数据结构放哪 | 先放 `packages/contracts`，代码量大了再拆 `packages/workspace-agent-protocol` |
| Q6 | 初始化 / 凭据何时搬 | P3；v1 先让 fs / exec 跑通 |
| Q7 | k8s 用 sidecar 还是 entrypoint | P4 再定；优先 sidecar（`kubectl exec` 不好常驻） |
| Q8 | BYOD 公网入口 | 单独 `agent-gateway` 或 workspace-service 新端口；P5 定 |

## 14. 与现有文档的关系

- [workspace-env-contract.md](workspace-env-contract.md)：本文落地后，§3 驱动接口里的 `exec` / `fs` 由 `startAgent` / `stopAgent` 取代；`EnvFeatures` 保留，改为 agent 实测上报、连接前仍用配置推导。
- [workspace.md](workspace.md)：概念模型（工作区 = 执行环境）不变；§2 驱动部分补一句「驱动只负责环境与连接，执行在 agent」。
- [workspace-local-followups.md](workspace-local-followups.md)：§2.3 / §2.4 里「读文件 = 容器 cat」「写文件 = tmp + mv」「每条文件操作一次 exec」在 P1 后失效，届时更新。
- [ai-file-manager.md](ai-file-manager.md)：`file-submit` / `file-download` 的搬运方式改成 agent transfer；`ai_files` 与 OSS 的语义不变。
- `.agents/memory/workspace-runtime.md`、`workspace-file-concurrency.md`、`ai-file-management.md`：实现后按实际改口径，尤其「48KB 分片」与「容器 fs 翻译」两段会失效。
