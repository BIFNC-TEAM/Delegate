# c008 后续修复：r006 / r007 本地验证

记录日期：2026-12-01。在c008提交`2f3e0fa`上恢复外部观察的一小时模型复用窗口，并修复本地检查中的旧产品名称及三类测试问题。此记录在推送前采集；[结构化结果与源码SHA-256](c008-r006-r007-local-validation.json)绑定实际检测内容，不代表远端CI或生产部署已完成。

## 实际改动

- Web/MCP外部观察从可信观察时间起，恰好一小时仍可供模型使用，超过后拒绝；历史输入遮盖对应失效范围，不改原消息或自动重放工具。历史文件与来源卡片仍按权限、完整性和保留期读取。不同资料的时效规则另行讨论。
- 申请工作区两处旧名称改为“代表”，保留术语门禁。
- 新申请工作流接口补专门鉴权覆盖、GET/POST行为测试及代表转让后的真实数据库归属测试，保持原申请owner权限；未修改生产鉴权代码。
- OpenViking测试仅把资源数6改5、移除已停用的pricing预期。四份固定资料加一份知识资产的清单已核实，原同步顺序、重试、审计、版本URI、hash与checksum断言保留并执行通过；生产同步逻辑未改。
- 版本固定测试改用独立owner/代表及明确PUBLISHED的发布夹具，保留到一次性数据库销毁；不删除发布版本、不关闭保护、不借用seed数据。采用、回滚与资格失效正文通过。

## 检测结果

| 检查 | 本地结果 |
| --- | --- |
| r006时限及来源回归 | 68项真实隔离PostgreSQL用例通过 |
| r007术语与定向回归 | 术语门禁、10项渲染、19项Dashboard相关测试、29项真实隔离数据库用例通过 |
| 全工作区类型检查 | 21/21任务，零Turbo缓存 |
| 全工作区测试 | 30/30任务，全部18个测试包实际执行，零Turbo缓存 |
| 额外数据库回归 | 用户保留范围44/44文件通过 |
| CI三个PostgreSQL job的本地等效脚本 | 全部通过 |
| 生产构建 | 四个应用全部通过，零Turbo缓存；隔离源码和依赖副本，未覆盖演示构建 |
| Prisma、seed类型、认证配置/连接器及CLI门禁 | 全部通过 |

工作区与额外数据库结果去重后4,441通过、0失败，32项按用户决定未执行，不计通过。定向用例和重复执行的Owner Settings不再累加；根目录独立门禁另列。所有执行命令及源文件hash见JSON。

## 明确暂缓与验证边界

用户要求本轮不额外启用以下五个记忆数据库文件，合计31项用例；原测试、记忆实现、约束和历史失败保留，未视为已解决：

- `postgres-memory-namespace-lock.integration.test.ts`
- `postgres-memory-extraction.integration.test.ts`
- `postgres-memory-governance.integration.test.ts`
- `postgres-memory-projection-execution.integration.test.ts`
- `postgres-memory-settings-concurrency.integration.test.ts`

另有1项真实腾讯云探针暂缓。默认工作区输出的数据库跳过项中，其余用例已通过独立数据库及CI fixture脚本补跑；上述暂缓不扩展为任意跳过CI门禁。

环境为macOS arm64、Node26.13.0、pnpm10.23.0、PostgreSQL16、固定Logto1.41.0镜像；CI为Ubuntu/Node22。本地复用现有依赖，未重新frozen-lockfile安装或批准额外构建脚本。构建保留原Next配置，既有Edge/Node API兼容警告仍存在。接口函数测试模拟认证和业务服务，数据库归属测试使用真实本机隔离库，不等于真实HTTP/IdP全链路验证。

测试只创建并清理本次临时容器/库，未清空长期fake数据、c008演示会话或数据卷；本机演示入口及专用worker仍可用。未在本轮重新验收真实IdP、浏览器键鼠、生产部署或真实云服务。下一次push前仍须按项目约定重新完成检查，不能用本记录代替新源码的检测。

## Q10：推送前发现的偶发时序问题

上述前轮完整通过后，对提交`3715934`重新进行推送前检查：主门禁18/18、类型21/21、工作区测试30/30、构建4/4、三个CI数据库门禁及知识入库均通过，但44个额外数据库文件中source-message-guard有1个用例首次失败，原断言单独重跑7/7通过。不能据重跑通过忽略失败：隔离诊断40次中3次复现，QUEUED任务的availableAt比领取事务CURRENT_TIMESTAMP分别晚0.524、0.299、0.751毫秒，attemptCount均为0。

用户确认Q10纳入r007。仅在该测试入队后轮询数据库确认availableAt已到期（最多1秒），随后仍只调用一次原处理函数。未修改任务时间、生产领取逻辑、记忆安全规则或任何原安全断言。修复后在独立临时数据库重复原7项用例40次，40/40通过，共280个用例执行通过。此重复次数不累加到前述去重计数。

诊断和修复记录见 JSON 的 `q10Followup`。Q10 之后的最终复跑基于 `f26d9050e3d196439b092200c1d27e4a35015a5d` 的干净源码。JSON 的 `baseline` 和 `source_hashes` 保留早期执行记录，`finalCommittedSourceValidation` 单独保存最终提交、18 个主检查、44 份额外数据库文件、三个 CI 数据库检查、四应用构建、知识入库及相同提交的四个远端 CI job。最终去重结果为 4441 通过、0 失败，31 项记忆用例和 1 项真实云探针按当时决定暂缓。

## 按提交重跑

在该提交的独立源码副本中使用 pnpm 10.23.0，按 `finalCommittedSourceValidation.commands` 运行。构建可用 `pnpm exec turbo run build --concurrency=1 --force`。检查时将报告中的命令分组与相同提交的 `.github/workflows/verify.yml` 对照，保持 Turbo 子进程使用相同的 pnpm。

44 个额外数据库文件使用隔离的 PostgreSQL 16。先在模板库执行 `pnpm db:deploy`，每个文件使用独立的测试库，库名按文件的测试保护要求设置。技能并发和信任用例需要先在各自测试库执行 `pnpm db:seed`。在该次执行中启用了 `DELEGATE_POSTGRES_E2E=1`、`DELEGATE_SERVICE_REQUEST_E2E=1`、`DELEGATE_CITATION_POSTGRES_E2E=1` 和 `DELEGATE_TELEGRAM_LEASE_POSTGRES_E2E=1`。知识入库用例需要 `KNOWLEDGE_LOCAL_PG_TEST=1`，该版本会检查本机端口 15432，使用独立测试容器并先迁移。检查 Vitest 逐文件结果，将跳过用例与记录的暂缓范围对照。当前版本的申请专项门禁可用 `pnpm test:postgres:service-requests` 独立复跑。
