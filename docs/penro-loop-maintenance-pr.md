# [Draft] 减少长会话的重复计算，完善日志提交与归档来源的恢复

**建议 PR 标题：** `Reduce context projection work and make local journal and evidence recovery explicit`

这份补丁主要改的是 Penro Loop 在**本地管理上下文**的方式：不需要发提示时，就不再白白生成阶段图；追加消息时，也不用把整张历史 ID 表重写一遍；写入失败时，明确区分“还没提交”和“已经提交，只是显示用的文件没写好”；分叉里的摘要也不再靠解析父会话的 Markdown 去找原文。这些改动不涉及提供方定价，也没有重新训练模型。所有对比均基于[上游主线快照 5a6ffa4](https://github.com/muzhi-xie/penro-loop/tree/5a6ffa4379a7)，不是论文冻结标签。

**建议先按 Draft 来审。** 以下两个具体组合都复现了同一个现象：分叉调用成功，子会话却无法读取。一是非连续折叠后按摘要截取前缀，二是使用自定义估算器折叠长消息后按完整提交分叉。建议先把这两处边界定清楚，再考虑合并涉及证据格式的部分；存储和性能的改动也不要求打包一起接收。下文除了列出已经验证的改动，也会把能推翻过宽结论的反例一并摆出来。

## 阅读导航

1. [合并前需要解决的分叉边界](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)
2. [性能优化：哪些计算不再发生](#2-%E6%80%A7%E8%83%BD%E4%BC%98%E5%8C%96%E5%93%AA%E4%BA%9B%E8%AE%A1%E7%AE%97%E4%B8%8D%E5%86%8D%E5%8F%91%E7%94%9F)
3. [数据结构、提交与恢复](#3-%E6%95%B0%E6%8D%AE%E7%BB%93%E6%9E%84%E6%8F%90%E4%BA%A4%E4%B8%8E%E6%81%A2%E5%A4%8D)
4. [归档证据、分页与历史读取](#4-%E5%BD%92%E6%A1%A3%E8%AF%81%E6%8D%AE%E5%88%86%E9%A1%B5%E4%B8%8E%E5%8E%86%E5%8F%B2%E8%AF%BB%E5%8F%96)
5. [宿主重试、重复事件与冻结](#5-%E5%AE%BF%E4%B8%BB%E9%87%8D%E8%AF%95%E9%87%8D%E5%A4%8D%E4%BA%8B%E4%BB%B6%E4%B8%8E%E5%86%BB%E7%BB%93)
6. [兼容、迁移与回退](#6-%E5%85%BC%E5%AE%B9%E8%BF%81%E7%A7%BB%E4%B8%8E%E5%9B%9E%E9%80%80)
7. [测试、实测与复现](#7-%E6%B5%8B%E8%AF%95%E5%AE%9E%E6%B5%8B%E4%B8%8E%E5%A4%8D%E7%8E%B0)
8. [文件清单与建议拆分](#8-%E6%96%87%E4%BB%B6%E6%B8%85%E5%8D%95%E4%B8%8E%E5%BB%BA%E8%AE%AE%E6%8B%86%E5%88%86)
9. [代码位置索引（34 个文件）](#%E4%BB%A3%E7%A0%81%E4%BD%8D%E7%BD%AE%E7%B4%A2%E5%BC%95) · [配套证据目录](#%E9%85%8D%E5%A5%97%E8%AF%81%E6%8D%AE%E7%9B%AE%E5%BD%95)

> **导航说明：** 目录和正文的代码指针先在本页跳转。代码索引中的文件／行号链接，以本文件在候选分支的 `docs/penro-loop-maintenance-pr.md` 为起点，从 GitHub 文件页打开即可。单独查看附件或在 PR 对话中阅读时，请使用索引列出的路径与行号在本地检出定位。下文以已测快照标注数据，源码链接则取自本文所在的分支。

<a name="blocker" id="blocker"></a>

## 1. 合并前需要解决的分叉边界

**第一个反例：非连续折叠后按摘要截断分叉（已复现，当前补丁还没修）。** 假设有 A、B、C 和当前用户问题这四个独立消息组。一次 `replace` 把 A 改成了摘要 S，同时删掉了不相邻的 C，归档逻辑会把 C 的证据条目转到 S 名下。此时如果对整个提交创建分叉，子会话可以正常读取；但如果按 `through: S` 创建分叉，虽然会返回子对象，可首次调用 `view()` 时会直接抛出 `Unresolvable archive evidence; context unchanged`。这既不是父会话原文丢了，也不是调用方选了未完成的工具组。

- **原因：** [`src/archive.ts:366–376`](#srcarchivets) 允许第一个非删除替换继承同批删除的证据；[`src/history.ts:53–94`](#srchistoryts) 只根据可见前缀、编辑和节点的 `sources` 来算保留集合，[`src/storage.ts#Storage.seed`](#srcstoragets) 也只复制选定的事实。由于 C 在所选前缀之后，又不在 S 的普通 `sources` 里，[`src/evidence.ts#evidenceCodec.render`](#srcevidencets) 在子档里就找不到对应的修订了。
- **和现有通过测试的区别：** 在完整提交的子档上调用 `at({through: S})`，跟一开始只复制 `fork({point: {through: S}})` 所需事实并不是一回事。在这个例子里，前者已经包含 C，覆盖不到后者。建议把这条路径补成独立的回归测试。
- **需要作者拍板的契约：** 如果允许归档保存“可见历史以外的证据”，就应该显式声明并精确复制获准的证据依赖，而不能把父档后面的内容全拷过来；如果不允许，就应该在**创建或发布子档之前**直接拒绝这种不自足的选择，并提示改用完整提交。不管选哪种修法，都要验证原文、可见消息隔离以及重开后的行为。

**第二个独立反例：完整提交，但父子会话的可读布局对不上。** 宿主传入一个合法的自定义估算器 `s => 4*s.length`，把一条含 1,000 个 `x` 的助手消息折叠，再用同一个估算器按该提交创建分叉。实测下来，父、子会话里同一个 fact 的可读正文分别占 4 行和 2 行，子档调 `view()` 同样会报上面的错。原因和第一个反例不同：[`src/spi.ts#fork`](#srcspits) 直接调了 `refreshOrganization(child.runtime)`，没有像 `sync` 那样在 `measured` 作用域里生成可读文件，而 [`src/structure-view.ts#readable`](#srcstructure-viewts) 的行布局又依赖估算器。建议先让新子档用上正确的估算器，再定跨估算器、跨格式版本的坐标契约——同一个 fact 的修订键，并不能保证可读行数一定相同。

<details>
<summary>用公开 SPI 复现两个边界（Node 24.24.0；只使用临时会话）</summary>

在最终源码根目录把下面这段代码保存为 `fork-check.mjs`，执行 `node fork-check.mjs`。两条失败路径上的分叉调用都正常返回子对象，首次读取子会话才报错。代码中还有第三次分叉：第一组的短正文按完整提交分叉，可以正常读取，作为对照。这段脚本打印观察结果，不以退出码判定通过。

```js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PenroLoop } from './src/spi.ts';

const root = mkdtempSync(join(tmpdir(), 'penro-fork-check-'));
const options = (session, estimate) => ({
  session, directory: join(root, session), workspace: root, tokenEstimator: estimate,
});
const read = (label, child) => {
  try { console.log(label, child.view().map(n => n.id)); }
  catch (error) { console.log(label, error.message); }
};
try {
  const p = new PenroLoop(options('parent', s => s.length));
  const g = p.sync(['A', 'B', 'C', 'Question'].map((id, i) => ({
    id, role: i === 3 ? 'user' : 'assistant', content: id,
  })));
  const h = p.replace([{start_id: g[0].id, text: 'remember A and C'},
                       {start_id: g[2].id, text: null}]);
  const s = h.messages[0];
  console.log('evidence spans / recover', s.evidence.spans.length, p.recover(s.id).map(m => m.id));
  read('through', p.fork({...options('prefix', x => x.length), point: {through: s.id}}));
  read('full', p.fork({...options('full', x => x.length), point: {commit: h.commit}}));

  const scale = text => 4 * text.length;
  const p2 = new PenroLoop(options('layout', scale));
  const [a] = p2.sync([{id:'A',role:'assistant',content:'x'.repeat(1000)},
                        {id:'Q',role:'user',content:'Question'}]);
  const h2 = p2.replace([{start_id:a.id,text:'summary A'}]);
  read('custom-layout full', p2.fork({...options('layout-child', scale),point:{commit:h2.commit}}));
} finally { rmSync(root, {recursive:true, force:true}); }  // 只清理本示例创建的临时目录
```

在本文对应修订的关键输出里，第一行是 `2 [ 'A' ]`：目录上有两组证据，但不等于节点源消息变成了两条。紧接着 `through` 报 `Unresolvable archive evidence; context unchanged`，`full` 正常输出 `['x000005','r000002','r000004']`，而 `custom-layout full` 再次报了同样的错。最后一条用户问题没有被替换。

</details>

<a name="performance" id="performance"></a>

## 2. 性能优化：哪些计算不再发生

| 编号 | 原来哪里慢 | 怎么改的、为什么这么改 | 可复核的行为与边界 |
|---|---|---|---|
| P1 消息修订匹配 | [`Runtime.sync`](#srcruntimets) 每轮都会把整个历史消息组序列化成查找键；每个新组还会反复为未完成工具组找候选。 | [`src/runtime.ts:29–38,56–130`](#srcruntimets)：每轮用第一条宿主消息 ID 建 `known` 索引，用 `older` 串起同 ID 的旧修订；先比长度，单条简单消息直接按有序键和原始值比，其他情况回退到原来的 JSON 精确比较。不需要隐藏索引时就不建；未完成组候选只收集一次。 | [`tests/hotpaths.test.ts`](#testshotpathstestts) 的 stable-host-ID 用例覆盖了同 ID 的嵌套内容、键顺序变化以及旧内容回归。注意这里不是只凭 ID 判等，也不是 O(1) 同步；遇到长嵌套值或反复复用同一个 ID，依然有比较开销。 |
| P1b 宿主分组投影少分配临时对象 | [`Runtime.project`](#srcruntimets) 之前会为每条消息创建一个永远只有单个元素的切片，再把只含原 ID 和空串的比较键序列化。 | [`src/runtime.ts#project`](#srcruntimets) 在本次投影里直接用宿主消息字符串 ID 建 Set，依然展开 replacement 的来源，遇到只选中部分工具组也依然拒绝。 | 只替换了这一处的等价判断；分叉历史里的 `origin.excludedParts` 仍沿用旧的持久身份格式。原项目的历史/适配器回归加上终版差分，一起覆盖了正常投影路径。 |
| P2 区分内部只读视图与公开结果 | 策略和查找之前走的是公开 `view()`，导致内部调用反复深拷贝整个上下文。 | [`src/runtime.ts#borrowPolicyView`](#srcruntimets)、[`src/spi.ts#PenroLoop.#policyView`](#srcspits)：内部只读直接借用运行时节点；策略和查找也会先按当前分叉重定位证据，再使用这份视图。公开的 `sync/view` 仍返回与权威状态隔离的节点。 | [`tests/hotpaths.test.ts`](#testshotpathstestts) 会实际修改返回值再去查原文；[`tests/red-integration.test.ts`](#testsred-integrationtestts) 验证了分叉视图。这并不是新增了一个可变公共 API。 |
| P3 避免为稳定修订重复分词 | 文本缓存最多放 1,024 项，长会话里消息和阶段图会互相挤占缓存，哪怕正文没变也可能反复编码。 | [`src/measure.ts#markOwnedNodes/estimateNodeTokens`](#srcmeasurets)：只在运行时自有、不可变的节点修订上用 WeakMap 记一次估算，不再额外留着整份历史正文。通用文本缓存仍有上限。 | [`tests/optimization-estimates.test.ts`](#testsoptimization-estimatestestts) 验证了调用者的可变节点和自定义估算器不会复用该节点计数。不同内容的首次精确分词依然要跑。 |
| P4 延后真正需要的编码器工作 | 原来一导入模块就加载默认编码器，而且有些地方其实只想知道一行能不能装进预算。 | [`src/measure.ts#defaultEncoder/fitsTokenBudget`](#srcmeasurets)、[`src/structure-view.ts#readable`](#srcstructure-viewts)：改为按需加载 o200k；默认字节级 BPE 对普通文本算出的 token 数不会大于 UTF-8 字节数，所以字节数已经足够小时直接判定“装得下”，其他情况照旧精确编码。 | 这个充分条件不会返回虚构的 token 数，不用于计费，对宿主提供的计数器也会禁用。第一次真正需要分词的步骤依然会贵，见[第 7 节](#7-%E6%B5%8B%E8%AF%95%E5%AE%9E%E6%B5%8B%E4%B8%8E%E5%A4%8D%E7%8E%B0)冷启动实测。 |
| P5 不展示的阶段图不生成 | 策略已经决定这一步不发通知，原来还是会把整张图渲染、分词一遍，然后直接丢掉。 | [`src/engine.ts#UnifiedExpectedValueEngine.buildTransientNotice`](#srcenginets)：保留观察重读、更新库存和可移除量、执行策略判定的顺序，只在默认计数器且确定不发通知时提前返回。 | 自定义估算器可能有回调副作用，所以保留原计算路径。冻结策略、完整通知文本的 9 条轨迹对比和实测见[第 7 节](#7-%E6%B5%8B%E8%AF%95%E5%AE%9E%E6%B5%8B%E4%B8%8E%E5%A4%8D%E7%8E%B0)；这不是靠关提示或改阈值换来的加速。 |
| P6 阶段图预算计算 | 缩短标题、合并行或裁前缀时，原来会对不断变短的全文反复编码。 | [`src/context-map.ts#renderRows`](#srccontext-mapts)：针对默认编码器和这里的特定行边界，把换行计入前一行后逐行累加，超预算就停；需要裁剪时反向选后缀。返回前仍会对最终的 mapText 做一次精确计数。 | [`tests/hotpaths.test.ts`](#testshotpathstestts) 与完整分词参考实现逐字比对，覆盖了 Unicode、换行和标点；任意/非单调的宿主估算器继续走完整字符串。这个方法不能外推到任意拼接边界或其他词表。 |
| P7 查找只计算返回项的详情 | 原来的 `currentRows` 会先给所有可见节点算 token 数和头尾片段，然后才做字面筛选。 | 删掉 [`src/readable.ts#currentRows`](https://github.com/muzhi-xie/penro-loop/blob/5a6ffa4379a7/src/readable.ts#L10-L20) 的预处理，改由 [`src/lookup.ts#search/findCurrent/textEdges`](#srclookupts)、[`src/spi.ts#find`](#srcspits) 查询完整可选节点；默认只给返回的最多 20 项生成详情，头尾各留 40 个 Unicode 码点。 | 依然是全量扫描并统计总命中数，不是倒排索引。冻结预设超过 20 项照旧拒绝，其他预设照旧附带缩小范围的提示。自定义估算保持原来的调用次序和报错。[`tests/hotpaths.test.ts`](#testshotpathstestts) 对比了命中、片段和回调。 |
| P8 相邻原始消息的重组 | 原文和摘要交替出现时，每遇到一个摘要就要遍历整个宿主 Map 来释放上一段，哪怕那一段其实只有一个宿主信封。 | [`src/spi.ts#renderMessages`](#srcspits)：默认整信封且恰好只选中一个 ID 时，直接走 `Map.has/get`；多个 ID 或自定义 `slice` 仍按宿主 Map 顺序遍历。摘要回调的执行时机不变。 | [`tests/hotpaths.test.ts`](#testshotpathstestts) 覆盖了相邻摘要、已删除/不存在的 ID、值为假、原顺序及自定义回调。这条快路径不是通用的渲染复杂度承诺。 |

<a name="storage" id="storage"></a>

## 3. 数据结构、提交与恢复

| 编号 | 原问题 → 改动及理由 | 新约束、测试与代价 |
|---|---|---|
| S1 只写变化的历史 ID | 原版已经按修订去重了事实正文，重复写的是 **live 元数据**：如果每次只加一组，就会把已有 ID 全再写一遍，总共写 n(n+1)/2 项。[`src/storage.ts#sharedPrefix/Storage.stageLive/Storage.accept`](#srcstoragets) 用 `live-delta:{session,nextId,keep,append}` 表示“保留此前前缀，再接后缀”；旧式的完整 `live` 依然能回放。 | [`tests/storage-delta.test.ts`](#testsstorage-deltatestts) 验证了 128 次逐条追加只写 128 个新增 ID，覆盖截断、空前缀、重排、重复 ID。大重排、传入完整宿主历史、公共前缀比较、提交 refs 和 `active.json` 仍有全量成本。 |
| S2 记录首次出现的历史前缀 | 旧的 `liveHistory` 留着快照，每次都要扫描找某个 ID 第一次出现的位置。[`src/storage.ts#Storage.accept/baseThrough`](#srcstoragets) 用 `spine` 表示当前 ID 链，用 `firstPrefix` 记录每个 ID 首次出现时的不可变链端。 | 哈希表定位后如果要输出 k 个 ID，复杂度仍是 O(k)，不能把“历史定位”说成所有历史读取都是 O(1)。同名 ID 再次出现仍取首次，返回的数组不会反向污染索引。测试同 S1，磁盘实测见[第 7 节](#7-%E6%B5%8B%E8%AF%95%E5%AE%9E%E6%B5%8B%E4%B8%8E%E5%A4%8D%E7%8E%B0)。 |
| S3 将同一逻辑步骤封成一条记录 | 之前 fact、original、live 等事件是分开追加的，中途退出可能暴露出一半状态。[`src/storage.ts#stage/stageOriginals/stageVersion/append/commit/activate/seed`](#srcstoragets) 改为先在内存里攒齐完整批次，再调 [`src/journal-io.ts#JournalFile.appendMany`](#srcjournal-iots)：多事件写成一行 `{penroJournalBatch:1,events:[…]}` 并 flush，最后才更新已接受事件。 | append 的新事实与 live、adopt 与 live、选定分叉的 seed 各自有了完整边界。**准备候选版本和采用它仍然是两次有意分开的操作**；保存候选不等于切换有效头。旧的单事件格式照旧可读。[`tests/journal-io.test.ts`](#testsjournal-iotestts) 遍历了各种截断位置；[`tests/storage-delta.test.ts`](#testsstorage-deltatestts) 核对了可见状态。 |
| S4 避免陈旧写者回滚当前头 | 之前打开的另一个进程可能拿着旧视图继续追加，或者哪怕没有新事件也把旧 `active.json` 写回去。[`src/journal-io.ts#withLock/append/publishDerived`](#srcjournal-iots) 用本地 SQLite 的短 `BEGIN IMMEDIATE` 锁做护栏，在锁内核对观察到的日志字节长度；遇到占锁或长度变了就立刻拒绝，要求重开。 | 核心会话的事实和版本仍以 JSONL 为准，SQLite 里不存第二份业务数据。每次提交非空日志批次时会请求刷盘。小会话的追加可能更慢：本次 ext4 上 250 组追加的总耗时是原版的 2.62 倍，并非所有短会话都如此。测试覆盖了竞争、进程退出释放锁和陈旧投影。要求 `node:sqlite` 可用，且只支持本地配合协议的写者；同长度外部篡改、分布式合并和硬件断电不在保证范围内。 |
| S5 重放要分清末尾中断与完整坏记录 | 一次性读全日志会占很大一块临时缓冲；而且末尾没带换行符的合法记录和半截 JSON 不能一概直接丢掉。[`JournalFile.replay/journalEvents`](#srcjournal-iots) 改为 64KiB 分块拼出一条记录：完整 JSON 缺 LF 时补分隔符；解析不了且未终止的尾片直接截掉；已经以 LF 结束的坏行则拒绝并保留原件。 | [`Storage.accept`](#srcstoragets) 恢复时会校验必要的 fact 形状、original 引用、版本父节点先于子节点及引用对应事实、adopt 目标和 delta 边界；未知事件或批格式直接拒绝。这不是任意损坏修复器，也不是常数内存加载整个活动状态。[`tests/journal-io.test.ts`](#testsjournal-iotestts) 含跨块 UTF-8、坏完整行和缺依赖，另见 [`tests/storage-delta.test.ts`](#testsstorage-deltatestts)。 |
| S6 已提交 ≠ 显示文件写好 | 旧版内存可能提前前移；反过来，日志已经采用了新版本，派生文件却写失败时，调用者容易误以为可以撤销并盲目重试。[`Runtime.sync/adopt`](#srcruntimets) 现在先暂存 nextId、节点和投影；[`Storage.publishCache`](#srcstoragets) 直接从 base+edits 派生 `active.json`，用 [`atomicWritePrivate`](#srcjournal-iots) 在同目录写临时文件、fsync 后再 rename，重开时与权威日志核对。 | 提交前失败会保留旧内存；已经提交后的投影故障会抛 [`CommittedProjectionError`](#srcstoragets)（`committed=true`）并保留已接受状态。遇到写入结果不明时，应该**重开并查回执**，而不是直接断言成功或重复提交。[`tests/storage-delta.test.ts`](#testsstorage-deltatestts)、[`tests/journal-io.test.ts`](#testsjournal-iotestts)、[`tests/red-integration.test.ts`](#testsred-integrationtestts) 包含在真实文件系统上阻止 `active.json` 发布的用例。 |

<a name="evidence" id="evidence"></a>

## 4. 归档证据、分页与历史读取

| 编号 | 情形与改动 | 为什么这样改；对应回归与边界 |
|---|---|---|
| E1 将来源关系从展示文本中分出 | 旧摘要在重折叠时，要从展示用的 `<penro_directory>` 尾段、箭头行以及可选 Markdown 页里去猜引用。[`src/evidence.ts#evidenceCodec`](#srcevidencets) 新增了版本化 `EvidenceIndex`；[`src/messages.ts#Node`](#srcmessagests) 和 [`src/runtime.ts#Change/prepare`](#srcruntimets) 允许摘要带上这个可选字段。[`src/archive.ts#replaceRanges`](#srcarchivets) 保存 `version/prefix/bodyEnd/spans`；每个 span 存提示、数量和有序的“修订键、相对起点、行数”，不再把绝对行号当身份。 | 新摘要重折叠时直接从结构里还原来源，不受展示页被改动的影响。跨记录的连续来源可以合并，在分叉里不再相邻时就拆开，不会把中间间隔误当成证据；修订缺失或行数越界直接拒绝。[`tests/evidence.test.ts`](#testsevidencetestts) 比对了实际引用文本。开销跟证据切片数有关；在引用的修订齐全、可读布局相容时，测试核对的是切片能否指向同一段原文；这不验证摘要的事实正确性，也不保证任意布局都可移植。 |
| E2 区分本地目录、旧目录和宿主摘要 | [`src/archive.ts#legacyEntries/localizeEvidence`](#srcarchivets) 与 [`src/spi.ts#localize`](#srcspits)：对结构化证据在新分叉前缀下按本地可读记录重新生成行地址/分页；`sync/view/find/at/historicalNode`、策略投影、纠正返回和历史调用回执都走对应的本地视图。旧摘要在**原会话**下次普通重折叠时会尝试严格解析原目录，不改写旧快照。旧分叉缺少可移植索引时，会隐藏该目录并提示用 `recover`，重折叠时可拒绝。 | [`tests/evidence.test.ts`](#testsevidencetestts)、[`tests/red-integration.test.ts`](#testsred-integrationtestts) 覆盖了改动 Markdown 不影响新索引、fork 后重开以及历史回执里的来源。宿主摘要优先沿实际 `sources` 回溯，没有原始祖先的更正可作为自身证据；同批删除可以贡献额外证据，但 `recover(S)` 遵循 S 原本的 sources，不等于“枚举转入 S 的所有证据”。用户原话和日志里的原有路径也不会被清洗。两种例外见[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)。 |
| E3 修复可读档在退出边界上的错误行号 | 原来只要看到 `@@ … body_lines=N` 的头就记成已写完；如果正文只写了一半就退出，重开可能会留下无效范围。[`src/readable.ts#refreshOrganization`](#srcreadablets) 改为只接受“头 + 声明的全部 LF 终止正文”，剪掉末尾未完成部分，再从权威事实重建。读取新增 journal 字节时会处理短读，只推进到完整记录末尾并拆开事务批。 | 增量只暂存本次待追加的修订；只有追加 `history.txt` 的调用成功返回后，才更新内存索引；失败则下次从文件重扫。这份可读投影可以重建，追加成功不代表已经执行 `fsync`。早期合法的行地址保持不变。完整头格式错或非法计数跟末尾中断不一样，会明确报错。见 [`tests/optimization-readable.test.ts`](#testsoptimization-readabletestts) 和 [`tests/red-integration.test.ts`](#testsred-integrationtestts)；容错不等于自动修复任意手工篡改。 |
| E4 长行分片与字面控制标记 | [`src/structure-view.ts#readable/recoverBody`](#srcstructure-viewts) 对长行按码点累计 UTF-8 字节数再切原串，不再每加一个字符就重新度量已有整块；自定义预算过小时仍做码点细分。普通正文如果正好以 `@@json-layout ` 开头，就多包一层 `@@continued literal`，标明它不是排版控制信息。 | 避免把用户原文误当成控制指令，同时保留真正生成的 JSON 布局和原始空白；测试覆盖了控制标记相撞、有效 JSON 和跨字节 Unicode。原版分片本来就有块大小上限，不能据此说原来整篇文本一定是二次复杂度。见 [`tests/optimization-readable.test.ts`](#testsoptimization-readabletestts)。 |
| E5 分页目录的原子发布与 ID 碰撞 | 旧版直接写最终的 `catalog/<summary-id>.md`。写到一半退出会留下跟重试内容对不上的文件；就算页写完整了但事务没采用，下一次合法替换也可能复用同一个摘要 ID。[`src/catalog.ts#fixed/catalog`](#srccatalogts) 改为先独占创建私有临时文件、完整写入并刷盘，再通过同目录硬链接原子发布且不覆盖。已有页内容相同就复用；ID 相同但内容不同，才改用带内容摘要的页名；[`src/archive.ts#replaceRanges`](#srcarchivets) 也不再在错误回滚时删掉其他版本可能还在引用的不可变页。 | [`tests/catalog-interruption.test.ts`](#testscatalog-interruptiontestts) 用真实子进程分别模拟了“临时页写到一半退出”和“完整页已发布但事务未完成退出”，重试同一选择或换证据都能跑通；[`tests/evidence.test.ts`](#testsevidencetestts)、[`tests/red-integration.test.ts`](#testsred-integrationtestts) 验证了 adopted 之后派生文件失败不会撤销已用页。正常路径名不变，需要本地文件系统支持硬链接；可能会留下私有临时文件或完整的孤页。回收需要离线核对保留版本，不能在活跃写入时按文件名直接删。 |
| E6 深层来源链不再依赖解释器调用栈 | [`src/messages.ts#sourceMessages`](#srcmessagests)、[`src/history.ts#retainedState`](#srchistoryts) 用显式栈替换了递归。`sourceMessages` 逆序入栈，保证原来的从左到右顺序，以及同一祖先经不同来源路径出现的次数都不变；只在算保留节点集合时才去重。 | [`tests/optimization-deep-history.test.ts`](#testsoptimization-deep-historytestts) 测了 18,000 层，共享来源结果仍是 A、B、A，保留集合大小为 18,003。这不代表所有无界图都好算，也不负责修复任意损坏的循环图。 |

<a name="host" id="host"></a>

## 5. 宿主重试、重复事件与冻结

| 编号 | 原问题与实现位置 | 做法、理由与边界 |
|---|---|---|
| H1 按不可变调用 ID 恢复原回执 | 宿主可能在本地已经接受 `replace` 后把回答弄丢了；如果再次执行同一个请求，面对的上下文其实已经变了。见 [`src/runtime.ts#completedHostCall`](#srcruntimets)、[`src/storage.ts#hasReceiptAt/editCountAt`](#srcstoragets)、[`src/spi.ts#replace/completedHostCall`](#srcspits)。 | 在已采用的历史里找这个 ID 首次出现该回执的版本，用轻量元数据选定版本，按需重建原回执、改动、源节点和返回视图，而不是拿最新版本假装原答复。没见过的 ID 照常走正常流程。见 [`tests/pi.test.ts`](#testspitestts) 的两条宿主模式、[`tests/dsh.test.ts`](#testsdshtestts)、[`tests/red-integration.test.ts`](#testsred-integrationtestts)。前提是同 ID 必须始终代表同一意图；匿名调用、新 ID 或任意外部副作用不在去重范围内。 |
| H2 持久化本地编辑与 DSH 显示之间的交接 | 原来待发布的表面改动只放在内存里；进程退出后可能处于三种不同状态：本地还没提交、已提交但没发出去、宿主收到了部分操作但确认丢了。见 [`integrations/dsh.ts#readOutbox/setOutbox/flushPendingSurfaceCommit/deliverSurfaceOps`](#integrationsdshts)。 | `preparing` 先记下 callId 和此前版本，方便按核心回执判断是否已经接受；`queued` 存待映射编辑；`sending` 在首个 append 之前持久化每条消息 ID 和表面操作。重启时对照宿主可见消息或历史事件，只补没出现的操作；如果替换区间和原计划对不上，就保留待办并拒绝盲写。见 [`tests/dsh.test.ts`](#testsdshtestts) 的 lost acknowledgement。依赖稳定的消息身份、可核查的宿主历史和单逻辑宿主写者；不是跨两台机器的原子提交协议。 |
| H3 宿主暂不可读也不能记作“已加载” | 原来的恢复逻辑会吞掉读取错误，把不完整或空的历史当成加载成功；并发调用还可能重复拉取历史。见 [`integrations/dsh.ts#ensureHydrated`](#integrationsdshts)。 | 在途调用共享同一个 Promise；只有成功拿到数组后才算加载完成；失败就清掉在途引用并把错抛出去，下次可以重试。测试 `transient host history outage retries; concurrent waiters use one read` 用模拟宿主做了验证，不是真实网络可用性测量。 |
| H4 冻结开关损坏时不静默恢复编辑 | 已存在的冻结文件如果解析失败，原来可能被当成“未冻结”；命令更新内存的时机也可能早于文件落盘。[`integrations/dsh.ts#readFrozenFlag/writeFrozenFlag`](#integrationsdshts) 和命令处理改为先原子写盘再更新内存。 | 第一次没有标记文件时仍按原默认走；但只要文件已存在且不是明确的 `frozen:false`，一律按冻结处理。显式执行 `/penro unfreeze` 可以重建标记。见 [`tests/dsh.test.ts`](#testsdshtestts) 的 freeze 与 corruption 用例。这不是为了在任意磁盘故障下自动解冻。 |
| H5 按事件身份而非金额去重 | 重复投递 DSH assistant 事件或原生压缩检查点，可能导致重复计数。[`integrations/dsh.ts`](#integrationsdshts) 的 `session/event` 按当前运行实例里已处理的有效 `event.seq` 去重；用量相同但序号不同的真实回答仍会分别计入。 | [`tests/dsh.test.ts`](#testsdshtestts) 覆盖了同一检查点和 assistant 事件的重复投递。去重集合不跨重启；没有稳定事件身份的通用 SPI `recordUsage` 仍要求宿主每个响应只报一次，不能靠它重建跨实例的真实供应商账本。 |

<a name="compat" id="compat"></a>

## 6. 兼容、迁移与回退

**升级前先停写，并完整备份会话目录。** 新版既能读原来的单事件和完整 `live`，也能读新增的批和增量；但旧版二进制不能直接打开并安全续写新档。同一个物理 SHA 对应的归档事实，也不一定在跨版本后保持相同的可读行布局。项目文档 [`docs/optimization-contract.md`](#docsoptimization-contractmd) 和 [`docs/evidence-index.md`](#docsevidence-indexmd) 分别写了这两个契约；[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)就是这两个契约在当前修订里的具体例外。

| 编号 | 改动 / 选择理由 | 操作与拒绝条件 |
|---|---|---|
| C1 单向读取旧会话 | 打开旧档时不回写所有旧快照，而是等接受新操作时再写新记录；老目录也等到重折叠时才尝试迁移原始证据。 | 需要保留原日志、可读档和旧分页。旧页如果已经损坏或被清空，没法靠行位置猜回去：实测中如果旧摘要指向空分页，重折叠仍会接受为空 spans，目录条目会丢，但原始消息还能 `recover`。建议旧版解析时校验页非空/宣告条数并报不一致，不要把它宣传成任意旧档都能恢复。 |
| C2 离线向旧版导出，而非直接切二进制 | [`scripts/export-v1-session.mjs#exportV1Session`](#scriptsexport-v1-sessionmjs) 会逐事件展开事务批，把 `live-delta` 还原成旧的完整 `live`；遇到未知数据宁可拒绝，也不截断业务数据来硬凑“兼容”。 | 先停掉所有写者，留好完整备份。目标目录**必须尚不存在且在源目录之外**。只支持通过校验的简单会话，不支持 `fork.origin`、结构化证据、新转义/路径依赖、非空 `catalog`/`tool-out`、符号链接、未知附件与事件。不会复制 SQLite 锁或旧 `active.json`。导出后的体积可能重新回到二次增长，先跑 `--dry-run` 看空间估算。 |
| C3 用真实的旧版实现验证导出 | [`scripts/test-export-v1-session.mjs`](#scriptstest-export-v1-sessionmjs) 不是只比对序列化格式：它在同一个 Node 进程中加载上游旧版实现，并用旧版读取器实际打开导出结果。与第 7 节的三进程升级测试不同，这里没有启动旧版子进程。 | 测了 256 组加普通低层摘要，比对 `view/history/at/recover` 和存储历史，并验证不改源、不覆盖、预检不落盘。不支持导出的会话只能继续用新版，或者回退到升级前备份（注意回退备份不会带回升级后的新工作）。 |

```sh
# 在最终源码根运行；DEST 的父目录须存在，DEST 本身不能已存在。
node scripts/export-v1-session.mjs --dry-run "$SOURCE" "$DEST"
# 阅读预检结果，确认停写及备份，再执行：
node scripts/export-v1-session.mjs "$SOURCE" "$DEST"
```

<a name="validation" id="validation"></a>

## 7. 测试、实测与复现

### 验证对象与版本

| 对象 | 修订 | 可归属于该修订的证据 |
|---|---|---|
| 未修改上游 | `5a6ffa4379a7` | 原项目 59 项测试；下表“原版”列的基线。 |
| 基准测量快照 | `fdd40069eb0a` | 完整六格 SPI、12 次新进程、生命周期、ext4/tmpfs 各三轮。注意它**不是**最后修复分页发布的修订。 |
| 供审阅的补丁 | `ebea307ce545` | 1,024 条两格重新各跑 101 次；92 项项目测试、额外行为验收、运行时升级以及 5 项选定故障用例。这个 SHA 是交付版本的本地标识，不是已推到上游的提交。 |

**功能、兼容和验收范围。** 最终修订通过了 `npm run build`、`npm run typecheck`、92/92 项目测试、`verify:paper` 和 `verify:latest`；其中前者包含 6,384 个固定场景和 250 个 oracle，后者是 3 组 fixture 对照和 6 个压力场景。这些都是离线验证，没有重跑论文的真实模型评测。除了额外的 16 类 SPI 断言，还对三个预设各用三个固定种子跑了 40 步，核对可见顺序、各节点原始消息来源、版本链和完整通知，9 条轨迹全部一致。升级路径也做了跨进程实测：先由真正的旧版进程写入，再用第二个新版进程读取旧档并续写，最后由第三个进程重开核对。5 项专项故障回归已经算在 92 项测试里，不重复计数；它们的通过结果不覆盖[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)的两个反例。

**真实调用入口。** 在干净的上游检出里打上交付补丁后，源码树与验证版本完全一致。另外用锁定依赖在独立 ESM 消费端安装了本地 npm 压缩包，导入 `penro-loop`、`/spi`、`/policy`、`/pi`、`/dsh`，跑通了查找、替换和原文恢复示例。当然，导入跑通不等于连上了真实的 Pi、DSH 或模型提供方。生产代码范围固定在 `src/` 和 `integrations/` 下的实现文件：文件数从 27 个变为 29 个，含注释和空行的物理行数从 5,818 行变为 6,316 行，净增 498 行。测试、基准、文档和依赖都没算在这个数字里。

### 本地 SPI 整步：最终修订

测试环境为同一台共享 Linux x64 主机、Node v24.24.0、tmpfs 临时目录、默认真实 o200k 分词器。每格先执行一次真实历史折叠，热身 8 轮，记录 101 轮；单次样本贯穿 `sync → renderMessages（含组装宿主 Map）→ buildTransientNotice → recordUsage`。全程不含外部模型、网络、真实计费或宿主业务工具。

| 起始 1,024 条 | 原版 p50 / p95 / p99（ms） | 最终修订 p50 / p95 / p99（ms） | p95 比值 |
|---|---:|---:|---:|
| 重放同一宿主历史 | 240.15 / 354.59 / 374.34 | 4.55 / 8.58 / 11.44 | 41.35× |
| 每步追加一条 | 254.87 / 475.33 / 543.42 | 4.95 / 9.47 / 11.50 | 50.20× |

重复场景下的分项 p50：`sync` 从 19.59 降到 3.06ms，`render` 从 0.57 降到 0.27ms，`advisory` 从 219.03 降到 0.56ms。可以看到，提示和估算路径是这组样本里变化最大的地方；不过独立分位数不能直接相加，也没法把整步收益简单拆给某一项单独优化。

**完整矩阵与冷启动只在 fdd4006 上测过。** 32、256、1,024 条的“重放/追加”p95，原版分别是 2.64/9.46、11.29/18.34、354.59/475.33ms；该快照对应的是 1.35/1.98、1.98/5.18、8.93/12.36ms。1,024 条分叉的 p95 从 159.1 降到 65.4ms，但同规模重开从 17.7 升到 21.0ms，256 条分叉也从 18.9 升到 20.9ms。12 个新进程里，“导入到第一个 32 条请求”的 p95 从 1,910.48 降到 111.45ms；“导入到第二个请求（含第一次真正策略分词）”从 1,928.36 降到 1,152.64ms。12 次样本的 p95 取的是观察到的最大值，且未清 OS 页缓存。说到底，编码器的开销只是被推迟了，并不是凭空消失。

### 存储：相同历史，不同卷

对比范围是 5a6ffa4 → fdd4006，单写者，250 / 1,000 / 2,000 组；每轮都验证重开后的完整序列，并核对末段 51 个历史前缀的长度、首尾和校验和。每种配置跑三次独立进程，表里给的是各轮统计值的中位数，**不是**把原始请求合并后再算的 p95。两版没有做随机交错配对，ext4 是实际挂载的虚拟块设备，不是断电测试。

| 2,000 组 | ext4 原 → 新 | tmpfs 原 → 新 |
|---|---:|---:|
| 全部追加总耗时 | 8,664.69 → 5,397.90ms | 9,343.29 → 495.12ms |
| 单次追加 p95 | 8.493 → 5.143ms | 10.717 → 0.388ms |
| 重开并加载 | 193.35 → 40.24ms | 222.66 → 24.62ms |
| 近尾前缀查询 p95 | 9.306 → 0.161ms（57.7×） | 10.288 → 0.035ms（291×） |
| 日志字节数 | 20,790,682 → 909,572 | 同一轨迹、相同字节数 |

**小样本写入的代价要明说：** 在 ext4 上，250 组追加的总耗时从 235.70 升到了 618.59ms，变慢了 2.62 倍；1,000 组是 2,400.42 → 2,389.27ms，基本持平。旧版没有每笔同等强度的刷盘，两边的持久化契约不同。这组对照没有单独量化刷盘、锁和其余改动各自的开销，不能认定其中一项就是变慢的原因。另外，近尾查询的速度不能当成整次会话的速度，重开也不是强制冷盘读取。

### 作者可运行的命令

**如果只审 PR 源码**，在补丁分支直接跑：

```sh
npm ci --ignore-scripts
npm run build && npm run typecheck && npm test
npm run verify:paper && npm run verify:latest
node --test tests/evidence.test.ts tests/catalog-interruption.test.ts tests/red-integration.test.ts
node examples/custom-agent-loop.ts
```

仅有本 PR 检出时，请按[仓内复核工具说明](../tools/pr-qa/README.md)从合成输入重跑，不需要下文的历史证据包。两条未修分叉可以单独用 `node tools/pr-qa/repro-fork.mjs . --strict` 复现；在已测版本，两项均为 XFAIL，严格模式退出 1。

**已有配套源码与证据 ZIP、希望复算历史测量时**，请在该 ZIP 的根目录运行（`penro-loop/` 与 [`verification/`](#%E9%85%8D%E5%A5%97%E8%AF%81%E6%8D%AE%E7%9B%AE%E5%BD%95) 同级；后者是交付附件，不假设它已在上游仓库里）。需要可写的临时目录和本地开发依赖，首次安装可能会联网。建议用 Node 24.24.0，和留存记录保持一致。

```sh
git clone https://github.com/muzhi-xie/penro-loop.git baseline
git -C baseline checkout --detach 5a6ffa4379a7
(cd baseline && npm ci --ignore-scripts)
(cd penro-loop && npm ci --ignore-scripts)

Q=verification/final/independent
node "$Q/independent.mjs" ./penro-loop correctness
node "$Q/trace.mjs" ./penro-loop > final-trace.json
cmp final-trace.json "$Q/reports/baseline-trace.json"
node "$Q/upgrade.mjs" ./baseline ./penro-loop
node penro-loop/scripts/test-export-v1-session.mjs ./baseline
SIZES=1024 KINDS=repeat,append SAMPLES=101 WARMUP=8 \
  node "$Q/independent.mjs" ./penro-loop bench > final-bench.json
node "$Q/summarize.mjs" "$Q/reports"   # 从随包原始数据复算，不是读取上行的新结果
```

**如果要复算早期的完整矩阵和存储数据：** 请务必只在**新副本**上打反向还原补丁，别动日常使用的会话或最终源码。证据包里存了 [`verification/official-fdd4006/reports/`](#%E9%85%8D%E5%A5%97%E8%AF%81%E6%8D%AE%E7%9B%AE%E5%BD%95)、[`verification/final/independent/reports/`](#%E9%85%8D%E5%A5%97%E8%AF%81%E6%8D%AE%E7%9B%AE%E5%BD%95) 和 [`verification/storage/`](#%E9%85%8D%E5%A5%97%E8%AF%81%E6%8D%AE%E7%9B%AE%E5%BD%95) 下的各轮 JSON/JSONL。

```sh
cp -R penro-loop bench-fdd4006
(cd bench-fdd4006 && git apply --check ../verification/reconstruct-bench-fdd4006.patch && \
  git apply ../verification/reconstruct-bench-fdd4006.patch)
bash verification/official-fdd4006/run.sh ./baseline ./bench-fdd4006 ./fresh-results

# DISK_TMP 设为目标挂载点中已经存在、可写的专用测试目录；重复启动三次，分别保留输出。
TMPDIR="$DISK_TMP" node penro-loop/scripts/bench-storage.mjs ./baseline 250 1000 2000
TMPDIR="$DISK_TMP" node penro-loop/scripts/bench-storage.mjs ./bench-fdd4006 250 1000 2000
TMPDIR="$DISK_TMP" node penro-loop/scripts/bench-storage-barrier.mjs
```

<a name="review" id="review"></a>

## 8. 文件清单与建议拆分

下面按审阅主题列出**核心功能补丁的 34 个变动文件**。本 PR 另含 `tools/pr-qa/` 下 15 个开发验收文件和本说明，合计 50 个文件。历史测量数据另存，不作为仓库测试输入；仓内工具可以独立重跑。

| 分类 | 实际改动文件（相对仓库根） | 对应说明 |
|---|---|---|
| 宿主适配 | [`integrations/dsh.ts`](#integrationsdshts) | H1–H5：回执、outbox、宿主历史和状态；Pi 走共享 SPI，这次没改 Pi 适配器实现。 |
| 策略展示与查找 | [`src/engine.ts`](#srcenginets)、[`src/context-map.ts`](#srccontext-mapts)、[`src/lookup.ts`](#srclookupts)、[`src/measure.ts`](#srcmeasurets) | P3–P7；没有改动论文冻结策略的决策公式。 |
| 公共与内部投影 | [`src/runtime.ts`](#srcruntimets)、[`src/spi.ts`](#srcspits) | P1、P1b、P2、P8，S6、E1–E2、H1；同一文件跨了多个主题，拆分时需要按 hunk 挑。 |
| 版本、日志与恢复 | [`src/storage.ts`](#srcstoragets)、[`src/journal-io.ts`](#srcjournal-iots) | S1–S6：增量索引、事务、恢复、派生缓存和轻元数据；不是新的主数据库。 |
| 归档与历史来源 | [`src/archive.ts`](#srcarchivets)、[`src/catalog.ts`](#srccatalogts)、[`src/evidence.ts`](#srcevidencets)、[`src/messages.ts`](#srcmessagests)、[`src/history.ts`](#srchistoryts)、[`src/readable.ts`](#srcreadablets)、[`src/structure-view.ts`](#srcstructure-viewts) | E1–E6、P4/P7；两个公开分叉反例见[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)。 |
| 工具与复现实验 | [`scripts/bench_hotpaths.ts`](#scriptsbench_hotpathsts)、[`scripts/bench-storage.mjs`](#scriptsbench-storagemjs)、[`scripts/bench-storage-barrier.mjs`](#scriptsbench-storage-barriermjs) | 新增可复现的组件 / 存储 / 刷盘屏障探针；组件脚本支持 render、find、map、notice，但不把单个算子成绩外推成完整请求；屏障探针只报告当前卷开销。 |
| 兼容脚本 | [`scripts/export-v1-session.mjs`](#scriptsexport-v1-sessionmjs)、[`scripts/test-export-v1-session.mjs`](#scriptstest-export-v1-sessionmjs) | C2–C3：保守导出，并由真正的旧版本打开验证。 |
| 项目级回归 | [`tests/catalog-interruption.test.ts`](#testscatalog-interruptiontestts)、[`tests/dsh.test.ts`](#testsdshtestts)、[`tests/evidence.test.ts`](#testsevidencetestts)、[`tests/hotpaths.test.ts`](#testshotpathstestts)、[`tests/journal-io.test.ts`](#testsjournal-iotestts)、[`tests/optimization-deep-history.test.ts`](#testsoptimization-deep-historytestts)、[`tests/optimization-estimates.test.ts`](#testsoptimization-estimatestestts)、[`tests/optimization-readable.test.ts`](#testsoptimization-readabletestts)、[`tests/pi.test.ts`](#testspitestts)、[`tests/red-integration.test.ts`](#testsred-integrationtestts)、[`tests/storage-delta.test.ts`](#testsstorage-deltatestts) | 逐项对应见上文。[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)的两个新反例可以直接跑，但不在这 92 项通过清单里。 |
| 契约文档 | [`docs/evidence-index.md`](#docsevidence-indexmd)、[`docs/optimization-contract.md`](#docsoptimization-contractmd) | 说明来源格式、展示边界、存储与宿主假设，建议跟着行为一起审。 |

**建议的拆分顺序：**

1. **纯计算与公开行为保持：** P1–P8 和深链迭代，连同正常轨迹、Unicode、估算器与宿主对象可变性的测试。先排除模型输出或策略阈值变化带来的假收益。
2. **日志单写者契约：** S1–S6 以及 C1–C3 的日志部分，和迁移/回退说明、真实卷数据一起审。在旧版兼容策略没定之前，新日志格式不适合单独发。
3. **归档与证据可携性：** E1–E5，先把[第 1 节](#1-%E5%90%88%E5%B9%B6%E5%89%8D%E9%9C%80%E8%A6%81%E8%A7%A3%E5%86%B3%E7%9A%84%E5%88%86%E5%8F%89%E8%BE%B9%E7%95%8C)的两个失败测试加进去，修好或者定清楚落盘前的明确拒绝契约，再讨论默认启用。同时也请作者决定：遇到旧空页时，是直接报错还是接受有损迁移。
4. **宿主恢复：** H1–H5，建立在稳定的本地回执之上；再用实际支持的 DSH/Pi 版本验证断开、重启和回执对账。涉及借用视图、分叉来源本地化和公开回执交叉的 hunk，应该跟着它们的依赖一起挑，别按整文件硬拆。

如果只先选一组，建议先合并不碰持久格式、又能用逐字对照覆盖的计算改动。证据存储和宿主恢复分别牵扯到来源可携性的产品决策、目标卷支持和真实宿主契约，更适合分开单独审。

## 代码位置索引

[返回阅读导航](#%E9%98%85%E8%AF%BB%E5%AF%BC%E8%88%AA)。下列是候选源码的路径和可核查的行号；文件名链接打开文件，符号链接打开对应行。同一正文指针涉及多个符号或两个不连续范围时，此处分别列出，不将符号名当作 GitHub 行号锚。

### docs/evidence-index.md

[打开候选文件](../docs/evidence-index.md)

### docs/optimization-contract.md

[打开候选文件](../docs/optimization-contract.md)

### integrations/dsh.ts

[打开候选文件](../integrations/dsh.ts) · [readOutbox · L69](../integrations/dsh.ts#L69) · [setOutbox · L80](../integrations/dsh.ts#L80) · [flushPendingSurfaceCommit · L418](../integrations/dsh.ts#L418) · [deliverSurfaceOps · L569](../integrations/dsh.ts#L569) · [ensureHydrated · L221](../integrations/dsh.ts#L221) · [readFrozenFlag · L162](../integrations/dsh.ts#L162) · [writeFrozenFlag · L174](../integrations/dsh.ts#L174)

### scripts/bench-storage-barrier.mjs

[打开候选文件](../scripts/bench-storage-barrier.mjs)

### scripts/bench-storage.mjs

[打开候选文件](../scripts/bench-storage.mjs)

### scripts/bench_hotpaths.ts

[打开候选文件](../scripts/bench_hotpaths.ts)

### scripts/export-v1-session.mjs

[打开候选文件](../scripts/export-v1-session.mjs) · [exportV1Session · L20](../scripts/export-v1-session.mjs#L20)

### scripts/test-export-v1-session.mjs

[打开候选文件](../scripts/test-export-v1-session.mjs)

### src/archive.ts

[打开候选文件](../src/archive.ts) · [L366–376](../src/archive.ts#L366-L376) · [replaceRanges · L228](../src/archive.ts#L228) · [legacyEntries · L187](../src/archive.ts#L187) · [localizeEvidence · L207](../src/archive.ts#L207)

### src/catalog.ts

[打开候选文件](../src/catalog.ts) · [fixed · L10](../src/catalog.ts#L10) · [catalog · L23](../src/catalog.ts#L23)

### src/context-map.ts

[打开候选文件](../src/context-map.ts) · [renderRows · L77](../src/context-map.ts#L77)

### src/engine.ts

[打开候选文件](../src/engine.ts) · [buildTransientNotice · L383](../src/engine.ts#L383)

### src/evidence.ts

[打开候选文件](../src/evidence.ts) · [render · L36](../src/evidence.ts#L36) · [evidenceCodec · L9](../src/evidence.ts#L9)

### src/history.ts

[打开候选文件](../src/history.ts) · [L53–94](../src/history.ts#L53-L94) · [retainedState · L71](../src/history.ts#L71)

### src/journal-io.ts

[打开候选文件](../src/journal-io.ts) · [appendMany · L109](../src/journal-io.ts#L109) · [withLock · L47](../src/journal-io.ts#L47) · [append · L113](../src/journal-io.ts#L113) · [publishDerived · L101](../src/journal-io.ts#L101) · [replay · L57](../src/journal-io.ts#L57) · [journalEvents · L10](../src/journal-io.ts#L10) · [atomicWritePrivate · L17](../src/journal-io.ts#L17)

### src/lookup.ts

[打开候选文件](../src/lookup.ts) · [search · L17](../src/lookup.ts#L17) · [findCurrent · L39](../src/lookup.ts#L39) · [textEdges · L7](../src/lookup.ts#L7)

### src/measure.ts

[打开候选文件](../src/measure.ts) · [markOwnedNodes · L22](../src/measure.ts#L22) · [estimateNodeTokens · L56](../src/measure.ts#L56) · [defaultEncoder · L14](../src/measure.ts#L14) · [fitsTokenBudget · L52](../src/measure.ts#L52)

### src/messages.ts

[打开候选文件](../src/messages.ts) · [Node · L32](../src/messages.ts#L32) · [sourceMessages · L171](../src/messages.ts#L171)

### src/readable.ts

[打开候选文件](../src/readable.ts) · [refreshOrganization · L10](../src/readable.ts#L10) · [已移除的 currentRows（上游基线 L10–20）](https://github.com/muzhi-xie/penro-loop/blob/5a6ffa4379a7/src/readable.ts#L10-L20)

### src/runtime.ts

[打开候选文件](../src/runtime.ts) · [sync · L56](../src/runtime.ts#L56) · [L29–38](../src/runtime.ts#L29-L38) · [L56–130](../src/runtime.ts#L56-L130) · [project · L378](../src/runtime.ts#L378) · [borrowPolicyView · L30](../src/runtime.ts#L30) · [adopt · L316](../src/runtime.ts#L316) · [Change · L19](../src/runtime.ts#L19) · [prepare · L173](../src/runtime.ts#L173) · [completedHostCall · L332](../src/runtime.ts#L332)

### src/spi.ts

[打开候选文件](../src/spi.ts) · [fork · L288](../src/spi.ts#L288) · [\#policyView · L127](../src/spi.ts#L127) · [find · L129](../src/spi.ts#L129) · [renderMessages · L297](../src/spi.ts#L297) · [localize · L122](../src/spi.ts#L122) · [replace · L133](../src/spi.ts#L133) · [completedHostCall · L259](../src/spi.ts#L259)

### src/storage.ts

[打开候选文件](../src/storage.ts) · [seed · L289](../src/storage.ts#L289) · [sharedPrefix · L12](../src/storage.ts#L12) · [stageLive · L154](../src/storage.ts#L154) · [accept · L57](../src/storage.ts#L57) · [baseThrough · L281](../src/storage.ts#L281) · [stage · L111](../src/storage.ts#L111) · [stageOriginals · L167](../src/storage.ts#L167) · [stageVersion · L211](../src/storage.ts#L211) · [append · L159](../src/storage.ts#L159) · [commit · L219](../src/storage.ts#L219) · [activate · L226](../src/storage.ts#L226) · [publishCache · L190](../src/storage.ts#L190) · [CommittedProjectionError · L26](../src/storage.ts#L26) · [hasReceiptAt · L237](../src/storage.ts#L237) · [editCountAt · L240](../src/storage.ts#L240)

### src/structure-view.ts

[打开候选文件](../src/structure-view.ts) · [readable · L50](../src/structure-view.ts#L50) · [recoverBody · L85](../src/structure-view.ts#L85)

### tests/catalog-interruption.test.ts

[打开候选文件](../tests/catalog-interruption.test.ts)

### tests/dsh.test.ts

[打开候选文件](../tests/dsh.test.ts)

### tests/evidence.test.ts

[打开候选文件](../tests/evidence.test.ts)

### tests/hotpaths.test.ts

[打开候选文件](../tests/hotpaths.test.ts)

### tests/journal-io.test.ts

[打开候选文件](../tests/journal-io.test.ts)

### tests/optimization-deep-history.test.ts

[打开候选文件](../tests/optimization-deep-history.test.ts)

### tests/optimization-estimates.test.ts

[打开候选文件](../tests/optimization-estimates.test.ts)

### tests/optimization-readable.test.ts

[打开候选文件](../tests/optimization-readable.test.ts)

### tests/pi.test.ts

[打开候选文件](../tests/pi.test.ts)

### tests/red-integration.test.ts

[打开候选文件](../tests/red-integration.test.ts)

### tests/storage-delta.test.ts

[打开候选文件](../tests/storage-delta.test.ts)

### 配套证据目录

这一组路径只属于**配套源码与证据 ZIP**，不属于上游仓库；离线检索时从含有 `penro-loop/` 与 `verification/` 的解压根目录起算。

- `verification/official-fdd4006/reports/`：fdd4006 的完整矩阵、冷启动与生命周期原始记录。
- `verification/final/independent/reports/`：ebea307 的终版差分、热测和升级核对。
- `verification/storage/`：按文件系统、修订与轮次保存的存储 JSONL。

[回到作者可运行的命令](#%E4%BD%9C%E8%80%85%E5%8F%AF%E8%BF%90%E8%A1%8C%E7%9A%84%E5%91%BD%E4%BB%A4) · [回到阅读导航](#%E9%98%85%E8%AF%BB%E5%AF%BC%E8%88%AA)
