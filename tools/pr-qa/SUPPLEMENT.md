## Suggested PR description

Adds optional local QA tools under `tools/pr-qa/` for fixed synthetic SPI traces, restart/upgrade checks, hot-path and storage measurements, and two explicitly expected-failure fork cases. The existing storage/benchmark scripts and in-project regression tests remain in their original locations; this change neither reimplements them nor alters production sources, package dependencies or default CI. The raw timing samples are a separate, versioned attachment, not checked-in performance gates.

可粘贴到 PR：本补充仅新增开发工具。相同夹具可以在两个检出中运行，核对可见历史与来源后再比本地开销；包含重开／迁移和故障场景的独立入口。两个已知分叉问题只在显式选择时复现，不纳入必须通过的 CI。既有项目测试与存储工具不重复提交，原始实验记录另附。工具不运行真实模型，也不在生产会话上执行恢复测试。
