'use strict'
// Production Session uses OpenAI-shaped messages; Ollama's native tool
// arguments are JSON objects, and tool results use tool_name.
function nativeMessages(messages){
 return messages.map(message=>{
  const out={...message}
  if(message.tool_calls)out.tool_calls=message.tool_calls.map(call=>({function:{name:call.function.name,arguments:typeof call.function.arguments==='string'?JSON.parse(call.function.arguments):call.function.arguments}}))
  if(message.role==='tool'){out.tool_name=message.name;delete out.name;delete out.tool_call_id}
  return out
 })
}
function sessionResponse(data,index=0){
 return{content:String(data.message?.content||''),toolCalls:(data.message?.tool_calls||[]).map((t,i)=>({id:t.id||'ollama-'+index+'-'+i,name:t.function.name,arguments:typeof t.function.arguments==='string'?t.function.arguments:JSON.stringify(t.function.arguments)})),usage:{prompt_tokens:data.prompt_eval_count,completion_tokens:data.eval_count},transport:{sawDone:data.done===true,sawFinish:data.done===true,finishReason:data.done_reason||null,readError:false,parseErrors:0}}
}
module.exports={nativeMessages,sessionResponse}
