# 方案 1 实施计划：吸收 feat 的 Pi 原生 section 注入，保留当前分支精炼 prompt

> 本文及 `.docs/` 下所有 markdown 都会进入 `scripts/security_audit.py` 的工作区扫描（**包括未跟踪文件**）。因此文内一律使用仓库相对路径或 `<repo>` 指代仓库根目录、使用短 commit 哈希 `cb1174a`。即使写在反引号或「禁止事项」说明里，只要出现审计正则命中的字面量（如用户主目录绝对路径前缀正则 `/(?:Users|home)/`、回环主机名、特定端口写法）也同样判为命中，故本文一律只引用 `scripts/security_audit.py` 的规则名而不复述触发字面量。本机 Pi 安装位置统一用 `node:os` 的 `homedir()` 在脚本内拼接。

## 1. 问题与共识

- 仓库：`<repo>`（即当前仓库根目录，下文文件位置一律写仓库相对路径），分支 `fix/core-reliability`（HEAD `cb1174a`），无已跟踪文件未提交改动（仅未跟踪的 `.docs/` 过程文档）。
- 用户已明确选择「方案 1」：不走 `git merge`，不并入 `feat/penro-context-prompt-redesign`（本地无该本地分支，对应远端跟踪分支为 `origin/feat/penro-context-prompt-redesign`）的分支历史；在当前分支上小改吸收其注入机制与关键描述，保留当前分支精简文案。
- 已核实的背景事实（审查阶段已逐条复核源码）：
  - 当前 `integrations/pi.ts:912-921` 的 `before_agent_start` 返回 `{ systemPrompt: withContextInstructions(...) }`。在本机 Pi v1.12.0 下，只要任一 handler 返回的对象含 `systemPrompt !== undefined`，`dist/core/extensions/runner.js:1161-1163` 就会设置 `currentOptions.forceSystemPrompt`；随后 `agent-session.js:1505-1524` 的强制投影会把所有 system 消息折叠成单个头部强制文本并丢弃后续 system 消息（含增量 section patch），与 Pi 官方文档建议（`docs/extensions.md:657` 优先改 `sections`）相悖。
  - 当前 `src/tool.ts` 的 `toolTokens`（定义为 `estimateTextTokens(tool.description + '\n' + JSON.stringify(tool.schema))`）实测精确值为 **341**（上限 450）。按计划 3.1 改后为 **380**（确定性精确值，增量 +39）。Scenario 1 路径形态下 `sections['penro-loop']` 内部文本 `sysTokens` 实测约 **73–77t**（外层包 `<penro-loop>` 标签后约 83–87t，上限 150）。
  - `src/context-map.ts:271` 的 `renderContextNotice` 产生 `<penro_notice>`，非 urgent 文案含 `Context cleanup is worthwhile now` 与 `skip if finishing soon or too little is obsolete`、折叠提示含 `folding`；当前 `tool.description` 未提及 `<penro_notice>` 触发信号，`action` 字段缺 `description`。
  - `package.json` 的 `pi.extensions` 指向 `./integrations/pi.ts`（源码加载）；`dist/` 已被 `.gitignore` 忽略且未被 git 跟踪（`git check-ignore` 已确认）。
  - `package.json` 的 `verify:all` = `npm run build && npm run typecheck && npm test && npm run verify:paper && npm run verify:latest && node examples/custom-agent-loop.ts && python3 scripts/security_audit.py`。
  - `scripts/security_audit.py` 扫描整个工作目录 `ROOT.rglob("*")`（**未跟踪的 `.docs/*.md` 也会被逐行扫描**，只跳过 `.git`、`node_modules`、`dist` 目录）以及 `git log --all -p` 全历史，检查 `credential` / `network` / `identity` / 非白名单邮箱 / `artifact` 路径 / 高熵长字符串。审查时实测原稿计划因含 macOS 用户目录绝对路径字面量触发 `identity` 规则（正则 `/(?:Users|home)/`）而 exit 1；本版已清除该类字面量。

## 2. 方案思路（关键决策）

1. **机制取 feat，文案保留当前分支**：
   - 主路径写 `event.systemPromptOptions.sections['penro-loop']` 并返回 `undefined`（handler 返回 `undefined` 属 falsy，`emitBeforeAgentStart` 直接跳过，不设置 `forceSystemPrompt`），消除本插件对 `forceSystemPrompt` 的触发。
   - 不使用 `promptGuidelines`、不挂原生 `promptGuidelines` 字段，`registerTool` 的 `promptSnippet` 保持现有硬编码 `'Find or condense complete context groups'` 不变。理由：当前分支的 `contextInstructions` 已自包含全部规则，若再挂 `promptGuidelines` 会造成 `<rules>` 与 `<penro-loop>` 规则重复。
   - `customPrompt` 模式无需分支判断（已核实 feat 代码与本机 Pi 源码）：feat 在 `origin/feat/penro-context-prompt-redesign` 的 `integrations/pi.ts:437` 对 `customPrompt` 特判拼接 `promptGuidelines`，是因为 feat 把规则搬进了 `tool.promptGuidelines`，而 Pi `buildSystemPromptSections`（`dist/core/system-prompt.js:83-97`）在 `customPrompt` 下只设 `promptSections.preamble = customPrompt` 并跳过 `tools`/`rules`/`docs`（`buildRules` 根本不执行），导致 `<rules>` 里的规则在 `customPrompt` 下丢失。方案 1 的 `instructions` 是自包含的 `contextInstructions` 全文，不依赖 `<rules>`；而自定义 `sections` 在 `customPrompt` 下仍会照常拼在 `cwd` 之后渲染（`system-prompt.js:117-125`），因此无条件写 `sections['penro-loop']` 即可在默认与 `customPrompt` 两种模式下完整注入。
2. **双路径兼容（按运行时能力判断，不按版本号硬编码）**：
   - `event.systemPromptOptions` 为对象且其 `sections` 为真值对象时，原地写 `sections['penro-loop'] = instructions` 并 `return`（返回 `undefined`）。`systemPromptOptions` 自 Pi 0.68.0 起提供（Pi `CHANGELOG.md:3256`），`sections` 字段以运行时形态检查为准（含本机 v1.12.0）。
   - 否则回退为原有 `return { systemPrompt: withContextInstructions(event.systemPrompt, instructions) }`，兼容未提供 `systemPromptOptions.sections` 的旧宿主与测试中的裸 mock。
   - 保留 `src/prompts.ts` 原样不动（`contextInstructions` 与 `withContextInstructions` 都继续使用，不新增 `contextEvidence`，无死代码，也不破坏 dsh 对 `contextInstructions` 的复用）。
   - 类型安全性（已用本仓库 tsconfig 内存跑 TS CompilerHost 验证 0 诊断）：`integrations/pi.ts` 内 `type Host = Record<string, any>`，`on(name, fn: (e: Host, ctx: Host) => unknown)` 的 `event` 类型为 `Host`，故 `event.systemPromptOptions`、`options.sections` 访问类型为 `any`，在 `strict` / `noUnusedLocals` / `noUnusedParameters` 下合法；`ctx` 在 `coreFor(ctx)` 中使用，回调返回 `undefined` 符合 `unknown` 返回类型。主路径提前 `return` 还不会求值 `event.systemPrompt` getter，省去一次全量 prompt 渲染。
3. **`src/tool.ts` 最小增强**：
   - 只给 `action` 加 `description`，在 `tool.description` 中加入 `penro_notice` 触发条件（与 `<penro_notice>` 的 cleanup / folding / skip 措辞对齐）。
   - 不改 `text` / `queries` / `changes` 的 `description`：`tests/pi.test.ts:193` 的 `deepEqual` 针对的是 `tool.parameters.properties.changes.items.properties.text`；全仓核查（含 `tests/`、`scripts/`、`examples/`、`src/`）**不存在**对 `properties.action` 或整个 `tool.schema` 的 `deepEqual`，`tool.description` 仅有 `tests/scenarios.test.ts:40-42` 的 `/Call alone/i`、`/omit queries/i`、`/omit changes/i` 三条正则断言，新文案全部保留。`tool.parameters` 对象引用不变（模块加载时一次创建），`tests/pi.test.ts:255` 的引用相等断言不受影响。
   - `src/tool-ingress.ts`、`src/runtime.ts`、`src/spi.ts` 均不 import 也不依赖 `tool.ts` / `tool.schema`（`src/index.ts` 仅 re-export 为 `penroContextTool`）；`validatePenroContextArgs` 逻辑与报错文案完全不变；dsh 侧 `integrations/dsh.ts:1147-1148` 同样只是透传 `tool.description` 与 `tool.schema`，标准 JSON Schema `description` 字段兼容。
4. **测试策略**：
   - 保留原有「无 `sections` 时返回 `{ systemPrompt }`」断言以覆盖兜底路径（`tests/pi.test.ts:188`、`:544`），同时新增「有 `sections` 时返回 `undefined` 且写入 `sections['penro-loop']`、保留既有自定义 key」断言覆盖主路径。
   - 断言追加在既有 `test()` 块内，不新增测试块，因此全量测试数保持 **80 pass / 0 fail**。
   - `tests/scenarios.test.ts` 的 Scenario 1 预算守卫改测主路径的 `sections['penro-loop']`（仅本插件注入文本），预算余量充足。

## 3. 如何改（逐项）

### 3.1 `src/tool.ts`
- `schema()` 中 `action`（第 22 行）改为（前导 6 空格与原行一致）：
```ts
      action: { type: 'string', enum: ['find', 'replace'], description: 'find to search; replace to compact or delete.' },
```
- `tool.description`（第 41–42 行）改为（保留 `/Call alone/i`、`/omit queries/i`、`/omit changes/i` 三个既有正则断言词）：
```ts
  description:
    'Find complete groups in the current context or condense disjoint ranges of obsolete work. Use for a penro_notice cleanup or folding call, or clearly obsolete work; skip if finishing soon or too little is obsolete. Call alone. For find, omit changes. For replace, omit queries. A successful replace leaves a receipt.',
```
- 本节所有代码块的代码行缩进即为写入目标文件时的实际缩进（代码块围栏顶格，不做列表缩进）。

### 3.2 `integrations/pi.ts`（`on('before_agent_start', ...)`，912–921 行）
替换为：
```ts
    on('before_agent_start', (event, ctx) => {
      const core = coreFor(ctx);
      newTurn = true;
      const instructions =
        contextInstructions(core.archive) + (core.fidelityContract ? '\n' + core.fidelityContract : '');
      const options = event.systemPromptOptions;
      if (options && typeof options === 'object' && options.sections && typeof options.sections === 'object') {
        options.sections['penro-loop'] = instructions;
        return;
      }
      return {
        systemPrompt: withContextInstructions(event.systemPrompt, instructions),
      };
    });
```
- 其余代码（含 `import` 与 `registerTool`）一律不动。

### 3.3 `tests/pi.test.ts`
- 在第 188 行原有断言 `assert.match(fire('before_agent_start', { systemPrompt: 'base' }).systemPrompt, /base[\s\S]*Penro Loop/);` 之后追加以下代码（每行前导 4 空格，与第 188 行对齐）：
```ts
    const promptSections: Record<string, string> = { custom: 'keep' };
    assert.equal(fire('before_agent_start', { systemPrompt: 'base', systemPromptOptions: { sections: promptSections } }), undefined);
    assert.equal(promptSections.custom, 'keep');
    assert.match(promptSections['penro-loop'], /history\.txt/);
    assert.ok(tool.parameters.properties.action.description);
```
  - 变量与作用域已核实无冲突：该测试（157–277 行）内已有局部变量为 `o, hooks, messages, core, tool, command, sessionManager, ctx, fire`，无 `promptSections` 或 `sections`。这里的 `tool` 是 `registerTool` 回调捕获的注册工具对象（`:178` 赋值，`:189` 行才声明 `const registered = tool.parameters`），因此此处必须用 `tool.parameters`（若在 `registered` 声明前用 `registered` 会触发 TDZ ReferenceError），`tool.parameters.properties.action` 存在且类型为 `any`。
- 在第 544–545 行原有断言（`const prompt = hooks.before_agent_start({}, ctx).systemPrompt; assert.ok(prompt.endsWith(core.fidelityContract!));`）之后追加以下代码（每行前导 2 空格，含末尾与恰好一次计数断言）：
```ts
  const fcSections: Record<string, string> = {};
  assert.equal(hooks.before_agent_start({ systemPromptOptions: { sections: fcSections } }, ctx), undefined);
  const fcText = fcSections['penro-loop'];
  assert.ok(fcText.endsWith(core.fidelityContract!));
  assert.equal(fcText.split(core.fidelityContract!).length - 1, 1);
```
  - 无副作用说明：该测试 `:544` 第一次调用已把闭包变量 `newTurn` 置为 `true`；第二次调用前 `coreFor(ctx)` 因 session 未变而复用 `active`（只调 `updateModel`，不重置 `newTurn`），随后再次令 `newTurn = true`，状态与未追加第二次调用完全一致。紧接着的第一次 `project()` 内部 `hooks.context` 才消费一次 `newTurn`（`buildTransientNotice(newTurn)` 并置回 `false`），后续 `core.replace` 与 `compaction_count` 断言不受影响（已在内存全量测试中实证通过）。
  - 同时，主路径与兜底路径共用同一个局部常量 `instructions`，且 `contextInstructions` 文案不含 `core.fidelityContract` 的任何完整句子，故主路径验证的「恰好一次且在末尾」与兜底路径的 `instructions` 内容完全一致。
- 其余断言（含 193–196 行 `text` schema `deepEqual`）不动。

### 3.4 `tests/scenarios.test.ts`（Scenario 1，函数在第 17–43 行）
将原文件第 **27–39** 行（从 `  const sysResult = hooks.before_agent_start({ systemPrompt: '' }, ctx);` 到第二个 `assert.ok` 结束的 `  );`）完整替换为以下代码块；第 40–42 行的三条 `assert.match` 保持不动：
```ts
  const sections: Record<string, string> = { custom: 'keep' };
  const sysResult = hooks.before_agent_start({ systemPrompt: '', systemPromptOptions: { sections } }, ctx);
  assert.equal(sysResult, undefined);
  assert.equal(sections.custom, 'keep');
  const combinedToolText = tool.description + '\n' + JSON.stringify(tool.schema);
  const toolTokens = estimateTextTokens(combinedToolText);
  const sysTokens = estimateTextTokens(sections['penro-loop']);
  // Measured baseline: tool ~380t, system instructions ~75t; guard against silent bloat (> ~1.3x baseline)
  assert.ok(
    toolTokens <= 450,
    `penro_context always-on definition grew too large (~${toolTokens} tokens; baseline ~380t, ceiling 450t)`,
  );
  assert.ok(
    sysTokens <= 150,
    `always-on system instructions grew too large (~${sysTokens} tokens; baseline ~75t, ceiling 150t)`,
  );
```
- `sections` 在 Scenario 1 函数（17–43 行）内无同名局部变量（其它 `sections` 均在其它测试文件或其它测试函数作用域），不与后续行冲突。

## 4. 涉及文件

- 修改（实施阶段，共 4 个已跟踪文件）：`src/tool.ts`、`integrations/pi.ts`、`tests/pi.test.ts`、`tests/scenarios.test.ts`
- 不修改：`src/prompts.ts`、`integrations/dsh.ts`、`tests/dsh.test.ts`、任何配置与依赖文件
- 过程文档（按 AGENTS.md 要求新建，保留供审查追溯，是否提交由用户决定）：`.docs/plan/20261226/penro-pi-native-section-plan.md`（本文件）、`.docs/review/20261226/penro-pi-native-section-review.md`（审查报告，由审查阶段写入）、`.docs/archive/20261226/记录.md`（由实施阶段 A7 写入）。这些 `.docs` 文件写入或修改后都必须遵守第 7 节的 audit 兼容约束。
- 构建产物：`npm run verify:all` 中的 `build`（`tsc`）会刷新本地 `dist/`（已被 `.gitignore` 忽略，不进入 git 变更）。

## 5. 依赖与调用链

- `integrations/pi.ts` `before_agent_start` → `coreFor(ctx)`（返回含 `archive`、`fidelityContract` 的 `PiSession`；`archive` 为构造时确定的 `readonly` 路径，`fidelityContract` 仅在 `preset !== 'paper-v1' && options.fidelityContract` 时有值，见 `src/spi.ts:108-110`）→ `newTurn = true` → 计算一次 `instructions`（`contextInstructions(core.archive)` 加可选 `'\n' + core.fidelityContract`）→ 写 `event.systemPromptOptions.sections['penro-loop']` 返回 `undefined`，或回退 `withContextInstructions(event.systemPrompt, instructions)`。
- `src/tool.ts` 的 `tool` 被 `integrations/pi.ts`、`integrations/dsh.ts`（`parameters: tool.schema` / `description: tool.description`）及 `tests/scenarios.test.ts` 引用；`src/index.ts` re-export `tool as penroContextTool`；`validatePenroContextArgs` 为纯参数校验函数，不读取 `schema` 或 `description`。
- Pi v1.12.0 宿主真实链路（源码已核实）：
  1. `AgentSession._prepareRun`（`dist/core/agent-session.js:1629`）调用 `ExtensionRunner.emitBeforeAgentStart(trigger, this._currentBaseSystemPromptOptions())`。
  2. `emitBeforeAgentStart`（`dist/core/extensions/runner.js:1136-1178`）先调 `normalizeBuildSystemPromptOptions`，其中 `sections: { ...(input.sections ?? {}) }`（`dist/core/system-prompt.js:19`）生成**本轮独立拷贝**的 `currentOptions.sections`。每次 run 内所有 handler 共享同一个 `currentOptions` 对象（前序 handler 写入的 key 对后续 handler 可见，但不会污染 `_baseSystemPromptOptions.sections`）。仅当 `handlerResult` 为真值且 `result.systemPrompt !== undefined` 时才设置 `currentOptions.forceSystemPrompt`。
  3. `AgentSession._prepareRun` 把返回的 `result.systemPromptOptions` 存为 `this._runSystemPromptOptions`（供本轮内 `prepareNextTurnWithContext` 在工具列表刷新时继续复用，`agent-session.js:646-652`），并调用 `_preparePromptAndToolLoadout(result.systemPromptOptions)`（`agent-session.js:1666-1667`）。内部执行 `diffSystemPromptSections(getCurrentSystemMessage(messages)?.sections ?? {}, buildSystemPromptSections(options))`（`agent-session.js:1460-1466`），若有差异则生成一条 `role: 'system'`、`sections` 为增量 patch 的消息 unshift 到本轮起始消息前（`agent-session.js:1668` 附近）。
  4. `buildSystemPromptSections`（`dist/core/system-prompt.js:73-126`）校验自定义 section 名必须匹配 `/^[a-z][a-z0-9_-]*$/` 且不等于 `'preamble'`（`'penro-loop'` 合法，且与 `integrations/dsh.ts:963` 的 dsh section 名一致）。`promptSections` 内置顺序为 `preamble` →（非 `customPrompt` 时 `tools, rules, docs`）→ `addendum?` → `project_context?` → `skills?` → `model?` → `cwd`，随后遍历 `customSections` 把新 key 按**首次写入顺序**追加在 `cwd` 之后（若覆盖已有内置 key 则保留原位置）。除 `preamble` 为裸文本外，其余非空 value 均包成 `<name>\n${content}\n</name>`，最后由 `pi-ai` 的 `getSystemMessageText` 按 `Object.values(sections)` 顺序以 `\n\n` 拼接。
  5. 位置与缓存结论：`<penro-loop>` 必然位于 `<cwd>` 之后（系统 prompt 尾部自定义区），与其它自定义 section 的相对顺序取决于 key 首次写入顺序（本插件先执行则 `<penro-loop>` 在 `<other-ext>` 前，反之则后，均在 `<cwd>` 后），位置合理且与旧实现把 instructions 附在 prompt 末尾的位置一致。正常多轮中 `instructions` 字符串恒定，首轮以 section patch 写入 `<penro-loop>` 后，后续轮 `diffSystemPromptSections` 对它不再产生 patch，`forceSystemPrompt` 未设置时 `_installAgentForcedPromptProjection`（`agent-session.js:1505-1524`）原样放行所有 system 消息，不折叠、不清空增量 patch，保留 provider 前缀缓存（Pi 官方 `docs/extensions.md:657` 亦推荐此方式）。

## 6. 要保留的现有行为

- `coreFor(ctx)` 与 `newTurn = true` 每次触发。
- `core.archive` 与 `core.fidelityContract` 内容不变；`instructions` 构造表达式不变，`fidelityContract` 存在时在其末尾恰好出现一次。
- 无 `systemPromptOptions` 或无 `sections` 时返回 `{ systemPrompt }` 且与 `event.systemPrompt` 以 `\n\n` 拼接（`withContextInstructions` 原语义）。
- 本插件不主动清除或改写 `forceSystemPrompt`：若**其它**扩展返回 `{ systemPrompt }` 设置了 `forceSystemPrompt`，仍按 Pi 原生规则生效（本插件只消除自身触发源，不越权覆盖其它扩展）。
- dsh 侧所有行为（含 `state.frozen`、section `order` 与 `text` 回调）完全不变。
- `validatePenroContextArgs` 行为与报错文案不变；`changes.items.text` 的 schema 与描述不变。
- 当前分支其余全部可靠性修复（`cb1174a`）不变；不执行 `git merge`、不提交 commit、不推送远端。

## 7. 验证方法与可观察的完成标准

通用纪律：
- 所有 `.docs/` 文件（计划、审查报告、归档）写入后，运行 `python3 scripts/security_audit.py` 必须输出 `Working tree and git log --all -p: 0 hits` 且退出码为 0。
- 只以 `python3 scripts/security_audit.py` 脚本入口运行该审计；**禁止**用 Python `import` / `importlib` 导入它（会生成 `scripts/__pycache__/`，既污染工作区又触发审计的 `artifact` 规则）。
- 需要 Pi 安装路径时在脚本内用 `join(homedir(), '.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist')` 拼接，不要在文档里写死用户主目录绝对路径前缀（审计 `identity` 正则 `/(?:Users|home)/` 命中即失败）。
- 不要在仓库内用仓库路径作为 `agentDir` 跑 `createPiExtension` 的 `session_start` / `before_agent_start`（会在仓库内生成 `.penro/` 目录）；临时数据一律放 `os.tmpdir()` 下的 `mkdtempSync` 目录并在 `finally` 中 `rmSync` 清理。运行 `npm test` 时 `tests/session.ts` 会在仓库根短暂建 `.test-XXXXXX` 目录并在 `t.after` 自动删除，不要在测试运行中强杀进程。

1. `npm run typecheck`（即 `tsc --noEmit`，不刷新 `dist/`）→ 退出码 0，0 错误。
2. `npm test` → 退出码 0，`pass 80`、`fail 0`；Scenario 1 的 `toolTokens <= 450`（预期精确值 380）与 `sysTokens <= 150`（预期约 73–77）通过。也可先分别跑 `node --test tests/pi.test.ts` 和 `node --test tests/scenarios.test.ts`，均要求 exit 0、`fail 0`。
3. 离线发布门禁：
   - 先单独运行 `python3 scripts/security_audit.py` → `0 hits`，exit 0（无需 build 即可快速拦截 `.docs` 文本违规）。
   - 再运行 `npm run verify:all` → exit 0（包含 `build`、`typecheck`、`test`、`verify:paper`、`verify:latest`、`examples/custom-agent-loop.ts`、`security_audit.py`）。末尾输出无失败项，示例脚本结束后无 `.penro-demo-*` 残留。
4. `src/tool.ts` 精确 token 与字段实测命令（只读内存执行，直接在 `<repo>` 根目录运行）：

```bash
node --input-type=module -e "
import assert from 'node:assert/strict';
import { tool } from './src/tool.ts';
import { estimateTextTokens } from './src/measure.ts';
const toolTokens = estimateTextTokens(tool.description + '\n' + JSON.stringify(tool.schema));
console.log('toolTokens =', toolTokens);
assert.equal(toolTokens, 380);
assert.ok(toolTokens <= 450);
assert.match(tool.description, /penro_notice/);
assert.match(tool.description, /Call alone/i);
assert.match(tool.description, /omit queries/i);
assert.match(tool.description, /omit changes/i);
assert.equal(tool.schema.properties.action.type, 'string');
assert.ok(tool.schema.properties.action.description.length > 0);
"
```
5. Pi v1.12.0 真实 `ExtensionRunner.emitBeforeAgentStart` + `buildSystemPrompt` 离线行为验证（在 `<repo>` 根目录执行；直接调用 Pi 真实 `ExtensionRunner` 而非手写模拟 emit，无需在仓库建任何文件，临时数据放系统临时目录并自动清理）：

```bash
node --input-type=module <<'EOF'
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPiExtension } from './integrations/pi.ts';

const piDist = join(homedir(), '.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist');
const { ExtensionRunner } = await import(pathToFileURL(join(piDist, 'core/extensions/runner.js')).href);
const { buildSystemPrompt, buildSystemPromptSections, diffSystemPromptSections, normalizeBuildSystemPromptOptions } =
  await import(pathToFileURL(join(piDist, 'core/system-prompt.js')).href);

const dir = mkdtempSync(join(tmpdir(), 'penro-sec-check-'));
try {
  const penroExt = { path: 'penro-loop', handlers: new Map() };
  createPiExtension({ agentDir: dir })({
    on: (name, fn) => {
      const list = penroExt.handlers.get(name) ?? [];
      list.push(fn);
      penroExt.handlers.set(name, list);
    },
    registerTool() {},
    registerCommand() {},
  });
  const otherExt = {
    path: 'other-ext',
    handlers: new Map([['before_agent_start', [(event) => {
      event.systemPromptOptions.sections['other-ext'] = 'other-ext body';
    }]]]),
  };
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'verify-session' } };
  const base = normalizeBuildSystemPromptOptions({ cwd: dir });
  const runner = new ExtensionRunner([penroExt, otherExt], {}, dir, {}, {});
  runner.createContext = () => ctx;

  const first = await runner.emitBeforeAgentStart({ messageType: 'user', prompt: 'hi' }, base);
  assert.equal(first.systemPromptOptions.forceSystemPrompt, undefined);
  const text = buildSystemPrompt(first.systemPromptOptions);
  assert.match(text, /<penro-loop>\n[\s\S]*history\.txt[\s\S]*\n<\/penro-loop>/);
  assert.ok(text.includes('<other-ext>\nother-ext body\n</other-ext>'));
  assert.ok(text.indexOf('<cwd>') < text.indexOf('<penro-loop>'));
  assert.ok(text.indexOf('<penro-loop>') < text.indexOf('<other-ext>'));

  const second = await runner.emitBeforeAgentStart({ messageType: 'user', prompt: 'hi again' }, base);
  const prevSections = buildSystemPromptSections(first.systemPromptOptions);
  const nextSections = buildSystemPromptSections(second.systemPromptOptions);
  assert.equal(second.systemPromptOptions.forceSystemPrompt, undefined);
  assert.equal(diffSystemPromptSections(prevSections, nextSections), undefined);
  assert.equal(buildSystemPrompt(second.systemPromptOptions), text);

  const customRunner = new ExtensionRunner([penroExt], {}, dir, {}, {});
  customRunner.createContext = () => ctx;
  const custom = await customRunner.emitBeforeAgentStart(
    { messageType: 'user', prompt: 'hi' },
    normalizeBuildSystemPromptOptions({ cwd: dir, customPrompt: 'CUSTOM PREAMBLE' }),
  );
  assert.equal(custom.systemPromptOptions.forceSystemPrompt, undefined);
  const customText = buildSystemPrompt(custom.systemPromptOptions);
  assert.ok(customText.startsWith('CUSTOM PREAMBLE') && customText.includes('<penro-loop>'));
  console.log('Pi native section verification passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
EOF
```
   - 预期 stdout 含 `Pi native section verification passed`，exit 0。
   - 边界说明：此处 `forceSystemPrompt === undefined` 的前提是共同执行的其它扩展（`other-ext`）只写 `sections`、不返回 `{ systemPrompt }`；本插件自身返回 `undefined` 不会设置 `forceSystemPrompt`（若换成返回 `{ systemPrompt: 'FORCED' }` 的模拟扩展，Pi 会设置 `forceSystemPrompt = 'FORCED'`，属 Pi 原生规则而非本插件缺陷）。
6. 收尾 `git status --porcelain` 检查：
   - 除未跟踪的 `?? .docs/` 外，已跟踪文件的变更恰好为以下 4 行：`M src/tool.ts`、`M integrations/pi.ts`、`M tests/pi.test.ts`、`M tests/scenarios.test.ts`。
   - 仓库内无 `.test-*`、`.penro-demo-*`、`.penro/` 根目录意外产物、`__pycache__` 或临时验证脚本残留；`dist/` 为 gitignored 不显示在 `git status` 中。

## 8. 高风险与恢复办法

- 风险 1：`.docs` 过程文档触发 `security_audit.py` 导致 `verify:all` 失败（**审查时已在原稿实测发生**：含用户主目录绝对路径前缀的第 5 行触发 `[identity]`，exit 1；在审查过程中实测即使把触发字面量写进反引号「禁止示例」也会同样命中 `identity` 和 `network`）。
  - 缓解：所有 `.docs` 文本（含 A7 新写的归档和勾选项）只写仓库相对路径或 `<repo>`，commit 只写短哈希 `cb1174a`；严禁出现审计 `identity` 正则 `/(?:Users|home)/` 命中的路径前缀、`network` 规则中的回环主机名 / 回环与内网 IP 字面量 / 冒号接特定端口写法（`ports` 列表见 `scripts/security_audit.py`；写 `文件:行号` 引用时行号也不会落入这些端口数字区间）、非白名单邮箱（白名单仅 `users.noreply.github.com` 与 `example.com/org/net`）、形如凭据字段后接 `:` 或 `=` 再跟 8 位以上字符串的示例、或 32 位以上高熵连续 `[A-Za-z0-9+/_=-]` 字符串。每次修改 `.docs`（尤其是 A7 最后写归档与勾选账本）后都运行一次 `python3 scripts/security_audit.py`（脚本入口，不 import）确认 `0 hits`。
- 风险 2：改后某些外部脚本或测试传了带 `sections` 的 mock 却期望 `{ systemPrompt }`。
  - 缓解：已全仓 grep `before_agent_start`（排除未跟踪的 `dist/`），源码调用点仅 `tests/pi.test.ts:188,544` 与 `tests/scenarios.test.ts:27`；`verify:paper` 不 import `tool.ts`/`pi.ts`，`verify:latest` 只 import `src/spi.ts`、`src/policy.ts` 与 `verify_paper_v1_invariants.ts`（均不 import `tool.ts`），`examples/custom-agent-loop.ts` 只测 `PenroLoop` 运行时（不调用 `before_agent_start`），并全部在 `verify:all` 中实跑确认。
- 风险 3：`tool.description` 变长导致 `toolTokens` 超 450。
  - 缓解：3.1 精确文案实测 `toolTokens = 380`（上限 450，余量 70t）；A1 直接跑第 7.4 条命令断言 `=== 380`，无需临时改文案。
- 风险 4：修改不满意需回退。
  - 恢复：本次不 commit，改动仅限 4 个已跟踪文件（实施前已确认这 4 个文件无其他未提交改动），由用户或经用户确认的实施者核对 `git diff` 后执行 `git checkout -- src/tool.ts integrations/pi.ts tests/pi.test.ts tests/scenarios.test.ts` 精确恢复；`.docs/` 过程文档是否保留由用户决定。

---

## 实施账本

- [x] A1：`src/tool.ts` 按 3.1 修改，`action` 带 `description`，`tool.description` 含 `penro_notice` 且保留 `/Call alone/i`、`/omit queries/i`、`/omit changes/i`，`text`/`queries`/`changes` 描述不变。验证：运行第 7.4 条 `node --input-type=module -e` 命令，stdout 为 `toolTokens = 380` 且退出码 0；`npm run typecheck` 退出码 0。
- [x] A2：`integrations/pi.ts` 按 3.2 修改，`before_agent_start` 在 `systemPromptOptions.sections` 对象存在时原地写 `'penro-loop'` 并返回 `undefined`，否则走 `withContextInstructions` 兜底；未改动 `import`、`registerTool`（`promptSnippet` 原样）、`src/prompts.ts`。验证：`git diff integrations/pi.ts` 仅含该 hook 块变更（`git diff --stat` 该文件仅 1 个文件变动）且 `npm run typecheck` 退出码 0。
- [x] A3：`tests/pi.test.ts` 按 3.3 保留第 188、544–545 行兜底断言，新增 `promptSections` 主路径断言（返回 `undefined`、`custom` 保留、含 `history.txt`、`tool.parameters.properties.action.description` 非空，在 `registered` 声明前使用 `tool.parameters`）及 `fcSections` 断言（`fidelityContract` 在末尾且计数为 1）。验证：`node --test tests/pi.test.ts` 退出码 0、`fail 0`。
- [x] A4：`tests/scenarios.test.ts` 按 3.4 改为验证主路径 `sections['penro-loop']` 预算、`sysResult === undefined` 及 `sections.custom` 保留，并同步更新注释和两条失败提示中的基线数字。验证：`node --test tests/scenarios.test.ts` 退出码 0、`fail 0`（`toolTokens <= 450` 与 `sysTokens <= 150` 通过），且全量 `npm test` 为 `pass 80`、`fail 0`。
- [x] A5：仓库全量验证通过。验证：先运行 `python3 scripts/security_audit.py` 输出 `0 hits` 且退出码 0；再运行 `npm run verify:all` 退出码 0，完整输出末尾无失败项（`security_audit.py` 为 `0 hits`）。
- [x] A6：Pi v1.12.0 真实 `ExtensionRunner` 行为验证通过。验证：运行第 7.5 条完整 `node --input-type=module` 脚本，退出码 0 且 stdout 含 `Pi native section verification passed`（内部已断言：本插件不触发 `forceSystemPrompt`、同时渲染 `<penro-loop>` 与 `<other-ext>`、`<penro-loop>` 在 `<cwd>` 后、跨两轮 prompt 完全一致且 section diff 为 `undefined`、`customPrompt` 模式含 `<penro-loop>`）；临时目录已在 `finally` 删除，仓库 `git status --porcelain` 未出现新的非 `.docs/` 条目。
- [x] A7：收尾检查与归档通过。验证：按 AGENTS.md 格式（`## HH:MM <包名>：<主题>`，含 `- 目的：`、`- 变更：`、`- 涉及：`）把本次实施记录追加写入 `.docs/archive/20261226/记录.md`（内容遵守第 7 节 audit 约束：仓库相对路径、短哈希 `cb1174a`），并把本账本 A1–A7 勾选为 `[x]`；随后 `git status --porcelain` 除 `?? .docs/` 外恰好只有 `M src/tool.ts`、`M integrations/pi.ts`、`M tests/pi.test.ts`、`M tests/scenarios.test.ts` 四条变更且无临时文件残留，最后再次运行 `python3 scripts/security_audit.py` 输出 `0 hits` 且退出码 0。
