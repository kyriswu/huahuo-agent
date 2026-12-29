# 团队发布

| 操作 | 规则 |
| --- | --- |
| 业务开发 | PR 合入 `test`，通过 `Agent CI` |
| 发布流程和发布 Skill | 由 owner 审核合入受保护的 `main`，随后同步 `test` |
| 测试环境 | test push CI 成功后，受保护 `main` 的工作流自动核对该次 CI 和当前 `test` SHA，推送 ACR 后按摘要更新账号 `1472289886746775` 的 ACK |
| 生产环境 | 保留生产发布就绪检查与审批门禁 |

main 合并后运行 CI 并生成摘要。Owner 在 Harness 选择「合并并发布」才会自动申请正式审批。操作步骤见 [Kubernetes 发布](standard-release.md)。
