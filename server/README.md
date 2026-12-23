# 健康档案管家 · 云端部署

本版面向微信小程序。高带宽服务器承接业务请求，应用服务器 ECS 运行两个独立的 HTTP 监听端口和 SQLite，按需调用阿里云百炼识别图片和 PDF。只有应用服务器需要访问 OSS。代码不自动配置 DNS、证书、微信后台或阿里云资源。

## 入口和流量

| 公网域名 | DNS A 记录指向 | 微信合法域名类别 | 允许的请求 |
| --- | --- | --- | --- |
| `https://anwen-api.piuiq.com` | 高带宽服务器公网 IPv4 | request、downloadFile | 登录、读取及变更档案、空间与会员接口、微信推送、查看原件、发起 OCR |
| `https://anwen-upload.piuiq.com` | 应用服务器 ECS 公网 IPv4 | uploadFile | 仅 `POST /v1/upload` |
| `anwen-health.oss-cn-guangzhou-internal.aliyuncs.com` | 广州 OSS 内网地址，无需添加 DNS 记录 | 不加入小程序 | ECS 读写私有 Bucket |

1. 上传域名直连应用服务器，避免 CDN 或高带宽代理。两个公网域名各配置匹配的受信任证书，使用 HTTPS 443。小程序地址在 [remote.js](../miniprogram/services/remote.js)。
2. 当前两台 ECS 使用已有的 TCP 转发。`alifrp` 的 Nginx stream 在 VPC 内向应用服的 18080 / 18444 转发带 PROXY 协议的 HTTP / TLS。高带宽节点不保存私钥，不在该节点安装第二套 HTTP 站点。应用服务器 `aliapp` 上的 [ACME 配置](deploy/aliapp-acme.conf) 和 [TLS 配置](deploy/aliapp-tls.conf) 将业务域名仅绑定到高带宽转发端口，将上传域名仅绑定到直连端口。两份配置作为独立文件放在 `/etc/nginx/conf.d/`。内网 IP 必须和实际网卡一致，变更实例时同步核对。内部转发端口只允许来自高带宽服务器的连接。
3. 部署顺序为先安装 ACME 配置、`nginx -t` 和平滑重载，再用现有 Certbot webroot `/var/lib/anwen-acme` 申请同时覆盖两个域名的证书，证书名为 `anwen-api.piuiq.com`。之后启用 TLS 配置并再次检查、重载。保留 `certbot-renew.timer` 和校验后重载 Nginx 的续期钩子。`application.conf` 和 `edge.conf` 仅适用于另建加密隧道、两个节点分别终止 TLS 的环境，不与当前配置混装。
4. 原件上传和迁移走应用服，原件预览下载仍走高带宽服务器，会产生下行流量。只有点击预览才下载，不在列表中预取。小程序通过业务入口提交资料 ID 和识别服务标记，接收识别全文及建议字段。代理不要缓存响应、记录请求体、Authorization、登录参数或识别全文。

## 微信体验版连接检查

用正式 AppID 登录[微信公众平台](https://mp.weixin.qq.com/)，在「开发管理 → 开发设置 → 服务器域名」分别填写表中的 request、uploadFile、downloadFile 三项。填写完整 HTTPS 地址，末尾不加路径、斜杠或端口。保持域名校验开启。微信拦截域名时，请求还没到达应用服务器，公网连通性测试无法发现这个问题。

上传体验版前，在仓库根目录执行[域名检查](check-domains.js)。检查使用应用服已有的凭证，调用微信的 `getwxadevinfo` 接口，只查询配置。退出码 0 表示三项都匹配，1 表示缺少登记，2 表示查询失败。

```sh
ssh -T aliapp '/opt/anwen/runtime/bin/node --env-file=/etc/anwen/archive.env -' < server/check-domains.js
```

修改后再次检查。微信服务端返回的配置与客户端正在使用的配置可能不同。若点击「重新读取」立即失败，按以下步骤核对。

1. 微信开发者工具中打开「详情 → 基本信息」，核对 AppID。再到「项目配置 → 域名信息」，点刷新图标，确认三项地址都已显示。保持合法域名校验开启。
2. 重新编译并验证登录、首页读取。若控制台仍提示域名不在列表中，核对报错中的完整地址和对应的域名类别。未登录请求返回 401 只能证明接口可达。
3. 如果之前的体验包在配置域名前上传，验证后更新体验版，核对微信显示的体验版标记。手机上退出旧实例，从体验版小程序码重新进入。不要删除小程序或清除存储，以免丢失尚未迁移的本机资料。

## 在广州应用服务器运行

当前部署在 `aliapp` 上，绑定的 RAM 角色名为 `ECS`。自定义策略 `AnwenHealthOSSStorage` 合并了 [原件策略](deploy/oss-policy.json) 和 [备份策略](deploy/backup-policy.json) 的两条授权。该角色可读、写、删除 `originals/v1/` 下的对象，只能向 `backups/v1/` 写入，不能列举 Bucket。高带宽服务器 `alifrp` 不使用此角色。迁移实例时核对角色绑定和两条资源路径，无需另行配置常驻 AccessKey。

1. 使用 Linux、Node.js 24 和非特权账号 `anwen`。部署目录示例为 `/opt/anwen`。systemd 单元使用独立的 `/opt/anwen/runtime/bin/node`，部署 Node 官方 Linux 发行包时先校验对应版本的 SHA-256 清单，确保 bin 目录加入安装依赖时的 PATH。保留 `server/`、`miniprogram/services/archive.js`、`miniprogram/services/dates.js`、`miniprogram/services/plans.js`、`miniprogram/services/storage-limits.js` 的相对位置。不要打包本机 node_modules、.env 或 data。创建只允许服务账号访问的持久目录 `/opt/anwen/server/data`。不要用空目录覆盖现有数据库。
2. 在同地域可达 OSS 内网的 ECS 上绑定 RAM 角色，允许实例访问 IMDSv2。给角色授予 [原件策略](deploy/oss-policy.json)，仅限 `anwen-health/originals/v1/`。保持 Bucket 私有并阻止公共访问。可参考[为 ECS 授予实例 RAM 角色](https://help.aliyun.com/zh/ecs/user-guide/attach-an-instance-ram-role-to-an-ecs-instance)，创建信任云服务器 ECS 的角色并授予自定义权限策略。SDK 使用临时凭证、HTTPS 和 V4 签名，区域 Endpoint 不带 Bucket 前缀。参见[阿里云实例角色说明](https://help.aliyun.com/zh/sdk/developer-reference/v2-manage-node-js-access-credentials)和 [OSS SDK 配置](https://help.aliyun.com/zh/oss/initialization-10)。
3. 在 `server/` 执行 `npm ci --omit=dev --ignore-scripts`。以 [.env.example](.env.example) 为模板，将生产配置放到 `/etc/anwen/archive.env`，仅 root 可读。核对正式 AppID，填写微信 AppSecret。用 `openssl rand -hex 32` 独立生成一次 ARCHIVE_KEY，安全地单独备份。**密钥丢失后无法读取档案和原件。** 不要把任何密钥发到聊天、前端或提交到仓库。
4. 使用 [anwen.service](deploy/anwen.service)，核对 Node 路径，安装至 `/etc/systemd/system/`，执行 `systemctl daemon-reload` 和 `systemctl enable --now anwen.service`。生产用 `STORAGE=oss`。单机开发可在独立目录设 `STORAGE=disk`、复制模板为 `server/.env` 并运行 `npm start`，仍需要微信登录配置。启动时校验密钥、存储类型和 AppID，不会自动切换后端。实例角色凭证在首次使用 OSS 时按需获取，暂未绑定时仍可操作就诊记录，原件操作会失败，绑定后下次请求会重新尝试。
5. 先用虚构样本验收，确认小程序用户隐私保护指引、授权流程、删除和备份保留策略后再开放真实资料。当前实现按一个应用进程、一个持久 SQLite 数据库设计。共享应用服务器上 systemd 内存上限为 768 MiB，上传与原件下载各限两个并发。不要用多个各有本地数据库的容器分别承接两个端口。

## 配置图片和 PDF 识别

- 将北京地域的百炼密钥写入服务端环境变量 `DASHSCOPE_API_KEY`。开发环境使用 `server/.env`，生产环境使用 `/etc/anwen/archive.env`，修改后重启服务。部署包不包含本机配置。密钥留空时识别返回 503，原件上传、预览和手工整理仍然可用。
- 应用服务器需能通过 HTTPS 访问 `dashscope.aliyuncs.com`。所有识别使用 [Qwen-OCR](https://help.aliyun.com/zh/model-studio/qwen-vl-ocr) 的 `qwen3.5-ocr`。
- 先部署服务端和共享的 `miniprogram/services/archive.js`，再发布小程序。每份新资料默认触发一次 `POST /v1/ocr/:id?provider=qwen`。首次使用和升级后直接进入小程序，保留用户在本机主动关闭自动识别的设置。重复文件、迁移资料不触发自动识别，支持在核对页主动识别。
- 服务端校验归属并解密原件，通过 Chat Completions 发送图片，通过 Responses API 发送整份 PDF。PDF 设置 `store: false`，使用实测可用的 `input_file.file_data` 传入 Base64 和固定文件名 `report.pdf`。该参数尚未在百炼的 Responses 文档列出。服务端不拆页、不转图、不创建临时文件或下载链接。原件内容和内嵌元数据会提交给模型，可能包含个人健康信息。不会额外发送原文件名、账号或档案信息。

## 数据生命周期

- 微信 [code2Session](https://developers.weixin.qq.com/miniprogram/dev/server/API/user-login/api_code2session.html) 在服务端交换身份，按账号分区。客户端仅在内存中保留两小时有效的登录令牌，过期后重新登录一次。服务端只保存令牌摘要。应用服务器需要出站访问微信接口。
- SQLite 保存用 AES-256-GCM 加密的就诊及资料索引。原件在应用服务器加密后写入 OSS，使用随机对象名。SQLite 的对象映射、大小、格式和过期时间等运行信息不做整库加密，主机和数据盘仍需访问控制。服务端可以解密原件进行预览与识别。
- 文件上传先校验头部和大小，再返回限当前账号、有效一小时的上传凭据。业务端提交凭据和字段后才写入档案。按账号和文件内容去重。每次写入检查索引版本，并发冲突时返回 409，需重新读取。不要用覆盖写解决冲突。
- [上传上限](../miniprogram/services/storage-limits.js)按原件大小计算，单文件最多 10 MiB，每个微信账号默认 500 MiB（邀请扩容最高 2.5 GiB，受邀另含 200 MiB，会员 20 GiB）、5000 个对象。包含已归档、待整理、最近删除和暂存原件。清理任务成功删除对象后释放空间。已有文件及会员到期后超额原件仍可读取，超额时不能新增。上传入口为 multipart 表单额外预留 64 KiB，不计入原件大小。邀请与虚拟支付会员配置见 [membership.md](../docs/miniprogram/membership.md)。
- 索引及业务请求体上限各 4 MiB。首次整批迁移最多 2000 条就诊与资料合计记录，须在首份上传凭据过期前完成。只对从未写入的云端档案开放，迁移覆盖待整理和回收站，逐份检查格式、大小。全部成功后才提交索引。旧目录只读，迁移后不会随云端删除而清除。
- 每分钟尝试清理未确认且过期的上传、重复上传和已永久删除的原件。失败保留待清理记录并重试。最近删除中的资料不会自动清空。启用 OSS 版本控制或保留策略前请重新核对删除行为。
- 原图支持 JPG、PNG，最多 2400 万像素。服务端一次处理一个识别请求，模型调用限时 50 秒，客户端断开时中止请求。模型返回原文和资料名称、类型、日期、医院、科室、检查或检验名称（`examName`）。多页 PDF 由模型综合提取，原文过长时可返回标注过的节选。应用校验字段，不从原文推断字段。全文不落库，建议可存入待核对草稿，最终归档需人工确认。识别失败不影响原件保存。

## 备份与恢复

**仅保留 OSS 原件无法重建就诊关系。** `aliapp` 的 [每日备份定时器](deploy/anwen-backup.timer) 调用 [备份服务](deploy/anwen-backup.service)，为 SQLite 索引生成加密快照，不复制原件。ECS 角色对备份目录有[写入权限](deploy/backup-policy.json)，清理由 OSS 执行。

广州 `anwen-health` 的生命周期规则 `anwen-index-backups-30d` 仅匹配 `backups/v1/` 前缀，包含末尾斜杠。快照在最后一次修改满 30 天后由 OSS 异步永久删除。该规则不清理碎片，不影响 `originals/v1/` 中的图片和 PDF。迁移时核对[生命周期规则](https://help.aliyun.com/zh/oss/user-guide/lifecycle-rules-based-on-the-last-modified-time)，避免将删除范围扩大到整个 Bucket。

将两个备份单元安装至 systemd 单元目录，执行 `systemctl daemon-reload` 和 `systemctl start anwen-backup.service` 生成一次快照。用 `journalctl -u anwen-backup.service -n 10` 检查运行结果，由管理员在 OSS 控制台确认新对象。快照使用 SQLite 在线备份，清除会话和临时上传记录后再次加密。当前备份操作在内存中处理整个索引，注意数据库增长和可用内存。

确认清理规则和服务器时区后，用 `systemctl enable --now anwen-backup.timer` 开启每日备份。定时器按北京时间每天 03:00 调度，并随机延迟最多 5 分钟。关机时错过的任务在下次启动时补跑一次。用 `systemctl list-timers anwen-backup.timer` 核对下次运行时间，用 `systemctl is-enabled anwen-backup.timer` 核对开机启动状态。

恢复时由有权限的管理员下载选定快照。在隔离环境运行 `node --env-file=/etc/anwen/archive.env backup.js unpack snapshot.bin restored.sqlite`，只会写到新文件。校验数据库完整性及对象映射，核对快照后发生的删除与新增。已从 OSS 删除的原件不能通过索引恢复，切勿直接恢复已删除的记录。先演练恢复再切换生产，停服并保留原数据库及 WAL 文件，使用原密钥和 AppID。隔离演练不要运行指向生产 Bucket 的清理任务。

## 验收

从仓库根目录运行下列测试。仅监听本机临时端口，模拟微信身份、OSS 和百炼，真实运行 SQLite、加密及 HTTP 上传。自动化测试不需要百炼密钥。

```sh
npm ci --prefix server --ignore-scripts
node --test Tests/miniprogram/*.test.js
npm test --prefix server
```

配置好本机 `server/.env` 后，可在仓库根目录执行 `npm run check:ocr --prefix server`。这会将公开封面 `miniprogram/assets/share-card.jpg` 发送给百炼一次，检查中文识别结果，不使用用户档案。

在应用服务器的项目根目录放置同一张公开封面后，可单独检查 OSS。以下命令会在私有 Bucket 中写入、读回、校验和删除一份加密的测试图片，无需百炼密钥。

```sh
cd /opt/anwen
runuser -u anwen -- /opt/anwen/runtime/bin/node server/check-oss.js
```

上线前检查错误入口返回 404，未登录的档案请求返回 401。登录后用虚构图片与 PDF 验证上传、归档、换机读取、预览、OCR、删除与恢复。通过微信开发者工具网络面板确认 multipart 只到上传域名，OSS 端只出现加密对象。核对应用服可用内存、磁盘、内网 OSS 读写、代理超时和备份恢复，避免在日志中输出样本内容。
