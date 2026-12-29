# 花火 Agent Kubernetes 发布

线上使用阿里云 ACR 和 Kubernetes。test push CI 成功后自动发布测试环境，流程先推送镜像到 ACR，再按返回的摘要更新 Deployment。

## 接入已有集群

1. 确认目标 context、namespace、可调度的 Linux ARM64 节点、镜像仓库与部署端到 Kubernetes API 的网络路径。测试和生产分别使用各自的授权与配置。Namespace 由集群运维创建。
2. 在目标 namespace 准备 `huahuo-agent-config` ConfigMap 和 `huahuo-agent-secrets` Secret。Agent 使用独立的持久化 PostgreSQL 数据库。测试和生产各用已确认的目标库。
3. 配置集群拉取私有 ACR 镜像的权限。有现成 ACK 免密拉取配置时可沿用，其他集群可在 Agent 的 ServiceAccount 上挂接预置的 imagePullSecret。应用 Pod 不挂载 Kubernetes API token。 [ACR 私有镜像拉取](https://www.alibabacloud.com/help/en/acr/user-guide/non-secret-pulling-container-image)
4. 核对网关和 Server 的私网流向。Agent 与 Server 在同一 namespace 时可以使用 `http://huahuo-api:3000` 作为 Server origin。Server 需要调用 Agent 模板接口时，对应的私网 origin 是 `http://huahuo-agent:4111`。

### 运行配置

| 放置位置 | 键 | 说明 |
| --- | --- | --- |
| ConfigMap | `HUAHUO_SERVER_BASE_URL` | 可达的稳定 Server 私网 origin，无路径后缀 |
| ConfigMap | `MASTRA_POSTGRES_HOST`、`MASTRA_POSTGRES_DATABASE`、`MASTRA_POSTGRES_USER` | 必须显式指定 |
| ConfigMap | `MASTRA_POSTGRES_PORT`、`MASTRA_POSTGRES_SSL`、`MASTRA_POSTGRES_POOL_MAX` | 按目标数据库配置。端口默认 5432，连接池默认每 Pod 12 |
| ConfigMap | `MODEL_PROVIDER`、模型配置 | 见 `.env.example`，使用现有授权的模型 |
| ConfigMap | `HUAHUO_AGENT_PUBLIC_PATH`、`HUAHUO_STUDIO_ORIGIN`、`HUAHUO_STUDIO_AUTH_ENABLED` | 测试需要 Studio 登录时，与入口和 Server 协调。生产禁用 Studio 和手机登录 |
| ConfigMap | `METRICS_ENABLED`、`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | 指标走 Pod 私网端口 9464。外发 Trace 仅在显式提供采集地址后启用 |
| Secret | `MASTRA_POSTGRES_PASSWORD`、所选模型的 API Key | 通过线上凭据管理配置。发布清单和 Git 中只保存 Secret 名称 |

线上 init container 先校验必需配置，再检查 Server 的就绪响应和匿名鉴权拒绝。线上 Agent 强制使用 PostgreSQL，并在开始监听 HTTP 前完成 Mastra 的存储初始化。Kubelet 使用 `/health` 检查启动和存活，使用 `/readyz` 检查 Pod 是否继续接单。存储持续可用性和模型调用仍在环境验收中单独验证。

### 网关与网络边界

ClusterIP 的 4111 API 只允许同 namespace 的 Server API Pod 和明确标记 `huahuo.io/agent-trusted=true` 的受信工作负载。网关仍负责校验会话、丢弃客户端提供的身份头、写入受信身份头。公开 `/agent/api` 到内部 `/api` 的映射和测试 Studio 子路径沿用现有协议。网关接入前先验证匿名请求和外部伪造身份头的行为。

Agent Pod 带 `huahuo.io/api-trusted=true`，符合现有 Server K3s 模板的 API 入站策略。9464 仅允许标记 `huahuo.io/metrics-trusted=true` 的同 namespace 采集端。跨 namespace、宿主网关或不同 CNI 的拓扑需要在接入时核对实际流量路径。NetworkPolicy 需要 CNI 执行，节点来源流量另按集群和宿主策略限制。参见 [Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)。

## GitHub 发布

测试发布使用阿里云账号 `1472289886746775` 的 ACK 和 ACR。工作流须先进入受保护的 `main`，并配置相应的 GitHub Environment 与云端权限。

1. **Agent Kubernetes release** 在受保护的 `main` 上运行，自动核对触发它的成功 test push CI、运行次数和当前 `test` 头，按该 SHA 打包并推送到 ACR。手动恢复或只构建时，在 `source_sha` 填入当前 `test` 的完整提交 SHA。
2. 测试部署自动使用这次推送返回的 `sha256:...`。流程先做 Kubernetes 服务端 dry-run，再应用 NetworkPolicy 和工作负载，等待滚动更新，核对容器镜像并验证进程健康和匿名 API 401。记录 Actions 摘要中的源码 SHA、平台和镜像摘要。
3. 验证测试环境的网关路径、Studio、持久化和业务链路。生产保留现有的发布就绪检查与审批。

首次接入构建机时可勾选 `build_only`，只构建和推送镜像，在 Actions 摘要核对 ARM64 和镜像摘要。构建机一次只跑一个发布构建，BuildKit 容器上限为 1.5 核 CPU 和 3 GiB 内存。源码临时目录和 BuildKit 状态放在 node01 的 `/var/lib/container/huahuo-agent-build`，开工前至少保留 25 GiB。Docker 根目录至少保留 2 GiB，供构建器容器和镜像元数据使用。节点同时承载 Kubernetes 工作负载时，在该构建节点所属节点池将构建预算计入节点预留。 [Buildx 资源限制](https://docs.docker.com/build/builders/drivers/docker-container/) · [ACK 节点资源预留](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/resource-reservation-policy)

| GitHub 位置 | 所需配置 |
| --- | --- |
| 仓库变量 | `AGENT_IMAGE_REPOSITORY`（完整 ACR 地址/命名空间/仓库） |
| `test` Environment 变量 | `AGENT_ACR_REGION_ID`（ECS 构建所在地域，当前为 `cn-beijing`）、`AGENT_BUILD_INSTANCE_ID`、`AGENT_BUILD_COMMAND_ID` |

北京 ACR 专有网络地址为 `huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com`。将 `AGENT_IMAGE_REPOSITORY` 设置为 `huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/<acr-namespace>/<agent-repository>`，用实际的 ACR 命名空间和 Agent 仓库名替换占位符。ACR 命名空间和 Kubernetes namespace 分别配置。

工作流固定使用账号 `1472289886746775` 的共享 Provider `github-actions` 和共享发布角色 `github-actions-release`。

### 云助手构建机

1. 将 `scripts/kubernetes` 中的 `cloud-build-agent-image.sh`、`acr-auth.sh` 和 `build-agent-image.sh` 从审核过的提交安装到构建节点 `/opt/huahuo-agent-build`。目录和文件由 root 管理。构建节点需要 `git`、`curl`、`jq`、`flock`、阿里云 CLI、ARM64 Docker 和 Buildx。专用 CLI 可放在同目录的 `bin/aliyun`。确认节点能访问 GitHub、构建依赖和 ACR VPC 端点。node01 上 Docker Hub 使用节点现有的 registry mirror。在 Agent 构建目录放置由 root 管理的 `buildkitd.toml`，给独立 BuildKit 容器配置同一个镜像源。
2. 在同一目录用 root 创建 `config.json`，将 `region`、`ecsInstanceId`、`instanceId`、`imageRepository` 和 `ramRoleName` 分别设为地域、构建 ECS 实例 ID、ACR 企业版实例 ID、完整私有仓库地址和 ECS 实例角色名称。`buildStorage` 指向已有数据盘上的 Agent 专用目录，由 root 持有，权限 `0700`。实例角色只需读取指定构建命令的调用记录、查询指定 ACR 仓库和推送权限，以及换取短期 ACR 凭据。实例身份通过 IMDSv2 获取。 [云助手权限](https://www.alibabacloud.com/help/en/ecs/user-guide/use-ram-to-implement-permission-control) · [ECS 实例角色](https://www.alibabacloud.com/help/en/ecs/user-guide/attach-an-instance-ram-role-to-an-ecs-instance) · [ACR RAM 权限](https://www.alibabacloud.com/help/en/acr/user-guide/ram-authorization-information)
3. 注册固定 Shell 命令，启用下列云助手内置变量，执行超时 20 分钟。仅允许受保护的 `main` 使用 GitHub `test` Environment。共享角色对 Agent 的信任需匹配 GitHub 发行方、`sts.aliyuncs.com` 受众和 `repo:kyriswu@5120703/huahuo-agent@1427064230:environment:test`。将 Agent 构建所需的调用和结果读取权限限定为该命令和该实例，调用的 `ecs:CommandRunAs` 固定为 `root`。 [GitHub 环境分支限制](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags) · [云助手内置变量](https://www.alibabacloud.com/help/en/ecs/user-guide/use-custom-parameters-in-cloud-assistant-commands)

```bash
exec /usr/bin/env -i /bin/bash -p /opt/huahuo-agent-build/cloud-build-agent-image.sh '{{ACS::InvokeId}}' '{{ACS::CommandId}}'
```

4. GitHub 把准确的提交 SHA 写入调用标签 `source-sha`。构建机读取本次调用的标签，确认它等于当前受保护的 `test` 头，再核对相同 SHA 的成功 push CI。随后从该提交归档源码并原生构建、推送 ARM64 镜像。发布模式同时传递 `release-mode` 和 `control-sha`。node01 核对受保护的 main/test 当前提交，使用 main 上的清单发布，回执在 rollout 和 Service 冒烟通过后发出。GitHub 核对回执中的仓库、提交 SHA 和镜像摘要。 [云助手调用查询](https://www.alibabacloud.com/help/en/ecs/developer-reference/api-ecs-2014-05-26-describeinvocations)

测试 Pod 调度到可拉取 ACR VPC 镜像的 Linux ARM64 节点。node01 是唯一的 test 部署执行点，GitHub runner 通过固定的云助手命令触发它。首次由集群管理员在 `ns-applications` 预置 Agent 的 ServiceAccount、Service、NetworkPolicy 和零副本 Deployment，并应用 `k8s/operations/test-agent-release-rbac.yaml`。发布账号只能修改已预置的具名 Agent 资源。 [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)

### 每次发布自动获取 ACK 令牌

发布脚本在镜像构建完成、受保护 main/test 提交复核后，重新通过 node01 IMDSv2 获取实例角色的 STS 凭据。随后调用 `DescribeClusterUserKubeconfig` 获取指定 ACK 集群的 15 分钟私网证书，用它为 `ns-applications/huahuo-agent-release` 创建两小时的 TokenRequest。脚本验证私网端点、令牌剩余有效期、实际 ServiceAccount 身份和 Deployment 读取权限，再原子替换 `/run/huahuo-agent-release/test-kubeconfig`。文件由 root 持有，权限 `0600`。旧文件缺失或过期时，仍从实例角色重新签发。 [ACK 临时 kubeconfig API](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-describeclusteruserkubeconfig)

一次性接入由现有账号 `1472289886746775` 的授权管理员执行，应用发布期间复用这项授权。

1. 对 `/opt/huahuo-agent-build/config.json` 中 `ramRoleName` 指定的现有实例角色，附加 `k8s/operations/test-agent-token-issuer-policy.json` 所示权限。该策略仅允许读取指定测试集群的 kubeconfig。实例原有 ACR 和调用记录权限继续由原策略管理。
2. 在同一测试集群应用 `k8s/operations/test-agent-token-issuer.yaml`。在 ACK 授权页面，为上述 RAM 角色添加自定义角色 `huahuo-agent-token-issuer`，授权范围选择 namespace `ns-applications`。这项角色只允许为 `huahuo-agent-release` 创建令牌。ACK 的 GrantPermissions API 会覆盖目标主体的已有集群授权，使用 API 更新时先读取并保留已有条目。 [ACK 自定义授权](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/best-practices-of-authorization) · [GrantPermissions API](https://help.aliyun.com/en/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-grantpermissions)
3. 将审核后 main 的 `cloud-build-agent-image.sh` 安装到 node01 的 `/opt/huahuo-agent-build`，保持 root 所有、组和其他用户不可写。新增刷新脚本由主脚本从本次受保护 main 提交归档读取。云助手命令、GitHub OIDC 角色和应用 Pod 配置沿用现有接入。
4. 用准确的已通过 CI 的 test SHA 触发一次发布，确认收到 `AGENT_RELEASE_RESULT`，并记录镜像摘要、rollout 和 Service 冒烟结果。

临时 RAM kubeconfig、证书私钥和 TokenRequest 响应仅位于 `/run/huahuo-agent-release` 下权限 `0700` 的临时目录，退出时删除。刷新失败会保留旧发布文件并中止本次部署。回执使用 `CREDENTIAL_*` 区分云权限、配置、目标集群、签发和验证失败，使用 `K8S_*` 保留部署脚本的静态失败码。回执只包含受控错误码。撤销续签权限时，移除本次新增的实例角色策略与 ACK 自定义角色授权，并保留其他授权。

需要人工恢复时，在能访问私网 API 的机器以已授权的身份部署已验摘要。发布前用 `pnpm release:review` 核对提交中的 `scripts/release/plan.json`，并以目标环境上一次成功运行的源码提交和摘要为基准。
```bash
KUBECONFIG=/path/to/approved-kubeconfig \
AGENT_K8S_CONTEXT=approved-context \
AGENT_K8S_NAMESPACE=approved-namespace \
AGENT_IMAGE_REPOSITORY='huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/<acr-namespace>/<agent-repository>' \
scripts/kubernetes/deploy.sh test 'sha256:<verified-digest>'
```

### 回退与存储

每次记录上一成功镜像摘要和使用的配置版本，ACR 保留已使用的摘要。失败先核对 Pod 事件、rollout 状态和实际运行摘要。在 test 可使用上面的 `deploy.sh test` 重新部署上一摘要。Mastra 管理自己的表，回退镜像会保留已提交的存储变更。独立 RAG 迁移脚本不参与集群发布。

测试启停使用 `kubectl scale deployment/huahuo-agent --replicas=0` 和 `--replicas=1`。停机等待 Pod 退出且 Service 的 Ready 端点归零。恢复等待 rollout，复查运行摘要、HTTP、鉴权以及停机前写入的会话。部署和启停串行执行。

仅更新 ConfigMap 或 Secret 时，环境变量会在新 Pod 启动时加载。同一摘要下的配置轮换需要对已授权 Deployment 执行滚动重启，再跑验收。

滚动更新保持 `maxSurge: 1`、`maxUnavailable: 0`。退出中的 Pod 也可能仍占用数据库连接和资源。

缩容和滚动更新使用同一个退出流程。Kubelet 先执行 `/app/release/pod-drain.mjs`，通过 Pod 内回环地址启动排空。此时 `/readyz` 返回 503，`/health` 继续返回 200。已接收的请求、Mastra 原生生成和收尾工作继续完成，新的业务请求返回 `AGENT_DRAINING`（503，允许重试）。同一实例上的 observe 和 abort 在排空期间仍可处理已有运行。Studio 的常驻刷新连接和线程订阅由 Mastra 最后的 HTTP 退出阶段关闭。已经接单的任务全部结束后钩子立即返回，由 kubelet 发送 SIGTERM 并复用 Mastra 的原生退出流程。

Kubernetes 退出宽限为 300 秒，`HUAHUO_POD_DRAIN_TIMEOUT_MS` 由 Deployment 显式设为 270000 ms。Mastra 最后的 HTTP 和工作流排空各使用 5 秒预算，另留清理余量。排空达到时限后记录 `agent.pod.drain_timed_out`，剩余工作可能中断。调整此上限时同步核对退出宽限、滚动发布等待和入口 SSE 超时。业务生成时限沿用各入口现有配置。

首次部署该版本时，正在退出的旧镜像仍按旧规则退出。完整缩容验收应等新镜像就绪后进行。

## 轻量本地验收

日常开发用 `pnpm dev`，代码检查用 `pnpm typecheck` 和 `pnpm test`。需要验证 Kubernetes 启动时，在现有 Docker 上用一个独立 K3s 节点。下面命令不配置额外负载均衡、存储插件或指标服务。

```bash
k3d cluster create huahuo-agent-local --servers 1 --agents 0 --no-lb \
  --api-port 127.0.0.1:16447 \
  --kubeconfig-update-default=false --kubeconfig-switch-context=false \
  --env 'GOMEMLIMIT=448MiB@server:0' \
  --k3s-arg '--disable=traefik,servicelb,local-storage,metrics-server@server:0'
docker build --build-arg MASTRA_BUILD_STUDIO=false -t huahuo-agent:local .
k3d image import huahuo-agent:local --cluster huahuo-agent-local

local_kubeconfig=$(mktemp)
k3d kubeconfig get huahuo-agent-local > "$local_kubeconfig"
kubectl --kubeconfig "$local_kubeconfig" apply -k k8s/overlays/local
kubectl --kubeconfig "$local_kubeconfig" -n huahuo-agent-local rollout status deployment/huahuo-agent --timeout=180s
kubectl --kubeconfig "$local_kubeconfig" -n huahuo-agent-local exec deployment/huahuo-agent \
  -- node /app/release/runtime-check.mjs
KUBECONFIG="$local_kubeconfig" k3d cluster delete huahuo-agent-local
rm -f -- "$local_kubeconfig"
```

本地 overlay 跟随开发机架构，只运行一个 API-only Pod，内存存储，请求 50m CPU 和 192 MiB 内存。无线上 Secret 或数据库，禁用指标和外连。镜像通过本机导入，Pod 不访问镜像仓库。 [k3d 单节点参数](https://k3d.io/stable/usage/commands/k3d_cluster_create/)


## 正式 Agent

主线 CI 通过后，`production-release.yml` 生成摘要。只有 Owner 在 Harness 选择「合并并发布」且合并提交、父提交和 PR 相符，才自动申请正式审批。手动预览只查候选，手动发布需明确选择 `release`。两条发布路径都要求启用 `PRODUCTION_RELEASE_ENABLED` 和 Owner 审批。正式环境使用独立的 `PROD_INSTANCE`、`PROD_COMMAND`、`PROD_IMAGE`、`PROD_ROLE_ARN` 与 `PROD_OIDC_ARN`。命令将唯一参数 `sha` 传给受审的 `deploy/production/run-control.sh`，格式为完整主线 SHA 和运行 ID，以点连接。正式宿主的 `production.env` 提供正式实例、集群、私网入口、ACR 实例与 Server 仓库，供同一发布机使用。

集群管理员先在 `ns-applications` 配置 `huahuo-agent-production-release`、业务账号、Service、NetworkPolicy 和零副本 Deployment。正式 Secret 使用独立的 Agent 库和模型配置。`huahuo-db-ca` 挂载正式数据库 CA，启用 `MASTRA_POSTGRES_SSL`。Server API 就绪后再发 Agent。发布控制再次核对当前 main、审批作业和归档树，使用短期凭据构建 ARM64 镜像，按摘要更新并验证内网健康与匿名拒绝。失败时先核实实际工作负载、镜像和回执。
