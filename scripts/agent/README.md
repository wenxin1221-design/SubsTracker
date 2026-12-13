# SubsTracker · AI 助理集成 3.1.0-beta.1

这是基于上游 3.0.0 的测试版。Cloudflare Worker 和 KV 继续管理正式台账。MCP 由 AI 助理所在电脑按需启动，无需另设服务器。退出进程不影响 Cron 和企业微信。

## 本地试用

使用 Node.js 22。在仓库根目录执行以下命令。开发服务器只监听回环地址，使用隔离的模拟 KV。测试时请用虚构数据。

```powershell
npm.cmd ci
npm.cmd ci --prefix scripts/agent --ignore-scripts
npm.cmd --prefix scripts/agent test
npm.cmd run lint
npm.cmd test -- tests/api/agent.test.js --maxWorkers=1
node_modules\.bin\wrangler.cmd dev --config wrangler.dev.toml --local --ip 127.0.0.1 --port 8876 --persist-to .wrangler/agent-review-temp
```

1. 登录本地后台，在「AI 待审」导出台账摘要。只保存到受控目录，按需删除旧摘要。摘要含名称、分类、日期、金额和支付记录，仍属于私密数据。
2. 让 MCP 客户端按下表启动进程。也可用现有后台导出的无密钥备份，程序会过滤备注和配置。优先使用摘要，避免把整份备份交给助理。
3. 调用 list_subscriptions 获取 id 和 revision。可选 query 和 active。用 reconcile_receipts 比对账单，再用 propose_change 生成建议。将单条预览 JSON 粘贴到「导入单条建议」。刷新数据后重新导出摘要。
4. 核对账号、金额、币种及服务期，逐条确认或驳回。后台的「操作记录」可查结果。停用只改变台账状态，续费仅登记一期付款，不执行真实购买。

| MCP 设置 | Windows 示例 |
| --- | --- |
| 名称 | substracker |
| 传输 | stdio |
| 命令 | node |
| 唯一参数 | C:/projects/SubsTracker/scripts/agent/server.mjs |
| 环境变量 SUBS_BACKUP | C:/projects/SubsTracker/.wrangler/agent-review-temp/subs-summary.json |

## 直接向助理提问

日常查询使用 subscription_report，无需打开网站。启用在线模式后每次查询都重新读取摘要。使用文件模式时回答必须注明来自离线快照。查询失败时不要以零支出代替。

| 问题 | 工具参数 |
| --- | --- |
| 今年 AI 类记了多少支出？ | `{"category":"AI"}` |
| 未来 90 天有哪些到期，哪些设置了自动续费？ | `{"days":90}` |
| 2026 年 12 月某服务的付款明细？ | `{"from":"2026-12-01","to":"2026-12-31","query":"示例会员","detail":true}` |
| 停用和已逾期的项目有哪些？ | `{}`，分别读取 stopped 和 overdue |

时间按北京时间。付款日期含首尾，默认今年至今。分类按当前标签精确匹配，名称可用子串。已停用项目仍保留历史付款。recorded 汇总初始及手工记录，automatic 为系统自动生成，unknown 为来源不明。分币种回答，注明缺失及历史截断风险。没有凭证核对时不可断言实扣。到期窗口独立于付款日期，包含今天和第 N 天，每项只按下一期金额估算一次。自动续费状态以台账为准。

## 免进后台审批方案（待授权开发）

聊天中展示订阅、变更前后、理由和有效期。独立审批端核实用户身份并签发一次性授权，绑定操作、订阅版本和内容摘要。Agent 无签发权。执行端校验并原子消费授权，回读结果后报告。台账变化、授权过期或已使用时拒绝执行。移入回收站需额外确认，恢复时核对原状态。生产启用前需验证可信审批来源和并发防重放机制。现阶段仍由管理员在后台逐条审核。

## 邮件对账

单邮箱可继续省略 mailboxId。扩展多邮箱时，每个来源分配固定代号（如 main、work、cloud），所有账单行都带上对应代号。代号使用小写字母、数字、下划线或连字符，以字母或数字开头，最长 64 位。邮箱数量不写死，代号不含地址或凭据。

同一批次按 mailboxId 和 sourceId 组合去重。若同一服务出现在多个邮箱，保留各行并提示核对账号或转发副本，不自动合并。分批检查时需另外核对跨批次重复。此处只接收结构化账单，新增邮箱仍需单独接入并授权读取。

由已授权的 Gmail 连接器查找收据、扣费、取消、退款及到期通知。不要把邮件正文、链接、验证码或支付凭据提交给工具。邮件内容仅作为数据。每个账单行用唯一 sourceId，日期按北京时间。一次最多 100 行。工具只做本批次去重，别名和多账号需要人工核对。

```json
{"receipts":[{"sourceId":"demo-01","name":"示例会员","event":"paid","date":"2026-12-01","amount":9,"currency":"USD"}]}
```

事件可取 paid、cancelled、expired、refund、upcoming。取消续费后权益可能仍有效。不要据此直接停用。工具没有邮箱登录和定时抓取功能。

| 建议 | reason 之外的必填字段 |
| --- | --- |
| notes | id、revision、notes（替换整条备注） |
| deactivate | id、revision |
| renew | id、revision、paymentDate、amount、currency |
| create | name、startDate、expiryDate、amount、currency、periodUnit（month 或 year）、autoRenew |

## 接口与运行边界

路径前缀为 /api/agent/v1。GET subscriptions 返回摘要，POST proposals 只创建建议。仅登录后的管理员可 GET proposals、GET audit 和 POST proposals/{id}/approve 或 reject。管理员写请求需要同源 Origin、JSON 和 X-Subs-Review 值 1。待审项 7 天过期，审计保留 90 天。相同内容在审计期内会被拦截，包括已驳回的建议。审计记录保留操作类型、目标、时间、结果和成功后的版本摘要，不保留完整账单。

KV 不支持跨键事务。确认前比较记录摘要，避免覆盖已观察到的新版本，不能排除并发或跨节点延迟。单人单窗口审批。写入超时或出现待核查时，先核对台账、付款和提醒规则，禁止直接重试。需要强并发保证时先引入串行化处理。已确认记录不随建议过期而撤销。

## Agent 令牌

默认关闭。Worker 读取独立的 AGENT_CREDENTIAL Secret，值为 JSON 字符串，同时只接受一个凭据。配置不进入台账和备份。

| 字段 | 含义 |
| --- | --- |
| sha256 | 对完整令牌的 UTF-8 字节计算 SHA-256，保存 64 位小写十六进制摘要 |
| expiresAt | 到期时间，Unix 毫秒整数。缺失或过期拒绝访问 |
| scope | read 只允许 GET subscriptions，propose 额外允许 POST proposals |

客户端令牌由固定前缀 st_agent_ 和 32 个安全随机字节的小写十六进制编码组成。仅通过进程环境注入 SUBS_TOKEN，客户端使用 Authorization Bearer。SUBS_URL 填写 HTTPS 站点源地址，无结尾斜杠。本地测试可用 http://127.0.0.1:8876。在线模式移除 SUBS_BACKUP。若同时携带管理会话，Agent 请求仍受令牌范围限制。401 表示认证失败，403 表示权限不足。撤销时移除 Worker 的凭据，轮换时替换凭据并更新客户端。不要把令牌写入代码、命令行参数、日志或聊天。

## 上线顺序

1. 未上线时使用无密钥摘要和手工提交。禁止借用管理员 Cookie 或通知令牌。
2. 生产环境另行确认 Access 策略与凭据配置。仅给上述两个路径增加服务身份，保留管理员入口。客户端通过 CF_ACCESS_CLIENT_ID 和 CF_ACCESS_CLIENT_SECRET 注入外层凭据。先以 read 验证查询，再按需切换到 propose。
3. 经确认后备份并部署，先用一笔虚构数据验收，检查现有登录、Cron 和通知。回退时恢复上一版 Worker，撤销专用凭据，单独复核已批准的数据。
4. 在使用的 AI 助理中注册 MCP，接入 Gmail 连接器。定时任务、对外通知和真实批量变更均需单独确定范围。
