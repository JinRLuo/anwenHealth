# 健康档案管家 Java 后端

过渡期保留 [Node 版本](../server/README.md)。Java 版本使用 Java 21、Spring Boot、MyBatis-Plus、Spring JDBC、Flyway、MySQL 和 Redis。应用仍通过两个回环端口对接现有 Nginx。新建的 [Java CI](../.github/workflows/backend-java.yml) 只运行测试并打包，不会切换生产流量。

## 本机验证

在项目根目录运行。需要 Java 21、Maven 3.9、Node.js 24 和 Docker Compose。单独执行 `mvn -f backend/pom.xml test` 只运行无需数据库的规则测试。集成测试会清空 **本机 127.0.0.1:23306 的 anwen_test 测试库**，绝不能把该端口转发到其他数据库。

```sh
docker compose -f backend/compose.test.yml up -d --wait
ANWEN_INTEGRATION=true mvn -B -f backend/pom.xml verify
docker compose -f backend/compose.test.yml down -v
npm ci --prefix server --ignore-scripts
node --test Tests/miniprogram/*.test.js Tests/server/*.test.js
```

产物为 `backend/target/health-1.0.0.jar`。测试使用真实 MySQL、Redis、HTTP 和磁盘文件，模拟微信登录和模型。迁移样本由 [Node 脚本](src/test/legacy.cjs) 临时生成，覆盖旧库回读、旧格式原件解密、映射错误回滚以及拒绝重复导入。

## 存储和接口

- [表结构](src/main/resources/db/migration/V1__archive.sql)将就诊、资料按账号和记录 ID 分行加密。原件仍在私有 OSS 的 `originals/v1/` 下。保留原有 AppID、ARCHIVE_KEY、STORAGE 和对象 ID。业务表使用毫秒时间戳，金额单位为分。
- 档案写入会锁定账号行并检查 revision。409 需要客户端重新读取。暂存先预留容量，再向 OSS 写入，过期或永久删除的对象由定时任务清理。上传和下载各限两份，默认开启一个 OCR 执行槽以适应共享主机。
- Redis 只保存两小时有效的加密会话。键前缀为 `anwen:health:v1:session:`，令牌只以摘要出现在键中。Redis 重启丢失会话后，小程序收到 401 会重新登录。会话不会随 SQLite 数据导入。
- 旧版小程序仍可使用同步 `POST /v1/ocr/{doc}?provider=qwen`。新版登录响应的 `asyncOcr` 为真时，小程序在 importFile 上明确提交 `autoOcr=qwen`。资料和任务在同一事务内创建。重复文件和迁移资料不会自动入队。
- 对同一个 OCR 地址用 GET 或 DELETE 并携带 `?task=任务ID` 可查询或取消。后台每秒领取任务，运行租约为 180 秒，临时错误至多重试两次。只有未被用户修改的待整理资料会展示自动建议。原文最多保留 16 份两分钟的进程内预览，MySQL 只保存加密建议。已发往模型的请求无法保证撤回。
- `conditionalArchive` 表示支持 `X-Anwen-Revision`。无待处理任务且版本相同时只返回账号与空间信息。首次加载、后台任务待刷新和旧客户端仍返回完整索引。业务写入也保留完整响应，暂未改成分页或增量提交协议。

## 复用应用机上的数据库

[部署脚本](deploy/run.sh)使用现有 MySQL 和 Redis 容器所在网络的地址，服务容器走主机网络，两个 HTTP 监听都限定在 127.0.0.1。无需将数据库端口发布到公网。数据库容器重建或更换网络后重新运行脚本获取地址。测试用 Compose 配置只用于开发和 CI。

1. 在现有 MySQL 8 实例上为应用创建独立的 utf8mb4 库 `anwen_health` 和专用用户。Flyway 首次建表和后续迁移需要对应库的 DDL 权限。日常读写仅需该库权限。连接池最多使用 6 个连接。切勿复用其他应用的库、管理员凭据或测试库。
2. 在共享 Redis 配置中持久化专用 ACL 用户。授权范围限定在 `~anwen:health:v1:session:*` 和会话操作 GET、SET、PING，以及客户端握手所需的 HELLO、CLIENT SETINFO。验证重启后仍能登录。不要对共享 Redis 执行清库操作。
3. 将 [database.env.example](deploy/database.env.example) 的副本配置为 `/etc/anwen/database.env`，保留既有 `/etc/anwen/archive.env`。另在 `/etc/anwen/java-image.env` 中设 `JAVA_IMAGE` 指向主机已有的可信 Java 21 镜像。配置文件由 root 保管，密钥不进仓库。Docker env 文件使用不加引号的单行值。JAR 放置于 `/opt/anwen/java/health.jar`，同目录放置 run.sh。两者由 root 管理，JAR 允许 anwen 读取。
4. 在隔离库预演。使用独立的 Redis 凭据或实例、虚构样本和测试用配置。预演端口为 18787 和 18788。保持 `ANWEN_JOBS=false`，防止旧快照清理正在使用的 OSS 原件。该开关只停后台任务，**不会阻止 API 写入或同步识别**，预演环境不要接入外部流量。

## 数据迁移与切换

1. 先完成 MySQL 备份和隔离恢复演练。旧的 `anwen-backup.timer` 只覆盖 SQLite，无法备份 MySQL。备份范围包括新库全部表、独立保管的密钥和 OSS 原件保留策略。验证 MySQL 恢复后可读取原件，并检查共享实例的资源余量。
2. 正式迁移时暂停入口写入、支付回调及旧服务后台清理。使用 SQLite 在线备份 API 生成一致性快照，保留原库及 WAL。不要直接复制运行中数据库的主文件。将快照以只读方式提供给 anwen 用户，文件放在 `/opt/anwen/java/snapshot.sqlite`。
3. 在目标空库上，以配置好的 JAVA_IMAGE 运行 `bash /opt/anwen/java/run.sh import`。导入进程不监听端口，核对密钥绑定、解密索引，保留原 ID 和版本，并在单个事务中校验新库回读、原件映射、大小和格式。校验失败会回滚业务行。成功后拒绝再次导入。导入不会下载或重写任何 OSS 原件。
4. 安装 [systemd 单元](deploy/anwen-java.service)，先在预演端口启动并确认未登录的 GET /v1/account、POST /v1/upload 返回 401，错误入口返回 404。核对账号、就诊、资料、订单和邀请数量，用授权的测试账号抽查原件解密、预览、微信登录、支付沙箱、OCR 和删除恢复。核对小程序版本和部署流水线，避免原 Node 自动部署在切换后重新启动旧服务。
5. 仅在验证通过后通过 [cutover.sh](deploy/cutover.sh) 完成一次性切换：停止旧服务写入并停用 `anwen.service` 与旧 SQLite 备份，保持 Java 监听 `127.0.0.1:18787` / `18788` 且开启 `ANWEN_JOBS=true`、`ANWEN_PREVIEW=false`，将 Nginx 两个域名上游切到 Java 端口，写入 `/etc/anwen/java-live` 标记以防止旧 CI 重新部署 Node，并启用 `anwen-mysql-backup.timer` 与 `anwen-redis-acl.timer`。先观察响应耗时、错误率、内存、任务积压和计费，再决定是否提高 `OCR_WORKERS`。产生新写入后切勿直接切回旧 SQLite 库。
