'use strict'
// A speech-act parser, not a presence ledger. Only explicit current self reports
// are facts. A semantic suggestion cannot override rejected actor/tense/negation.
function parse(text){
 const raw=String(text||'').trim();if(!raw||raw.length>500)return {kind:'none',reason:'empty-or-long'}
 const quoted=raw.replace(/[「『“"‘][\s\S]*?[」』”"’]/g,'')
 const clauses=quoted.split(/[，,。！!；;\n]|(?:但是|不过|但|\bbut\b)/i)
 let result={kind:'none',reason:'no-current-self-report'},reported=false,nonCurrent=false
 for(let c of clauses){
  c=c.trim().replace(/^(?:亲爱的|抱歉了?|hey|sorry)[\s：:]*/i,'').replace(/^(?:莱莎|ライザ)[\s：:]+/,'').trim();if(!c)continue
  if(/(?:说过|说了|说道|说[:：]|^我说$|她说|他说|你说|she said|he said|you said|i said|と言った|と言って|って言った)/i.test(c)){reported=true;continue}
  if(reported)continue
  // Other actors, history, scheduling, conditional and question frames are not facts.
  if(/^(?:她|他|你|妳|他们|她们|莱莎|ライザ|彼女|彼|あなた|君|she\b|he\b|you\b|they\b)/i.test(c))continue
  if(/(?:昨天|昨日|前天|昨晚|以前|之前|上次|明天|明日|后天|下周|等我|等到|如果|要是|假如|的话|的时候|出门前|回来后|回来再|回头|一会儿?后|待会|等下|今天我会|准备|打算|计划|将要|将会)|\b(?:yesterday|tomorrow|last\s+\w+|if|when|would|will|later|used to)\b|(?:昨日|明日|先週|来週|もし|たら|なら|とき|時に)/i.test(c)){nonCurrent=true;continue}
  if(nonCurrent&&!/^(?:我现在|我已经|我刚|现在我|今|ただいま|i(?:'m| am) back now)/i.test(c))continue
  if(/[？?]|(?:吗|要不要|有没有|是不是(?!不该)|どう|ですか|ますか)/.test(c))continue
  if(/^(?:我|本人|俺)?(?:一直|始终|根本|并|都|还)?(?:在电脑前.*(?:没有|没|未)离开|(?:没有|没|未|从没|一直没)离开|(?:一直|还)在电脑前)|^(?:i(?:'m| am) still here|i (?:never left|haven't left|have not left))\b|^(?:私は)?(?:ずっとここにいる|離れていない)/i.test(c)){
   result={kind:'correction',reason:'explicit-no-departure'};continue
  }
  if(/(?:没有|还没|尚未|并未|没|不再|不要|别|不想|不会|不去|不回|不能)|\b(?:not|never|don't|didn't|haven't|isn't|won't|can't)\b|(?:まだ.*ない|ていない|てない|ません|ない|なかった)/i.test(c))continue
  // Return: completed or current arrival, never the broad substring "我回".
  if(/^(?:我|本人|俺)?(?:现在|已经|刚刚?|刚才)?(?:回来[了啦咯]|回到(?:家|电脑前|座位)[了啦]?|到家了|到了家|到家啦)(?!的|时)|^(?:ただいま|今(?:戻った|帰ってきた)|戻ってきた|帰宅した)(?:[\s！!]|$)|^(?:i(?:'m| am)|im) back(?:\s+now)?\b|^i(?:'ve| have) (?:just )?(?:returned|got home)\b/i.test(c)){
   result={kind:'return',reason:'current-self-arrival'};continue
  }
  if(/^(?:我|本人|俺)(?:人)?(?:现在|已经|刚刚?|先|要|得|就|准备)?(?:出门(?:了|啦|咯)?|出去(?:了|啦|一趟)?|走了|离开(?:了|一下)|下楼(?:了|拿快递|拿个快递)?|不在电脑前|不在座位上)|^(?:我)?人还是在外面|^我(?:已经)?(?:出门|离开).{0,6}(?:很久|一阵)|^(?:出门了|出去一趟|下楼拿个快递|先走了|我去了)$|^(?:私は)?(?:今から)?(?:出かけてくる|出かける|席を外す|外出する)(?:ね|よ|ます)?$|^(?:i(?:'m| am)|im) (?:going out|leaving)(?:\s+now)?\b|^(?:brb|be right back)$/i.test(c)){
   result={kind:'leave',reason:'current-self-departure'}
  }
 }
 return {...result,source:'user-declaration',grade:result.kind==='none'?'unknown':'confirmed'}
}
module.exports={parse}
