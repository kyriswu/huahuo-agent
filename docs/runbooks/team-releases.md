# 团队发布

| 操作 | 规则 |
| --- | --- |
| 业务开发 | PR 合入 `test`，通过 `Agent CI` |
| 发布流程和发布 Skill | 由 owner 审核合入受保护的 `main`，随后同步 `test` |
| 测试环境 | test push CI 成功后，受保护 `main` 的工作流自动核对该次 CI 和当前 `test` SHA，推送 ACR 后按摘要更新账号 `1472289886746775` 的 ACK |
| 生产环境 | 保留生产发布就绪检查与审批门禁 |

main 的 push CI 通过后，由 `production-release.yml` 生成一份发布摘要。「仅合并」和在 GitHub 直接合并都止于摘要。Owner 在 Harness 选择「合并并发布」后，工作流核对合并记录，发布条件满足才申请正式审批。手动预览和发布沿用此工作流，另有手动审批演练入口。操作步骤见 [Kubernetes 发布](standard-release.md)。
