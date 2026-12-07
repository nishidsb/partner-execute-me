/** Describe the subject of a direct autobiographical question, not its truth.
 * Quoted, hypothetical and first-person reports remain ordinary source text.
 * This never creates memory, changes user input, or rewrites an answer.
 */
export function buildReferenceFrame (userText) {
  const text = String(userText || '').trim()
  const outsideQuotes = text.replace(/```[\s\S]*?```|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/g, '')
  // Restrict this frame to an unambiguous leading second-person question.
  // "你还记得我..." and a user's own report are not questions about the role's life.
  if (!/^你(?:小时候|以前|曾经|第一次|上次|当年|过去)/.test(outsideQuotes) ||
      !/[?？]|(?:吗|么|如何|什么|怎样|怎么|是否)/.test(outsideQuotes)) return ''
  return '【本轮问题的指向】\n' +
    '当前原话在询问角色自己的过去，提问对象=角色；这句话没有自述用户经历。回答角色这一问题，不把它改成“你其实在说自己吧”等对用户经历的猜测或确认。\n' +
    '角色经历有来源就据实回答，缺来源就简短说明；如想了解用户，只能另问是否有类似经历，不能拿这次提问证明用户做过。'
}
