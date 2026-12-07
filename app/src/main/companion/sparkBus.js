/**
 * sparkBus — 她的「想说话/想行动」统一调度（0.53.0 第三批⑦）
 *
 * 信封骨架抄自 AIRI spark-notify/spark-command schema（packages/core-agent/src/agents/，MIT），
 * 裁剪为进程内轻量总线：不引 LLM 编排、不引 server 通道（AIRI-COMPARE §7 决策）。
 *
 * 解决的真问题（接线前现状）：
 *   - sleepQuiet 闭包在 index.js 定义 2 遍、autonomy.js 定义 3 遍
 *   - stageRunner 靠 3 个注入闭包拼闸（sleepQuiet||autonomyBusy||isBusy）
 *   - autonomy/watch/stage 各自为政查 busy/gameOn，「两个模块同时开口」类 bug 的土壤
 *
 * 设计纪律：
 *   - 全局闸（晚安静默/主人忙碌/全屏游戏）只在这里注册一处，所有出口共用
 *   - 活动占用（claim）：她同一时刻只做一件事；priority 高的可抢占低的
 *   - arbitrate() 是纯函数，单测锁死仲裁规则
 *   - 现有执行路径（sayNarration/stage 场景/autonomy 活动）不变——这里只管「能不能做」
 */
'use strict'

const PRIORITY_RANK = { critical: 4, high: 3, normal: 2, low: 1 }
const CLAIM_TTL_MS_DEFAULT = 15 * 60 * 1000 // 占用防泄漏：claim 忘了 release 也能自愈

/** 信封校验/补全。非法字段回默认值，永不 throw（闸口故障不能拦死她） */
function normalizeEnvelope (env) {
  const e = (env && typeof env === 'object') ? env : {}
  return {
    source: String(e.source || 'unknown').slice(0, 40),
    kind: e.kind === 'act' ? 'act' : 'speak',
    priority: PRIORITY_RANK[e.priority] ? e.priority : 'normal',
    interrupt: e.interrupt === 'force' ? 'force' : (e.interrupt === 'soft' ? 'soft' : false),
    intent: String(e.intent || '').slice(0, 80),
    note: String(e.note || '').slice(0, 300),
    ts: Number(e.ts) || Date.now()
  }
}

/**
 * 仲裁（纯函数，可单测）。
 * @param {object} env 已 normalize 的信封
 * @param {object} ctx { gates: {name:true(挡)}, claims: [{source, priority, at, ttlMs}] , now }
 * @returns {{ok:boolean, why:string}}
 */
function arbitrate (env, ctx) {
  const now = Number(ctx.now) || Date.now()
  const gates = ctx.gates || {}
  const claims = Array.isArray(ctx.claims) ? ctx.claims : []

  // ① critical（火警级）：越过一切闸与占用
  if (env.priority === 'critical') return { ok: true, why: 'critical' }

  // ② 全局闸：任何一道挡着都不过（she said goodnight / 主人正在用她 / 全屏游戏）
  for (const [name, blocked] of Object.entries(gates)) {
    if (blocked) return { ok: false, why: 'gate:' + name }
  }

  // ③ 活动占用：活着的 claim 视为占用中
  const live = claims.filter((c) => c && c.source && (now - (Number(c.at) || 0)) <= (Number(c.ttlMs) || CLAIM_TTL_MS_DEFAULT))
  if (!live.length) return { ok: true, why: 'free' }

  const top = live.reduce((a, b) => ((PRIORITY_RANK[b.priority] || 0) >= (PRIORITY_RANK[a.priority] || 0) ? b : a))
  const mine = PRIORITY_RANK[env.priority] || 0
  const theirs = PRIORITY_RANK[top.priority] || 0

  if (env.interrupt === 'force') return { ok: true, why: 'force-over:' + top.source }
  if (env.interrupt === 'soft' && mine > theirs) return { ok: true, why: 'soft-over:' + top.source }
  if (!env.interrupt && mine > theirs && top.priority === 'low') return { ok: true, why: 'over-low:' + top.source }

  return { ok: false, why: 'busy:' + top.source + ':' + top.priority }
}

function createSparkBus () {
  const gates = new Map()     // name → boolean（true=挡）
  const claims = new Map()    // source → {source, priority, intent, at, ttlMs}
  let seq = 0
  const recent = []           // 最近仲裁结果（诊断用，环形 50 条）

  function note (env, r) {
    recent.push({ ...env, ...r, n: ++seq })
    if (recent.length > 50) recent.shift()
  }

  return {
    /** 注册全局闸。fn 返回 true=挡。同名覆盖（收口一处） */
    registerGate (name, fn) { gates.set(String(name), typeof fn === 'function' ? fn : () => false) },
    unregisterGate (name) { gates.delete(String(name)) },

    /** 读一遍所有闸（异常闸按「不挡」处理：闸故障不能拦死她） */
    readGates () {
      const out = {}
      for (const [name, fn] of gates) {
        try { out[name] = !!fn() } catch { out[name] = false }
      }
      return out
    },

    /** 统一提交口：想说话/想行动都走这里。通过返回 ok，拒绝带 why（调用方可记日志/放弃） */
    submit (env) {
      const e = normalizeEnvelope(env)
      const r = arbitrate(e, { gates: this.readGates(), claims: [...claims.values()], now: Date.now() })
      note(e, r)
      if (r.ok && (e.kind === 'act' || e.interrupt)) {
        // 通过且是行动/抢占类：顺手占住（speak 类由执行方自行 claim，因为说话可并发于活动）
        if (e.kind === 'act') claims.set(e.source, { source: e.source, priority: e.priority, intent: e.intent, at: Date.now(), ttlMs: CLAIM_TTL_MS_DEFAULT })
        // force 抢占：挤掉被越过的占用
        if (e.interrupt === 'force') {
          for (const [src, c] of claims) {
            if (src !== e.source && (PRIORITY_RANK[e.priority] || 0) > (PRIORITY_RANK[c.priority] || 0)) claims.delete(src)
          }
        }
      }
      return r
    },

    /** 起场前占用（比 submit 更直接：我已经决定要做，给我占住） */
    claim (source, priority, opts = {}) {
      const e = normalizeEnvelope({ source, priority, kind: 'act', intent: opts.intent || '', interrupt: opts.interrupt || false })
      const r = arbitrate(e, { gates: this.readGates(), claims: [...claims.values()], now: Date.now() })
      note(e, r)
      if (!r.ok) return r
      claims.set(e.source, { source: e.source, priority: e.priority, intent: e.intent, at: Date.now(), ttlMs: Number(opts.ttlMs) || CLAIM_TTL_MS_DEFAULT })
      return r
    },

    release (source) { claims.delete(String(source)) },

    /** 她现在在干嘛（null=空闲） */
    current () {
      const now = Date.now()
      for (const c of claims.values()) {
        if (now - c.at <= c.ttlMs) return c
      }
      return null
    },

    /** 诊断 */
    status () {
      return {
        gates: this.readGates(),
        claims: [...claims.values()],
        current: this.current(),
        recent: recent.slice(-12)
      }
    },

    _reset () { gates.clear(); claims.clear(); recent.length = 0 } // 仅测试用
  }
}

const singleton = createSparkBus()
module.exports = { singleton, createSparkBus, arbitrate, normalizeEnvelope, PRIORITY_RANK, CLAIM_TTL_MS_DEFAULT }
