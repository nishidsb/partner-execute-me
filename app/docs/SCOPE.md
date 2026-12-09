# Ryza Assistant 功能精简清单（v0.3.0 · 阶段一）

产品范围锁定三层：**桌面伙伴 → 有记忆的 AI 角色 → 个人助手**。
以下清单基于逐文件依赖核查（非文件名推断），AuraDesk 原安装/配置/数据未动。

## 保留（三层目标必需）

| 模块 | 位置 | 说明 |
|---|---|---|
| 透明桌面层窗口体系 | main.js overlay | 多屏/置底/穿透/遮挡对抗，桌宠的载体 |
| 桌宠渲染与交互 | renderer/overlay/pet.js | Spine 4.x×4 / VRM / 立绘 / Fallback；触摸反应、视线跟踪、拖动缩放 |
| 气泡+悬停输入条 | pet.js | AI 对话入口（已改接助手核心） |
| 热区动态穿透 | app.js | v0.3.38 架构，保留 |
| 缩放/壁纸调暗/低配模式 | app.js + 设置页 | 第一层显示质量 |
| **AI 助手核心** | src/assistant/core | 会话/多角色/记忆/世界书/语言守卫/工具（v0.2.0 接入） |
| **助手聊天窗** | renderer/assistant | 角色切换/记忆面板/模型配置 |
| 角色资产与语音基础设施 | main/companion/{pet,character,tts}.js | 角色素材加载 + TTS 反应语 + ASR 捕捉（第二层语音联动复用） |
| 托盘/快捷键/开机自启/GPU watchdog | main.js | 常驻运行必需 |
| EDID 稳定显示配置 | store.js + main.js | 多屏配置跨重启一致 |

## 改造（本轮完成）

| 项 | 改造内容 |
|---|---|
| 桌面层 app.js | 1737 行 → 150 行：只留缩放/壁纸/热区/提示/启动 |
| overlay index.html | 只留桌宠舞台/气泡/输入条/提示 |
| 气泡 AI 对话 | `companion:send` 旧管线 → `assistant:send` 助手核心（多角色+记忆生效于气泡聊天） |
| main.js | 1509 → 747 行：摘除 9 个遗留模块接线与 20+ 个遗留 IPC |
| 设置页 | 移除「资源库/音乐」两视图与边缘任务条/卡片布局开关，留显示器+全局 |
| 旧伴侣聊天窗 | 入口移除（createWindow 空壳转跳助手聊天），模块保留为资产/语音基础设施 |
| 冒烟测试 | 重写为精简桌面层断言（遗留 UI 移除验证 + 桌宠结构 + 穿透链路） |

## 移除（文件已删，产品功能不存在）

| 功能 | 文件 |
|---|---|
| 游戏卡片/卡片任务栏/窗口切换 | main/launcher.js |
| 边缘任务条 | main/edgebar.js、renderer/edgebar/、preload/edgebar.js |
| 游戏库/音乐库/歌词/封面/SMTC/开始菜单扫描 | main/library.js、main/lyrics.js、main/icons.js、main/sources/* |
| 旧伴侣聊天 UI | renderer/companion/、preload/companion.js |
| 弃用的独立桌宠窗口实验 | renderer/pet/ |
| 对应 smoke 测试 | tools/smoke-{settings,empty,live,wall}.js |

## 不做（明确排除）

独立插件市场、多智能体系统、社交/云端账号、团队协作、工作流平台，以及其它 AuraDesk 残留方向。

## 阶段路线

- **阶段一（本版 0.3.0）**：精简+稳定桌面伙伴 ✅
- **阶段二**：有记忆的 AI 角色——情绪→动画/表情联动、角色素材管理 UI、记忆编辑增强
- **阶段三**：个人助手——文件处理/应用操作/任务调度/可选后台运行（助手核心 tools 体系扩展）
