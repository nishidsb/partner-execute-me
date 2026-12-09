'use strict'
/**
 * studyCoordinator —— 学习监督编排域（R1-2 从 companion/index.js 拆出）
 *
 * 原则：
 *  · 导入无副作用：不创建定时器、不碰磁盘。
 *  · 原 owner 不变：studySess、studyTimer、watchSt、studyLedger 仍由宿主与原模块持有，
 *    本模块只接收显式 getter/命令端口，保持 start/stop/peek 的先后顺序。
 */

function createStudyCoordinator ({
  study,
  studyWatch,
  cfg,
  patchCfg,
  getStudySess,
  setStudySess,
  getWatchSt,
  startStudyTimer,
  stopStudyTimer,
  watchBegin,
  watchEnd,
  watchOnce,
  studyTrayPoke,
  studySpeak,
  studyEndMemory,
  ledgerSummary,
  getScreenCount = () => 1,
  log = () => { }
} = {}) {
  function status () {
    const sess = getStudySess()
    if (!study.active(sess)) return { active: false }
    const watchSt = getWatchSt()
    const w = watchSt && watchSt.on ? studyWatch : null
    return {
      active: true,
      phase: sess.phase,
      round: sess.round,
      rounds: sess.rounds,
      lenMin: sess.lenMin,
      brkMin: sess.brkMin,
      auto: !!sess.auto,
      minsInRound: Math.max(0, Math.round((Date.now() - sess.roundStartedAt) / 60000)),
      /* 0.45.68 监督契约（只有说好要学才有） */
      supervise: !!(watchSt && watchSt.on),
      goal: watchSt && watchSt.on ? watchSt.goal : '',
      heat: watchSt && watchSt.on ? Math.round(watchSt.heat) : 0,
      mood: w ? studyWatch.levelOf(watchSt.heat) : 'off',
      strikes: watchSt && watchSt.on ? watchSt.strikes : 0,
      sulking: w ? studyWatch.sulking(watchSt, Date.now()) : false,
      ledger: w ? studyWatch.report(watchSt, Date.now()) : '',
      /* 0.45.69：今天的账（含不在学习模式时的历史场次）+ 补时策略 + 申论字数开关 */
      today: ledgerSummary(),
      penaltyMin: watchSt && watchSt.on ? Math.round(Number(watchSt.penaltyAdded) || 0) : 0,
      penaltyPer: watchSt ? Number(watchSt.penaltyPer) || 0 : 0,
      targetMin: watchSt && watchSt.on ? Math.round(Number(watchSt.targetMin) || 0) : 0,
      essayOn: !!(watchSt && watchSt.essayOn),
      essayWords: watchSt ? Number(watchSt.essayWords) || 0 : 0,
      screens: (() => { try { return getScreenCount() } catch { return 1 } })()
    }
  }

  /** 开启学习会话（托盘/工具/IPC 三个入口都到这；自动模式也走这，opts.auto=true） */
  async function start (opts) {
    const c = cfg()
    if (c.studyOn === false) return { ok: false, reason: 'off' }
    if (!c.apiBaseUrl || !c.apiModel) return { ok: false, reason: 'no-api' }
    if (study.active(getStudySess())) return { ok: false, reason: 'already', state: status() }
    const o = opts || {}
    // 目标说一次就记住（下次问「学什么」她不会失忆）
    if (o.goal && String(o.goal).trim()) {
      try { patchCfg({ studyGoal: studyWatch.normGoal(o.goal) }) } catch { }
    }
    const st = study.start(c, undefined, o)
    setStudySess(st)
    startStudyTimer()
    watchBegin({
      goal: o.goal || c.studyGoal || o.sceneLabel || '',
      targetMin: o.targetMin || st.lenMin * st.rounds,
      auto: !!st.auto,
      sceneLabel: o.sceneLabel || ''
    })
    studyTrayPoke()
    log('[study] 学习会话开始（' + st.lenMin + ' 分钟 × ' + st.rounds + ' 轮，休 ' + st.brkMin +
      (st.auto ? '，自动模式（带监督）' : '，监督模式') + '）')
    await studySpeak(st.auto ? 'auto_start' : 'start', st)
    return { ok: true, state: status() }
  }

  /** 结束（silent=true 时不说话：比如设置里直接关掉开关） */
  async function stop (silent, opts) {
    const curSess = getStudySess()
    const watchSt = getWatchSt()
    if (!study.active(curSess)) {
      // 会话已经没了但契约还挂着（比如重启/异常）：一并收掉，别留个幽灵监督
      if (watchSt && watchSt.on) watchEnd(silent)
      return { ok: false, reason: 'not-active' }
    }
    const st = study.stop(curSess)
    st.away = !!(opts && opts.away)                // 0.45.71 人根本不在 → 不落「陪了一场」的假记忆
    const wasKind = st.auto ? 'auto_quit' : st.say   // 自动模式的收场话术不一样（轻声不吵）
    setStudySess(st)
    stopStudyTimer()
    watchEnd(silent, { quiet: st.away })           // 0.45.68 收账（人不在时记忆不落）
    studyTrayPoke()
    log('[study] 学习会话结束（第 ' + st.round + ' 轮进行到 ' + Math.round((Date.now() - st.roundStartedAt) / 60000) + ' 分钟）')
    studyEndMemory(st)                             // 0.45.12 陪学经历默认沉淀
    if (!silent) await studySpeak(wasKind, st)
    return { ok: true, state: status() }
  }

  async function tool (name, args) {
    const a = args || {}
    if (name === 'study_start') {
      const r = await start({ goal: a.goal, targetMin: a.minutes })
      if (!r.ok) {
        if (r.reason === 'off') return '学习模式开关还没打开（设置 → 学习模式）'
        if (r.reason === 'no-api') return '还没配置 AI 服务，开不了学习模式'
        if (r.reason === 'already') return '已经在陪他学习了（第 ' + ((r.state && r.state.round) || 1) + ' 轮）'
        return '没能开启学习模式'
      }
      const st = r.state || {}
      return '学习监督已开启' + (a.goal ? '（目标记下了：' + String(a.goal) + '）' : '（他没说具体学什么，开场可以问一句）') +
        '。你会不定时自己看一眼他的屏幕（**主屏副屏都看**）：在学就安静陪着，在玩先说一句小生气，一直不改会彻底生气。' +
        '这场学习会记账：抽查看到什么、被抓几次、补了多少时间' +
        (st.targetMin ? '，目标 ' + st.targetMin + ' 分钟' : '') +
        '——以后他问「我今天学了多久」，你要答得出真数字，不许含糊。'
    }
    if (name === 'study_peek') {
      const r = await watchOnce('他让我看')
      if (!r) return '这一眼没看清（截屏失败或判定不出来）——别编，就说没看清'
      const seen = ({ study: '他在学', fun: '他在玩', unsure: '看不清他在干嘛', away: '他不在电脑前（黑屏/锁屏）', idle: '他没在学，也不是在玩' })[r.verdict] || '看不清'
      return '你看到了：' + seen + '。你现在的情绪等级：' + (r.level || '未知') +
        '（这次' + (r.kind ? '已经说了一句' : '没说话') + '）'
    }
    if (name === 'study_stop') {
      const r = await stop(false)
      if (!r.ok) return '现在没有进行中的学习会话'
      return '已结束学习模式，记得温柔收场'
    }
    throw new Error('未知的学习工具: ' + name)
  }

  return { start, stop, status, tool }
}

module.exports = { createStudyCoordinator }
