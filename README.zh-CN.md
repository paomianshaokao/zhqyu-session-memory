# zhqyu-session-memory

[English](README.md) | 中文

[![test](https://github.com/paomianshaokao/zhqyu-session-memory/actions/workflows/test.yml/badge.svg)](https://github.com/paomianshaokao/zhqyu-session-memory/actions/workflows/test.yml)

当前版本：`1.5.4`

面向 OpenCode v2.1.0 及更高版本的会话记忆插件。分发包只包含插件运行所需的
`index.js`、`package.json` 和本文档，不包含任何已有会话数据。

## 安装

1. 将本插件目录（或解压后的目录）复制到任意本地路径。例如：

   ```bash
   mkdir -p ~/.config/opencode/plugins
   cp -R zhqyu-session-memory ~/.config/opencode/plugins/
   ```

2. 编辑全局 `opencode.jsonc`，在 `plugins` 数组中加入插件目录路径。路径可以是
   绝对路径，也可以使用相对于配置文件的路径；下面示例使用绝对路径，请替换为
   实际复制位置：

   ```jsonc
   {
     "plugins": [
       "/实际路径/zhqyu-session-memory"
     ]
   }
   ```

   如果已有其他插件，请保留原有数组项并追加这一项，不要重复创建 `plugins` 键。

3. 重启 OpenCode 服务或 TUI，使插件配置生效。安装过程中不需要修改项目配置，
   也不需要在插件目录执行 `npm install`。

## 工作方式

- 插件注册 `zhqyu_memory_update` 工具。模型在会话发生有持久价值的变化时调用它，
  更新主记忆的**大纲**（这个会话在做什么、做到哪一步），并可追加当天的工作日志。
- 主记忆 `MEMORY.md` 只有两栏：**大纲**和**目录**。大纲由模型维护，目录由插件从
  工作日志自动生成（每天一行）。文件路径、命令、决策、验证细节都在日志里，不占
  上下文。
- 插件同时注册 `zhqyu_memory_read` 工具。模型判断大纲和目录不够时按需取用：
  `date` 读某一天的工作日志、`query` 在全库检索并返回命中行上下文、`section`
  读主记忆的某一栏、`limit` 限制返回行数。不传参数时返回主记忆加日志文件清单。
- 在上下文压缩前，插件会用独立模型调用做脱敏记忆归纳 fallback，将当前转录和已有
  记忆合并；没有可保留信息时不写入。摘要提示会要求移除密码、API key、token、
  cookie 等敏感信息。
- 压缩 fallback 会额外调用一次模型，因此可能产生额外的模型调用和费用；该调用失败
  不会阻止 OpenCode 原生压缩流程。
- 转录来源优先使用压缩事件中的消息；事件不带消息时，改用 `session.context` 读取当前
  会话的活跃上下文，因此两种运行时形态都能取到内容。
- 模型调用先使用默认模型，失败后自动改用服务端默认配置重试一次；模型输出允许纯
  JSON、```json 代码块，或夹在说明文字中的 JSON 对象。
- `zhqyu_memory_update` 还有可选的 `journal` 字段，用于追加当天的工作日志。
  主记忆只存“这本书讲什么”，执行细节、环境探查、可用命令和可复用经验写进日志，
  日志不注入上下文，只在需要时用 `zhqyu_memory_read` 按日期或关键词读取。
- 记忆长度受控：上下文索引会附带占用率；超过 `8000` 字符时插件自动合并精简到
  `6000` 字符以内，精简失败则按栏目预算裁剪；最终写入受 `12000` 字符硬上限保护。
  详细规则见下文「记忆超长精简」。
- 压缩 fallback 的诊断记录写入
  `~/.config/opencode/zhqyu-session-memory/logs/compaction.log`（`0600`）。只记录
  阶段名和脱敏后的错误文本，不记录会话内容、转录原文或凭据。常见阶段名：
  `skip`、`generate-failed`、`generate-retry-failed`、`empty-output`、
  `unparsed-output`、`no-memory`、`saved`、`save-failed`、`journal-failed`、
  `journal-merged`、`turn-skip`、`refresh-marker-failed`、`lock-timeout`、
  `journal-shard-full`、`session-pruned`、`prune-sweep`、`prune-error`，
  以及带 `compaction` / `turn` 前缀的同类记录。

## 三层记忆结构

记忆按“热、冷、检索”分三层，避免上下文被细节撑爆，同时不丢历史：

像一本书：主记忆是大纲和目录，日志是正文。

| 层 | 位置 | 是否进上下文 | 作用 |
| --- | --- | --- | --- |
| 大纲 | `MEMORY.md` 的 `## 大纲` | 是 | 整个会话在做什么、做到哪一步；只在主题真正改变时改写 |
| 目录 | `MEMORY.md` 的 `## 目录` | 是 | 每天一行，由插件从日志自动生成，模型无法改写 |
| 正文 | `journal/YYYY-MM-DD.md` | 否 | 做了什么、文件路径、可用命令、决策与验证、可复用经验 |
| 检索 | `zhqyu_memory_read` | 按需 | 按日期、关键词或栏目取用 |

主记忆的样子：

```markdown
## 大纲
把产品需求文档拆成可执行的开发任务，并完成登录模块重构。任务清单已交付，
登录接口已迁移到新的鉴权流程，正在补集成测试。

## 目录
- 2026-11-20 | 需求文档拆成 24 个任务，按模块分组并标注依赖
- 2026-11-22 | 登录模块改用新鉴权流程，补齐 6 个集成测试
```

上下文里还附一行日志文件清单（含分片数），便于判断哪天内容更多：

```text
Journal: 2026-11-22(5) 2026-11-20(2) (newest first; zhqyu_memory_read with date="YYYY-MM-DD" or "latest" to load a day)
```

### 日志分片

- 同一天的日志追加写入同一个文件，每条以 `## HH:MM` 或模型给出的 `##` 标题开头；
- 单日超过 `8000` 字符时自动分段为 `YYYY-MM-DD-2.md`、`-3.md`，最多 20 段；
- 超过 `30` 天未访问的日文件按 ISO 周合并为 `YYYY-Www.md`，原始日文件删除；
- 会话删除时整个目录（含日志）一起清理。

### 读取上限

- `date` 单次最多返回 `30000` 字符；超出时提示按分片名精确读取（如
  `date: "2026-11-17-2"`）；
- `query` 最多扫描 `2MB` 日志文本，达到预算时在结果末尾提示收窄关键词；
- `limit` 只限制命中条数，默认 `120`。

### 轮数兜底的事件来源

`session.idle` 属于 TUI 层事件，插件的 `ctx.event.subscribe` 收不到。轮数兜底改为监听
服务端实际会发出的 `session.step.ended` / `session.text.ended`，并用时间窗口
（`ZHQYU_MEMORY_TURN_WINDOW_MS`，默认 60000 毫秒）把一次交流里的多个 step 合并为一轮，
避免一次复杂任务被算成十几轮。

### 上下文注入

注入完整主记忆（大纲 + 目录），不做栏目级截断。早期版本只注入每栏前 120 字符的索引，
模型据此重写时会丢掉被截断的部分，导致记忆越用越短。主记忆本身只有几百字符，正常
情况下不会接近 `INJECT_MAX`。

### 目录如何生成

- 每次写入后由插件扫描 `journal/`，每天一行，取当天条目标题；
- 标题是 `## HH:MM 概括` 时只保留概括（日期已在行首，钟点冗余）；
- 标题只有钟点、或只是「概括」「总结」这类空词时，回退到正文首句，并去掉重复的日期前缀；
- 每条截断到 38 字符，每天取最新 5 条，整行最多 200 字符；最多列最近 40 天；
- 内部归档条目「迁移前的状态摘要」不进入目录；
- 目录不经过模型，因此不会被重写或丢失。

### 大纲的粘性

`zhqyu_memory_update` 只要求 `outline`，`journal` 可选：

- 不传 `outline` 时保留已存大纲，因此只追加日志不会改动主线；
- 传空字符串会清空大纲；
- 压缩兜底归纳同样做合并：模型漏返回 `outline` 时保留旧值。

这是为了对抗长会话的记忆漂移——跨天会话里模型容易把大纲改写成「当前这一步在做什么」，
把前半段已完成的主线挤掉。目录由插件生成，即使大纲被改坏，历史也还在日志里。

### 旧格式迁移

1.5.0 之前的 `MEMORY.md` 有八个栏目。首次写入时自动迁移：

- 大纲取旧的 `Goal`（过短时拼上 `Current status`）；
- 其余七个栏目整体归档为日志里的一节「迁移前的状态摘要」，不丢内容；
- 之后按新格式渲染。

迁移只发生在写入时，只读注入不受影响。

### 跨进程与热重载

- 多个 opencode 进程会同时加载本插件，因此除进程内队列外还有一层锁文件
  （`sessions/<hex>/.lock`，`O_EXCL` 创建）：持有者 pid 存活则等待，进程已退出或
  超过 30 秒未释放则立即回收；等满 5 秒仍拿不到锁时降级执行并记 `lock-timeout`，
  保证会话不被阻塞；
- 热重载会留下未退出的旧实例（SSE 流不响应 abort），因此锁表、轮数计数、已删除
  集合等状态挂在 `globalThis` 的共享容器里，所有实例共用同一份，dispose 不清空；
- 轮数计数仍按进程独立，两个进程会各算一遍同一段对话。因此归纳前会检查会话目录里的
  `.last-refresh` 标记文件：最近 `ZHQYU_MEMORY_REFRESH_GUARD_MS`（默认 300000 毫秒）
  内任一进程归纳过，另一进程就跳过并记 `turn-skip`，避免同一段对话被归纳两次；
- 诊断日志带进程号，便于区分多进程来源。

### 并发与生命周期

- 每个会话有一把写入锁，状态摘要、日志追加、旧日志合并、会话删除串行执行；
  模型生成也在锁内，避免两个任务各自基于旧快照互相覆盖；
- 会话删除会先标记、再等待进行中的写入结束，最后删除目录，因此后台刷新不会
  把已删除会话的记忆写回来；
- 压缩前的兜底归纳最多等待 `15` 秒，超时后在后台继续，不阻塞原生压缩。

### 脱敏

写入磁盘前统一执行一次强制脱敏，覆盖私钥、`sk-`/`ghp_`/`AKIA` 等令牌、
`Bearer` 头、URL 内嵌凭据，以及 `password` / `token` / `api_key` / `密码` /
`账号` 等键值对。发给归纳模型的转录和已有记忆也先脱敏。提示词中的“不得保存
秘密”仍然保留，但不再是唯一防线。

### 检索示例

```text
zhqyu_memory_read({ date: "2026-11-17" })   # 读当天完整日志
zhqyu_memory_read({ date: "latest" })       # 读最近一天
zhqyu_memory_read({ query: "LibreOffice" }) # 全库检索，返回命中行前后各一行
zhqyu_memory_read({ section: "大纲" })       # 只读主记忆的某一栏
```

## 记忆超长精简

记忆不会无限增长，插件用三层机制控制长度：

1. **模型主动精简**：上下文附带一行
   `Memory usage: <当前>/12000 characters (<百分比>%)`，规则要求占用超过 80% 时缩短大纲、
   丢弃最旧的目录行，再写入新信息。
2. **写入时自动精简**：`MEMORY.md` 超过 `8000` 字符时，插件会单独调用一次模型，把主
   记忆压缩到 `6000` 字符以内，保持 `大纲` / `目录` 两栏。
3. **结构性裁剪兜底**：模型精简失败时，按栏目预算裁剪（大纲 `3000`、目录 `4000`），
   超预算的部分标注 `…[trimmed]`；最终写入仍受 `12000` 字符硬上限保护。

新结构下主记忆通常只有几百字符，这两条兜底几乎不会触发；保留它们是为了防止目录在
极长会话里无限增长。

因此 `MEMORY.md` 始终可用，不会因为一次大更新被整体截断或丢失结构。

## 轮数兜底归纳

除了模型主动保存和压缩前兜底，插件还会在会话空闲时按轮数做一次兜底归纳：

- 每完成 `6` 轮对话检查一次（一次交流记一轮，见「轮数兜底的事件来源」）；
- 只有最近消息里出现工具调用（`tool` / `tool-result` 等）才真正归纳，纯寒暄或问答不写记忆；
- 同一会话同时最多一个归纳任务，失败只写诊断日志，不重试、不阻塞主流程；
- 上下文在接近阈值时会附带一行 `Turns since last memory write: N.` 提醒模型主动保存。

阈值用环境变量调整：

```bash
ZHQYU_MEMORY_TURNS=6                 # 默认 6 轮；0 表示关闭轮数兜底
ZHQYU_MEMORY_TURN_WINDOW_MS=60000    # 同一轮内多个 step 的合并窗口
ZHQYU_MEMORY_REFRESH_GUARD_MS=300000 # 跨进程防重复归纳的冷却时间
ZHQYU_MEMORY_PRUNE_INTERVAL_MS=60000 # 会话删除检查的最小间隔；0 表示关闭
```

## 数据位置与隔离

默认数据目录为：

```text
~/.config/opencode/zhqyu-session-memory/sessions/
```

每个 `sessionID` 使用独立目录保存 `MEMORY.md` 和 `journal/` 子目录，会话之间不
共享记忆，也不会把一个会话的记忆注入另一个会话。目录权限 `0700`，文件权限 `0600`。

删除会话时插件会**直接删除**对应的记忆目录，不留副本。`session.deleted` 事件实际
不会到达插件的事件流（8 天实测 0 次），所以改用会话存在性核对：对每个记忆目录调用
`ctx.session.get({ sessionID })`，会话仍然存在就保留，抛出 `Session.NotFoundError`
就说明已被删除，整个目录 `rm -rf`。

这个检查在插件启动时、每次归纳结束后、以及每轮对话结束时触发，最小间隔由
`ZHQYU_MEMORY_PRUNE_INTERVAL_MS`（默认 60000 毫秒）控制，所以删除会话后最多一分钟
记忆就会消失。

只认明确的 `NotFound`：网络错误、参数校验错误等一律保留目录，避免误删仍在使用中的
记忆。非十六进制命名的目录和点开头的目录不会被扫描。

没有产出记忆的刷新（空对话或 `NO_MEMORY`）同样要先建目录放跨进程防重复标记。标记
超过 `ZHQYU_MEMORY_REFRESH_GUARD_MS` 后，同一轮检查会回收这种空壳目录；目录里只要还有
记忆、日志或锁，就不会被当成空壳。

路径由环境变量决定：

- 设置 `XDG_CONFIG_HOME` 后，数据目录变为
  `$XDG_CONFIG_HOME/opencode/zhqyu-session-memory/sessions/`。
- 未设置 `XDG_CONFIG_HOME` 时，使用当前用户 home 下的 `.config` 目录。
- 请在启动 OpenCode 服务或 TUI **之前**设置 `HOME`、`XDG_CONFIG_HOME`；不同启动
  环境（例如 shell、桌面启动器、服务管理器）可能拥有不同的环境变量，因此可能
  使用不同的数据目录。迁移环境时请一并迁移对应的 `sessions/` 数据（该数据不在
  本分发包内）。

记忆文件按最小权限创建（目录 `0700`、文件 `0600`）。仍请避免把秘密写入会话，
并将本地数据目录视为敏感数据。

## 卸载

从全局 `opencode.jsonc` 的 `plugins` 数组删除该目录后，重启 OpenCode 服务或 TUI。
如还要删除本地记忆，可在确认不再需要后手动删除对应数据目录；卸载插件不会自动
删除全部历史会话数据。

## 版本与兼容性

- 兼容：OpenCode v2.1.0+（在 v2.4.5 上验证）
- 运行时：需要支持 ES modules 和 Node.js 内置 `node:fs/promises`、`node:os`、
  `node:path` 的 Node.js 环境（Node.js 20+）。
- 本包不携带 `sessions/`、`MEMORY.md`、日志、`node_modules`、密钥或项目数据。

插件使用 OpenCode 的插件接口（`setup(ctx)`、`ctx.session.hook`、
`ctx.session.get`、`ctx.tool.transform`、`ctx.event.subscribe`）。这些接口属于
宿主实现的一部分，未承诺跨大版本稳定；升级 OpenCode 后请先跑一遍测试再部署。

## 项目结构

```text
index.js          插件实现，单文件，无构建步骤
package.json      包元数据与 npm test 入口
README.md         英文文档
README.zh-CN.md   中文文档（本文件）
LICENSE           MIT
tests/            node:test 黑盒测试（模拟插件上下文）
```

运行数据不进入仓库：`sessions/`、`logs/`、`*.bak` 已在 `.gitignore` 中排除。

## 测试

```bash
npm test
# 等价于
node --test tests/*.test.mjs
```

测试在临时目录里加载插件，覆盖：保存与读取、大纲粘性、脱敏、目录生成（空标题、
字面 `\n`、分片排序、只取最新 5 条）、旧八栏迁移、删除会话清理、跨进程防重复归纳。
不需要网络、模型或真实 OpenCode 进程。

## 已知限制

- `session.deleted` 事件不会到达插件，删除清理依靠定期调用 `ctx.session.get`
  核对会话是否存在；只认 `Session.NotFoundError`，其它错误一律保留记忆。
- 会话存在性检查默认每 60 秒最多一次，所以删除会话后记忆最多残留约一分钟。
- 同一会话被多个 OpenCode 进程同时处理时，轮数计数各自独立，靠会话目录里的
  `.last-refresh` 标记合并；极端情况下仍可能重复归纳一次。
- 记忆内容由模型按提示词决定，插件只负责结构、上限、脱敏和兜底归纳。
- 提示词与文档目前为中文。

## 许可证

MIT，见 `LICENSE`。
