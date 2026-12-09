# 构建输入规则与私有/生成物说明

本文受版本管理，定义不在 Git 中跟踪但影响实际打包或运行功能的构建输入类别、用途、获取/生成方式与核对规则。本文不记录任何密钥、凭据或个人绝对路径。

## 1. 输入分类与规则表

| 相对路径标识 | 类别 | 是否入库 | 打包必需性 | 用途与获取/生成方式 |
|---|---|---|---|---|
| `build/icon.ico` | 应用图标 | 否（本机私有品牌资源） | **必需** | Windows 可执行文件与安装包图标；打包前必须存在且非空 |
| `src/renderer/companion/libs.js` | 前端第三方 Bundle | 否（确定性生成物） | **必需** | `three` + `@pixiv/three-vrm` + `@esotericsoftware/spine-canvas` 的 IIFE 打包产物（`window.AuraLibs`）；由已入库的 `tools/companion-libs-entry.js`、`tools/build-companion-libs.js` 与 `package-lock.json` 经 `npm run libs` 生成，打包前校验生成字节摘要一致 |
| `src/main/resources/input-source-win.exe` | 原生辅助程序 | 否（编译产物） | **必需**（`asarUnpack`） | 可信在场/输入观测原生子进程；由已入库的 `src/main/resources/input-source-win.cpp` 经 `npm run build:input-source` 编译生成 |
| `resources/desktop-vision-guard-win.exe` | 原生辅助程序 | 否（编译产物） | **必需**（`asarUnpack`） | 桌面视觉守卫原生子进程；由已入库的 `resources/desktop-vision-guard-win.cs` 经本机 Windows `csc.exe` 编译生成 |
| `resources/screen/models/` | 本地推理模型 | 否（外部大体积二进制） | 可选功能（`asarUnpack`） | 陪看屏幕字幕本地 PP-OCRv6 ONNX 检测/识别模型；缺失时仅影响本地屏幕 OCR，不影响主聊天与桌宠主链 |
| `src/renderer/overlay/assets/furn3d/` | 解包私有 3D 资产 | 否（本机私有资产） | 可选增强 | 桌面 3D 家具 glTF/bin 与贴图，仅留在本机合法自用范围；缺失或加载失败时由 `pet.furn3dReport` 自动降级到右下角平面兜底 |
| `resources/figures/`、`resources/spine/`、`resources/spine-video/`、`resources/motions/` | 角色形象/动作私有资产 | 否（本机私有资产） | 可选增强 | 本机自用角色形象包、Spine 骨架/视频与 VRMA 动作资源；留在本机合法自用范围，不入库、不公开分发 |
| `node_modules/`（含 `koffi`、`@koromix`） | 本地锁定依赖 | 否（包管理器目录） | **必需** | 由已入库的 `package.json` 与 `package-lock.json` 锁定；`asarUnpack` 解包原生模块 |

## 2. 自动核对与内容寻址清单

1. 每次候选构建前，由 `node tools/build-inputs.js` 自动扫描上述路径与 `package.json` 的 `build.files` / `build.asarUnpack` 规则：
   - 核对 `src/renderer/companion/libs.js`：若缺失则按已提交入口和 `package-lock.json` 构建；若已存在则与内存 `esbuild` 产物做 SHA-256 比对，确保无静默漂移且不污染受管源码。
   - 核对全部**必需**输入是否存在且可读；任一必需项缺失立即中止构建并列出缺失路径标识。
2. 工具在已忽略目录 `work/local-delivery-experience-1/build-inputs/` 下输出不入库的机器清单 `inputs-<shortDigest>.json`：
   - 记录各项相对路径标识、类别、必需性、文件数、字节数、内容 SHA-256（目录按排序后的相对路径 + 文件 SHA-256 聚合）、生成来源及缺失列表；
   - 不写入个人绝对路径、环境变量或任何用户配置/记忆；
   - 以规范化条目计算总 `inputsDigest`（SHA-256）。相同资产集直接复用已有 `inputs-<shortDigest>.json`，仅在资产变化时写入新文件；
   - `inputsDigest` 前 8 位拼入候选 `buildId`（`in<8hex>`），保证即使同一源码 commit 搭配不同资源输入也拥有不同的 `buildId`。

## 3. 可追溯性口径

本机制确保每次候选测试包的**源码 commit、锁定依赖、生成物来源与本地私有输入摘要均可追溯**。因 Electron/Windows 打包时间戳与本机私有资产未做跨机逐字节一致性证明，交付说明仅称“源码与构建输入可追溯”，不声称逐字节可复现构建。
