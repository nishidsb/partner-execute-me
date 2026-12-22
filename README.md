# Partner.execute(me);

> **当前公开版本：`0.98.53-rc.64-public.1`**
>
> 对应内部封版：`0.98.53-rc.64-g8ec8823-in6cfc3d40-b78`
>
> 最近检查：**2026-12-22** · [完整体检报告](app/docs/HEALTH-REPORT-2026-12-22.md) · [全部封版索引](app/docs/source-builds-20261222.json)

一款 Windows 桌面 **AI 伙伴**：住在多屏桌面上的角色 + 有长期记忆、能主动陪伴、能动手帮忙的助手核心。名字致敬 Mili 的歌曲《world.execute(me);》，项目与 Mili 及其发行方无隶属关系。

项目采用 MIT 协议开源。公开仓库只包含**脱敏源码、合成测试、公共资源和干净公共构建**，不包含开发者的自用角色素材、Spine 资源、本机配置、聊天记忆或任何 API 密钥。

---

## 当前状态

当前 `rc.64 / b78` 已通过静态接线、渲染层冒烟和隔离冒烟，产物身份与封版 manifest 一致；完整测试仍有既有失败，未宣称全套全绿。逐项检查结果、密钥审计和已知问题统一记录在[体检报告](app/docs/HEALTH-REPORT-2026-12-22.md)，README 只保留入口。

---

## 程序更新与 GitHub 目录的关系

当前 Electron 程序是一个整体应用，**运行和打包入口都在 `app/`**：

- `app/package.json` → `src/main/main.js` 是唯一主入口。
- 打包只收集 `app/src/**`、`app/resources/**` 与生产依赖；不会读取仓库根目录的旧源码。
- 程序当前**没有内置自动更新器**（未引入 `electron-updater`/更新源）。升级方式是退出旧版、替换/安装新的可执行文件；GitHub 上的源码目录不是运行时热更新通道。
- 仓库根目录只保留公开入口命令、隐私守卫、README、CHANGELOG、LICENSE 和 `.gitignore`。早期独立 CLI 副本已从当前 `main` 移除，历史标签中仍可找回。
- GitHub Release 提供干净公共构建与校验文件；所有历史封版通过 `build/...` 标签归档，详见[版本索引](app/docs/source-builds-20261222.json)。

---

## 下载与安装

最新公开 Release：[`v0.98.53-rc.64-public.1`](https://github.com/nishidsb/partner-execute-me/releases/tag/v0.98.53-rc.64-public.1)

- 干净公共便携版：`Partner.execute.me-Portable-0.98.53-rc.64-public.1.exe`
- 干净公共安装版：`Partner.execute.me-Setup-0.98.53-rc.64-public.1.exe`
- `SHA256SUMS.txt`、版本索引、体检摘要与脱敏源码包一并附在 Release。
- 公共版**不含 Spine 运行时与自用 Spine 素材**，只提供 VRM、普通 GLB、静态立绘、示例形象包等公开能力；不承诺与开发者私有日常版功能等价。

首次使用：启动后在「设置 → 模型」填写自己的 OpenAI 兼容接口地址、API Key 与模型名；密钥只写入本机数据目录，不随仓库或安装包分发。

数据目录：

- 安装版默认 `%APPDATA%\ryza-assistant-app\`
- 便携版默认 `<便携程序所在目录>\data\`
- 记忆、聊天、配置、日志与模型均只保存在本机；卸载默认不删除数据。

---

## 当前能力

### 桌面伙伴

- 多屏透明桌面层、置顶/让位/热区穿透、拖动缩放、点击与触摸反应。
- VRM 0.x/1.0 与普通 GLB、静态立绘、声明式示例形象包；程序化呼吸、眨眼、口型与动作池。
- 全屏游戏/视频自动收起与退出恢复；游戏模式缩小、静音、弹幕/气泡切换；可配置游戏名单。
- 桌宠气泡与悬停输入条、快捷说话/打字热键、托盘菜单、OBS 本地透明帧输出。

### 助手与陪伴

- OpenAI 兼容、Anthropic、Gemini、ChatGPT 等模型接入与本地/云端路由；流式回复、工具调用与结果收据。
- 多角色、独立会话与长期记忆、记忆修订/替代、检索注入、用户画像、事实与来源约束、跨日连续性与主动回忆。
- 主动陪伴、需求/情绪/精力、自主活动、计划、写作与材料约束、延迟回来、安静/专注/游戏时段让位。
- 本地 LLM 路由、本地/云端 TTS 与 ASR、Fish Audio、GPT-SoVITS、语音取消与播放回执、字幕同步。
- 桌面理解：屏幕截图/本地 OCR、活动感知、学习陪伴与学习账本、提醒/闹钟、健康提醒、日程与项目材料。

### 电脑操作与外部连接

- CUA 电脑操作：截图、点击、输入、窗口、滚动等，独立 worker、用户输入让位、动作确认与坐标校验。
- 独立输入源、QQ/NapCat 接入、Bilibili 陪伴、FF14 查询、Steam/Epic/开始菜单游戏库、远程访问、世界/插件扩展接口。

---

## 仓库结构

```text
.
├─ package.json                 # 公开入口命令（转发到 app/）
├─ test/privacy.test.js         # 身份、对话、目录、私有素材四类公开守卫
├─ CHANGELOG.md
├─ app/
│  ├─ package.json              # 公开版本与依赖（无 Spine 运行时）
│  ├─ package-lock.json
│  ├─ src/main/                 # 主进程：companion / assistant / cua / im / profile / world …
│  ├─ src/renderer/             # overlay 桌宠、companion 设置/聊天、stage、dress、ghost …
│  ├─ src/preload/              # contextBridge 白名单
│  ├─ src/shared/、src/assistant/
│  ├─ resources/                # 仅公共资源；私有素材目录被忽略且公共构建显式排除
│  ├─ tools/                    # 构建、审计、冒烟、公共发布脚本
│  ├─ test/                     # 合成回归测试
│  └─ docs/                     # 体检、同步、构建输入、测试说明
└─ .github/                     # 可选：公开 Release 说明（如存在）
```

---

## 开发、构建与测试

要求 Windows x64、Node.js ≥ 20（本次体检使用 Node 24.21.0、npm 11.19.0、Git 2.55.0）。

```powershell
npm --prefix app ci          # 安装公共锁定依赖（不含 Spine 运行时）
npm --prefix app run libs    # 生成公共渲染层 bundle（three + three-vrm）
npm --prefix app start       # 开发运行
npm --prefix app run smoke   # 渲染层静态检查 + jsdom 冒烟
npm --prefix app run audit
npm --prefix app run wirecheck
npm --prefix app test        # 完整套件入口（注意已知 tts-lifecycle 问题）
```

干净公共发布构建（要求公开工作区干净）：

```powershell
npm --prefix app run build:public
```

脚本先运行 `build-companion-libs.public.js`，再以 `tools/electron-builder.public.json` 显式排除 `resources/spine*`、`resources/motions*`、`resources/figures`、`resources/screen/models`、`node_modules/@esotericsoftware` 与 `spine-*` 运行时，产出便携版与 NSIS 安装包到 `app/dist/`。构建信息写入包内 `build-info.json`，使用独立公共版本号与 `appId`。

---

## 隐私与素材边界（重要）

- **绝不上传**：`app/resources/spine/`、`app/resources/spine-video/`、`app/resources/motions/`、`app/resources/figures/`、`app/resources/screen/models/`、`furn3d`、`build/icon.ico`、本机模型、`data/`、`config.json`、`*.pem`、日志、截图、聊天/记忆、私有工作记录。
- 公开依赖不包含 `@esotericsoftware/spine-*`、`spine-canvas-*`、`spine-webgl-*`；公共打包配置同时做路径排除，防止误把本地忽略目录打进安装包。
- `test/privacy.test.js` 会扫描整个公开工作区，发现本机用户名、真实对话特征、绝对用户目录、私有 Spine/角色素材、模型或 `.exe/.dll/.asar/.skel/.atlas/.vrma` 等二进制即失败。
- 密钥只从运行环境、设置页或本机数据目录读取；源码默认空值，不内置任何真实 Key。提交前应运行公开隐私守卫与独立的密钥/资源扫描。
- 旧的 `backup-portable-b47-b70-20261221` 预发布因便携包内嵌私有 Spine 资源已被删除；任何私有构建都不再上传到 GitHub。

---

## 版本归档与回退

```powershell
git clone https://github.com/nishidsb/partner-execute-me.git
cd partner-execute-me
git tag --list 'build/*'
git switch --detach 'build/0.98.53-rc.64-g8ec8823-in6cfc3d40-b78'
cd app
npm ci
```

共 74 个封版源码标签（b01–b78 中所有已封版构建）。b08、b18、b54、b56 未封版，不伪造标签。公开提交因脱敏和 `app/` 路径前缀与本地提交不同，映射与验证状态见 [`source-builds-20261222.json`](app/docs/source-builds-20261222.json)、[`source-commit-map-20261222.json`](app/docs/source-commit-map-20261222.json) 和 [`PUBLIC-SOURCE-SYNC.md`](app/docs/PUBLIC-SOURCE-SYNC.md)。

---

## 已知限制

- 公共版不提供 Spine 运行时/素材；私有日常版中的自用 Spine 角色能力不随开源包分发。
- `.gltf`（外置 bin/贴图）、`.fbx`、`.pmx` 不直接导入；PMX 需离线转 VRM/GLB。
- Live2D 未实现；部分桌面/游戏功能依赖 Windows API、本机游戏、外部模型、TTS、NapCat 等环境，离线测试使用 stub，不代表真实服务连通性。
- Electron/Chromium 在受限沙箱或异常 GPU 驱动下可能出现 GPU 进程问题；正常桌面环境与具体硬件仍需实机验证。
- 自动化隔离冒烟不等于真实重启、真实全屏游戏、真实麦克风/扬声器与长期陪伴验收。

---

## 许可与致谢

- 项目代码：MIT，见 [LICENSE](LICENSE)。
- 第三方：Electron、three.js、@pixiv/three-vrm、esbuild、koffi、sherpa-onnx、sql.js、jsdom 等，遵循各自许可证；公开依赖清单见 `package-lock.json`。
- 独立输入参考 `dsh-independent-input`（MIT），光标素材遵循原项目 NOTICE；第三方来源与许可证不因本项目 MIT 而改变。
- 名称与视觉语言致敬 Mili《world.execute(me);》，无隶属或背书关系。
