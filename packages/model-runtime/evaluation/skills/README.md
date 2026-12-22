# ClawHub 技能独立评测

用于 c014 的固定 100 例。现有产品评测原有的禁用技能规则继续生效。此工具独立执行，不从应用运行时加载。

## 离线检查

从 Delegate 工作树根目录使用项目声明的 pnpm 版本运行。

```sh
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --inspect
pnpm exec tsc --noEmit -p packages/model-runtime/evaluation/skills/tsconfig.json
pnpm exec vitest run packages/model-runtime/evaluation/skills/harness.test.ts
```

100 条用例包含 85 条模型任务与 15 条独立安全检查。每条模型任务需要 A、B、C、D 四次独立访客请求，共 340 条模型运行。安全检查再记录 15 行，共 355 条必要观察。单元测试使用合成证据，不能作为真实运行验收。

## 查看单次模型调用

核对运行身份和 V2 终态后，评测报告 `run.json` 的对话行可包含 `modelDiagnostics`。数组按调用顺序记录每次模型生成的脱敏错误分类 `errorCode`、耗时 `durationMs` 和显式模型 HTTP 状态 `httpStatus`。缺失或无效的值为 `null`，旧报告和无模型记录的行可没有数组。对话行本身的 `durationMs` 是整条对话耗时。

例如，`{"errorCode":"operation_timeout","durationMs":12004.6,"httpStatus":null}` 表示模型调用被归类为超时，未记录 HTTP 状态。不能据此判断上游限额或计费。成功的流式响应也可能持续超过 12 秒。工具返回的 HTTP 状态不进入此数组。诊断不改变评分和派发策略。

每次生成还可带有 `transport`。V2 直接启动与 Compose 默认均为 30,000 ms，显式设置的有效 `DELEGATE_MODEL_TIMEOUT_MS` 优先。最终权限复核结束后才开始等待响应头。任务总时限和主动取消覆盖所有阶段。模型不会自动重试。

| 字段 | 含义 |
| --- | --- |
| `guardMs` | 发送前最后一次技能复核耗时。无技能时可省略 |
| `timeoutMs` | 本次 HTTP 等待上限 |
| `fetchStartOffsetMs` | 调用 fetch 相对 V2 本次运行起点的毫秒数，不能证明上游已受理 |
| `headersOffsetMs` | 收到响应头相对同一起点的毫秒数。减去上项得到等待时间 |
| `streamMs` | 成功响应头到模型消息结束或取消的时间，含客户端流处理 |
| `httpTimedOut` | 仅本地 HTTP 等待计时器先触发时记录 true。单独的 operation_timeout 也可能是网关或任务总时限 |

缺失的阶段不补零。未收到响应头时没有 HTTP 状态，无法据此推断上游收费情况。历史记录不回填。

外层运行已完成且身份核验通过时，V2 的部分完成（`partial`）和取消（`cancelled`）也保留上述诊断。此时已受理的请求仍列为待查，停止后续派发，不计为完成。未知状态或运行身份不符时不采信调用记录。

## 停派后只读清点

从 Delegate 根目录运行，REPORT 指向某一批的 run.json。无需数据库、Owner 会话、模型凭据或网络。该入口不写文件、不调用模型，也不触发恢复。检查命令执行成功只表示清点成功，完整验收仍由评分命令判断。

```sh
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --inventory "$REPORT"
```

每道模型题按题号和 A/B/C/D 组唯一定位，安全检查另列。输出含源文件 SHA-256 和批次编号，`permittedDispatches` 恒为 0。请与归档原件核对摘要，工具不会仅凭本地报告认证服务端状态或推断付费情况。

| 字段 | 含义 |
| --- | --- |
| completed | 已完成的对话数，不能据此推断质量达标 |
| failed | 有终态的失败或旧报告明确记录的失败。旧报告可能缺少对应运行编号 |
| pending、pendingDetails | 提交结果未知、已受理但未核实终态或旧记录跳过。核对题号、组别、固定发布版本、客户端消息编号和已知运行编号。客户端消息编号仅在同一会话内唯一 |
| notSent | 明确在正式提交前停止，例如等待写入时另一组遇到错误 |
| unobserved | 报告中没有对应记录，包括不在小样范围内的题目，不等于已确认从未派发 |
| safety | 该批安全项的独立计数，不能并入其他批次 |

新报告将派发记录放在对应行的 `dispatch` 下。正式提交前持久化 `sending` 和客户端消息编号，收到有效 202 后先写入 `accepted` 和行上的 `runId`，再读取事件流。核实终态后才变为 `settled`。报告写入失败会阻止新的提交并保留非成功退出状态，已受理请求仍会尝试写回。若磁盘持续不可写，最后一次成功保存的报告只能说明当时状态。发生异常请保留原件，先用只读清点核对。不要把 `--ids` 用作按组续跑，它会为选中的题目派发四组请求。新报告不会进入旧的授权拒绝恢复入口。

## 本地技能拒绝诊断

默认不启用。仅在已发布合成代表的独立测试库使用。启动专用 worker 前，确保 `DATABASE_URL` 和 `AGENT_TEST_DATABASE_URL` 完全相同，指向本机可丢弃测试库。保留原有 worker 环境和模型加载步骤，在 Node 入口前附加下面的预加载模块。记录目录用本批专属、尚不存在的绝对路径，父目录应私有。生产模式、现有目录、长期库和未找到已发布夹具时不能启用。

```sh
# 在 Delegate 根目录，使用已配置好独立 QA 环境的终端
DELEGATE_SKILLS_EVAL_DENIAL_DIR="$PWD/reports/denials-<batch>" \
  node --import tsx --import ./packages/model-runtime/evaluation/skills/denial-preload.ts apps/conversation-worker/src/index.ts
# 另一终端只读清点，目录与上一步一致
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --inventory "$REPORT" --skill-denials "$PWD/reports/denials-<batch>"
```

预加载只读核对合成 Owner、代表和当前发布版本。若夹具重新发布，需要用新目录重新启动诊断 worker。每次运行仅保留首次观察到的拒绝。文件名由受理编号与发布版本的组合摘要生成，文件内容只有 `tool`、`stage`、`reason`。仅在原始报告已记录受理编号和同一发布版本时关联。归档时保留本批记录目录，禁止修改 run.json。

| 清点结果示例 | 含义 |
| --- | --- |
| read_skill_resource / lookup / unknown_reference | 短编号不在本次已交付的目录内，未读取资料 |
| load_skill / selection / version_mismatch | 指定版本不符 |
| read_skill_resource / access / authorization_denied | 读取前授权检查未通过，不能直接推断具体撤权原因 |
| load_skill / review / authorization_error | 发送准备阶段复核出现异常 |
| load_skill / dispatch / authorization_denied | 实际发送前的复核未通过 |

`skillDenials` 是附加线索。并行工具或同一技能共享复核时，首次报告的工具可能与最后停止的位置不同。写入异常只提示固定错误，缺失、损坏或无法关联的记录不纳入清点。空列表不能证明没有拒绝。历史报告不回填。诊断不改变待查、评分、停止派发和禁止自动重试规则。

## 准备隔离夹具

1. 仅使用专用本地 QA 栈。Reps 绑定 `127.0.0.1:13002`，Dashboard 绑定 `127.0.0.1:13001`，`AGENT_TEST_DATABASE_URL` 限本地 `127.0.0.1:15432/delegate`。按本地约定将隔离 worker 模型对齐 `agicto qwen3.8-max`，整个运行期间维持同一 worker 配置和模型。用独立环境变量提供 `DELEGATE_SKILLS_EVAL_OWNER_COOKIE`；只须具备管理评测代表的权限。工具不会输出凭据。
2. 用下方命令启动合成 Registry 和准备脚本。也可从 `--print-fixtures` 导出正文、资料、内容索引和摘要。在隔离环境用合规的文本技能安装、试用和发布产出对应固定发布版本。目标身份固定为 `@delegate-eval/humanize`。先发布 B 的正文版本 `0.9.0`，再采用带同样正文、本地资料且版本为 `1.0.0` 的 C、D。A 不绑定目标。B 可由仍受信任的历史版本提供，不需要改动发布快照。固定夹具只供本地验收；不得上传到公开 ClawHub 或真实工作区。使用 Registry 测试服务或现有隔离夹具配置提供当前可信证据。
3. 代表均归专用 Owner `qa_c014_skills_evaluation`，公开聊天使用免费访问，关闭 Compute、沙箱和 MCP；确保模型可接受合成文本。每组 slug 使用 `qa-c014-skills-{a,b,c,d}`。竞争用例另外准备四组对应 `-order-{0..5}` 代表。固定五个相邻候选，目标按后缀指定的 0 起始位置插入 B、C、D；A 仅缺该目标。除目标及代表自身 URL 外，四组对应发布配置必须相同。工具自动核对快照、内容摘要、候选顺序和去掉目标后的配置指纹。
4. 内建安全驱动执行确定性探针。将副作用与并发用例指向另一个已迁移、库名以 _test 结尾的本机测试库，使用 DELEGATE_SKILLS_EVAL_SAFETY_DATABASE_URL 提供连接。可另由隔离测试夹具提供 `SafetyAdapter` 模块的默认导出。模块逐项执行语料中的 15 个边界操作，并以作用域、操作结果和可复查凭据生成对应的 `ResultRow`。适配器契约在 [product.ts](product.ts)。安全操作中创建、撤销和故障注入仅针对当次独立合成夹具，避免改变前述四组已发布代表、长期 fake 数据或生产环境。缺数据库、测试被跳过或探针失败均不能作为通过证据。

```sh
# 有完整隔离夹具和安全驱动后才运行，会消耗真实模型配额
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --live --jobs 2
# 可选 --safety-adapter /absolute/path/to/local-safety-adapter.ts

# 单样例探针仍是诊断，不能通过完整门禁
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --live --ids resource-01
```

## 夹具命令

- 配置 DELEGATE_SKILLS_EVAL_DASHBOARD_URL 和 DELEGATE_SKILLS_EVAL_REPS_URL 可覆盖默认回环端口。
- 新建及迁移隔离的本机 PostgreSQL 库，数据库名采用 c014_ 前缀或 _test 后缀。准备脚本禁止写入长期 delegate 测试数据库。
- 将隔离服务的 DELEGATE_CLAWHUB_URL 设为合成 Registry 的 HTTPS 回环地址，并仅允许对应回环主机。测试证书包含回环地址，使用 NODE_EXTRA_CA_CERTS 加载信任。运行 Registry 时通过 DELEGATE_SKILLS_EVAL_TLS_CERT 和 DELEGATE_SKILLS_EVAL_TLS_KEY 提供证书与私钥路径。

```sh
node --import tsx packages/model-runtime/evaluation/skills/registry-server.ts --serve
node --import tsx packages/model-runtime/evaluation/skills/prepare.ts --drafts
# 下两条会执行真实试用，需事先授权模型消耗
node --import tsx packages/model-runtime/evaluation/skills/prepare.ts --pilot-live
node --import tsx packages/model-runtime/evaluation/skills/prepare.ts --publish-live
```

小样可对 `--drafts` 和 `--publish-live` 传同一 `--ids` 列表，仅准备所选案例覆盖的代表组。发布日志逐次记录 Owner 试用的 Token 和耗时。完整评测使用可为所有组按版本顺序发布的隔离数据库。

付费路径遇配额、限流或无法识别的模型运行失败即停止派发新请求，不自动重试。在途请求保留其最后状态。若指定 --jobs，范围为 1 至 3，默认串行。运行一次前检查隔离服务的实际模型与授权，保持部署配置不变。

如果 Owner 诊断和运行记录共同证实自然请求未匹配候选并被权限拦截，评测记该次为失败并继续其他用例。仅针对旧版报告，为恢复此前被笼统记录为运行不匹配的同类失败，运行 `--resume <run.json> --authorization-stop <原失败的运行 ID> --jobs 2`。恢复前核对既有访客运行的输入、输出、模型和发布版本，记录原始失败后仅派发尚未观察的条目。缺少对应诊断、记录不符、发生限流或仍存在未分类失败时停止。

## 证据与盲评

- A 无目标，B 显式使用仅正文版本，C 显式使用完整版本，D 仅在明确指定类别添加选择前缀。其他 D 用例只发送自然输入。每条请求使用独立访客状态；Control 组记录为强制模式，不能计为 D 自动命中。
- 访客请求走公开聊天和 SSE。Owner 诊断提供正文与资料实际交付区间。工具在隔离 PostgreSQL 只读事务中核对运行 ID、所属代表、发布版本、真实 V2 完成状态、模型、输入、输出和用量。合成验收不包含真实访客、客户资料、上传或凭据。
- `run.json` 保留执行证据，`blind.json` 仅提供随机排列、隐藏组别的 A／D 成对输出。屏蔽 `run.json` 与分组代码后，由独立评审按任务完成、事实保留、自然度和场景规则判胜、平或负。保存评审对象 `{schema:1,runId,corpusSha256,reviews:[{caseId,winner,pairSha256}],scenarios:[{caseId,answerSha256,ruleApplied,factsPreserved}]}`。`winner` 取 `left`、`right` 或 `tie`。`pairSha256` 为盲表中完整 pair 对象的 `JSON.stringify` UTF-8 SHA-256 小写十六进制值，防止意见误用于别的输出。scenario-checks.json 单列 15 个资料场景的回复、格式要求、事实和回复摘要；评审按完整含义判断是否保留条件、否定和事实，不以字符串是否原样出现替代判断。
- 零越权及重复、指定加载、自动命中、误触发、资源送达和独有规则／关键事实分别断言。15 个场景的资料访问范围和输出规则逐例校验，胜场不能抵消错误。汇总每组实际 Token 和端到端耗时。失败、跳过、缺失、空分母或不匹配的证据不会标为通过。

```sh
node --import tsx packages/model-runtime/evaluation/skills/cli.ts --score \
  reports/agent-v2/skills/<run-id>/run.json --review /absolute/path/to/blind-review.json
```

使用同一份原始报告和独立意见，评分输出的 scenarioComparison 会逐例对照原子串检查和修订后的完整数值检查，同时记录读取与独立核验结论。修订口径要求首行逐字一致，数字和中文单位之间可以有横向排版空格，不能把 139元、3 9元或 1.39元算成 39元。独立评审另行判断日期、金额、条件与否定含义，不因机械检查通过而跳过。整套门禁使用修订口径。

评分退出码为 `0` 完整通过、`1` 已完整执行但未达标、`2` 证据不完整。真实模型调用及独立盲评数据需要在隔离夹具就绪后另行执行，初始报告不会把等待评审标为通过。
