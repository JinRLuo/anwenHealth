# 健康档案管家

面向个人用户的病历档案与用药管理应用。仓库同时保留微信原生小程序和 Sprint 0–1 阶段的 iOS 工程。

## 微信小程序

用微信开发者工具导入 [miniprogram](./miniprogram) 目录，已配置正式小程序的 AppID。微信聊天和相册可一次选择最多 9 份资料，也可以拍照添加。原件直传应用服务器，加密存入广州私有 OSS。业务接口和按需下载经高带宽服务器。首次使用可确认迁移旧档案，保留本机副本。

新上传的 JPG、PNG 和 PDF（含扫描件）会自动由 AI 识别并填入待整理草稿。图片和整份 PDF 原件都交给阿里云百炼 `qwen3.5-ocr`，单份上限 10 MB，PDF 最多识别 50 页。检查、检验名称与科室分别保存，归档后可按项目名搜索。识别全文不落库，识别失败仍可手动整理。

当前线上服务已切换为 [Java 后端（Spring Boot、MySQL、Redis）](./backend/README.md)，过渡期保留原 [Node.js 与 SQLite 说明](./server/README.md)供参考。新旧接口保持兼容，两个后端不可同时承接真实写入。

[开发与验证说明](./docs/miniprogram/development.md) · [功能和交互设计](./docs/miniprogram/README.md)

在仓库根目录运行 `node --test Tests/miniprogram/*.test.js` 可验证小程序，无需安装 npm 依赖。

## iOS 当前范围

- 单人、本地、免注册。
- 原件导入、处理状态、人工校对、归档与搜索。
- 用户确认值与 OCR/模型提议值严格分离。
- 云同步、家庭共享、HealthKit 读取、检验趋势和生成式医疗解释不属于首个开发纵切。

## 目录

```text
Sources/AnwenDomain       领域对象、状态机和不可变业务规则
Sources/AnwenApplication 用例边界、安全存储与日志协议
Tests                     核心规则回归测试
App                       SwiftUI App、App 单元测试和 UI 测试
docs/adr                  架构决策记录
docs/backlog              Sprint 验收清单
```

## iOS 平台基线

- 最低部署版本：iOS 17.0。
- 当前编译基线：Xcode 26.6、Swift 6.3.3、iOS 26.5 SDK。
- 当前主测试环境：iOS 26.5 Simulator，覆盖 iPhone 17 Pro 与 iPad Air 11-inch。
- iOS 26 专属 API 必须通过 `@available(iOS 26.0, *)` 隔离，并保留 iOS 17–25 回退路径。
- 工程不设置最高系统版本限制。iOS 27 目前按前向兼容设计；正式支持需在 Apple 提供 iOS 27 SDK 和 Runtime 后完成编译与回归测试。

详细决策见 [ADR 0004](./docs/adr/0004-ios-platform-support.md)。

## iOS 本机开发

确认工具链：

```bash
swift --version
xcodebuild -version
xcodebuild -showsdks
xcrun simctl list runtimes
```

核心包验证：

```bash
swift test
./scripts/verify-core-with-xcode-toolchain.sh
./scripts/check-privacy-logging.sh
```

App 构建和测试：

```bash
./scripts/verify-ios.sh

# 或直接指定目标：
xcodebuild \
  -project AnwenHealth.xcodeproj \
  -scheme AnwenHealth \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' \
  build

xcodebuild \
  -project AnwenHealth.xcodeproj \
  -scheme AnwenHealth \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' \
  test
```

产品基线见 [iOS病历管理应用_产品设计文档_v1.0.docx](./iOS病历管理应用_产品设计文档_v1.0.docx)。
