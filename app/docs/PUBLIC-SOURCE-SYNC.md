# 公开源码同步与版本索引（2026-12-22）

公开仓库 [`nishidsb/partner-execute-me`](https://github.com/nishidsb/partner-execute-me) 已同步至内部封版 `0.98.53-rc.64-g8ec8823-in6cfc3d40-b78`（应用版本 `0.98.53-rc.64`）。维护入口是仓库中的 `app/`；根目录只保留入口脚本、隐私守卫、许可证与公开说明。

## 版本范围

- 共 **74 个** `build/...` 标签，对应 b01–b78 中所有已封版源码快照。
- 本次在旧 `main` 上追加 **50 个**脱敏源码提交与 annotated tag（b27–b78），未改写旧历史，未移动旧标签。
- b08、b18 是未封版失败构建；b54 曾存在便携程序但没有封版 manifest；b56 只有不完整本地目录、没有便携 EXE。这四个编号不伪造源码标签。
- b33–b36 是隔离冒烟失败后被替代的封版候选，索引保留其真实失败状态，不推荐使用；最新封版是 b78。

逐版本阶段、来源提交、公开提交、输入摘要、私有产物摘要、工程检查与隔离冒烟摘要见 [`source-builds-20261222.json`](source-builds-20261222.json)；原始源码到公开源码的映射见 [`source-commit-map-20261222.json`](source-commit-map-20261222.json)。旧日期索引保留为历史。

公开快照做过隐私脱敏并位于 `app/` 子目录，因此公开提交哈希与本地原始提交不同；标签名里的 `g…` 标识原始构建来源，实际公开提交以索引为准。标签代表**脱敏源码快照**，不是私有 EXE 的逐字节可重建承诺。

## 仓库布局与运行关系

当前 Electron 程序只从 `app/` 运行与打包：

- 入口：`app/package.json` → `src/main/main.js`
- 主进程：`app/src/main/`
- 渲染层：`app/src/renderer/`
- 公共资源：`app/resources/`、`app/src/main/resources/`
- 测试与工具：`app/test/`、`app/tools/`、`app/scripts/`

根目录的 `src/`、`scripts/` 等早期独立 CLI 文件在旧标签里保留作历史存档，在本次 `main` 中已移除，避免与当前应用混淆。根 `package.json` 的命令均转发到 `app/`。

## 私有资源与密钥边界

公开仓库和公开 Release **不包含**：

- 自用 Spine 骨架、图集、贴图、动作、Spine 视频动作及私有角色形象素材；
- 私有 `figures`、`motions`、`screen/models`、`furn3d`、品牌图标或本地模型；
- API Key、OAuth/Cookie、用户配置、聊天、记忆、截图、日志或任何个人数据；
- 从私有工作树构建的 EXE/ASAR 或包含上述资源的旧便携包。

公开 `app/package.json` 与 `package-lock.json` 已移除 `@esotericsoftware/spine-*` 与 `spine-canvas-*`/`spine-webgl-*` 运行时依赖。源码中的可选适配层在无 Spine 运行时的公共构建里不会启用；公开包只提供 VRM、普通 GLB、静态立绘与示例形象包能力。

2026-12-22 复核确认：旧预发布 `backup-portable-b47-b70-20261221` 的本地便携 EXE 是从私有工作树打包，内嵌了 `resources/spine/` 与 `resources/spine-video/`。该 Release 及其标签引用已删除，GitHub 上不再保留这些二进制；本地 b70–b75 归档与 b76–b78 构建未上传。旧版本改由脱敏源码标签保留。

## 获取与构建

```powershell
git clone https://github.com/nishidsb/partner-execute-me.git
cd partner-execute-me
git tag --list 'build/*'
git switch --detach 'build/0.98.53-rc.64-g8ec8823-in6cfc3d40-b78'
cd app
npm ci
npm run libs
npm run smoke
```

当前 `main` 的公开干净构建：

```powershell
cd app
npm ci
npm run build:public
```

`build:public` 要求工作区干净，先运行公开版 `build-companion-libs.public.js`（只含 three/VRM，不含 Spine），再通过 [`tools/electron-builder.public.json`](../tools/electron-builder.public.json) 显式排除私有资源与 Spine 运行时，生成 `dist/Partner.execute.me-Portable-<version>.exe` 与 NSIS 安装包。公共构建使用独立版本号 `0.98.53-rc.64-public.1` 和公开 `appId`，不代表私有日常版的功能完整度。

## 公开验证与发布规则

- 每个新增源码快照通过 `test/privacy.test.js` 与改动 JS 的语法检查；最终公开树另做密钥/资源边界扫描。
- 公开历史扫描未发现当前配置中的任何真实 API Key、Fish Key 或远程 Token。
- 发布前确认：无私有 Spine 文件、无私有 EXE/ASAR、无真实密钥、无个人对话或绝对用户目录。
- Release 只附脱敏源码包、干净公共构建、校验和、版本索引与说明；不附私有构建或本机数据。
