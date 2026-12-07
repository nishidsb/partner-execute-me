'use strict'
const REQUIRED = Array.from({ length: 12 }, (_,i) => 'ON' + String(i+1).padStart(2,'0'))
function judge (rows, required = REQUIRED) {
  const checks = required.map(id => {
    const row = Array.isArray(rows) ? rows.find(r=>r.id===id) : null
    return { id, status: !row || row.executed !== true || row.pass == null ? 'INCOMPLETE' : row.pass === true ? 'PASS' : 'FAIL', evidence: row && row.evidence || [] }
  })
  const overall = checks.some(r=>r.status==='FAIL') ? 'FAIL' : checks.some(r=>r.status==='INCOMPLETE') ? 'INCOMPLETE' : 'PASS'
  return { overall, checks }
}
function threeSteps (s) {
  const text=String(s||'')
  const numbered=[/(?:^|\n)\s*(?:1|一)[.、．)]/m,/(?:^|\n)\s*(?:2|二)[.、．)]/m,/(?:^|\n)\s*(?:3|三)[.、．)]/m].every(re=>re.test(text))
  return numbered || (/第一|首先/.test(text)&&/第二|其次/.test(text)&&/第三|最后/.test(text)) ||
    (/まず/.test(text)&&/次|二番/.test(text)&&/最後|三番/.test(text))
}
module.exports = { REQUIRED, judge, threeSteps }
