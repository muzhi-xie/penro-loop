# Penro Loop · PR review tools

在**可信的测试检出**中复核本地 SPI、归档和宿主模拟。它们用合成消息和临时目录；没有模型服务调用，不需要账号或 API key。它们会执行给定检出的代码，不要将未知来源目录当作只读数据。Node ≥22.18（验证用24.24.0）、本地文件系统；进程退出、硬链接等测试请使用 Linux 或 WSL，别用 NFS。完整矩阵还需要 Bash、Git、npm 和依赖锁定的 TypeScript／js-tiktoken。不要把实际会话目录当成测试检出。

## 最短路径

以下均从已添加工具的候选仓库根目录运行。安装可能访问 npm 注册表；之后的本地测试本身不使用远程模型。建议在新克隆、独立工作目录内运行。用量、成本和宿主事件都是测试夹具，不是真实账单。
```sh
npm ci --ignore-scripts
node tools/pr-qa/independent.mjs . correctness
node tools/pr-qa/reliability.mjs .
node tools/pr-qa/repro-fork.mjs .
```

最后一条单独报告**已知失败**。在待审修订 `ebea307`，一次非连续证据转移后按摘要分叉、以及自定义分词估算器下整提交分叉，均能创建子档、但第一次读取报错。复现的两个 `XFAIL` 在默认观察模式下整体退出0，**不等于分叉测试通过**。`--strict` 将仍存在的已知失败计为非零；默认返回3表示出现意外通过（XPASS），2表示参数或其他意外错误。详见脚本的分类输出。不要把默认模式接成绿色质量门。

## 命令索引

| 文件 / 命令 | 实际检查什么 |
|---|---|
| `independent.mjs CHECKOUT correctness` | 公开 SPI、对象隔离、重开、历史与来源；包含终止一个**自己创建**的写入子进程。还支持 `loc`、`bench`、`cold`、`lifecycle`、`cacheprobe`。只指定代码检出，不指定历史目录。 |
| `trace.mjs CHECKOUT` | 三预设×三种子×40步；输出可见历史、来源及通知的摘要。对两树分别运行、对比输出；不是实际 LLM 质量评估。 |
| `upgrade.mjs BASELINE CANDIDATE` | 旧版写入 → 新版读取并续写 → 新进程重开；使用一次性合成会话。 |
| `reliability.mjs CHECKOUT [all\|journal\|host\|projection]` | 在临时源码沙盒执行原项目6个故障相关测试文件，涵盖日志截尾、竞争、分页写中断、派生投影失败，以及 DSH 模拟宿主 ACK 丢失。不是物理断电/真实网络认证。 |
| `repro-fork.mjs CHECKOUT [--strict]` | 两种已知 fork 边界。读结果中的 XFAIL/XPASS，而不是只看 shell 退出0。 |
| `compare-hotpaths.mjs BASELINE CANDIDATE render 8 3` | 对两树分别调用项目已有的 `scripts/bench_hotpaths.ts`；先要求短输出摘要相同，再给出分项计时。还支持 find、map、notice。短摘要是烟测，不是等价证明。 |
| `branch-counts.mjs BASELINE CANDIDATE` | 逐源码树统计 TypeScript AST 的 if、条件表达式、循环等；这不是业务规则数量。 |
| `summarize.mjs RECORDS_DIR` | 对指定八个历史JSON校验并汇总，要求每组101样本；小样本冒烟数据不应冒充正式成绩。 |
| `summarize-storage.mjs STORAGE_RECORDS_DIR` | 只读12个特定文件名的已记录 JSONL，校验各轮校验和、规模和环境，将介质及修订单独列出。它不验证当前电脑的挂载类型。 |
| `bash tools/pr-qa/run.sh BASELINE CANDIDATE NEW_OUT` | 两树完整计时矩阵、重开、差分、类型与仓库测试，调用 `compare.mjs` 生成开销对比。结果目录必须尚不存在，父目录存在；不能覆盖旧证据。 |
| `scripts/bench-storage.mjs CHECKOUT 250 1000 2000`、`scripts/bench-storage-barrier.mjs` | 既有 Node 存储基准与单独写入屏障探针。请将 TMPDIR 放在**预先创建**的目标本地挂载上；刷盘探针不是应用或模型速度。 |
| `scripts/export-v1-session.mjs --dry-run SOURCE NEW_DEST`、`scripts/test-export-v1-session.mjs BASELINE` | 既有离线回退工具及真正旧版读取测试；后者只用合成数据。前者是操作工具，不是冒烟入口：先停写、备份、dry-run；只能导出支持的简单会话，不可原地降级。 |
| `node --test tests/hotpaths.test.ts tests/evidence.test.ts` | 直接运行补丁中原有项目级回归；还有 journal-io、storage-delta、DSH、Pi、分页、可读性、分词和深历史用例。 |

使用索引中的 `.mjs` / `.ts` 命令时，前加 `node`，从仓库根加上对应相对路径。例如：

```sh
# BASE 表示另一个已安装锁定依赖的可信上游代码目录。这里不修改它的源码。
BASE=../penro-baseline
node tools/pr-qa/trace.mjs "$BASE" > before-trace.json
node tools/pr-qa/trace.mjs . > after-trace.json
cmp before-trace.json after-trace.json
node tools/pr-qa/upgrade.mjs "$BASE" .
node scripts/test-export-v1-session.mjs "$BASE"
SIZES=1024 KINDS=repeat,append SAMPLES=101 WARMUP=8 node tools/pr-qa/independent.mjs . bench > fresh-hot.json
```

上例自行重定向的文件应使用新文件名。默认热测为32/256/1,024条消息，默认8轮热身、101轮采样；`repeat-copy` 可单测内容不变但宿主对象重建。冷测用新 Node 进程，不清 OS 页缓存；生命周期重开也不等于冷盘。结果是限定工作负载下的本机开销，不能当成模型端到端延迟或单一改动的归因。默认以提交、生产源指纹、平台/版本描述结果；Git 变更仅记布尔值，不列出工作区改动文件名。错误堆栈可能含运行者机器路径，分享前自行检查。

代码按项目 Apache-2.0 许可；未引入新运行时包或更改生产实现。原有工具在 `scripts/`、原有测试在 `tests/`，不在此目录另放副本。本目录是新增的开发审查工具，npm 包内容及项目默认 `npm test` 不因它自动增加步骤。
