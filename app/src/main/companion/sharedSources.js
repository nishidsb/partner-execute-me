'use strict'
/**
 * sharedSources —— 素材入口的场景选源表（0.92.0 阶段 B / PC04）
 *
 * 实锤（任务书 P2）：chatter 暂离期已撤独立 activity/hear/voice 输入，但 sharedBlock
 * 仍整块喂给模型——里面含陪看白板（实时字幕）、电脑画像（今日实时）、刚瞥见的画面
 * （实时观察）、「她一直在旁边」（共处时长，暂离期是假话）。一边提示看不到桌面，
 * 一边又收到桌面素材。
 *
 * 修法 = 按场景选源，而不是给冲突素材加禁令：
 *  · away（她自己的暂离期）：实时桌面观察从输入组装层退出；
 *    长期记忆 / 带时间的最近对话 / 风格样本 / 自身事项（检查点）按事实保留。
 *  · chat（桌前）：全量，与 0.45.42 以来行为一致。
 *
 * 纯表 + 纯函数，node:test 直测；watchSharedBlock 与 chatter 共用同一份语义。
 */

const KEYS = ['memory', 'self', 'history', 'style', 'together', 'board', 'pcToday', 'observes']

/**
 * @param {string} scene 'chat'（桌前，默认）| 'away'（她自己的暂离期）
 * @returns {Record<string, boolean>} 每个来源在 该场景 是否允许进入组装
 */
function sourcesFor (scene) {
  const away = scene === 'away' || scene === 'user-sleep'
  return {
    memory: true,        // 长期记忆（历史事实）
    self: true,          // 自身事项/检查点（她的项目状态）
    history: true,       // 最近对话（带时间戳，历史）
    style: true,         // 风格样本（怎么说话）
    together: !away,     // 「你们在一起多久/她一直在旁边」——暂离期不成立
    board: !away,        // 陪看白板（此刻屏幕字幕）——她看不到
    pcToday: !away,      // 电脑画像（今日实时）——她不在桌前
    observes: !away      // 刚瞥见的画面（实时观察）——她看不到
  }
}

module.exports = { KEYS, sourcesFor }
