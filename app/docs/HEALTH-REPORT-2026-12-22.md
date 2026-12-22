# Partner.execute(me); 项目体检报告

日期：2026-12-22（Asia/Shanghai）

体检对象：`0.98.53-rc.64` / `0.98.53-rc.64-g8ec8823-in6cfc3d40-b78`（源码提交 `8ec8823fc452c0989ac4f5cd7a826caad298cee7`）

环境：Windows x64、Node.js v24.21.0、npm 11.19.0、Git 2.55.0

本次整理只改了公开文档、根目录布局、公开依赖/打包配置与静态检查器 `tools/check-renderer-consts.js`；没有修改运行时业务逻辑。下面的失败均按实际结果记录，没有把局部通过写成“全套全绿”。

## 1. 结论摘要

- **静态接线通过**：`audit` 基线外新增 0；`wirecheck` 通过；`test:audit` 6/6。
- **冒烟通过**：修复静态检查器误报后，`npm run smoke` 全部通过；b78 隔离冒烟 18/18，外部模型/TTS 命中 0。
- **产物身份一致**：b78 便携 EXE、ASAR、包内 `build-info.json` 与封版 manifest 完全一致。
- **密钥未发现泄漏**：本机 3 个真实凭据值（4 个配置字段）在源码、本地历史、b78/b70 ASAR、完整 b78 解包目录与公开历史中精确命中均为 0。
- **私有 Spine 素材未留在公开面**：公开树/历史无素材文件；旧的公开预发布因 EXE 内嵌私有 Spine 资源已删除；公开依赖与公共构建配置已排除 Spine。
- **测试并非全绿**：直接 `npm test` 在 pretest 的 `tts-lifecycle` 失败并挂住；改为逐套件限时执行后，133 个主命令中 123 通过、10 失败；127 个 Node 测试汇总共 2155 项，2120 通过、31 失败、2 取消、2 跳过（另加 pretest）。

## 2. 构建与运行态

### b78 产物复核

| 项目 | 实际值 | 结果 |
| --- | --- | --- |
| 便携 EXE | 402,834,767 bytes；SHA-256 `539fddad3e9923d56a4e5139601e44ac3077a65fd5b7e803474fbfbc672fdd8e` | 与 manifest 一致 |
| `app.asar` | 433,330,046 bytes；SHA-256 `3eb063fdf7b9031d4af5b1cd0b9ffd9c2f87f8056889569569286fb2115848ad` | 与 manifest 一致 |
| 包内身份 | `appVersion=0.98.53-rc.64`、`buildId=…-b78`、`sourceCommit=8ec8823…`、`sourceDirty=false`、包版本一致 | 通过 |
| 封版检查记录 | 25 项 JS 语法检查 + `audit` + `wirecheck` + 定向测试，全部 exit 0 | 通过 |
| b78 隔离冒烟 | 18/18 断言通过；模型推理 0、TTS 0、被阻断外部请求 0、真实 overlay native cycle 通过 | 通过 |
| 安装回执 | 2026-12-22 20:18（+08:00）`runtime-verified`；快捷方式、开机项、便携进程/运行解包哈希与 manifest 一致；当时记录 4 个进程 | 已核验 |
| 重启恢复 | `rebootTested=false` | 未验证，需真实重启观察 |

运行态回执来自本地封版记录；本次没有重启系统、没有替换正在运行的日常版。

## 3. 静态检查与修复

初次执行 `npm run smoke` 在 `check-renderer-consts.js` 处失败，报 3 处“未定义调用”：

- `stageRunner.js` 的 `resolve`：单参数箭头函数 `resolve => …` 未被绑定收集。
- `stageWriting.js` 的 `beforeRequest`：对象字面量方法简写未被识别为定义。
- `smokeIsolation.js` 的 `recordCheck`：旧剥离器把模板字符串 `${proto}//${host}` 中的 `//` 误当行注释，吞掉了后续代码。

修复 `tools/check-renderer-consts.js`：改为单遍词法扫描，正确区分注释、引号、模板插值与正则字面量；补齐单参数箭头函数与对象方法简写的绑定识别。修复后：

- `node tools/check-renderer-consts.js`：通过。
- `npm run smoke`：jsdom 全部断言通过（遗留 UI 移除、桌宠结构、渲染入口、热区上报）。
- `npm run audit`：22 项既有基线，基线外新增 0。
- `npm run wirecheck`：通过。
- `npm run test:audit`：6/6。

## 4. 主测试套件逐项结果

直接运行 `npm test` 时，`pretest` 中 `test:tts-route` 9/9、`test:tts-cancellation` 28/28 通过；`test:tts-lifecycle` 出现多项失败后进程未退出（日志共记录 48 条失败标记、145 条通过标记，未产生最终汇总），导致主套件未开始。停止该挂起进程后，按 `package.json` 的 `test` 命令逐条执行，并给每条设置 180–300 秒超时：

- 主命令：**133 条**；通过 **123**、失败 **10**、超时 **0**。
- 含 Node 汇总的 **127** 个套件：`tests 2155 / pass 2120 / fail 31 / cancelled 2 / skipped 2`。
- 未出现超时；失败集中在以下套件：

| 套件 | 结果 | 观察到的主要失败 |
| --- | --- | --- |
| pretest `test:tts-lifecycle` | 失败并挂起 | 多项语音字幕/播放回执/批处理断言失败；已停止进程，日志保留 |
| `test:model` | 6/8 | 单轮 12 次屏幕操作熔断后收尾轮数（实际 6、期望 5）；连续 5 次工具失败说明缺失 |
| `test:assistant` | 66/71 | 5 项 mock 会话断言失败；实际回复带 `[mock] [历史消息·2026-12-22] …`，工具结果/中间轮文本/pet_say 合并未达预期 |
| `test:experiencememory` | 141/155 | 14 项失败：测试加载渲染层时 `Cannot find module '../shared/expression-presets'`，以及 source-bound 语音桥接/字幕门禁断言 |
| `test:projectsdayflow` | 124/125 | 阶段门测试 `ReferenceError: isCloudModelEndpoint is not defined` |
| `test:quietcocreate` | 22/23 | 安静模式下 `gameOn` 放行断言实际 false、期望 true |
| `test:inuse` | 7/8 | “presence 注入 inUse”断言失败 |
| `test:localthink` | 4/5 | 本地搭话关闭思考与 max_tokens 断言失败 |
| `test:r8action` | 9/10 | `pet.js` 动作派发点 11 处，测试登记表 8 处 |
| `test:r8cont` | 34/35 | `noteAssistantReply` 的 `!silentReply` 静态锁断言失败 |
| `test:m0-continuity` | 296/302（4 失败、2 取消） | blank 轮取消时序（2 项约 5 秒超时）、evo 角色捕获、feedback 宿主/持久化测试失败、R7-3 虚拟 72 小时回放“宿主失败不登记完成” |

其余 122 条主命令（含 `smoke`、`audit`、`wirecheck`、`test:memory` 69/69、`test:local-writing-grounding` 115/115、`test:figure*`、`test:vrm*`、`test:companion`、`test:cua`、`test:security`、`test:health`、`test:keys` 等）通过。完整逐套件日志与结构化结果仅保留在本地 `work/github-release-20261222/`，不随公开仓库上传。

## 5. API 密钥审计

审计只在本机内存中读取当前数据目录与已知历史数据目录的配置字段，不打印、不写盘任何真实值。共识别 3 个不同的真实凭据值、12 条配置来源（4 个字段 × 3 组配置副本）：

- `global.companion.apiKey` 与 `assistant.provider.apiKey`（同值）
- `global.companion.fishApiKey`
- `global.companion.remoteToken`

扫描结果：

| 范围 | 规模 | 真实凭据精确命中 |
| --- | --- | ---: |
| 本地受管文件 | 1330 个文件 | 0 |
| 本地未跟踪且未忽略文件 | 0 个 | 0 |
| 本地 Git 全对象历史 | 2081 个 blob | 0 |
| b78 `app.asar`（原始字节 + 2572 个文本条目） | 3414 条目 | 0 |
| b70 归档 `app.asar` | 3414 条目 / 2526 个文本条目 | 0 |
| b78 完整 `win-unpacked` | 185 个文件 / 767,764,942 bytes | 0（通用模式命中也为 0） |
| 公开仓库全历史（整理提交 `9227e47`） | 2358 个 blob | 0 |

通用模式（`sk-…`、GitHub PAT、Google API、Slack、AWS、私钥块、Bearer、赋值型密钥字面量）在本地命中 35 处，逐项核对为：项目文档/历史里的示例或事故描述、测试哨兵字面量、`selfsigned`/`sql.js` 第三方库字面量。公开历史 4 处命中为 `SENTINEL…` 与 `synthetic…` 测试夹具，不是真实凭据。未发现需要轮换的已泄漏 Key。

## 6. 私有 Spine 与公开边界

- 本地私有资源 `resources/spine/ryza/` 约 92.7 MB（7 个角色组）、`resources/spine-video/0008_01/` 约 210.7 MB（54 个文件），均被 `.gitignore` 忽略，从未进入本地 Git 跟踪。
- 私有 b78 `app.asar` 内含 `resources/spine/` 与 `resources/spine-video/` 共 98 个相关条目；归档 b70 `app.asar` 同样含 98 个条目。这是本地自用版的预期行为，也证明任何从私有树直接打出的 EXE 都不能上传。
- 旧公开预发布 `backup-portable-b47-b70-20261221`（Release ID `490790944`）含 23 个本地便携 EXE + 1 个清单，均为私有树构建。2026-12-22 已删除该 Release 及其标签引用；GitHub API 随后返回 404，公开 Release 列表为空。b47–b69 此前本地清理时仅备份在远端，删除后不再提供这些二进制；本地仍保留 b70–b75 归档与 b76–b78 构建。
- 公开源码树、公开历史与公共构建均不含 `.skel`、`.atlas`、`.vrma`、Spine 素材目录或私有 EXE/ASAR。
- 公开 `app/package.json` 与锁文件已移除 6 个 Spine 运行时依赖（锁文件相关条目 0）；`build-companion-libs.public.js` 只打包 three/VRM。
- 公开构建脚本 `tools/build-public-release.js` + `tools/electron-builder.public.json` 强制工作区干净、版本带 `-public.`、依赖中无 Spine 包，并再次用打包过滤排除 Spine 资源与运行时。
- `test/privacy.test.js` 扩展为四条守卫：本机用户名/工作区身份、真实对话特征、真实用户目录、私有素材与二进制产物。

## 7. 公开仓库同步与发布

- 公开仓库：`nishidsb/partner-execute-me`。
- 新增 b27–b78 共 50 个脱敏提交与 annotated tag；总封版标签 74 个；b08/b18/b54/b56 缺口如实记录。
- 根目录旧独立 CLI 与过期文档已从 `main` 移除；旧标签保留历史，根命令转发到 `app/`。
- 公开构建版本 `0.98.53-rc.64-public.1`；公共 Release 只提供干净构建、脱敏源码包、校验和、体检与版本索引。
- 公开历史每次快照均通过隐私守卫与改动 JS 语法检查；最终工作树另做密钥、私有路径、二进制与许可证依赖边界扫描。

## 8. 仍需真实使用观察

- 真实重启、长时间常驻、隔夜/跨日自然触发、真实麦克风/扬声器与 TTS 音质、真实全屏游戏与 AMD AFMF 兼容。
- 真实手机 VRM 触摸硬件、不同显卡/多屏/缩放组合的桌面层稳定性。
- 测试套件中上述 31 个失败项及 pretest 挂起需后续单独立项定位；本次只完成体检与公开整理，未宣称它们已修复。
