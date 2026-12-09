'use strict'
// 0.96.0 A projection of the existing nudge record, never a second sleep state.
function active (rec, now = Date.now()) {
  return !!(rec && (rec.sleepArmed || Number(rec.sleepUntil) > now))
}
function block (rec, now = Date.now()) {
  if (!active(rec, now)) return '【用户状态证据】安静、设备全屏、播放或进程运行不能证明他离座、回来或在玩。没有确认事件，不说欢迎回来，也不替他编正在做什么。'
  const e = rec.sleepEvent || {}
  return '【用户睡眠声明仍有效】他已在 ' + (e.at ? new Date(e.at).toISOString() : '此前') +
    ' 亲口说明去睡；目前尚未确认醒来。静默时长到期只表示时间经过，不代表醒来或回到电脑前。' +
    '电脑播放、角色自己的点击/做梦/醒来、全屏和进程运行都是设备或角色的事。' +
    '你可以继续自己的事，但不声称他在写字/玩游戏/刚回来，不等待他的回应，不因沉默委屈。旧对话和记录只作带时间的历史。'
}
function scene (rec, now = Date.now()) { return active(rec, now) ? 'user-sleep' : 'chat' }
module.exports = { active, block, scene }
