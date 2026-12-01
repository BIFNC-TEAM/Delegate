# 服务申请 PostgreSQL 门禁

2026-12-01：r008 P1-1补齐仓内执行入口。以下说明命令与验证边界；CI配置已新增，不代表尚未推送的远程job已运行。

## 复现

安装锁文件对应依赖、使用项目pnpm10.23.0并生成Prisma Client后，在仓库根执行：

```sh
pnpm db:generate
pnpm test:service-request-postgres-gate
pnpm test:postgres:service-requests
```

需要Docker。根命令新建一次性PostgreSQL16、动态本机端口和tmpfs数据目录，应用当前迁移后运行全部指定用例；不使用已有DATABASE_URL、不seed现有库、不创建持久卷。退出（含失败/中断）仅停止本次唯一容器，清理失败也不算通过。测试凭证随机生成且不输出。

唯一文件清单在 `scripts/tests/service-requests-postgres-gate.mjs`，包括原基础申请、对话申请、c008验收、review修复、策略恢复和r008旧创建回归六份。当前实际用例数为60，允许增加；门禁不依赖写死的60，而要求六文件均存在、非空、每条断言passed且汇总一致。任何skip/pending/todo、缺文件、空用例、报告缺失或非法均失败，即使Vitest进程返回0或JSON包含success:true。

每次报告保存在独立临时目录，路径及逐文件通过数输出到日志。普通工作区测试仍可能按原安全开关跳过数据库用例，其成功不能替代这个专用门禁。

CI新增 `Service Requests PostgreSQL 16` job，执行同一个根命令；主job另跑检查器回归。没有配置远程分支保护，也不把配置变更当成远程执行证据。

## 证据口径

历史“44文件 / 4,441通过”等是对应旧版本的本地手工执行结果，有外层稳定记录；旧CI只有另外三个数据库job，没有申请专项门禁。上述历史数目不代表本次版本或新CI已经通过。旧 `c008-r006-r007-local-validation.json` 保留其原时点含义，后续当前结论应按明确版本的验证记录核对。

P1-1本地实际通过6文件60项、0跳过；检查器及失败传播另外验证。摘要/选项使用测试回调，不是模型、真实IdP或浏览器验收；不覆盖整批交付门禁。内层最终commit和远程CI证据在后续交付时补充，不借历史结果背书当前提交。
