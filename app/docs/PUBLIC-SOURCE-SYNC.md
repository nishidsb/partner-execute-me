# 2026-12-12 公开源码同步与版本回退

维护中的应用源码已同步至 `0.98.53-rc.14`，应用入口为仓库中的 `app/`。原 GitHub 历史和既有标签保留，本次以普通提交追加封版源码快照。

## 版本身份

- 最新通过工程检查、独立源码/候选审阅及隔离冒烟的封版源码：`0.98.53-rc.14-g6d6dcaf-in7858acb7-b26`。这不替代真实日常使用验收。
- 同步时登记的本地日常运行版：`0.98.53-rc.10-gdf40052-ina074b51f-b14`。
- 共保留 24 个 `build/…` 标签。b08、b18 是未封版失败构建，不凭空增加标签；历史失败、中间候选和已替代版本保留诚实状态，不作为推荐版。
- b16 是 N1 修复验收版，b22 是 N2 验收版，b25 是 N3 验收版。b15、b17、b19–b21、b23–b24 的历史问题或中间状态保留。

版本、阶段、原始/公开提交、输入摘要、原私有程序大小和 SHA256，以及工程检查和隔离冒烟摘要见 [构建索引](source-builds-20261212.json)。原始源码到公开源码的关系见 [提交映射](source-commit-map-20261212.json)。旧日期的索引与映射文件继续保留。

公开源码做了隐私处理并位于 `app/` 子目录，所以公开提交哈希与本地原始提交不同。标签名中的 `g…` 标识原构建来源，实际公开提交以索引为准。b16 起按每个封版源码建立独立公开快照；同源的 b19/b20 共用同一公开提交。索引中的 SHA256 用于辨认本地私有程序，GitHub 未发布这些程序或私有素材。

## 获取历史源码

```powershell
git clone https://github.com/nishidsb/partner-execute-me.git
cd partner-execute-me
git tag --list 'build/*'
git switch --detach 'build/0.98.53-rc.14-g6d6dcaf-in7858acb7-b26'
cd app
npm ci
```

公开副本可恢复应用代码，私有角色资产、品牌图标、本地模型和个人用户数据需要在本机另行保留。构建输入见 [BUILD-INPUTS.md](BUILD-INPUTS.md)，不声称可逐字节重建私有便携程序。需要不含 Spine 运行时的公开 bundle 时，可在 `app/` 中执行 `node tools/build-companion-libs.public.js`；完整运行时仍受其自身授权约束。

## 公开范围与验证

仅同步应用源码、锁文件、合成测试及白名单构建摘要。不包含聊天、长期记忆、配置、凭据、截图、音频、原始运行日志、本地开发交接文档、私有角色素材、解包工具或私有安装包。`test/fixtures/writing-09840/` 及其 `writing-claim-review.test.js` 依赖私人实际材料，仅留本机；公开测试命令继续移除此入口。依赖其他私人证据的既有公开测试在材料缺失时明确跳过。

本次公开验证：每个新增快照的隐私守卫 3/3 及相关 JS 语法检查通过；最终公开应用 audit、wirecheck 通过；N2 完整定向 7 文件 141/141；N3 定向 53 文件 509/509（仅排除未公开的私人证据用例 `writing-claim-review.test.js`）；N4 完整定向 36 文件 460/460。没有重新宣称完整总测试全绿。公开树不带 `node_modules`，本地验证通过进程级 `NODE_PATH` 复用已安装的 npm 依赖；native self-test helper 从公开 C++ 源码执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/build-input-source.ps1` 生成，只作为忽略的本地测试产物，不上传 EXE。

新增提交的所有文件对象另做隐私扫描，原始检查日志仅在本地交付区保留。真实 8 小时自然隔夜惦记与新稳定前缀累计至少 30 轮自然缓存观察，仍待真实日常使用验收。基线 `test:memory` 的既有 68/69 局限不改写为全绿。
