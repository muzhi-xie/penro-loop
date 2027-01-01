# Penro Loop

[![arXiv](https://img.shields.io/badge/arXiv-2612.27532-b31b1b.svg)](https://arxiv.org/abs/2612.27532)
[![License Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

[English](README.md) · **简体中文**

Penro Loop 让长时间运行的 Agent 会话始终保持在有限的上下文窗口之内。它会估算“把旧工作总结掉”什么时候划算，让当前请求始终可见，并把原始消息和体积较大的工具输出存到磁盘上，供之后恢复。宿主继续保留自己的有序消息列表，并掌控模型调用。

控制器会把服务商的分层 KV 缓存定价和前缀失效的经济账一并算进去：复用已缓存的前缀，可能比处理全新输入更便宜；而改写靠前的消息会让后面已缓存的部分失效。因此 Penro Loop 会把这笔重写成本，与今后每次请求少带 token 所省下的费用放在一起权衡。

> **从干净的研究基准走向真实世界的 Harness——欢迎社区一起参与：** Penro Loop 脱胎于轨迹清晰、线性的学术实验。而真实的编码会话要复杂得多——分支树切换与回退、被中断的工具调用、宿主侧改写、Windows 文件系统以及不断演进的服务商特性，都会暴露出基准测试里从未出现过的边界情况。核心的压缩经济学已经过验证，而把工程底座和宿主适配器打磨到满足日常生产使用，目前正在 `ai-preview` 上持续推进。非常欢迎附带真实复现的缺陷报告、跨平台测试以及小而聚焦的 PR！

![Penro Loop 统一上下文架构](docs/assets/penro-loop-architecture.svg)

## 宿主支持与退出方式

要兑现已验证的成本收益和任务质量，Penro Loop 需要宿主提供两项能力：**（1）在每次模型请求之前，投影或改写历史 `messages[]`**（原生支持，或通过用户自行配置的本地 API 端点实现）；**（2）读取每次响应的 `usage` 计数**。我们有意**不**提供“只靠 Skill、无法折叠历史轮次”的降级方案。

| 层级、宿主类型与代表宿主 | 状态 | 使用方式 | 要求与取舍 | 如何退出 |
| --- | --- | --- | --- | --- |
| **第 1 层 · 原生扩展（Pi）**<br>开放钩子的编码 Harness（`pi-coding-agent`） | **可用** | `pi install git:github.com/muzhi-xie/penro-loop`，然后运行 `/reload`。 | 每个会话一份私有本地归档；没有代理开销，KV 缓存完全对齐，使用服务商返回的精确 `usage`。 | 随时可以停用或卸载——Pi 保留自己的只追加日志，磁盘归档仍是普通的可读文件。会话中途的**冻结模式**（保留已有摘要，新轮次原样透传）**正在开发中**。 |
| **第 1 层 · 原生扩展（Oh My Pi）** | **预览** | 在源码目录执行 `npm ci`、`omp plugin link .`，然后重启 OMP。 | 本地私有归档，支持恢复历史未变的会话和在当前进程中分叉整个会话。工具权限与原生压缩由 OMP 管理。 | `omp plugin uninstall penro-loop` 后重启。会话记录和本地归档仍保留在磁盘上。 |
| **第 1 层 · 原生扩展（DeepSeek Harness）**<br>开放钩子的 Cordis Harness（`@deepseek-ai/dsh` `>=0.3.0-rc.4`） | **可用（beta）** | `dsh plugin add penro-loop`（或在 DSH Web UI 的 **Plugins → Discover** 中添加 `https://github.com/muzhi-xie/penro-loop`）。 | 原生 Cordis 包（`penro-loop`），使用 DSH 自带的 `surfaceOp` 替换日志、`agent/pre-step`、`tools/post-execute`、`/penro` 命令，以及实时的 Web UI 底部状态栏；没有代理开销，宿主端零运行时依赖。 | **原生冻结与卸载**：运行 `/penro freeze`（或点击 Web UI 状态栏中的 **Freeze**），即可保留已有摘要并让新轮次原样透传；也可随时运行 `dsh plugin remove penro-loop`——DSH 会话表面上已有的摘要依然有效，原始日志保持只追加。 |
| **第 1 层 · 原生扩展（其他开放钩子宿主）**<br>具备原生“请求前消息钩子”和 usage 钩子的宿主（例如 OpenCode） | **开发中** | 基于 `penro-loop/spi` 构建原生适配器（不需要代理）。 | 直接使用各宿主的原生生命周期钩子，没有协议转换开销。 | 原生停用或卸载后回到宿主的只追加日志；每个适配器都计划同时提供会话中途的**冻结模式**。 |
| **第 1 层 · 自定义 Agent / SPI**<br>任何通过 `penro-loop/spi` 接入的自定义 Agent 循环或 SDK | **可用** | 每次向服务商发请求前调用 `sync()` / `renderMessages()`，每次响应后调用 `recordUsage()`。 | 宿主需要维护稳定的消息 ID、有序的历史，并逐次上报响应的 `usage`。 | **支持原生冻结**：停止发出提醒和 `replace` 调用，同时保留已渲染的摘要；移除 SPI 调用即可回到原始历史。 |
| **第 2 层 · 本地 API 代理 + MCP**<br>支持自定义 `base_url` 和 MCP 工具的外部 API 宿主（例如 Claude Code、Codex API / 自定义服务商） | **开发中** | 把宿主的自定义 API `base_url` 指向本地 Penro 代理，并配合它的 MCP 服务器。 | 需要 API Key / BYOK / 自定义 `base_url`（绝不拦截封闭的 OAuth 订阅线路，也不修改宿主数据库）；需要关闭宿主自动压缩或调高其阈值，以免重复压缩；Responses API 以无状态的 `input[]` 模式运行。 | **冻结透传（`freeze`，计划中）**：保留已有的折叠映射（避免整段历史回弹），同时让所有新轮次原样透传；会话结束后恢复默认的 `base_url`。 |
| **第 3 层 · 只追加的 Skill / 插件宿主**<br>封闭的订阅线路，其 Skill / MCP / Hook API 无法改写之前的 `messages[]`（例如 Codex ChatGPT OAuth、Antigravity 默认额度） | **不支持** | — | 这类宿主的扩展 API 是**只追加**的，默认订阅线路也没有开放用户可控的 API 端点。要完整支持，需要宿主层面的“请求前投影”钩子。 | 不适用 |

## 在 Oh My Pi（OMP）中使用

宿主须提供当前会话的设置作用域。用 `/penro status` 查看状态，`/penro settings` 调整设置。限制工具时，请放行 `penro_find` 和 `penro_replace`，而不是 `penro_context`。查找后单独调用替换工具；单组替换的 `start_id` 和 `end_id` 填同一 ID，`text` 为摘要或表示删除的 `null`。

OMP 决定当前模型能读取哪些消息。切换到不支持远程压缩记录的模型时，OMP 可能重新提供原文。如果只保留了某条 Penro 摘要的部分来源，Penro 会展示保留下来的消息，而不是整条摘要。经过验证的 `/shake` 裁剪不会清除无关的 Penro 编辑。当前已批准的计划及其恢复引用不参与 Penro 压缩，仍占用输入预算。

恢复会话时，Penro 会验证保存的历史，包括被原生压缩遮住的原文。回退或修改提示时，Penro 在独立归档中恢复当前路径上最近一次可验证的编辑，之后的消息以 OMP 保留的内容为准。没有匹配的检查点时，只使用宿主保留的历史。清空会话会重新开始，旧归档保留在磁盘上。恢复请求超出输入预算时，Penro 会在发送前停止，保留上次保存的检查点，不会自动触发原生压缩。请缩短请求或进一步回退后重试。

用 `/fork` 分叉整个会话时，只有满足以下条件才会把当前 Penro 快照复制到独立归档：已保存的父会话仍在同一 OMP 进程中且处于空闲状态，父子会话使用同一归档根目录，完整历史与上次发布的快照一致且没有待发布的更改。从指定条目分叉、只保留部分历史或父会话不在线时，子会话都从空白归档开始。分叉后，请使用新上下文地图或先调用 `penro_find` 再编辑。

`/aside`、`/btw`、导出和原生压缩预览可在历史匹配时只读展示当前编辑，不会保存临时对话或授权编辑。只读不代表脱敏。旧文件引用可能仍需原归档；重置和卸载不会删除 `.penro/` 下的旧归档和卸载到磁盘的文件。`--no-session` 使用独立归档，不跨进程恢复。

## 在 Pi 中使用

```sh
pi install git:github.com/muzhi-xie/penro-loop
```

重启 Pi 或运行 `/reload`。在 Pi TUI 和 Pi Web 中，底部的实时状态栏会显示：预设（preset）、相对模型窗口的当前输入量（`peak`）、已回收的 token（`saved`）、缓存命中率（`cache %`）、Penro 压缩次数（`compact`）、宿主原生压缩次数（`native`），以及入口卸载次数（`offload`）。运行 `/penro panel on` 可打开三行的详细面板，其中包含逻辑上下文和在线策略细节；运行 `/penro panel off` 隐藏它。`/penro widget on|off` 是它的别名。

运行 `/penro status` 可以查看当前预设、用量和压缩情况。当提醒出现时，Agent 可以用 `penro_context` 找到已完成的分组，并用一段摘要替换它们。需要核对原始证据时，沿着摘要里的目录查找即可。

**上下文窗口与预留空间对齐：** Pi 适配器会自动读取 Pi 的 `compaction.reserveTokens`（包括按模型配置的 `compaction.modelOverrides`，默认沿用 Pi 的 `16,384` 预留），使 Penro Loop 的可用预算始终排在宿主原生压缩之前。论文基准测试评估了 `128K`、`272K` 和 `1M` 三种窗口；实际使用时，可以按模型和项目规模调整 `contextWindow`——较大的编码工程通常会发现 **`400K`–`500K`** 是比较实用的甜点区间。

**前缀绑定的推理模型（GPT-6.2+）：** OpenAI GPT-6.2+ Responses 模型会针对紧邻其前的精确提示词前缀，校验加密推理项（encrypted reasoning items）。在 Pi 上通过 OpenAI Responses API（`openai-responses`、`openai-codex-responses`、`azure-openai-responses`）使用 GPT-6.2+ 时，Penro Loop 会通过 `before_provider_request` 把一条指令安全的单轮压缩提醒（只含固定措辞以及分组 ID、角色和大小，历史消息与工具摘录仍严格保留在各自原本的对话角色中）路由到顶层 `instructions`，而不再往 `input[]` 里临时增删一条 `user` 消息，从而避免不必要的 `prefix_mismatch` 推理项丢失，同时在多轮之间保持前缀缓存资格（旧版 Pi 会自动回退；`paper-v1` 保持将提醒留在 `messages[]` 中；非 OpenAI 服务商和 6.2 之前的模型不受影响；WebSocket 续连在 `instructions` 变化时仍可能重发完整输入）。在 `latest` 和 `experimental` 上，GPT-6.2+ 模型的 `activeWorkHysteresis` 也默认设为 `3.0`（而非 `2.0`），以推迟任务中途的压缩，同时保持轮次边界压缩与紧急窗口保护不变（`paper-v1` 仍冻结在 `2.0`；显式传入 `activeWorkHysteresis` 可覆盖）。

| 行为 | `latest`（默认） | `paper-v1`（冻结） | `experimental`（需主动开启） |
| --- | --- | --- | --- |
| 归档与卸载内容的访问 | 识别读取和搜索，排除已上报的失败和非读取类命令 | 原始的“路径子串”启发式 | 与 `latest` 相同 |
| 摘要折叠 | 分别预测纯摘要折叠和混合折叠，计入保留的目录 token 和增长 | 单一的有界保留比例 | 与 `latest` 相同 |
| 大范围搜索 | 返回前 20 条匹配，并给出缩小范围的提示 | 超过 20 条匹配即报错 | 与 `latest` 相同 |
| 首次触发“活跃工作”压缩与调参 | 可配置（`activeWorkHysteresis` 默认 `2.0×`，GPT-6.2+ 默认 `3.0×`；`lambda` 默认 `1`，DeepSeek Flash 默认 `2`；可选 `rentCost` / `lightModel`） | 固定为 `2.0×`，`lambda = 1` | 与 `latest` 相同 |
| 归档反馈 | 主线累计未命中率，分母有上限 | 主线累计未命中率，分母有上限 | 随时间衰减，每个用户轮次只更新一次，安静轮次中 `tau` 会恢复 |
| 工具输出过期与延续 | 主线的复用视野（`tau`）与按轮次过期 | 主线的复用视野（`tau`）与按轮次过期 | 按压缩间隔延续，并使用实时会话中 256 条记录的窗口 |
| 摘要修正 | 主线的原位替换 | 主线的原位替换 | 在末尾追加（`correction: true`），或显式的不收缩改写 `override: true` |

可以用 `/penro preset paper-v1`、`/penro preset latest` 或 `/penro preset experimental` 切换。切换会重置已学到的策略估计，但保留当前历史和用量累计。启动时，显式指定的 `preset` 优先于 `PENRO_PRESET`。两者都接受 `latest`、`vnext`（`latest` 的别名）、`paper-v1` 或 `experimental`。如果想直接安装论文所用的冻结版本，请运行 `pi install git:github.com/muzhi-xie/penro-loop@v1.0-paper`。

使用 `/penro settings`，或点击 Starline 中的 Penro。**Preset** 的作用与 `/penro preset` 一样，切换当前生效的策略。在 **Footer** 下，**Show preset** 只控制预设名称是否显示。
你可以单独选择各个字段和分隔符间距。在自定义布局里，缺失的 peak 和 cache 数据会显示为 —。
底部状态栏的改动会立即生效，并保存在 Pi 配置目录的 `penro-loop.json` 中。
Penro 本身和当前提醒始终可见；详细面板是独立的。**Restore footer defaults** 会恢复为原始布局。菜单在有 Starline 时使用 Starline，否则使用 Pi 原生的选择器。

### Pi 请求分档计价

在 `experimental` 上，Penro 会读取 Pi 的 `model.cost.tiers`（包括 `models.json` 中的覆盖配置）。
上一次实测到的请求输入量（包含缓存读取和写入）用于估算下一次请求所处的计价档位。
严格超过的最高一档 `inputTokensAbove` 适用于整次请求。新会话从基础费率开始。控制器会同时权衡“退回更低价档位”的收益以及“推迟跨入下一涨价档位”的收益。每个价格只在它所覆盖的区间内计入（包括临时折扣和加价），直至可用窗口上限。相同的缓存读取价格（包括零）不会构成价格台阶。当多个涨价台阶共同分摊一次压缩的成本时，每个台阶都会获得各自的提醒冷却。更换模型 ID 或重新定价受影响的边界会重置其冷却；在价格完全一致的情况下切换服务商则不会。这一机制不会改变 Pi 的实际计费。

自定义的 Pi 入口可以在 `latest` 上向 `createPiExtension` 传入 `useModelCostTiers: true`，或传入 `false` 关闭它。显式传入 `priceRates` 会绕过分档选择。显式传入 `pricingCliffTokens` 和 `cacheWriteMultiplier` 具有更高优先级。手动指定的台阶会使用最近一档的缓存读取价差（距离相等时取较低阈值），但不会改变本次请求选用的费率。冻结的 `paper-v1` 预设会忽略分档计价。

`/penro settings` 中的 **Session learning**（会话学习）控制恢复会话或 `/reload` 时的行为：

- **relearn**（默认）：以全新估计重新开始。适用于更换模型或工作负载类型之后，早前的复用与压缩规律可能不再能预测后续工作。
- **remember**：在同一会话与同一预设下，用本地记录的复用、卸载重读、增长、压缩成本与比例估计进行热启动。适用于恢复长周期任务。开启时会立即保存当前估计；关闭时会清除本会话的快照，不影响当前内存里的实时估计。

该选项会跨 Pi 会话持久化。切换预设仍会重置学习状态；`paper-v1` 始终冷启动。热启动不会恢复进行中的工作、待完成读取、用量统计或控制器锁存状态。

## 在 DeepSeek Harness（`dsh`）中使用

Penro Loop 自带一个原生的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh >=0.3.0-rc.4`）Cordis 包（`cordis.patch.yml` + `penro-loop` + `penro-loop/client`），宿主端零运行时依赖：

```sh
dsh plugin add penro-loop
# 或者直接从 GitHub / 本地已构建的检出目录安装：
dsh plugin add git+https://github.com/muzhi-xie/penro-loop.git
dsh plugin add ./penro-loop
```

在 DSH Web UI 中（开启 *Custom plugin indexes* 后进入 **Plugins → Discover**），也可以点击 **Add index source** 并粘贴 `https://github.com/muzhi-xie/penro-loop`（它会读取仓库根目录下 Format-1 格式的 [index.json](index.json)），一键完成可视化安装和更新。

用 `dsh --dump-config` 可以验证这个包是否已加载。适配器通过 `surfaceOp` 替换，把摘要直接写到 DSH 只追加的会话表面上（完整保留人类可读的对话记录）；它会统计互不重叠的 `TokenUsage`（`inputTokens + cacheReadTokens + cacheWriteTokens`，并把缺省的缓存读取按 `0` 处理，以匹配 DSH 的累计缓存计量）；通过 `tools/post-execute` 卸载体积过大的工具输出（已被 `dsh-spill-policy` 转存或被 `dsh-tool-bash` 截断的输出会跳过）；并提供 `/penro status`、`/penro preset latest|paper-v1|experimental`、`/penro freeze` 和 `/penro unfreeze` 命令。在 DSH Web UI 中，`penro-loop/client` 会在 DSH 自带的底部统计旁（`conversation.composer.dock`）加一个紧凑的原生状态胶囊，点击后弹出浮层遥测面板（`active/peak`、`logical/saved`、`cache %`、压缩次数、卸载次数、策略指标、预设切换，以及一键 **Freeze / Resume**）。移除这个包后，已提交的会话表面摘要依然保留，新的轮次则回到 DSH 的原生行为。

**Pi 与 DSH 的差异（当前 `dsh 0.3.0-rc.4` 宿主的边界）**：
- **压缩提醒**：Pi 只把提醒临时附加在发出的请求上；DSH `0.3.0-rc.4` 会深度冻结 `llm/stream` 请求，并把 `agent/pre-step` 的消息持久化到会话表面，因此提醒会一直留在表面上，直到被某次压缩替换吸收（核心的“租金重置”冷却依然控制提醒频率）。
- **显式删除**：DSH 的 `surfaceOp: replace` 是把 `N` 个事件替换为 `1` 个事件，所以显式删除会留下一个很小的 `<penro_deleted/>` 标记，直到被周围的某次压缩吸收。

## 接入自定义 Agent

需要 Node.js 22.18+，并在检出目录中运行 `npm install` 来构建包。运行 `node examples/custom-agent-loop.ts` 可以看到一个[独立的循环示例](examples/custom-agent-loop.ts)，它使用模拟的服务商响应，不需要 API Key。

```ts
import { PenroLoop, renderMessages } from 'penro-loop/spi';

const loop = new PenroLoop({ session, directory, workspace, usableWindow: 112000 });
const nodes = loop.sync(history);
const outgoing = renderMessages(nodes, new Map(history.map(m => [m.id, m])),
  n => ({ id: n.id, role: 'user', content: 'Prior summary: ' + n.text }));
const notice = loop.buildTransientNotice(true); // 仅在收到新的用户输入后传 true
if (notice) outgoing.push({ id: 'notice', role: 'user', content: notice });
const reply = await provider(outgoing);
loop.recordUsage(reply.usage);
```

每个私有会话目录只能有一个写入方。每次请求都要提供稳定的 ID 和完整的有序历史。每个响应只上报一次总输入（含缓存 token）和输出，并且要在执行工具之前上报。用 `find`、`replace` 和 `recover` 来检查、编辑和取回内容。详见[宿主接口](src/spi.ts)和[安全边界](SECURITY.md)。

### 在 latest 和 experimental 上报读取行为

对每个工具调用，请在 `callContents` 中以调用 ID 为键，填入“工具名 + 一个空格 + JSON 参数”。例如，`{ a: 'read {"path":".penro/history.txt"}' }` 表示一次对历史文件的读取。在结果消息上设置 `resultFor: 'a'`，调用失败时再设置 `isError: true`。对于批量结果，请提供 `resultErrors`，其键与 `resultContents` 一致。Pi 会自动上报失败。没有提供这些标记的宿主，仍然按“已完成的调用都成功了”来假设。

追踪器会识别自定义工具参数、Shell 命令、内联脚本和 heredoc 中出现的归档路径字面量。已知的非读取类工具和命令、搜索模式以及 Shell 输出目标会被跳过。例如，`echo ok && head -n 20 tool-out/t01.txt` 会计为一次重读，而打印、列出、删除或编辑该路径则不会。Shell 追踪使用整个调用上报的结果，无法校验每条命令各自的退出码，也无法展开变量，更无法判断某个脚本是否真的打开了它提到的文件。在 `latest` 上，卸载过期和归档未命中反馈仍沿用已验证的主线时间表；`experimental` 则启用滚动的 256 条记录“迟到重读”窗口（`offload_q <= 0.85`）以及每轮衰减的归档反馈。

### latest 与 experimental 的可选调参

- 把 `activeWorkHysteresis` 设为正的有限数（默认 `2.0`；在 `latest`/`experimental` 上，GPT-6.2+ 模型默认 `3.0`，以减少任务中途前缀绑定推理项的丢失）。它会把“估算的压缩成本”乘以该系数，累计节省的量必须覆盖这个成本，才会触发第一次活跃工作压缩。想更早收到提醒可以试 `1.5`，想等得更久可以试 `3.0`–`4.0`。紧急的窗口保护不受影响。冻结预设会忽略这个选项。

- 从 `penro-loop/spi` 展开 `lightModel` 传给构造函数，即可得到 `lambda: 2` 和一份五行的保真约定。默认倍数是 `1`（在 `latest`/`experimental` 上，DeepSeek Flash 模型默认是 `2`；在 `paper-v1` 上固定为 `1`）。更高的 `conservatism`（别名 `lambda`）会提高经济上采取动作的成本，同时保留紧急的窗口保护。只想启用这些说明时，使用 `fidelityContract: true`。配置后，Pi 会自动带上它们；其他宿主在 `loop.fidelityContract` 有定义时，可以把它追加到系统指令中。
- 本地推理时，请传入 `rentCost` 回调，返回每一步以“缓存 token 等价量”为单位的、有限且非负的节省量。例如：`rentCost: ({ inputTokens, savedTokens }) => savedTokens + ttftSavings(inputTokens, savedTokens) + kvSavings(savedTokens)`。请自行提供实测的首 token 延迟和 KV 缓存内存成本，并换算成这些单位。这会改变压缩的经济账，但不会改动已上报的计费。
- 在 `experimental` 上，可以通过 `loop.replace([{ start_id, text, correction: true }])` 修正某条摘要而不必重写很长的已缓存前缀；当确实需要原位的、不会变短的改写时，传 `override: true`。两种方式都会保留原始历史。

## 主要结果

[论文（arXiv:2612.27532）](https://arxiv.org/abs/2612.27532)在统一的商用 API 计费下，比较的是**冻结策略**（`v1.0-paper`，预设 `paper-v1`）。这些结果早于 `latest` 中的改动。

![Penro Loop 的成本—性能帕累托前沿](docs/assets/penro-loop-pareto.svg)

| 基准与规模 | Native（被动） | Billion Context | Penro-Base | Penro Loop |
| --- | ---: | ---: | ---: | ---: |
| 128K LongDS-48（1,554 道题） | 69.0% · 100%（35 次原生摘要） | 68.5% · 114% | 68.7% · 84% | **70.3% · 81%（−19%，0 次原生摘要）** |
| 272K 多步骤 SWE-6（38 个阶段） | 0.773 · 100% | 0.805 · 73% | 0.787 · 57% | **0.893 · 59%（−41%，0 次原生摘要）** |
| 1M 主模型合计（4 次运行） | 100% | 39% | 11% | **10%（相对 Native −90%，4 次运行全部优于 Native）** |
| 1M LongDS-145Q（`GPT-6 Astra` / `GPT-6.1 Sol`，145 题答对数） | 88 / 90 | 91 / 88 | 91 / 101 | **104（成本 −93%）/ 105（成本 −86%）** |
| 272K LongDS-145Q 甜点区间（`GPT-6.1 Sol` / `DeepSeek-V4.1-Flash (1017)`） | 96（16.9 小时）/ 56（3.5 小时） | 77 / 55 | 89 / 45 | **107（3.8 小时，快 4.5 倍，成本 22%）/ 60（1.9 小时，快 1.8 倍，成本 37%）** |

在五组匹配的 145Q 跨窗口对比中（计入模型调用、工具执行和运行中的等待，不计入中断后重启之间的空档），Penro Loop 在五组中的四组更快——主模型（`GPT-6 Astra` 和 `GPT-6.1 Sol`）上**快 3.1×–4.7×**，`DeepSeek-V4.1-Flash (1017)` 在 272K 上**快 1.8×**——并且在三种窗口下都评测过的两个模型上，数据分析准确率都在 `272K` 处达到峰值。

![Penro Loop 跨窗口甜点区间与实际耗时加速](docs/assets/penro-loop-sweetspot-speedup.svg)

## 发布分支（`main` 与 `ai-preview`）

- **`main`（稳定）**：经维护者审阅的正式版本（`v1.x.y` 标签和 npm `latest`）。生产环境和需要可复现的基准测试请使用 `main`。
- **`ai-preview`（快速预览）**：在维护者审阅并晋升到 `main` 之前，先通过离线测试套件（`npm run verify:all`）验证的早期预览版本。社区贡献先合入这里，在真实使用中观察一段时间，经审阅后再定期晋升到 `main`。
  - 在 Pi 上试用 `ai-preview`：`pi install npm:penro-loop@ai-preview`（或 `pi install git:github.com/muzhi-xie/penro-loop@ai-preview`）
  - 在 DSH 上试用 `ai-preview`：`dsh plugin add penro-loop@ai-preview`（或 `dsh plugin add git+https://github.com/muzhi-xie/penro-loop.git#ai-preview`）

## 参与贡献

欢迎各种形式的贡献，包括来自真实宿主会话（Pi、DSH、自定义 SPI 宿主、Windows、服务商差异）的问题反馈。

- **请向 `ai-preview` 提交 Pull Request，而不是 `main`。** 请从最新的 `ai-preview` 切出分支。改动在 `ai-preview` 上观察一段时间之后，维护者会用普通的合并提交把 `ai-preview` 晋升到 `main`。
- **让 PR 保持小而聚焦**：每个 PR 只做一个修复、一项行为改动或一个宿主适配器。体量很大、涉及很多文件的 PR 很难安全地审阅，可能会被要求拆分。
- **提交前请运行 `npm run verify:all`**（构建、类型检查、测试、论文不变量、回放检查，以及发布前审计，要求 `0` 处命中）。每个缺陷修复都请附带一个确定性的离线回归测试。
- **你的提交会被完整保留。** 维护者使用合并提交，绝不压缩（squash）或改写你的提交，所以你的署名会体现在历史和发布说明里。维护者根据审阅意见做的调整会作为单独的提交加在你的提交之上，不会向你的 fork 推送任何内容。
- **冻结的约定保持不动。** 修改 `paper-v1` 预设、`src/spi.ts` 中的公开宿主接口或归档格式之前，请先询问；也不要新增对 Pi 或 TypeBox 的运行时导入。工程约定详见 [AGENTS.md](AGENTS.md)。
- **请勿提交密钥、本地路径或内部规划文件。**

## 离线验证

安装后，在仓库根目录运行（需要 Python 3.10+）。

```sh
npm run verify:all
```

它会运行完整的离线验证流程：TypeScript 构建与类型检查；单元测试和离线模拟宿主场景套件（`npm test`，其中包含提示词与工具定义的 token 预算检查）；冻结的论文不变量（`npm run verify:paper`）；第 1 层的真实轨迹回放（`npm run verify:latest`，覆盖对话、编码和混合轨迹，外加六个压力场景）；独立的自定义 Agent 循环示例；以及发布前的安全审计（`python3 scripts/security_audit.py`）。这些检查都不会发起付费的 LLM 调用。

## 路线图（待真实验证后再推进）

**当前工程重心**：稳固现有宿主（Pi 与 DSH）、修复正确性缺陷，并在 `ai-preview` 上扩展原生/代理宿主适配器供真实场景预览测试，之后再定期晋升到 `main`。行为或策略层面的改动在经过受控真实轨迹测量之前，仍暂缓进入默认的 `latest` 预设：

- **把 `experimental` 的行为提升到 `latest`**：末尾摘要修正（`correction`/`override`）、带安静轮次 `tau` 恢复的衰减式归档未命中反馈，以及带 256 条实时会话记录追踪的“压缩间隔卸载延续”，目前都在 `preset: "experimental"` 下需主动开启，等待成对的真实评测。
- **对推断出的脚本读取做小数置信度加权**：推迟，等有标注的真实会话 Shell/脚本轨迹量化出真实的召回与噪声之后再做。
- **`latest` 与 `experimental` 与 `paper-v1` 的成对真实基准报告**：计划在有代表性的长周期编码和数据分析会话上进行（包括 `lightModel` 预设）。
- **更多宿主适配器、第 2 层代理与冻结退出**：Pi 的会话中途冻结模式；等上游 `dsh` 提供临时的请求上下文钩子后，把 DSH 的提醒迁移过去；为更多开放钩子的 Harness（如 OpenCode）提供原生第 1 层适配器；以及面向自定义 `base_url` 宿主的第 2 层本地 API 代理 + MCP 集成（含冻结透传退出）。每一项都要在目标 Harness 上完成端到端验证后才会发布。

## 引用

如果你在研究或工程工作中使用了 Penro Loop，请引用：

- Xiangjin Xie. *Penro Loop: The Endless Ascent Inside a Finite Context Window*. [arXiv:2612.27532](https://arxiv.org/abs/2612.27532), 2026.

```bibtex
@article{xie2026penroloop,
  title   = {Penro Loop: The Endless Ascent Inside a Finite Context Window},
  author  = {Xiangjin Xie},
  journal = {arXiv preprint arXiv:2612.27532},
  year    = {2026},
  url     = {https://arxiv.org/abs/2612.27532}
}
```
