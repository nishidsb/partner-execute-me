'use strict'
/**
 * ipcRegister —— companion 分组 IPC 注册器（R1-4 从 companion/index.js 拆出）
 *
 * 原则：
 *  · 导入无副作用：不在 require() 时向 ipcMain 注册任何通道。
 *  · 幂等防重：多次调用 register() 只注册一次，后续安全返回 false。
 *  · 可清理：支持 unregister() 卸载全部已注册 handle/on 通道。
 *  · 分域端口：每组只接收该组需要的窄端口对象，不暴露全量可变 context。
 */
const fs = require('node:fs')
const path = require('node:path')

function registerMindHandlers (ipcMain, p) {
  ipcMain.handle('mind:snapshot', () => {
    try {
      const ws = p.workspaceDirFor(p.getChar()?.id)
      if (!ws) return { ok: false, error: '还没初始化好，稍后再试' }
      const s = p.getSelfMod()
      let growth = ''
      try { growth = fs.readFileSync(path.join(ws, 'self', 'growth.md'), 'utf8') } catch { }
      return {
        ok: true,
        charName: p.getChar()?.name || '',
        wsDir: ws,
        days: s.recentDays(ws, 7),
        growth,
        habits: s.getHabits(ws),
        tastes: s.getTastes(ws),
        state: s.getState(ws),
        today: s.dayStats(ws)
      }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:write-now', async () => {
    try { return await p.inner.writeDayDiary() } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:distill-now', async () => {
    try { return await p.inner.distill() } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:feedback', () => {
    try { return { ok: true, data: p.inner.overview() } } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:feedback-reset', () => {
    try {
      const r = p.inner.resetFeedback()
      if (r && r.ok && r.committed) {
        p.log('[inner] 情绪已清零（事件流与日记保留）' + (r.snapshotCommitted === false ? '；状态快照未保存' : ''))
      } else {
        p.log('[inner] 情绪清零未保存：' + (r && r.error || '提交未确认'))
      }
      return r
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:feedback-rollback', (_e, hours) => {
    try {
      const h = Math.max(0.1, Math.min(24 * 30, Number(hours) || 24))
      const r = p.inner.rollbackFeedback(Math.round(h * 3600 * 1000))
      if (r && r.ok && r.committed) {
        p.log('[inner] 状态已回滚到 ' + new Date(r.at).toLocaleString('zh-CN', { hour12: false }) +
          '（quiet=' + r.state.quiet.toFixed(2) + ' cold=' + r.state.cold.toFixed(2) + '）' +
          (r.snapshotCommitted === false ? '；状态快照未保存' : ''))
      } else {
        p.log('[inner] 回滚失败：' + (r && r.error === 'no-snapshot' ? '那个时间点没有快照' : r && r.error || '提交未确认'))
      }
      return r
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:curiosity', () => {
    try {
      const st = p.getCuriosity().status()
      const log2 = p.inner.selfLog(6)
      return {
        ok: true,
        data: Object.assign({}, st, {
          recent: log2.map((e) => ({ at: Number(e.t) || 0, text: String(e.text || '') })).reverse(),
          judge: (() => { try { return p.inner.judgeStatus() } catch { return null } })()
        })
      }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:recall', (_e, q, k) => {
    try {
      const hits = p.inner.searchDays(String(q || ''), Number(k) || 5)
      const ws = p.workspaceDirFor(p.getChar()?.id)
      const s = p.getSelfMod()
      return { ok: true, hits: hits.map((h) => Object.assign({}, h, { text: ws ? s.readDay(ws, h.date).slice(0, 600) : '' })) }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:dream-now', async () => {
    try { return await p.dreamRun('manual') } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('autonomy:status', () => {
    try { return p.getAutonomyStatus() } catch { return null }
  })
  ipcMain.handle('autonomy:run-now', async () => {
    try { return await p.runAutonomyNow() } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:dream-status', () => {
    const ws = p.getCurWsDir()
    if (!ws) return { ok: false }
    const st = p.self.getState(ws) || {}
    const items = p.review.load(ws)
    return {
      ok: true,
      lastDream: st.lastDream || '',
      lastDreamAt: Number(st.lastDreamAt) || 0,
      dreaming: p.isDreaming(),
      pending: p.review.pending(items).length,
      autoApprove: p.cfg().dreamAutoApprove === true
    }
  })
  ipcMain.handle('mind:review-list', () => {
    const ws = p.getCurWsDir()
    if (!ws) return { ok: false, pending: [], recent: [] }
    const items = p.review.load(ws)
    return { ok: true, pending: p.review.pending(items), recent: p.review.recent(items, 12) }
  })
  ipcMain.handle('mind:review-decide', (_e, id, action) => {
    try {
      const ws = p.getCurWsDir()
      if (!ws) return { ok: false, error: 'no-ws' }
      const scope = Object.freeze({ workspace: ws, roleId: p.curRoleId() })
      const loaded = p.review.loadReceipt(scope.workspace)
      if (!loaded.ok) return { ok: false, error: loaded.reason || 'review-read-failed' }
      let items = loaded.items
      const retry = action === 'approve' ? items.find(row => row.id === String(id || '') && row.status === 'approved' && ['memory', 'persona'].includes(row.kind) && row.memorySourceRequired === 1) : null
      const d = retry ? { items, item: retry } : p.review.decide(items, String(id || ''), action === 'approve' ? 'approve' : 'reject')
      items = d.items
      let applied = false
      let failure = ''
      if (d.item && action === 'approve') {
        d.item.applyAttempt = { status: 'started', at: Date.now(), key: d.item.key }
        p.review.save(scope.workspace, items)
        const receipt = p.applyReviewItem(d.item, scope)
        if (receipt?.ok === true && receipt.committed === true) {
          items = p.review.markApplied(items, d.item.id, receipt.before || []).items
          d.item.applyAttempt = { ...d.item.applyAttempt, status: 'committed' }
          d.item.projectionKind = receipt.projectionKind || d.item.kind
          applied = true
        } else {
          failure = receipt?.reason || 'commit-unconfirmed'
          d.item.applyAttempt = { ...d.item.applyAttempt, status: 'not-committed', reason: failure, uncertain: receipt?.uncertain === true }
        }
      }
      p.review.save(scope.workspace, items)
      p.log('[review] ' + (action === 'approve' ? '批准' : '拒绝') + ' #' + String(id || '') + (applied ? '（已落地）' : ''))
      return { ok: !failure, applied, ...(failure ? { error: failure } : {}) }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:review-rollback', (_e, id) => {
    try {
      const ws = p.getCurWsDir()
      if (!ws) return { ok: false, error: 'no-ws' }
      const items = p.review.load(ws)
      const r = p.review.rollback(items, String(id || ''), Date.now(), { workspace: ws, roleId: p.curRoleId() })
      if (r.item) p.review.save(ws, r.items)
      p.log('[review] 回滚 #' + String(id || '') + (r.error ? ' 失败: ' + r.error : ' 成功'))
      return { ok: !r.error, error: r.error }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:ut-list', () => {
    try { return { ok: true, tools: p.getUserTools().list() } }
    catch (err) { return { ok: false, error: err && err.message, tools: [] } }
  })
  ipcMain.handle('mind:ut-decide', (_e, name, action) => {
    try {
      const ut = p.getUserTools()
      const n = String(name || '')
      if (action === 'enable') return ut.deploy(n)
      if (action === 'disable') return ut.undeploy(n)
      if (action === 'delete') return ut.remove(n)
      if (action === 'log') return { ok: true, runs: ut.runLog(n, 5) }
      return { ok: false, error: '未知操作 ' + action }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
}

function registerWatchAndPetHandlers (ipcMain, p) {
  ipcMain.handle('watch:status', () => p.getWatch().status())
  ipcMain.handle('watch:patch', (_e, patch) => {
    const next = p.getWatch().patch(patch || {})
    return { ok: true, config: next }
  })
  ipcMain.on('pet:anim-report', (_e, d) => {
    const charId = String((d && d.charId) || '')
    const list = Array.isArray(d && d.list) ? d.list.slice(0, 300) : []
    if (!charId) return
    p.updateAnimCache(charId, list)
    p.log('[pet] 动作清单 ' + charId + ' → ' + list.length + ' 个')
  })
  ipcMain.handle('companion:alarm-list', () => p.getAlarms().list())
  ipcMain.handle('companion:alarm-add', (_e, a) => p.getAlarms().add(a || {}))
  ipcMain.handle('companion:alarm-del', (_e, id) => p.getAlarms().remove(id))
  ipcMain.handle('companion:alarm-toggle', (_e, id, on) => p.getAlarms().setEnabled(id, !!on))
  ipcMain.handle('pet:anim-list', async () => {
    const ch = p.character.get()
    p.markAnimRequested()
    p.bcast('pet:cmd', { kind: 'anim-list' })
    await new Promise((r) => setTimeout(r, 600))
    const cache = p.getAnimCache()
    const fresh = cache.charId && ch && cache.charId === ch.id
    return { ok: true, charId: ch ? ch.id : '', list: fresh ? cache.list : [], stale: !fresh }
  })
  ipcMain.handle('pet:anim-play', (_e, name) => {
    const n = String(name || '').slice(0, 120)
    if (!n) return { ok: false, error: '没有动作名' }
    p.bcast('pet:cmd', { kind: 'anim-play', name: n })
    return { ok: true }
  })
  ipcMain.handle('pet:set-paused', (_e, on) => {
    const next = !!on
    p.patchCfg({ petPaused: next })
    try { p.pet.setPaused(next) } catch { }
    p.bcast('pet:config', { petPaused: next })
    return next
  })
}

function registerProfileAndHealthHandlers (ipcMain, p) {
  ipcMain.handle('profile:status', () => {
    try { return { ok: true, ...p.getProfile().status({ wsDir: p.getCurWsDir() }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:collect', async (_e, opts) => {
    try {
      const prof = p.getProfile()
      const wsDir = p.getCurWsDir()
      if (!wsDir) return { ok: false, error: '还没拿到角色工作区' }
      const c = p.cfg()
      const days = Math.max(1, Math.min(90, Number((opts && opts.days) || c.pcProfileDays) || 14))
      return await prof.runCollect({ wsDir, days, force: true, log: p.log })
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:read', (_e, section) => {
    try {
      const text = p.getProfile().readSection(p.getCurWsDir(), section)
      return { ok: !!text, text }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:clear', () => {
    try {
      const r = p.getProfile().clear({ wsDir: p.getCurWsDir() })
      p.log('[profile] 已清空画像档案（删除 ' + r.removed + ' 个文件）')
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('keys:clear', () => {
    try {
      const r = p.getKeys().clearAll()
      p.log('[keys] 已清空输入记录（删除 ' + r.files + ' 个文件）')
      return { ok: true, removed: r.files }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:log', (_e, entry) => {
    try {
      const h = p.getHealth()
      const r = h.record(Object.assign({ source: 'settings' }, entry || {}))
      if (r.ok) {
        try { h.writeSummary(p.getCurWsDir(), { days: 14 }) } catch { }
        p.log('[health] 设置页记录 ' + r.entry.date)
      }
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:list', (_e, days) => {
    try { return { ok: true, rows: p.getHealth().list({ days: Math.max(1, Math.min(365, Number(days) || 30)) }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:stats', (_e, days) => {
    try { return { ok: true, ...p.getHealth().stats({ days: Math.max(1, Math.min(365, Number(days) || 14)) }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:clear', () => {
    try {
      const r = p.getHealth().clear()
      p.log('[health] 已清空全部健康记录')
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })
}

function registerScreenTextHandlers (ipcMain, p) {
  ipcMain.handle('screentext:status', () => {
    try { return { ok: true, ...p.screenText.status(), peek: p.screenText.peek() } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('screentext:start', () => {
    try {
      p.attachScreenText()
      p.patchCfg({ screenTextOn: true })
      const r = p.screenText.start()
      if (!r.ok) return r
      return { ok: true, status: p.screenText.status() }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('screentext:stop', () => {
    try {
      const wasOn = p.screenText.status().on
      p.patchCfg({ screenTextOn: false })
      if (wasOn && p.screenText.status().on) p.screenText.stop('手动')
      return { ok: true, status: p.screenText.status() }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('screentext:rect', (_e, rect) => {
    try {
      const w = Math.round(Number(rect && rect.w) || 0)
      const h = Math.round(Number(rect && rect.h) || 0)
      if (w < 40 || h < 12) return { ok: false, error: '框太小了（至少 40×12）' }
      const r = { x: Math.round(Number(rect.x) || 0), y: Math.round(Number(rect.y) || 0), w, h }
      p.patchCfg({ screenTextRect: r })
      return { ok: true, rect: r }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('screentext:once', async () => {
    try { return await p.screenText.once() } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('screentext:pick', () => new Promise((resolve) => {
    try {
      p.pickScreenTextRect((rect) => {
        if (!rect) return resolve({ ok: false, error: '没框（或者框太小）' })
        p.patchCfg({ screenTextRect: rect })
        resolve({ ok: true, rect })
      })
    } catch (e) { resolve({ ok: false, error: e.message }) }
  }))
}

function registerSettingsAndStatsHandlers (ipcMain, p) {
  ipcMain.handle('companion:init', () => ({
    characters: p.character.list(),
    history: p.character.history(p.character.get().id),
    settings: p.settingsView()
  }))
  ipcMain.handle('companion:settings', () => p.settingsView())
  ipcMain.handle('companion:interact-stats', () => p.getInteractStats())
  ipcMain.handle('companion:models', async (_e, baseUrl, apiKey) => p.llm.listModels({ baseUrl, apiKey }))
  ipcMain.handle('companion:local-llm-probe', async () => {
    p.applyLocalLlm()
    await p.localLlm.probe({ force: true })
    return p.localLlm.stats()
  })
  ipcMain.handle('companion:patch-settings', (_e, patch) => p.patchSettings(patch))
  ipcMain.handle('companion:fish-voices', async () => {
    const c = p.cfg()
    try {
      return { ok: true, voices: await p.tts.listFishVoices(c.fishApiKey || c.ttsApiKey || c.apiKey) }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })
  ipcMain.handle('companion:win', (_e, action) => p.windowAction(action))
}

function registerCharacterMemoryAndBackupHandlers (ipcMain, p) {
  ipcMain.handle('companion:memory-list', () => {
    const id = p.character.get().id
    p.migrateLegacyMemory(id)
    const facts = (p.memoryFacts(id) || []).slice(-120).reverse()
    return facts.map((f) => ({ seq: f.seq, cat: f.cat, text: f.text, date: f.date, importance: f.importance, source: f.source }))
  })
  ipcMain.handle('companion:memory-del', (_e, seq) => {
    try { return p.memoryRemoveBySeq(p.character.get().id, seq) } catch { return false }
  })
  ipcMain.handle('companion:set-active', (_e, id) => {
    const nc = p.switchChar(id)
    return { char: nc, history: p.character.history(id) }
  })
  ipcMain.handle('companion:save-character', (_e, char) => {
    p.character.upsert(char)
    const nc = p.character.get(char.id)
    p.pet.refresh(nc)
    try { if (nc && p.character.get().id === nc.id) p.syncUserProfile() } catch { }
    return nc
  })
  ipcMain.handle('companion:new-character', (_e, name) => {
    const id = p.character.newId(name || 'char')
    const char = { ...JSON.parse(JSON.stringify(p.character.get())), id, name: name || '新角色', worldBook: [], createdAt: Date.now() }
    p.character.upsert(char)
    return char
  })
  ipcMain.handle('companion:del-character', (_e, id) => {
    const chars = p.character.list()
    if (chars.length <= 1) return false
    p.character.remove(id)
    p.pet.refresh(p.character.get())
    return true
  })
  ipcMain.handle('companion:import-asset', async (_e, charId, kind) => {
    const filters = kind === 'vrm'
      ? [{ name: '3D 模型', extensions: ['vrm', 'glb'] }]
      : kind === 'spine'
        ? [{ name: 'Spine', extensions: ['skel', 'json', 'atlas', 'png'] }]
        : [{ name: '图片', extensions: ['png', 'webp', 'jpg', 'gif'] }]
    const props = kind === 'spine' ? ['openFile', 'multiSelections'] : ['openFile']
    const r = await p.dialog.showOpenDialog(p.getWin(), { filters, properties: props })
    if (r.canceled || !r.filePaths.length) return kind === 'spine' ? [] : ''
    if (kind !== 'spine') return p.character.importAsset(charId, r.filePaths[0])
    const picked = r.filePaths.map((x) => path.normalize(x))
    const stemOf = (x) => path.basename(x).replace(/\.(atlas|skel|json|png)$/i, '')
    const isSpineExt = (x) => /\.(atlas|skel|json|png)$/i.test(x)
    const stems = [...new Set(picked.filter(isSpineExt).map(stemOf))]
    for (const stem of stems) {
      const dir = path.dirname(picked.find((x) => isSpineExt(x) && stemOf(x) === stem))
      for (const ext of ['.atlas', '.skel', '.json', '.png']) {
        const cand = path.join(dir, stem + ext)
        if (!picked.some((x) => x.toLowerCase() === cand.toLowerCase()) && fs.existsSync(cand)) picked.push(cand)
      }
    }
    return picked.map((x) => p.character.importAsset(charId, x))
  })
  ipcMain.handle('companion:asset-url', (_e, urlPath) => p.character.assetUrl(urlPath))
  ipcMain.handle('companion:asset-data', (_e, filePath) => {
    try {
      const abs = String(filePath || '').replace(/\\/g, '/')
      if (!/^[a-zA-Z]:\//.test(abs) || !fs.existsSync(abs)) return null
      const ext = (abs.match(/\.([a-z0-9]+)$/i) || [])[1] || ''
      const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext.toLowerCase()]
      if (!mime) return null
      return 'data:' + mime + ';base64,' + fs.readFileSync(abs).toString('base64')
    } catch (e) {
      p.log('[companion] asset-data 失败:', e && e.message)
      return null
    }
  })
  ipcMain.handle('companion:log-image', (_e, name, dataUrl) => {
    try {
      const b64 = String(dataUrl || '').replace(/^data:image\/\w+;base64,/, '')
      if (!b64) return null
      const dir = path.join(p.getUserDataPath(), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, String(name || 'frame').replace(/[^\w.-]/g, '_'))
      fs.writeFileSync(file, Buffer.from(b64, 'base64'))
      p.log('[companion] 画面已保存:', file)
      return file
    } catch (e) {
      p.log('[companion] log-image 失败:', e && e.message)
      return null
    }
  })
  ipcMain.handle('companion:clear-history', (_e, id) => { p.character.saveHistory(id || p.character.get().id, []); return true })

  function readCompanionJson (rel, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(p.getUserDataPath(), 'companion', rel), 'utf8')) } catch { return fallback }
  }
  function writeCompanionJson (rel, data) {
    const file = path.join(p.getUserDataPath(), 'companion', rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 1), 'utf8')
  }
  ipcMain.handle('companion:export-backup', async () => {
    try {
      const r = await p.dialog.showSaveDialog(p.getWin(), {
        title: '导出 AuraDesk 全部设置（含 API Key，请妥善保管）',
        defaultPath: 'AuraDesk-backup-' + new Date().toISOString().slice(0, 10) + '.json',
        filters: [{ name: 'AuraDesk 备份', extensions: ['json'] }]
      })
      if (r.canceled || !r.filePath) return { ok: false, message: '' }
      const characters = readCompanionJson('characters.json', [])
      const backup = {
        app: 'AuraDesk', kind: 'full-backup', exportedAt: new Date().toISOString(),
        config: p.getStore().get(),
        characters,
        histories: {}, memories: {}
      }
      for (const ch of characters) {
        backup.histories[ch.id] = readCompanionJson(ch.id + '/history.json', [])
        backup.memories[ch.id] = readCompanionJson(ch.id + '/memory.json', {})
      }
      fs.writeFileSync(r.filePath, JSON.stringify(backup, null, 1), 'utf8')
      p.log('[companion] 备份已导出:', r.filePath)
      return { ok: true, path: r.filePath }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })
  ipcMain.handle('companion:import-backup', async () => {
    try {
      const r = await p.dialog.showOpenDialog(p.getWin(), {
        title: '从备份文件导入（覆盖当前全部设置与角色数据）',
        filters: [{ name: 'AuraDesk 备份', extensions: ['json'] }],
        properties: ['openFile']
      })
      if (r.canceled || !r.filePaths.length) return { ok: false, message: '' }
      const backup = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))
      if (backup.app !== 'AuraDesk' || backup.kind !== 'full-backup') {
        return { ok: false, message: '不是有效的 AuraDesk 备份文件' }
      }
      if (backup.config) p.getStore().replace(backup.config)
      if (Array.isArray(backup.characters)) {
        writeCompanionJson('characters.json', backup.characters)
        for (const ch of backup.characters) {
          if (backup.histories && backup.histories[ch.id]) writeCompanionJson(ch.id + '/history.json', backup.histories[ch.id])
          if (backup.memories && backup.memories[ch.id]) writeCompanionJson(ch.id + '/memory.json', backup.memories[ch.id])
        }
      }
      p.log('[companion] 备份已导入:', r.filePaths[0])
      setTimeout(() => { p.relaunchApp() }, 1500)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })
}

function registerChatStudyHearAsrHandlers (ipcMain, p) {
  ipcMain.handle('companion:send', (_e, text) => {
    const t = String(text || '').trim()
    if (!t) return false
    const c = p.cfg()
    if (!c.apiBaseUrl || !c.apiModel) {
      p.send('companion:error', { seq: Date.now(), message: '还没有配置 AI 服务：打开设置 → AI，填入 API 地址与模型（本地模型填 http://127.0.0.1:11434/v1 这类端点即可）' })
      return false
    }
    p.handleMessage(p.character.get(), t)
    return true
  })
  ipcMain.handle('companion:stop', () => { p.stopCurrentGeneration(); p.cancelSpeech('user-stop'); return true })
  ipcMain.handle('companion:composing', () => { try { return p.onComposeBackchannel() } catch { return false } })
  ipcMain.handle('study:start', () => p.studyStart())
  ipcMain.handle('study:stop', () => p.studyStop())
  ipcMain.handle('study:status', () => p.studyStatus())
  ipcMain.handle('companion:hear-state', () => {
    const on = p.cfg().hearOn !== false
    p.hear.configure({ on })
    const hs = String(p.cfg().hearSource || 'auto')
    return { on, source: hs === 'sys' || hs === 'mic' ? hs : 'auto' }
  })
  let hearLastLogAt = 0
  ipcMain.on('overlay:hear-sample', (_e, f) => {
    try {
      const on = p.cfg().hearOn !== false
      p.hear.configure({ on })
      if (!on) return
      if (p.hear.ingest(f) && !p.getHearFirstLogged()) {
        p.setHearFirstLogged(true)
        p.log('[hear] 首条听觉样本进来了（耳朵已工作，特征=响度/频段/起伏）')
      }
      const nowT = Date.now()
      if (nowT - hearLastLogAt > 60 * 1000) {
        hearLastLogAt = nowT
        const d = p.hear.describe()
        if (d.ok) p.log('[hear] 此刻听感：' + d.text)
      }
    } catch (err) {
      p.log('[hear] 样本处理失败：' + (err && err.message))
    }
  })
  ipcMain.handle('companion:transcribe', async (_e, base64, mime, pcmB64, via) => {
    return p.transcribe(base64, mime, pcmB64, via)
  })
}

function createIpcRegistrar ({
  ipcMain: rawIpc,
  mind,
  settings,
  watchAndPet,
  profileAndHealth,
  screenTextDomain,
  characterAndBackup,
  chatStudyHearAsr,
  afterGroups
} = {}) {
  let registered = false
  const handledChannels = []
  const listeners = []

  function register () {
    if (registered || !rawIpc) return false
    const ipcMain = {
      handle: (channel, fn) => {
        handledChannels.push(channel)
        return rawIpc.handle(channel, fn)
      },
      on: (channel, fn) => {
        listeners.push([channel, fn])
        return rawIpc.on(channel, fn)
      }
    }
    if (mind) registerMindHandlers(ipcMain, mind)
    if (settings) registerSettingsAndStatsHandlers(ipcMain, settings)
    if (watchAndPet) registerWatchAndPetHandlers(ipcMain, watchAndPet)
    if (profileAndHealth) registerProfileAndHealthHandlers(ipcMain, profileAndHealth)
    if (screenTextDomain) registerScreenTextHandlers(ipcMain, screenTextDomain)
    if (characterAndBackup) registerCharacterMemoryAndBackupHandlers(ipcMain, characterAndBackup)
    if (chatStudyHearAsr) registerChatStudyHearAsrHandlers(ipcMain, chatStudyHearAsr)
    if (typeof afterGroups === 'function') afterGroups(ipcMain)
    registered = true
    return true
  }

  function unregister () {
    if (!registered || !rawIpc) return false
    for (const ch of handledChannels.splice(0)) {
      try { rawIpc.removeHandler?.(ch) } catch { }
    }
    for (const [ch, fn] of listeners.splice(0)) {
      try {
        if (typeof rawIpc.removeListener === 'function') rawIpc.removeListener(ch, fn)
        else if (typeof rawIpc.off === 'function') rawIpc.off(ch, fn)
      } catch { }
    }
    registered = false
    return true
  }

  return {
    register,
    unregister,
    isRegistered: () => registered
  }
}

module.exports = { createIpcRegistrar }
