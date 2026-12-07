'use strict'
// A controlled reviewer fixture for tests whose draft contains only synthetic
// reflective filler. This does not classify arbitrary content or certify truth.
function claimReply(args,{issueQuote='',reason='表达清楚，保留创作想法'}={}){
 let input
 try{input=JSON.parse(args.messages?.[1]?.content)}catch{return null}
 if(!Array.isArray(input.units)||!Array.isArray(input.sources))return null
 const found=issueQuote&&input.units.some(unit=>unit.text.includes(issueQuote))
 return{content:JSON.stringify({rows:input.units.map(unit=>[unit.id,'','reflection','','','',[],'这段表达创作想法']),
  edit:[found?issueQuote:'',found?'开头重复，可以改为随后':reason,!found]})}
}
module.exports={claimReply}
