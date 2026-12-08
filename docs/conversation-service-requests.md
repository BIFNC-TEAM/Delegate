# Web 服务申请与确认流程

访客可以在公开代表页通过对话准备申请，或进入 `/reps/{slug}/requests` 手填。对话申请先澄清和生成草稿，访客检查并确认后才正式提交；手填申请按提交原文创建。Owner 在 `/dashboard/representatives/{slug}/requests` 处理申请。

## 接口

- 访客：`GET/POST /reps/{slug}/request-workflow`，使用当前访客注册账号及代表会话，不接受客户端身份或版本字段。
- Owner：`GET/POST /api/dashboard/representatives/{slug}/request-workflow`，使用 Dashboard owner session，按申请的固定归属授权。
- GET 返回 `catalog`（访客）、`preparations`、`requests.items/nextCursor`；支持 `id` 查询直接父子邻项及 `cursor/status/box/limit` 分页。访客 GET 不创建会话或刷新访客身份的活动时间。
- POST 使用 `Content-Type: application/json` 或 `application/*+json`，允许参数。请求体最多 128 KiB，按实际字节计数。公开 POST 先检查来源网络额度，合法的 `intake/form/clarify/retry_clarification/preview/confirm` 还检查访客账户和代表的额度。

| operation | 输入 | 用途 |
| --- | --- | --- |
| intake | key, text | 明确要求准备申请，进入现有 Agent |
| form | key, items:[{content,ruleIds,options:[{id,label}]}] | 原文整批提交；服务端准备会话及真实来源 |
| clarify | id, revision, key, selectedOptionId?, text? | 回答确定的发布前澄清，选择和补充文字一次提交 |
| retry_clarification | id, revision | 答案已保存但生成未完成时明确重试，保留答案及目标 |
| edit | id, revision, items:[{content,options}] | 编辑未发布草稿，不能改绑类别、双方或父项；升版使旧确认失效 |
| cancel | id, revision | 取消未发布准备，不改变正式父申请 |
| preview | parentId, key, selectedOptionId?, text? | Owner补问或访客回答的后继预览；尚未发布 |
| confirm | id, revision, text? | 确认当前草稿；首次由宿主确定发布，后继原子创建 |
| select | id, selectedOptionId, text? | 接收方选择可终结的正式回复选项 |

Owner 不能调用访客 intake/form/clarify/retry_clarification 或确认访客首次草稿。网络未确认重试保留原key；用户取消后重新生成使用新key。只有真实正式记录及其ID才表示提交成功。

### 旧后继入口迁移

旧 `/service-requests` 接口的 `operation: "successor"` 已移除，包含 `follow_up`、`answer`、`replace`；访客与 Owner 旧入口均返回400 `invalid_operation`，不会自动迁移或提交。

Owner 补问与访客回答统一向各自的 `/request-workflow` 提交 `preview`（`parentId/key/selectedOptionId?/text?`），检查返回的未发送草稿，再用返回的准确 `id/revision` 调用 `confirm`。后继继续使用父申请的历史版本。旧 `replace` 没有等价的新自动替代操作，已发送原文保留。

旧 `operation: "create"` 也已移除：即使提供本人普通消息ID，仍返回400 `invalid_operation`。首次手填使用新 `form` 明确提交，对话草稿使用当前修订 `confirm`；内部批次创建保留供这两条合法路径使用。旧处理、配置及查询操作仍存在，不表示旧路由已全部删除。

## 规则与状态

首次申请目录、草稿编辑、确认及最终创建检查最新发布的需审批类别，独立表单及人工接待期间同样适用。已发申请链后继保留父项历史版本。普通业务回复为 `completed`，保存真实选项，不自动表示批准或兑现；系统拒绝结束，其他须补充文字并经预览确认形成后继。访客可拒绝Owner补问以结束本次链。

准备记录使用 `clarifying/draft/published/canceled` 和 `revision`，不按时间过期。`publicationState=pending/failed` 区分确认发布中和未完成；`clarificationState=pending/failed/held` 区分答案生成中、终结未推进和人工接待。失败可在原对话明确重试或取消；人工期间保留答案，不用重试恢复普通AI。内部答案消息关联不返回客户端。

聊天输入在匹配确认短语时忽略首尾空白、英文大小写、句末单个 `.` 或 `。`，并容许英文词间多余空格和汉字间空格。例如「确 认。」和 `CONFIRM AND SEND  REQUEST.` 都可确认当前草稿，发出的确认保留去掉首尾空白后的原文。含问号或额外文字的输入按普通聊天发送。当前代表及登录上下文的申请状态已成功读取，且没有活动草稿、展示/选择绑定、编辑或操作时，确认短语按普通聊天发送，合法附件照常携带。只有无绑定的已发布或已取消历史时，也走普通聊天。状态尚未读取、读取失败或切换上下文时保留输入并提示重试。草稿绑定不符、编辑未保存或发布中/失败时仍阻止确认。草稿确认不接受聊天附件。

正式申请正文与选项不可原地修改；确认后继时原子保存真实回复、禁用父项并创建唯一后继，重复确认复用结果。创建工具整批原子提交，默认上限5（由服务端配置），超限零申请写入。人工登记是独立事务，成功结果不因另一工具失败回滚，登记不代表真人已经加入。

只有 Prisma P2034 确定回滚的事务冲突在宿主内最多重试两次；耗尽返回409 `transaction_retry_exhausted`。未知提交结果不自动重放。通知意图、业务落库与渠道实际送达分别记录。

## 错误与验收

401 需要登录。403 `request_not_permitted` 表示类别当前不可申请，保留用户输入。404 表示目标不可用或当前参与方无法读取。

| HTTP | 错误码 | 处理方式 |
| --- | --- | --- |
| 400 | `invalid_json`、`invalid_operation` | 检查 JSON、操作名及字段。 |
| 400 | `duplicate_options`、`invalid_options` | 去除重复编号或标签，检查选项格式及数量。 |
| 409 | `idempotency_conflict` | 同一 `key` 对应不同提交内容。先查询已保存状态，相同提交继续使用原 `key`。 |
| 409 | 修订或状态冲突、`clarification_in_progress`、`human_control_active`、`transaction_retry_exhausted` | 先刷新草稿或申请，按当前状态处理。 |
| 413 | `payload_too_large` | 缩小请求体至 128 KiB 以内。 |
| 415 | `unsupported_media_type` | 使用支持的 JSON 媒体类型。 |
| 422 | `too_many_requests` | 本次申请条目超过服务端批次上限，默认 5 条。 |
| 422 | `chain_too_long` | 预览时申请链超过本次读取上限，保留输入和既有申请。 |
| 429 | `public_chat_rate_limited` | 按 `Retry-After` 等待再重试。 |
| 503 | `request_workflow_unavailable` | 服务暂不可用。包括访客后继预览时摘要服务不可用的内部 `request_summary_unavailable`。先查询状态，未确认提交继续使用原 `key`。 |

单元与数据库回归位于 `packages/web-data/tests/*service-request*`、`postgres-c008-*.integration.test.ts`，模型/worker和Reps目录有对应机制及组件测试。数据库用例需要显式测试门禁及本机专用 `_test` 库，未配置时跳过不代表通过。此功能沿用现有计费，不包含token计费迁移或真实支付承诺。

申请数据库专用门禁：在根目录运行 `pnpm test:postgres:service-requests`。脚本创建一次性PostgreSQL16 tmpfs夹具并执行唯一清单中的六份文件，逐文件检查用例实际通过；跳过、空跑、缺报告或执行/清理失败均非零退出。CI的独立 `Service Requests PostgreSQL 16` job复用同一命令。检查器回归为 `pnpm test:service-request-postgres-gate`；细节及历史手工证据的范围见[门禁说明](../reports/service-request-postgres-gate.md)。
