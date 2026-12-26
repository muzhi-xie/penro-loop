# 对抗式审查报告：方案 1 Pi 原生 section 注入实施计划

- 被审计划：`.docs/plan/20261226/penro-pi-native-section-plan.md`
- 审查基准：仓库分支 `fix/core-reliability`（HEAD `cb1174a`），本机 Pi v1.12.0（包根路径在脚本内用 `homedir()` 拼接，下文引用其内部文件时省略包根，直接写 `dist/...` 或 `docs/...`）
- 权限边界：本次审查只写入本审查报告与上述计划文件两个文件；未修改任何 `src/`、`integrations/`、`tests/`、`scripts/`、`examples/` 代码、测试或配置，未做任何 git 变更操作（未 checkout/commit/add/merge/worktree），未运行 `npm run build`（`dist/` 未动），未写 `.docs/archive/`。探索期曾因验证脚本误在仓库内运行 `createPiExtension` 而短暂生成 `.test-AbCdEf/`、因 Python `importlib` 导入审计脚本而短暂生成 `scripts/__pycache__/`，均已当场删除，最终复核 `git status --porcelain` 仅有 `?? .docs/`。

## 一、摘要

计划选择「方案 1」的核心技术方向是**正确且优于当前实现**的：在 Pi v1.12.0 真实 `ExtensionRunner.emitBeforeAgentStart` 上实测，未修改代码时 `forceSystemPrompt` 被设为长度 2038 的完整 prompt（复现触发强制 prompt 的问题），应用计划 3.2 后 `forceSystemPrompt === undefined`，`<penro-loop>` 作为合法自定义 section 注入并渲染在 `<cwd>` 之后，与精简文案和无 section 时的兜底逻辑配合正确；`src/tool.ts` 的新文案与 `action.description` 不破坏仓库内任何测试、脚本或运行时 schema 消费方。

但**原稿计划不能直接交付实施**，审查发现 **1 项高危（必挂验证门禁）**、**4 项中危（账本标准与测试代码脱节、版本事实错误、验证命令不可用或不可复制执行）**和 **若干低危/表述问题**，且全部已**直接修正到计划文件**中。修正后，把计划文件 3.1/3.2/3.3/3.4 的代码块和 7.4/7.5 的命令块**从 markdown 原样提取**并在内存中应用到未改动的源文件上验证：
- `tsc`（按仓库 tsconfig 的 `strict`、`noUnusedLocals`、`noUnusedParameters`）诊断数为 **0**；
- 真实打补丁后全量 `node --test` 为 **80 pass / 0 fail**（`tests/pi.test.ts` 15/15，`tests/scenarios.test.ts` 6/6）；
- 7.4 原样 bash 块输出 `toolTokens = 380`、exit 0（未打补丁负向对照为 `toolTokens = 341`、断言 `341 !== 380` 失败 exit 1）；
- 7.5 原样 bash 块输出 `Pi native section verification passed`、exit 0（未打补丁负向对照 `forceSystemPrompt` 非空）；
- `python3 scripts/security_audit.py` 输出 `0 hits`、exit 0；未改代码基线 `npm run typecheck` 亦 exit 0。

审查后结论：**计划已可实施**（残余边界仅为方案外因素，如其它扩展自身返回 `{ systemPrompt }` 仍会触发 Pi 的 `forceSystemPrompt`）。

## 二、检查项

### 1. 代码正确性

| 检查点 | 证据与核查结果 | 结论 |
| --- | --- | --- |
| 3.2 在 `strict` / `noUnusedLocals` / `noUnusedParameters` 下类型是否合法 | `integrations/pi.ts` 内 `type Host = Record<string, any>`，`on(name: string, fn: (e: Host, ctx: Host) => unknown)`；`event` 类型为 `Host`，`event.systemPromptOptions` 和 `options.sections` 均为 `any`，`return;` 返回 `undefined` 符合 `unknown`。把计划 3.2 片段替换进原文件行后，用 TS CompilerHost 在内存跑 `ts.getPreEmitDiagnostics`，诊断数为 **0**。 | 通过 |
| 返回 `undefined` 是否真的不触发 `forceSystemPrompt` | 阅读 `dist/core/extensions/runner.js:1136-1178`：`emitBeforeAgentStart` 遍历 handler，仅当 `handlerResult` 为真值且 `result.systemPrompt !== undefined`（`:1161-1163`）才设置 `currentOptions.forceSystemPrompt`。返回 `undefined` 为 falsy 直接跳过。实测未打补丁返回 `{ systemPrompt }` 时 `forceSystemPrompt` 被设为 2038 字符；打补丁后真实 `ExtensionRunner` 跑出来 `forceSystemPrompt === undefined`。主路径提前 `return` 还不求值 `event.systemPrompt` getter（getter 内部会调 `renderCurrentSystemPrompt()`）。 | 通过（已修正后计划含负向对照结论） |
| `sections` 对象的作用域与共享语义 | `normalizeBuildSystemPromptOptions`（`dist/core/system-prompt.js:19`）每次生成 `sections: { ...(input.sections ?? {}) }` 新浅拷贝 `currentOptions`，同一 run 内所有 handler 共享同一 `currentOptions`（后续扩展可见我们写的 key，后续扩展调用 `ctx.getSystemPrompt()` 也能读到含 `<penro-loop>` 的最新结果），但不会污染 `_baseSystemPromptOptions.sections`，下一轮重新触发本 hook 再写入新拷贝。 | 通过 |
| 自定义 section `'penro-loop'` 校验规则 | `dist/core/system-prompt.js:7, 77`：名称必须匹配 `/^[a-z][a-z0-9_-]*$/` 且 `name !== 'preamble'`。`'penro-loop'` 合法，与 `integrations/dsh.ts:963` 的 dsh section 名一致。空字符串 `content` 不渲染，而 `contextInstructions(core.archive)` 恒为非空字符串。 | 通过 |
| key 插入顺序与 `<penro-loop>` 最终位置 | `buildSystemPromptSections`（`system-prompt.js:82-126`）内置顺序为 `preamble`（裸文本）→ 非 `customPrompt` 时 `tools, rules, docs` → `addendum?` → `project_context?` → `skills?` → `model?` → `cwd`（恒有），随后 `for (const [name, content] of Object.entries(customSections))` 把新 key 追加在 `cwd` 之后（覆盖已有内置 key 才保留原位）。非 `preamble` 项包成 `<name>\n${content}\n</name>`，由 `pi-ai` 的 `getSystemMessageText` 按 `Object.values(sections)` 顺序用 `\n\n` 拼接。真实 runner 实测 `sections` keys 顺序为 `preamble, tools, rules, docs, cwd, penro-loop, other-ext`，`<penro-loop>` 在 `<cwd>` 后；与其它自定义扩展 key 的相对顺序取决于 key **首次写入顺序**（本插件先执行则在 `<other-ext>` 前，反之则后，均位于 `<cwd>` 后的尾部自定义区），位置正常，与旧实现把 instructions 附在完整 prompt 末尾的位置一致。 | 通过 |
| prompt cache 与 Pi 宿主消息链路 | `agent-session.js:1629` 调 `emitBeforeAgentStart` → `:1666` 把 `result.systemPromptOptions` 传给 `_preparePromptAndToolLoadout`（存为 `_runSystemPromptOptions` 供本轮内 `prepareNextTurnWithContext` 在工具刷新时复用，见 `:646-652`，因此中途工具刷新也不会丢 `penro-loop`）→ `diffSystemPromptSections`（`:1460-1466`）对比 transcript 当前 sections 与 `buildSystemPromptSections(options)` 生成增量 system patch。`forceSystemPrompt === undefined` 时 `_installAgentForcedPromptProjection`（`:1505-1524`）原样放行，不折叠 system 消息。`instructions` 仅依赖 `readonly archive`（会话内不变）与 `core.fidelityContract`（仅 preset 切换才可能变），正常多轮字符串恒定：7.5 实测连续两次 run 的 `buildSystemPrompt` 输出**逐字节全等**，且 `diffSystemPromptSections(prevSections, nextSections)` 返回 `undefined`。官方 `docs/extensions.md:657` 亦建议优先改 `sections` 而非返回 `systemPrompt` 以避免 `forceSystemPrompt` 与缓存 miss。 | 通过 |
| `fidelityContract` 恰好一次且在末尾 | `src/spi.ts:108-110`：仅 `preset !== 'paper-v1' && options.fidelityContract` 时返回 `src/presets.ts:24-30` 的文本，否则 `undefined`。`instructions` 表达式与原代码完全一致（`contextInstructions` 不含 `fidelityContract` 句子），故存在时必在末尾且恰好一次。原稿 3.3 测试只写了 `.endsWith` 未测「恰好一次」，已补计数断言（见发现 2）。 | 代码通过；测试片段已补强 |
| `customPrompt` 模式 | feat 在 `origin/feat/...:integrations/pi.ts:437` 对 `customPrompt` 拼接 `promptGuidelines` 是因为 feat 把规则放进了 `tool.promptGuidelines`（渲染于 `<rules>`），而 Pi `buildSystemPromptSections`（`system-prompt.js:83-97`）在 `customPrompt` 下把 `preamble` 设为自定义文本并跳过 `tools`/`rules`/`docs`，不执行 `buildRules`。本方案 `instructions` 是自包含全文，自定义 sections 在 `customPrompt` 下仍拼在 `cwd` 后渲染。7.5 真实 runner 在 `customPrompt: 'CUSTOM PREAMBLE'` 下实测：输出以该 preamble 开头、含 `<penro-loop>`、无 `forceSystemPrompt`。 | 通过（计划解释已修正） |

### 2. `src/tool.ts` 文案影响

| 检查点 | 证据与核查结果 | 结论 |
| --- | --- | --- |
| 是否有测试对 `properties.action` 或整个 `tool.schema` 做 `deepEqual` | 全仓 grep `deepEqual`、`properties.action`、`tool.schema`：唯一相关 `deepEqual` 在 `tests/pi.test.ts:193`，断言对象是 `tool.parameters.properties.changes.items.properties.text`（计划未改 `text`）。**不存在**对 `action` 或整个 `properties`/`schema` 的 `deepEqual`。`tests/pi.test.ts:255` 断言 `tool.parameters === registered` 为引用相等，`tool.schema` 在模块加载时创建一次，原地改字面量后引用不变。 | 不破坏 |
| `tool.description` 断言 | 全仓对 `tool.description` 的断言仅 `tests/scenarios.test.ts:40-42` 三条正则：`/Call alone/i`、`/omit queries/i`、`/omit changes/i`。3.1 新文案完整保留这三个短语。`tests/dsh.test.ts` 只调用 `penroTool.execute` 与 `isConcurrencySafe()`，不断言 description/schema。 | 不破坏 |
| 脚本与 examples | `scripts/verify_paper_v1_invariants.ts` 只 import `src/engine.ts`、`src/policy-estimators.ts`、`src/context-policy.ts`、`src/messages.ts`（不含 `tool.ts`/`pi.ts`）；`scripts/verify_latest_vs_paper.ts` import `src/spi.ts`、`src/policy.ts` 与 `verify_paper_v1_invariants.ts`（`spi.ts` 不 import `tool.ts`），同样不加载 `tool.ts`/`pi.ts`。`examples/custom-agent-loop.ts` 只 import `penro-loop/spi` 测运行时 `view`/`replace`/`renderMessages`（`finally` 内自行 `rmSync` 清理 `.penro-demo-*`）。 | 不破坏 |
| `src/` 内代码依赖 `tool.schema` 精确结构 | grep `src/`：`tool-ingress.ts`、`runtime.ts`、`spi.ts` 完全不引用 `tool.ts`；`src/index.ts` 仅 `export { tool as penroContextTool }`；`integrations/dsh.ts:1147-1148` 与 `integrations/pi.ts` 只是把 `tool.description` 和 `tool.schema` 透传给宿主 API，标准 JSON Schema `description` 字段合法。`validatePenroContextArgs` 不读 `schema`/`description`，报错文案不变。 | 不破坏 |
| 新文案与 schema 的精确 token 值 | 用 `src/measure.ts` 的 `estimateTextTokens` 内存实测：原 `toolTokens = 341`；替换为 3.1 的 `action` 与 `description` 后 `toolTokens` **精确等于 380**（增量 +39：description 39→65t，`action` JSON 增量 +13t），上限 450 余量 70t。Scenario 1 路径形态下 `estimateTextTokens(sections['penro-loop'])` 在 200 组随机 6 位后缀上实测范围 **73–77t**（包 `<penro-loop>` 标签后约 83–87t），远低于 150t 上限。 | 通过（计划已给出精确值 380） |

### 3. 测试计划完备性

| 检查点 | 证据与核查结果 | 结论 |
| --- | --- | --- |
| `tests/pi.test.ts:188` 追加处变量冲突与 `tool` 形态 | 所在测试 `test('Pi lifecycle with ...')` 在 `:157-277`，局部变量有 `o, hooks, messages, core, tool, command, sessionManager, ctx, fire`，无 `promptSections` 或 `sections`。`tool` 是 `registerTool` 回调捕获的宿主注册工具对象（`:178` `registerTool: (value: unknown) => (tool = value)`，`:189` 有 `const registered = tool.parameters`），存在 `.parameters`；`action.description` 非空断言正确。注意 `registered` 在第 **189** 行才声明（在 `:188` 插入点之后），若用 `registered` 会触发 TDZ `ReferenceError`，计划使用 `tool.parameters` 是**必须且正确**的。`promptSections` 被立即断言读取，无 `noUnusedLocals` 问题。 | 通过（计划补充原因说明） |
| `tests/pi.test.ts:544` 追加处 `newTurn` 副作用与变量冲突 | 所在测试内后续变量为 `project, summary, prefix, args, statuses, ui, response, next`，与 `fcSections`、`fcText` 无重名，且均立即读取。第二次调 `hooks.before_agent_start` 时，`newTurn` 在 `:544` 第一次调用后已经是 `true`；`coreFor(ctx)`（会话未变）只调 `active.updateModel(settings)`，不改 `newTurn`；随后再次赋值 `newTurn = true`，闭包状态与未追加第二次调用完全一致。后续第一次 `project()` → `hooks.context` → `buildTransientNotice(true)` 才消费一次 `newTurn` 并置回 `false`。真实打补丁跑 `tests/pi.test.ts` **15 pass / 0 fail**（含该测试后续的 `compaction_count === 1`、`prefix` 不变等断言）。 | 通过 |
| `tests/scenarios.test.ts` Scenario 1 `sections` 重名 | Scenario 1 函数实际位于第 **17–43** 行（原稿写 15–44/行号偏移已修正），局部变量为 `o, hooks, ctx` 加 27–30 行四个常量，无 `sections`；其它测试文件/函数里的 `sections` 不在同一作用域。原文件 40–42 行（非原稿写的 41–43 行）是三条 `assert.match`，已明确保留不动、整段替换第 27–39 行。 | 通过（行号已修正） |
| 全量测试计数 | 新断言全部追加在既有 `test()` 块内、不新增测试块，打补丁实测全量为 `tests 80 / pass 80 / fail 0`，与账本 A4 写的 `pass 80`、`fail 0` 一致。 | 通过 |

### 4. 验证方法可行性与账本覆盖度

- `security_audit.py` 全文已读：扫描 `ROOT.rglob("*")` 的整个工作区（**包括未跟踪的 `.docs/*.md`**，仅跳过 `.git`、`node_modules`、`dist` 目录）以及 `git log --all -p` 全历史；`bad_path` 还会对路径中的 `.penro`、`__pycache__`、`coverage` 等目录名或 `.log`/`.tmp` 等扩展名判 `artifact`。
- 原稿计划实测运行 `python3 scripts/security_audit.py` 输出 `.docs/plan/20261226/penro-pi-native-section-plan.md:5 [identity]`、`Working tree and git log --all -p: 1 hits`、exit 1。此外审查过程中实测验证：即使把触发字面量写在反引号或「禁止事项」说明里，正则同样命中（曾一次报出多条 `identity` 和 `network`）。
- 原稿顺序问题：A5 先跑 `npm run verify:all`（内含 `security_audit.py`），A7 才写 `.docs/archive/...` 并勾选账本，导致后写入的归档内容不再被 `security_audit.py` 检查。已调整为 A5 前先单独跑审计做快速预检，A7 在写归档、勾选完账本后**再次**运行 `python3 scripts/security_audit.py` 要求 `0 hits`。
- 原稿 A1 写「`node -e` 实测 `toolTokens`」未指定 ESM/TS 加载方式，直接 `node -e` 带 `import` 不可靠，现已替换为可原样复制执行的 `node --input-type=module -e` 完整命令（7.4），精确断言 `toolTokens === 380` 并实测通过。
- 原稿 A6 写「模拟 `emitBeforeAgentStart` 语义」，不够具体且易被实现者写成手写 mock，也没规定临时目录位置。现已替换为直接调用 Pi v1.12.0 真实 `ExtensionRunner` 与 `buildSystemPrompt` 的完整脚本（7.5），用系统临时目录并在 `finally` 清理，且脚本不含用户主目录字面路径（避免触发审计），已原样实跑通过。
- 账本 A1–A7 覆盖用户方案 1 全部共识（不 merge、吸收原生 section 注入、消除自身触发 `forceSystemPrompt`、保留精简文案与低 token、补 `action.description` 与 `penro_notice` 触发说明、测试与全量离线门禁、归档）。无多余复杂化设计（没有引入 `promptGuidelines`、没有改 `src/prompts.ts`、没有改 `dsh.ts`、没有拆分 `contextEvidence`）。

## 三、发现与处置

按严重程度排列（所有「已改计划」均已完成写入并复核）：

1. **[高] 原稿计划自身触发 `security_audit.py` 失败，导致 A5 / `npm run verify:all` 必挂；A7 归档在审计之后写入，漏审新增文本**
   - 位置：原计划第 5 行（含用户主目录绝对路径前缀字面量，触发 `identity` 正则 `/(?:Users|home)/`）、A5、A7、第 7 节。
   - 影响：`verify:all` 末步 `security_audit.py` exit 1；未跟踪的 `.docs/*.md` 一样被扫描；归档写入后未重跑审计。
   - 处置（已改计划）：
     - 删除计划内所有审计触发字面量（主目录绝对路径前缀、回环主机名等；连「禁止事项」反引号内也不写触发字面量，只写规则名和正则 `/(?:Users|home)/` 这类非字面形式）；40 位完整 commit 哈希改为短哈希 `cb1174a`（消除 40 位 hex 熵值误伤风险）。
     - Pi 路径统一在脚本中用 `join(homedir(), '.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist')` 拼接。
     - 在计划头部、7 通用纪律、第 8 节风险 1 写明规则：只以 `python3 scripts/security_audit.py` 脚本方式运行，禁止 Python `import`/`importlib`（避免生成 `scripts/__pycache__/` 触发 `artifact` 并污染仓库）。
     - A5 先单独跑 `python3 scripts/security_audit.py` 预检（无需 build）再跑 `npm run verify:all`；A7 先写归档并按 AGENTS.md 规定格式写入、再勾选 A1–A7，最后再次运行 `python3 scripts/security_audit.py` 要求 `0 hits`。
   - 验证：修正后计划文件运行 `python3 scripts/security_audit.py` 实测 `Working tree and git log --all -p: 0 hits`、exit 0。

2. **[中] 3.3 测试片段未覆盖 A3 账本声明的「`fidelityContract` 只出现一次」**
   - 位置：原 3.3 `fcSections` 片段（只断言返回值 `undefined` 和 `fcSections['penro-loop'].endsWith(...)`，未断言出现次数）与 A3。
   - 处置（已改计划）：3.3 片段改为显式 `const fcText = fcSections['penro-loop'];`、保留 `.endsWith(core.fidelityContract!)`，并新增 `assert.equal(fcText.split(core.fidelityContract!).length - 1, 1);`，同时补充说明主路径与兜底路径共用同一个局部 `instructions` 常量，故主路径断言同时证明共用字符串满足条件。
   - 验证：从计划文件原样提取该片段内存替换后跑 `tsc` 诊断 0、`tests/pi.test.ts` 15/15 通过。

3. **[中] 版本号事实错误与 `customPrompt` 机制解释不完整**
   - 位置：原 2.2「（Pi ≥0.86.1）」「（兼容 Pi ≤0.85.1 ...）」及 `customPrompt` 论证。
   - 依据：本机 Pi `CHANGELOG.md:3238, 3256` 表明 `before_agent_start` 的 `systemPromptOptions` 在 **0.68.0** 引入，原稿写的 `0.86.1` / `0.85.1` 无出处且与 CHANGELOG 矛盾；`sections` 字段具体引入版本未在 CHANGELOG 单列。另本地只有远端跟踪分支 `origin/feat/penro-context-prompt-redesign`、无本地同名分支。
   - 处置（已改计划）：删除错误的 `0.86.1`/`0.85.1` 分界，改为按 `systemPromptOptions.sections` 运行时对象能力判断（保留代码原条件不变），补充 `CHANGELOG.md` 0.68.0 出处、feat `promptGuidelines` 与 Pi `customPrompt` 跳过 `<rules>` 的真实因果说明，并把分支名精确标注为 `origin/feat/penro-context-prompt-redesign`。

4. **[中] A1 / 7.4 验证命令不可直接执行且 `toolTokens` 只写模糊区间**
   - 位置：原 A1「`node -e` 实测 `toolTokens`」与第 7 节「约 375–395t」。
   - 处置（已改计划）：在 7.4 提供完整的 `node --input-type=module -e "..."` 原样可执行命令（含 `assert.equal(toolTokens, 380)`、上限 450 断言、三条正则与 `action.description` 断言），A1 与 1 节背景统一写精确值 `toolTokens = 380`（旧值 341）。
   - 验证：7.4 代码块从计划原样提取执行：打补丁（内存 hook 注入）exit 0 输出 `toolTokens = 380`；不打补丁负向对照 exit 1 报 `341 !== 380`（证明断言确实检验了补丁）。

5. **[中] A6 / 7.5 真实行为验证无现成脚本、无负向边界说明、存在仓库内生成 `.penro/` 风险**
   - 位置：原 7.4 第 3 项「模拟 Pi `emitBeforeAgentStart` 语义」与 A6。
   - 处置（已改计划）：7.5 给出完整 `node --input-type=module <<'EOF' ... EOF` 脚本（围栏顶格、`EOF` 顶格，原样 `bash -c` 可跑），直接 `await import` 本机 Pi v1.12.0 的 `ExtensionRunner` 与 `buildSystemPrompt` / `buildSystemPromptSections` / `diffSystemPromptSections` / `normalizeBuildSystemPromptOptions`；与只写 `sections['other-ext']` 的另一扩展并行执行。脚本内断言：`forceSystemPrompt === undefined`、含 `<penro-loop>`（含 `history.txt`）和 `<other-ext>`、`<penro-loop>` 位于 `<cwd>` 之后、两轮 `buildSystemPrompt` 全等且 `diffSystemPromptSections(prev, next) === undefined`、`customPrompt` 模式下以自定义 preamble 开头且含 `<penro-loop>`。临时目录建在 `os.tmpdir()` 并在 `finally` 删除；7 通用纪律另提醒不要拿仓库路径当 `agentDir` 跑 `session_start`/`before_agent_start`。
   - 边界补充：在第 6 节和 7.5 注明本插件不主动改写/清除 `forceSystemPrompt`，若其它扩展返回 `{ systemPrompt }`，Pi 仍会按其原生规则设置 `forceSystemPrompt`（A6 的 `forceSystemPrompt === undefined` 以并行的另一扩展不写 `systemPrompt` 为前提，7.5 脚本正好用只写 `sections` 的 `other-ext` 满足该前提）。

6. **[低] 3.4 漏改失败提示里的旧基线数字且行号引用偏移**
   - 位置：原 3.4（只提改注释，未同步改 `assert.ok` 模板字符串里的 `baseline ~364t` / `baseline ~85t`）及行号描述。
   - 处置（已改计划）：3.4 给出替换原文件第 **27–39** 行的完整代码块，注释改为 `tool ~380t, system instructions ~75t`，两处失败提示同步改为 `baseline ~380t` 与 `baseline ~75t`，明确保留第 40–42 行三条 `assert.match` 不动，函数范围修正为 17–43 行；并注明 `sysTokens` 现在直接测 `sections['penro-loop']` 字符串（实测约 73–77t，预算 150t 充足）。

7. **[低] 计划内嵌代码块缩进与格式问题导致「原样提取/复制」不可直接执行**
   - 位置：原 3.1 `action` 片段缩进（只有 2 空格，原文第 22 行是 6 空格）、`tool.description` 行号（实为 41–42 行）、3.3 列表内嵌套缩进（渲染后代码只剩 2 空格，与要求 4 空格矛盾）、7 节 bash 块整段带 3 空格前导导致 heredoc 结束符 `EOF` 也带空格（原样 `bash -c` 会报 heredoc 未闭合或吞入 `EOF` 后文本）、第 1 节「工作区干净」表述（未提及未跟踪 `.docs/`）。
   - 处置（已改计划）：3 节与 7 节所有代码块围栏一律顶格，代码行保留写入目标文件的真实前导空格（`action` 6 空格、`description` 2/4 空格、hook 4 空格、`promptSections` 4 空格、`fcSections` 2 空格、Scenario 1 2 空格），7.4/7.5 的 bash 命令和 `EOF` 全部顶格；行号引用按真实文件核对修正（含 `system-prompt.js:19`、`src/tool.ts` 41–42、`scenarios.test.ts` 17–43 等）；第 1 节改为「无已跟踪文件未提交改动（仅未跟踪的 `.docs/` 过程文档）」。
   - 验证：用 Node 脚本按计划标题切分、正则提取所有 ```` ```ts ```` / ```` ```bash ```` 块，应用 3.1/3.2/3.3/3.4 到原文件内存副本后直接 `bash -c` 执行 7.4 和 7.5 原块，全部 exit 0。

8. **[澄清] 用户特别点名的担心项核查结论（均非计划缺陷，计划中已写明准确依据）**
   - `deepEqual` 风险：仓库没有任何对 `action` 或整个 schema 的 `deepEqual`（193 行是 `text`），故给 `action` 加 `description` 安全。
   - `tool` 变量：`tests/pi.test.ts` 188 行附近的 `tool` 是 `registerTool` 捕获的注册对象（带 `.parameters`），不能用尚未声明的 `registered`，计划用 `tool.parameters` 正确。
   - `newTurn` 副作用：`:544` 第二次调 `before_agent_start` 无副作用，后续断言全部实测通过。
   - 方案本身无需改代码架构：不需要引入 `promptGuidelines`，不需要动 `src/prompts.ts` 或 `integrations/dsh.ts`，不需要给 `before_agent_start` 加 `customPrompt` 分支。

## 四、验证命令与真实结果汇总

本次审查实际运行的验证（全部只读或内存执行，`dist/` 未重建）：

1. `python3 scripts/security_audit.py`（脚本入口，直接以 `__main__` 运行）
   - 审查原稿时：输出 `.docs/plan/.../penro-pi-native-section-plan.md:5 [identity]`、`Working tree and git log --all -p: 1 hits`，exit 1。
   - 修正计划后：输出 `Working tree and git log --all -p: 0 hits`，exit 0。
   - 写入本审查报告后：再次运行实测 `0 hits`，exit 0（最终结果见文末复核记录）。
2. `npm run typecheck`（`tsc --noEmit`，未改代码基线）：exit 0，0 错误，不刷新 `dist/`。
3. 从计划 markdown 原样提取 3.1/3.2/3.3/3.4 代码块，替换到 4 个原文件字符串的内存副本，用 TypeScript CompilerHost（读取本仓库 `tsconfig.json` 的 `compilerOptions`）跑 `ts.getPreEmitDiagnostics`：**diagnostics = 0**。
4. 子进程内存打补丁测试（通过 `data:` URL bootstrap 调用 `node:module` 的同步 `registerHooks` 注入 `load` hook，经 `NODE_OPTIONS` 传给子进程；用 7.4 未打补丁负向对照报 `341 !== 380`、打补丁后输出 `toolTokens = 380` 双重确认子进程确实加载了内存补丁而非磁盘旧文件）：
   - 全量 `node --test`（全部 `tests/*.test.ts`）：`tests 80`、`pass 80`、`fail 0`，exit 0。
   - `node --test tests/pi.test.ts`：`tests 15`、`pass 15`、`fail 0`，exit 0。
   - `node --test tests/scenarios.test.ts`：`tests 6`、`pass 6`、`fail 0`，exit 0。
   - 计划 7.4 原样 bash 块 `bash -c`：`toolTokens = 380`，exit 0（未打补丁负向对照 exit 1）。
   - 计划 7.5 原样 bash 块 `bash -c`（真实 Pi v1.12.0 `ExtensionRunner` + `buildSystemPrompt`）：`Pi native section verification passed`，exit 0。
   - Pi 基线 bug 负向对照（同一真实 `ExtensionRunner` 跑未改 `integrations/pi.ts`）：`forceSystemPrompt` 被设为字符串（长度 2038 字符），证明测试能捕获原始问题。
   - 审查方法学说明：过程中曾尝试 `register(loaderUrl)` + 子进程 `--import <loaderUrl>` 跑测试，7.4 打印出旧值 `toolTokens = 341` 才发现 `--import` 只是普通 import 模块、不会注册其 `load` 导出，子进程实际跑的是磁盘未改代码。发现后立即纠正为 `registerHooks` 同步 hook 并补齐上述正负双向对照，以上「验证命令与真实结果汇总」第 3–4 条均为纠正后**确认加载了补丁代码**的结果。
5. 收尾状态：`git diff --stat` 为空（无任何已跟踪文件改动），`git status --porcelain` 仅有 `?? .docs/`，仓库内无 `.test-*`、`.penro-demo-*`、`scripts/__pycache__` 残留。

## 五、审查后结论

- **结论：修正后的计划可以进入实施阶段。**
- 用户方案 1 的核心共识均被准确覆盖且经真实源码与 Pi v1.12.0 运行时验证：不 merge 分支；在主路径用 `systemPromptOptions.sections['penro-loop']` 消除本插件对 `forceSystemPrompt` 的触发；保留当前分支精简文案与 `promptSnippet`；保留 `fidelityContract` 末尾恰好一次与无 `sections` 时的兼容回退；`action.description` 与 `penro_notice` 文案不破坏现有断言、token 从 341 升到精确 380（预算 450）。
- 实施时只需严格按修正后计划 3.1–3.4 改 4 个已跟踪文件，按 A1–A7 顺序执行验证即可；特别注意：
  1. 每次写入或修改 `.docs/` 下文件（包括 A7 的归档和勾选）后都要重跑 `python3 scripts/security_audit.py`，不要复述触发审计的字面量（即便写在反引号示例中也会命中），也不要用 Python import 方式调用审计脚本。
  2. 跑 `npm run verify:all` 时会执行 `npm run build` 刷新 gitignored 的 `dist/`（这是实施阶段计划内允许的行为）；不要在 `npm test` 或示例脚本运行中途强杀进程，以免留下 `.test-*` 或 `.penro-demo-*` 临时目录。
  3. 验证「其他扩展不设置 `forceSystemPrompt`」这一组合时对应 A6/7.5 脚本；若未来线上与其他会返回 `{ systemPrompt }` 的扩展共存，仍需注意 Pi 原生 `forceSystemPrompt` 规则，但这不属于本插件方案的缺陷，且计划 6 节与第 8 节已如实记录该边界。
