'use strict'
// 临时探针：打印 Electron 眼里的显示器 id 与布局，验证 id 跨重启是否漂移
const { app, screen } = require('electron')
app.whenReady().then(() => {
  const primary = screen.getPrimaryDisplay()
  const all = screen.getAllDisplays()
  for (const d of all) {
    const tag = d.id === primary.id ? ' [主屏]' : ''
    console.log(`id=${d.id}${tag} bounds=(${d.bounds.x},${d.bounds.y},${d.bounds.width}x${d.bounds.height}) workArea=(${d.workArea.x},${d.workArea.y},${d.workArea.width}x${d.workArea.height})`)
  }
  app.quit()
})
