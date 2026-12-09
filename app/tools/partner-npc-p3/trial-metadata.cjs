'use strict'
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
// Freeze the shared source-grounding instructions alongside Session and its
// reference frame; a Session-only snapshot does not identify the generation rules.
const sourceFiles=['src/assistant/core/core/session.js','src/assistant/core/core/reference-frame.js','src/assistant/core/core/reply-grounding.js','src/assistant/core/core/agency.js','src/assistant/core/memory/memoryStore.js','src/assistant/core/tools/memory.js','src/assistant/core/tools/pet.js','src/shared/speech.js','src/main/assistant/index.js','src/main/companion/index.js','src/main/companion/tts.js','src/renderer/assistant/app.js','src/renderer/overlay/pet.js','src/preload/assistant.js','tools/partner-npc-p3/interactive.cjs','tools/partner-npc-p3/trial-metadata.cjs']
const sha=data=>crypto.createHash('sha256').update(data).digest('hex')
function sourceManifest(root){
 const files=sourceFiles.map(file=>({file,sha256:sha(fs.readFileSync(path.join(root,file)))}))
 return{algorithm:'sha256',files,aggregateSha256:sha(JSON.stringify(files))}
}
function visibleReplyScript(text){
 return `(()=>{const expected=${JSON.stringify(String(text))},node=[...document.querySelectorAll('#chat .msg.ai')].at(-1);if(!node||!node.isConnected||node.hidden||node.classList.contains('typing')||document.visibilityState!=='visible')return false;const rect=node.getBoundingClientRect(),style=getComputedStyle(node);return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'&&String(node.textContent||'').includes(expected)})()`
}
module.exports={sourceManifest,visibleReplyScript}
