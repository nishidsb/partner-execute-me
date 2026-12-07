/**
 * 0.63.0 P1-4「延迟回来」（docs/LIFELIKE_0630_RESEARCH.md ④，TIMER 思路）：
 * 被问到需要翻手记/记忆/文件、或要想一阵才能答的事，先在正文里写一句**有内容的**
 * 等待话术（「等等，我去翻那天的手记」——研究红线：必须有内容、可被新消息取消、
 * 不得预承诺结果），然后调本工具：话术随正文照常送达，本轮就此收尾；
 * N 秒后宿主拉起一个续跑回合，她真的用工具查完、带着结果回来接话——
 * 而不是在一次 send 里憋完或只口头敷衍「我去看看」然后装没这回事。
 * 续跑与取消都在宿主侧（assistant/index.js）：他中途又开口 = 取消，正常回他。
 */
import { register } from './registry.js'

let bridge = null

/** 宿主注入：fn({ seconds, say, task }) => Promise<{ok, seconds, task}> */
export function setDeferBridge (fn) {
  bridge = typeof fn === 'function' ? fn : null
}

register({
  name: 'wait_and_return',
  description: '「延迟回来」：他问你一件需要翻手记/翻记忆/翻文件、或要想一阵才能答的事时用——' +
    '先在正文里写一句**有内容的**等待话术（说清楚你要去查什么，例如「等等，我去翻那天的手记」），' +
    '再调用本工具。正文照常发给他，然后你真的会隔一会儿带着查到的结果回来接话——不是装样子。' +
    '红线：等待话术不许预承诺结果（别写「我查到了是…」）；回来时没查到就老实说没查到。' +
    '闲聊、一眼能答的事、或你当下就能用工具查完的，都不要用这个工具。',
  parameters: {
    type: 'object',
    properties: {
      seconds: { type: 'number', description: '等多久再回来，秒。60~240，默认 90' },
      say: { type: 'string', description: '正文里那句等待话术原样抄一份（续跑回合要用它接话）' },
      task: { type: 'string', description: '要查/要想的事，一句话说清楚（例如「11月3日日记里提到的那个约定」）' }
    },
    required: ['say', 'task']
  },
  risk: 'low',
  exec: async (args, ctx = {}) => {
    if (!bridge) return '错误：延迟回来未接线（宿主没有注入 defer），本轮正常收尾即可。'
    const a = args || {}
    const r = await bridge({
      seconds: +a.seconds || 90,
      say: String(a.say || ''),
      task: String(a.task || ''),
      roleId: String(ctx.roleId || ''),
      turnUserText: String(ctx.turnUserText || ''),
      turnScope: ctx.turnScope || null,
      isCurrent: typeof ctx.isCurrent === 'function' ? ctx.isCurrent : null
    })
    if (!r || !r.ok) return '错误：' + ((r && r.error) || '排程失败。本轮正常收尾即可，别再提「去查」的事。')
    return '等待话术已随正文送达他。' + Math.round(r.seconds) + ' 秒后你会带着「' + r.task +
      '」的结果回来接话（宿主会拉起续跑）。现在不要再输出任何别的内容——别寒暄别补充，就此结束本轮。'
  }
})
