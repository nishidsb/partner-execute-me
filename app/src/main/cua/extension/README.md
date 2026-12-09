# Ryza Grounding Bridge（浏览器扩展）

给莱莎的**只读 DOM 观察桥**：装上之后，她在浏览器里点元素就从「看截图猜像素」
变成「点元素拿物理屏幕坐标」，点击成功率质变（0.52.5 第二批②，AIRI-COMPARE 决策）。

## 铁律

- **只读**：扩展只「看」DOM、报坐标，绝不点击/打字/改页面 —— 一切执行都在浏览器
  外面走 OS 级真实鼠标键盘（engine.js Win32），和没装扩展时的键鼠完全同一条路。
- 本地_only：只连 `ws://127.0.0.1:8713`，数据不出机器。
- 桥没连上时莱莎自动落回原像素路径，行为永不劣化。

## 安装（Chrome / Edge 通用，Edge 无需商店）

1. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）
2. 右上角打开「开发人员模式」
3. 点「加载解压缩的扩展」，选本目录（`extension/` 文件夹）
4. 完成。扩展会自动常连莱莎主进程（断线自动重连）

## 装上后怎么用（对莱莎说）

- 「看一下现在网页上有什么可以点」→ 她会 `read_page` 列出可交互元素清单
- 「点那个搜索框」→ 她用 `click { selector: '#kw' }` 直接点元素，不再猜像素

## 文件说明

| 文件 | world | 职责 |
|---|---|---|
| `manifest.json` | - | MV3 声明，权限最小化（activeTab/tabs/webNavigation，只读） |
| `content.js` | MAIN | 只读 DOM 观察 + 物理屏幕坐标换算 + css 回指 selector |
| `msg_bridge.js` | ISOLATED | 纯中继：chrome.runtime 消息 ↔ window.postMessage |
| `background.js` | SW | WS 常连主进程，命令白名单分发，断线指数退避重连 |

来源：骨架抄自 [AIRI](https://github.com/moeru-ai/airi)
`services/computer-use-mcp/chrome-extension/`（MIT），frame 偏移重建层被
content.js 的逐 frame 屏幕坐标换算替代（设计记录见 `E:\partnerdocument\AIRI-COMPARE.md`）。
