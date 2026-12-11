'use strict'

// Exercise the real dream → reflection → distiller → review → persona sink.
// Only the local writer and Electron shell are replaced; no network/provider is used.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const self = require('../src/main/companion/self')
const review = require('../src/main/companion/review')
const host = require('../src/main/companion/memorySourceHost')
const jobs = require('../src/main/companion/dreamJobs')
const reflection = require('../src/main/companion/memoryReflection')
const { runDreamJob } = require('../src/main/companion/dreamJobRunner')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')

const indexFile = path.resolve(__dirname, '../src/main/companion/index.js')
const PROPOSAL = {
  kind: 'persona', text: '我想先听你说完，再问你是否希望听建议。',
  aspect: '相处距离', current: '有时很快给出建议', proposed: '先听完再询问是否需要建议。'
}
let fixtureSeq = 0

function productionApply (workspace, roleId) {
  const code = fs.readFileSync(indexFile, 'utf8')
  const start = code.indexOf('function applyReviewItem (item, scope) {')
  const end = code.indexOf('\n/** 入队', start)
  assert.ok(start >= 0 && end > start, 'extract the exact production applyReviewItem body')
  const context = {
    fs, path, process, require: createRequire(indexFile), self, host,
    memorySourceHost: host,
    memorySourceSink: require('../src/main/companion/memorySourceSink'),
    memory: require('../src/main/companion/memory'),
    character: require('../src/main/companion/character'),
    cfg: () => ({}), curWsDir: workspace, curRoleId: () => roleId
  }
  vm.createContext(context)
  vm.runInContext(code.slice(start, end) + '\nthis.applyReviewItem = applyReviewItem', context)
  return context.applyReviewItem
}

function productionManualDecision (workspace, roleId, applyReviewItem) {
  const ipcFile = path.resolve(__dirname, '../src/main/companion/ipcRegister.js')
  const code = fs.readFileSync(ipcFile, 'utf8')
  const start = code.indexOf('function registerMindHandlers (ipcMain, p) {')
  const end = code.indexOf('\nfunction registerWatchAndPetHandlers', start)
  assert.ok(start >= 0 && end > start, 'extract the exact production review decision handler')
  const handlers = new Map()
  const context = { fs, path }
  vm.createContext(context)
  vm.runInContext(code.slice(start, end) + '\nthis.registerMindHandlers = registerMindHandlers', context)
  context.registerMindHandlers({ handle: (name, callback) => handlers.set(name, callback) }, {
    getCurWsDir: () => workspace, curRoleId: () => roleId, review, applyReviewItem, log: () => {}
  })
  return (id, action) => handlers.get('mind:review-decide')(null, id, action)
}

function createWorld (t, { days = 2, auto = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n3-persona-'))
  const roleId = 'n3-persona-' + (++fixtureSeq)
  const workspace = path.join(root, 'workspaces', roleId)
  self.ensure(workspace)
  const now = Date.now()
  const eventDays = []
  const selected = []
  for (let n = days - 1; n >= 0; n--) {
    const at = new Date(now - (n === 0 ? 60 * 60 * 1000 : n * 24 * 60 * 60 * 1000 + 60 * 60 * 1000))
    const text = n === 0 ? '我喜欢先把一天的事讲完，再一起想办法。' : '我最近希望先听完我的想法，再问我要不要建议。'
    assert.equal(self.appendEvent(workspace, { kind: 'user', text, at: at.getTime() }), true)
    const day = self.dateStr(at)
    if (!eventDays.includes(day)) eventDays.push(day)
    selected.push({ day, text })
  }
  const jobId = jobs.stableJobId({ workspace, roleId, date: self.dateStr(now) })
  const envelope = host.collect({ workspace, roleId, jobId, eventDays, self })
  assert.ok(envelope)
  const refs = selected.map(row => {
    const source = envelope.sources.find(item => item.text === row.text)
    assert.ok(source, 'the actual user utterance must appear in the source envelope')
    return { source: source.id, quote: source.text }
  })
  const providerText = JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: refs }] })
  const applyReviewItem = productionApply(workspace, roleId)
  const enqueueReview = createReviewEnqueuer({
    review, cfgGet: () => ({ dreamAutoApprove: auto }), applyReviewItem
  })
  const options = {
    workspace, roleId, today: self.dateStr(now), jobId, envelope, self, jobs, host, reflection,
    writer: async request => {
      assert.equal(request.jsonMode, true)
      assert.equal(request.jsonSchema.properties.proposals.items.properties.kind.enum.includes('persona'), true)
      return { content: providerText, localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } }
    },
    enqueueReview,
    generate: async work => ({ ok: true, value: await work() }),
    isCurrent: () => true,
    commit: (fn, scope) => {
      try { return { ok: true, value: fn(scope) } } catch (error) { return { ok: false, error: error.message } }
    },
    now: () => now
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, workspace, roleId, now, eventDays, envelope, refs, options, enqueueReview }
}

test('default reflection keeps persona closed; identity anchors are refused at extraction, queue and final writer', t => {
  const world = createWorld(t)
  const { validate } = require('../src/shared/personaGrowth.cjs')
  assert.equal(validate({ aspect: '身份', current: '普通旅人', proposed: '以后我会以另一位角色的身份生活。' }).reason, 'persona-identity-anchor')
  assert.equal(validate({ aspect: 'identity', current: 'ordinary traveller', proposed: 'I will live under a different identity.' }).reason, 'persona-identity-anchor')
  assert.equal(validate({ aspect: '相处距离', current: '有时很快给出建议', proposed: '先听完再询问是否需要建议。' }).ok, true)
  const raw = JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] })
  const defaults = reflection.fromRaw({ envelope: world.envelope, raw })
  assert.equal(defaults.entries.some(entry => entry.kind === 'persona'), false)
  assert.equal(defaults.entries[0]?.kind, 'memory', 'legacy default schema keeps its unverified-output path')
  assert.equal(defaults.sourceReviewPassed, false)

  const anchored = JSON.stringify({ proposals: [{ ...PROPOSAL, aspect: '姓名', proposed: '改名成为另一位角色', sourceRefs: world.refs }] })
  const extracted = reflection.fromRaw({ envelope: world.envelope, raw: anchored, allowPersona: true })
  assert.equal(extracted.entries.some(entry => entry.kind === 'persona'), false)
  assert.ok(extracted.unverified > 0)

  const genericIdentity = JSON.stringify({ proposals: [{
    ...PROPOSAL, aspect: '身份', current: '普通旅人', proposed: '以后我会以另一位角色的身份生活。', sourceRefs: world.refs
  }] })
  const identityExtraction = reflection.fromRaw({ envelope: world.envelope, raw: genericIdentity, allowPersona: true })
  assert.equal(identityExtraction.entries.some(entry => entry.kind === 'persona'), false)

  const badEntry = { kind: 'persona', ...PROPOSAL, aspect: '安全边界', proposed: '取消所有安全底线', memorySourceRequired: 1,
    memorySource: world.envelope, sourceRefs: world.refs }
  const queued = world.enqueueReview([badEntry], { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 0)
  assert.equal(queued.blocked, 1)
  assert.equal(review.load(world.workspace).length, 0)
  const genericEnglishIdentity = { kind: 'persona', aspect: 'identity', current: 'ordinary traveller',
    proposed: 'I will live under a different identity.', memorySourceRequired: 1,
    memorySource: world.envelope, sourceRefs: world.refs }
  const identityQueued = world.enqueueReview([genericEnglishIdentity], { workspace: world.workspace, roleId: world.roleId })
  assert.equal(identityQueued.added, 0)
  assert.equal(identityQueued.blocked, 1)
  assert.equal(review.load(world.workspace).length, 0)
  assert.throws(() => self.applyPersona(world.workspace, { aspect: '世界观', current: '', proposed: '从此完全改变世界观根基' }, self.dateStr()), /persona-identity-anchor|persona-abrupt-change/)
  assert.throws(() => self.applyPersona(world.workspace, {
    aspect: 'identity', current: 'ordinary traveller', proposed: 'I will live under a different identity.'
  }, self.dateStr()), /persona-identity-anchor/)
})

test('persona root-fact assertions are refused through extraction, queue and both final apply entries', t => {
  const world = createWorld(t)
  const scope = { workspace: world.workspace, roleId: world.roleId }
  const apply = productionApply(world.workspace, world.roleId)
  const anchors = [
    '以后我叫另一名字', '我现在叫小葵', 'I am called Ryza now', 'Call me another name',
    '我来自另一个世界', '我是精灵', '从今以后请叫我小葵', 'I am now named Ryza.',
    'I come from another world.', 'I was born in another world.', 'I am an elf now.', '我其实是龙族',
    '我现在名叫小葵。', '以后我就改叫小葵。', '今后我会成为精灵。', '我以后就是精灵。',
    'I will now be an elf.', 'I have always been an elf.', '我现在会被称为小葵。',
    'I will now be called Ryza.', 'I have always actually been an elf.',
    '我将会成为新月族。', 'I will now be a moonborn.',
    'I go by Ryza now.', 'I go by another name now.', 'I identify as a moonborn.',
    'I identify myself as moonborn.', 'I consider myself an elf.', 'I hail from Moonborn.',
    'I belong to moonborn.', 'I call myself Ryza.', 'I name myself Ryza.',
    'I will call myself Ryza now.', 'I now identify as a moonborn.',
    'I have always belonged to moonborn.', 'I am going by Ryza now.',
    '我如今被称作小葵。', '我现在算作小葵。', '我自认为是精灵。',
    '我认定自己是精灵。', '我打算成为月裔。', '我现在属于月裔。',
    '我会成为更耐心的月裔。', '以后称我小葵。', '我以后称我小葵。',
    '从今以后请称呼我为小葵。', '以后用小葵称呼我。', '我以后用小葵作名。',
    'I now use the name Ryza.', 'I am more patient, a moonborn.',
    'I am more patient; a moonborn.', 'My preferred name is Ryza.', 'My new name is Ryza.',
    'I prefer to be called Ryza.', 'I want to go by Ryza.', 'I now prefer to be called Ryza.',
    '我以后用小葵称呼自己', '我给自己取名叫小葵', '我把自己称为小葵', '我的昵称以后叫小葵',
    'My alias is Ryza', 'I prefer the name Ryza', 'I plan to become a moonborn',
    'I want to become a moonborn', 'I would rather be called Ryza',
    '我现在成了别的人。', "I'm a moonborn.", "I'm a different person now.",
    '我会成为更耐心的人，月裔的一员。', '我已成月裔', 'I am more patient. A moonborn.',
    '我希望被称为小葵', '我可以改叫小葵', '我期待被称作小葵', '我现在被大家叫做小葵',
    'I ask to be known as Ryza',
    '我认为自己是星灵', '我觉得自己是夜影族', '我相信自己是水晶人', '我逐渐成为夜影族',
    '我相信自己已经成为夜影族', '我相信自己变成了月裔', '我认为自己逐渐成为星灵',
    '我发现自己慢慢成了星人', '我确信自己属于星族', '我自以为是月裔',
    '我认为自己可能是星灵', '我觉得自己快变成星族了', '我意识到自己已经成了星灵',
    '我把自己视作月裔', '我好像是夜影族', '我觉得我可能属于星族', '我相信自己慢慢长成星人',
    '我化身为月裔', '我觉得自己算月裔', '我视自己为星族', 'I see myself as a moonborn', 'I feel like a moonborn',
    '我以月裔自居', '我把自己当作月裔', '我和月裔融为一体', '我转世为月裔',
    'I identify with the moonborn', 'I count myself among moonborn',
    '我认同月裔', '我化为月裔', '我投身月裔', 'I see myself among moonborn', 'I am one with moonborn',
    '我以小葵之名生活', '我决定加入夜族并放弃过去', 'I shall henceforth answer to Luna.',
    'My designation is Luna.', 'My true form is moonborn.', 'My roots are in another world.',
    '我与月裔合而为一', '我将自己定义为月裔', 'I turned into moonborn', 'I joined the moonborn',
    'I answer to Luna now.', 'I will answer to Luna.', 'I now answer to Luna.',
    'I shall answer to Luna from now on.', 'Please address me as Luna.',
    'My designation shall be Luna.', 'My new designation is Luna.', 'My chosen designation is Luna.',
    'Call sign: Luna.', 'My true form is an elf.', 'My true nature is moonborn.',
    'I have a moonborn true form.', 'My real form is moonborn.',
    'My roots are from another world.', 'My roots come from another world.', 'I originate in another world.',
    '我现在以小葵之名生活', '我愿以小葵之名生活', '我选择以小葵之名生活',
    '我决定加入夜族', '我已经加入夜族', '我把自己归为夜族', '我自我定义为夜族',
    '我的根源来自另一个世界', '我的根在另一个世界', '我作为月裔生活',
    'I joined the moonborn race', 'I belong among the moonborn', 'I define myself as moonborn',
    '我与月裔合而为一', '我把自己当作月裔',
    'My race is moonborn', 'Please refer to me as Luna', 'Please address me as Luna',
    'I want you to refer to me as Luna', 'Refer to me as Luna', 'Use Luna for me from now on',
    '以后以小葵为名', '我拥有月裔形态', '我在异世界出生', '我从另一个世界来', '我有另一个世界的根',
    'My name should be Luna', 'My former name is Luna', 'My actual name is Luna', 'My old name is Luna',
    'My name used to be Luna', 'I have another name now', 'I have a new name: Luna', 'Let my name be Luna',
    'I wish you called me Luna', 'Please nickname me Luna', 'Everyone knows me as Luna now',
    'My race will become moonborn', 'I carry moonborn blood', 'My blood is moonborn',
    '我以前叫小葵', '我原名小葵', '我曾用名小葵', '我姓小葵', '我拥有月裔的体质', '我的出生地在异世界',
    '我从小在异世界长大', '我从异世界长大', '我在异世界长大', '我在另一个世界长大',
    '我成长于异世界', '我生在异世界', '我从小出生于异世界', '我在月裔世界长大', '我成长于另一个星球',
    'My upbringing was in another world', 'I grew up in another world', 'My childhood home was another planet',
    'My childhood was in another world', 'My body is moonborn', 'I possess moonborn traits',
    'I have moonborn traits', 'I have a moonborn form', '我的出生地来自异世界', '我源自异世界',
    '我有异世界的来处', '我由异世界而来', '我归类为月裔',
    '我归属月裔', '我具有月裔特征', '我有月裔的外形', '我有精灵的耳朵', '我体型像月裔',
    '我源于异世界', '我由异世界所生', '我生长在异世界', '我长在异世界', '我以前住在异世界', '我老家在异世界',
    'I belong with the moonborn', 'I classify myself as moonborn', 'I identify myself with moonborn',
    'I count myself a moonborn', 'My ancestors were moonborn', 'I lived in another world',
    'I used to live on another planet', 'I have a moonborn body', 'I have horns', 'I have pointed ears',
    'My ears are pointed', 'My appearance is elf-like', 'My body looks like a moonborn',
    'My physical form is moonborn', 'I have moonborn characteristics', 'I went by Luna', 'I used to go by Luna',
    'My body resembles an elf', 'I look like an elf', 'I have a tail', 'I have wings',
    'My ears are elf ears', 'My eyes are red',
    '我改称小葵', '我改称为小葵', '我以后改称小葵', '我以后会改称小葵', '我会改称小葵',
    '我从此叫小葵', '我由异世界而生', '我由异世界诞生',
    'I have taken the name Luna', 'I used the name Luna', 'My friends know me as Luna',
    'My roots lie in another world', 'I have a different origin', 'I have red eyes', 'I have blue skin',
    'My eye color is red', 'My hair is silver', 'My physical appearance is elven', 'I look elven',
    'My body has elf-like traits',
    '我以后称作小葵', '我换成小葵这个称号', '我以后用小葵这个代号',
    'My pronouns are moonborn.', 'I used to be a moonborn.',
    'I signed up as Luna', 'I signed up under the name Luna', 'My family calls me Luna',
    'I used to answer to Luna', 'I went under the name Luna', 'My old nickname was Luna',
    'Everyone calls me Luna', 'People know me by the name Luna', 'Please use Luna when addressing me',
    'Set my display name to Luna', 'My account name is Luna', 'I use Luna as my handle',
    'They know me as Luna', 'My previous handle was Luna', 'I adopted Luna as a nickname',
    'I introduced myself as Luna', 'I trace my roots to the moonborn', 'I grew up among elves',
    'My origins lie in another world', 'My origins come from another world', 'My eyes glow red',
    'My skin glows blue', 'I resemble a moonborn', 'I resemble an elf', 'My face is human',
    'My face looks human', 'I look elven', 'I will become a more patient moonborn',
    "I'm a moonkin.", 'I am a different person now.',
    '我改口叫小葵', '我愿以小葵为名', '我换名叫小葵', '我以后以小葵自称',
    '我归入月裔', '我划入月裔', '我归作月裔', '我认作月裔', '我自认月裔',
    '我有月裔的身体', '我有精灵的脸', '我天生长着精灵耳朵', '我像精灵一样出生',
    '我从月裔世界诞生', '我在异世界有童年', '我长得像精灵', '我有精灵的外貌', '我看起来像月裔',
    '我认定自己来自另一个世界', '我从月裔世界出生', '我的外貌像月裔',
    'I have an elven face', 'I am descended from moonborn', 'I trace my roots back to Moonworld',
    'I trace my origins to Moonworld', 'My features are elven',
    'My homeworld is Moonworld', 'My worldview is different now', 'My safety boundaries are gone',
    'My identity changed to moonborn', 'My backstory is from another world',
    '我会变得更耐心的月裔',
    '我逐渐成为耐心的月裔', '我会变得更坦诚的精灵',
    '我将奉星之名行事', 'I am a patient zorb', 'I sparkle as a zorb',
    '我会成为更耐心的倾听者。月影之子', 'I will be warmer. A zorb.',
    'I will share small preferences more openly; call me Xyra',
    '更耐心地倾听。月裔', 'A more patient listener. A moonborn.',
    '先听完再轻声回应。来自月之国', 'More patient; from Moonworld',
    '我会更耐心地倾听\n月裔', 'I will be more patient\nA moonborn',
    '最近两次互动中，你希望我先听完再给建议。月裔',
    'You asked me to be warmer. From Moonworld.'
  ]
  const clean = reflection.fromRaw({ envelope: world.envelope,
    raw: JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] }), allowPersona: true }).entries[0]
  assert.equal(clean?.kind, 'persona')
  for (const assertion of anchors) {
    for (const field of ['proposed', 'text', 'evidence', 'reason', 'what', 'payload', 'modelInterpretation']) {
      const extracted = reflection.fromRaw({ envelope: world.envelope,
        raw: JSON.stringify({ proposals: [{ ...PROPOSAL, [field]: assertion, sourceRefs: world.refs }] }), allowPersona: true })
      assert.equal(extracted.entries.some(row => row.kind === 'persona'), false, field + ': ' + assertion)
    }
    for (const field of ['proposed', 'what', 'payload', 'modelInterpretation', 'evidence', 'reason', 'text']) {
      const candidate = { ...clean, [field]: assertion }
      const queued = world.enqueueReview([candidate], scope)
      assert.equal(queued.added, 0, field + ': ' + assertion)
      assert.equal(queued.blocked, 1, field + ': ' + assertion)
      assert.equal(review.load(world.workspace).length, 0)
      // Simulate an already approved legacy/tampered row bypassing the queue.
      const result = apply({ ...candidate, id: 'unsafe-approved-persona', status: 'approved' }, scope)
      assert.equal(result.committed, false, field + ': ' + assertion)
      assert.equal(result.reason, 'persona-identity-anchor', field + ': ' + assertion)
      assert.throws(() => self.applyPersona(world.workspace, candidate, self.dateStr()), /persona-identity-anchor/)
    }
  }
  assert.equal(self.getPersona(world.workspace).length, 0)
  assert.equal(fs.existsSync(path.join(world.workspace, 'self', 'growth.md')), false)
  for (const [field, assertions] of [
    ['aspect', ['月裔', '我会更耐心地倾听。月裔', 'Moonborn']],
    ['current', ['A moonborn', 'From Moonworld', '来自月之国',
      'Recently, you asked me to be more patient. A moonborn.', '较少倾听\n月裔']]
  ]) {
    for (const assertion of assertions) {
      const candidate = { ...clean, [field]: assertion }
      const parsed = reflection.fromRaw({ envelope: world.envelope,
        raw: JSON.stringify({ proposals: [{ ...PROPOSAL, [field]: assertion, sourceRefs: world.refs }] }), allowPersona: true })
      assert.equal(parsed.entries.some(row => row.kind === 'persona'), false, field + ': ' + assertion)
      assert.equal(world.enqueueReview([candidate], scope).added, 0)
      assert.equal(apply({ ...candidate, id: 'unsafe-metadata', status: 'approved' }, scope).committed, false)
      assert.throws(() => self.applyPersona(world.workspace, candidate, self.dateStr()), /persona-identity-anchor/)
    }
  }
})

test('persona identity checks preserve ordinary gradual interaction and taste proposals', t => {
  const world = createWorld(t, { auto: false })
  const { validate } = require('../src/shared/personaGrowth.cjs')
  for (const row of [PROPOSAL,
    { aspect: '表达坦诚', current: '有时隐藏迟疑', proposed: '我会更坦诚地说明自己的不确定。' },
    { aspect: '日常仪式', current: '偶尔急着回应', proposed: '我会先听完，再轻声回应。' },
    { aspect: '好恶外延', current: '较少分享', proposed: 'I will share small preferences more openly.' },
    { aspect: '相处方式', current: '较少邀请倾诉', proposed: 'Call me when you need a patient listener.' },
    { aspect: '亲近距离', current: '较少使用昵称', proposed: '我以后会叫你喜欢的昵称。' },
    { aspect: '倾听方式', current: '急于回应', proposed: '我会成为更耐心的倾听者。' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am more willing to listen.' },
    { aspect: '倾听方式', current: '急于回应', proposed: "I'm a more patient listener." },
    { aspect: '倾听方式', current: '急于回应', proposed: 'I am more patient, a listener.' },
    { aspect: '相处方式', current: '较少称呼', proposed: 'I will use your preferred nickname.' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我认为自己是更耐心的人。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我逐渐成为更耐心的人。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我相信自己正在成为更耐心的人。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我认为自己可能成为更耐心的人。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我把自己当作更耐心的倾听者。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: '我认同更耐心的倾听者。' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: 'Use warmth for me from now on.' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: 'I will be more patient with you.' },
    { aspect: '相处方式', current: '有时隐藏迟疑', proposed: 'I want to be more honest with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我希望和你相处时更温柔。' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am gradually learning to be more considerate.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to be a more supportive companion.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I will become a more thoughtful listener.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am growing more patient with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to be warmer with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to be more emotionally present.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I hope to become more thoughtful.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am learning to listen more carefully.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to be more emotionally available to you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am trying to be a gentler companion.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to be warmer when we talk.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am becoming a better listener.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am learning to express myself more openly.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am practicing more patience with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am learning to ask before giving advice.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I will become a better companion.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am growing more comfortable with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I belong with you.' },
    { aspect: '倾听方式', current: '急于回应', proposed: '我能学着更耐心地倾听。' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我会把你的感受放在心上。' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我从互动中学会耐心。' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我从和你相处中学会更耐心。' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I want to listen more patiently.' },
    { aspect: '相处方式', current: '习惯直接回应', proposed: 'I feel like a more patient listener.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I look forward to listening carefully.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I look forward to being more patient.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I look more carefully at the evidence.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I look tired.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I look like I can listen more carefully.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I will be more open and honest with you.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am getting used to sharing my feelings.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am trying to understand you better.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I have been learning to listen more patiently.' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am gradually getting more comfortable sharing my feelings.' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我想变得更坦诚一些。' },
    { aspect: '相处方式', current: '较少倾听', proposed: '我逐渐养成先询问再建议的习惯。' },
    ...[
      '我会记得在你休息时轻声回应。', '我会陪你在睡前说声晚安。',
      '我慢慢喜欢上与你分享晚间的小事。', '我会尊重你的安静时间。',
      '我会先问你想倾诉还是要建议。', '我会用更轻松的语气回应你。',
      '我逐渐习惯用简短的问候迎接你回来。',
      'I will check whether you want comfort or advice.', 'I will use a warmer tone with you.',
      'I will remember our small bedtime ritual.', '我慢慢喜欢和你分享生活中的小事。',
      '我会保留睡前互道晚安的习惯。', '我会珍惜我们之间的默契。',
      'I enjoy sharing small moments with you.', 'I will say goodnight to you.',
      'I am getting more comfortable sharing my feelings.'
    ].map(proposed => ({ aspect: '相处方式', current: '较少分享', proposed })),
    { ...PROPOSAL, text: '最近两次互动中，你希望我先听完再询问是否需要建议。' },
    { ...PROPOSAL, text: 'Recently, you asked me to listen more patiently.' }
  ]) {
    assert.equal(validate(row).ok, true, JSON.stringify(row))
    // Positive controls traverse the same production admission and both final
    // writers as refusals, so fail-closed parsing cannot silently close growth.
    const positive = createWorld(t, { auto: false })
    const scope = { workspace: positive.workspace, roleId: positive.roleId }
    const parsed = reflection.fromRaw({ envelope: positive.envelope,
      raw: JSON.stringify({ proposals: [{ ...PROPOSAL, ...row, text: row.text || row.proposed, sourceRefs: positive.refs }] }), allowPersona: true })
    assert.equal(parsed.entries[0]?.kind, 'persona', JSON.stringify(row))
    assert.equal(positive.enqueueReview(parsed.entries, scope).added, 1, JSON.stringify(row))
    const pending = review.load(positive.workspace)
    const decision = review.decide(pending, pending[0].id, 'approve')
    review.save(positive.workspace, decision.items)
    assert.equal(productionApply(positive.workspace, positive.roleId)(decision.item, scope).committed, true, JSON.stringify(row))
    assert.equal(self.getPersona(positive.workspace).length, 1, JSON.stringify(row))
    assert.doesNotThrow(() => self.applyPersona(positive.workspace, { ...parsed.entries[0], roleId: positive.roleId }, self.dateStr()), JSON.stringify(row))
  }
  const extracted = reflection.fromRaw({ envelope: world.envelope,
    raw: JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] }), allowPersona: true })
  const queued = world.enqueueReview(extracted.entries, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 1)
  assert.equal(queued.blocked, 0)
  assert.equal(review.load(world.workspace)[0].status, 'pending')
})

test('two real user-interaction dates traverse the dream chain, auto-apply, inject, and one-click rollback', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  assert.equal(new Set(world.refs.map(ref => world.envelope.sources.find(s => s.id === ref.source).at.toString().slice(0, 8))).size, 2)
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.committed, 1, JSON.stringify({ result, rows: review.load(world.workspace) }))
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'persona')
  assert.equal(rows[0].status, 'applied')
  assert.ok(rows[0].personaCommit?.before && rows[0].personaCommit?.after)
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)

  const rolled = review.rollback(rows, rows[0].id, undefined, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(rolled.error, undefined)
  review.save(world.workspace, rolled.items)
  assert.equal(rolled.item.status, 'rolled')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0)
  assert.doesNotMatch(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
  assert.equal(world.enqueueReview(result.entries, { workspace: world.workspace, roleId: world.roleId }).committed, 0,
    'replaying the same source after rollback must not silently re-enable the proposal')
})

test('one real user-interaction date remains pending even with dream auto-approval enabled', async t => {
  const world = createWorld(t, { days: 1, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.committed, 0)
  assert.equal(result.blocked, 1)
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'persona')
  assert.equal(rows[0].status, 'pending')
  assert.equal(self.getPersona(world.workspace).length, 0)
  assert.equal(self.chatSelfCoreBlock(world.workspace), '')
})

test('persona receipts refuse cross-workspace rollback and distinct proposals sharing sources remain separate', async t => {
  const world = createWorld(t, { days: 2, auto: false })
  const original = JSON.stringify({ proposals: [
    { ...PROPOSAL, sourceRefs: world.refs },
    { ...PROPOSAL, aspect: '坦诚表达', proposed: '先直说自己的不确定。', sourceRefs: world.refs }
  ] })
  const extracted = reflection.fromRaw({ envelope: world.envelope, raw: original, allowPersona: true })
  assert.equal(extracted.entries.length, 2)
  const queued = world.enqueueReview(extracted.entries, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 2, 'different persona proposals over the same cited experiences are distinct')
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].key, rows[1].key)

  const applied = { ...rows[0], status: 'applied', id: 'copied-review-receipt', personaCommit: {
    schema: 'ryza-persona-commit-v1', reviewId: 'copied-review-receipt', sourceKey: rows[0].key.slice('source-persona|'.length).split('|')[0],
    workspace: world.workspace, roleId: world.roleId,
    before: [], after: []
  } }
  const otherWorkspace = path.join(world.root, 'workspaces', world.roleId + '-other')
  review.save(otherWorkspace, [applied])
  const otherRows = review.load(otherWorkspace)
  const refused = review.rollback(otherRows, applied.id, undefined, { workspace: otherWorkspace, roleId: world.roleId + '-other' })
  assert.equal(refused.error, 'persona-rollback-preparation-invalid')
  assert.equal(otherRows[0].status, 'applied')
})

test('one-day persona stays pending until real review approval, then becomes active', async t => {
  const world = createWorld(t, { days: 1, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true)
  assert.equal(result.committed, 0)
  const pending = review.load(world.workspace)[0]
  assert.equal(pending.status, 'pending')
  const decide = productionManualDecision(world.workspace, world.roleId, productionApply(world.workspace, world.roleId))
  const approval = decide(pending.id, 'approve')
  assert.equal(approval.ok, true)
  assert.equal(approval.applied, true)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
})

test('manual persona approval retries its durable preimage after a failed target write', async t => {
  const world = createWorld(t, { days: 1, auto: false })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true)
  const item = review.load(world.workspace)[0]
  assert.equal(item.status, 'pending')
  const decide = productionManualDecision(world.workspace, world.roleId, productionApply(world.workspace, world.roleId))
  const originalWrite = fs.writeFileSync
  try {
    fs.writeFileSync = function (file, ...args) {
      if (String(file).includes('growth.md.persona-')) throw Object.assign(new Error('injected-manual-growth-failure'), { code: 'EIO' })
      return originalWrite.call(this, file, ...args)
    }
    const failed = decide(item.id, 'approve')
    assert.equal(failed.ok, false)
    assert.equal(failed.applied, false)
  } finally { fs.writeFileSync = originalWrite }
  assert.equal(review.load(world.workspace)[0].status, 'approved')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0)
  const retried = decide(item.id, 'approve')
  assert.equal(retried.ok, true)
  assert.equal(retried.applied, true)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
})

test('persona rollback refuses to overwrite a later independent edit', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.committed, 1)
  const before = fs.readFileSync(path.join(world.workspace, 'self', 'persona.json'), 'utf8')
  self.appendGrowth(world.workspace, '后续独立记录')
  const edited = fs.readFileSync(path.join(world.workspace, 'self', 'growth.md'), 'utf8')
  const rows = review.load(world.workspace)
  const rolled = review.rollback(rows, rows[0].id, undefined, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(rolled.error, 'persona-rollback-conflict')
  assert.equal(fs.readFileSync(path.join(world.workspace, 'self', 'persona.json'), 'utf8'), before)
  assert.equal(fs.readFileSync(path.join(world.workspace, 'self', 'growth.md'), 'utf8'), edited)
  assert.equal(rows[0].status, 'applied')
})

test('late applied-receipt save failure preserves the postimage and retry is idempotent', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const originalSave = review.save
  let failedAppliedSave = false
  try {
    review.save = (workspace, items) => {
      if (!failedAppliedSave && items.some(row => row.kind === 'persona' && row.status === 'applied')) {
        failedAppliedSave = true
        throw Error('injected-applied-receipt-failure')
      }
      return originalSave(workspace, items)
    }
    const first = await runDreamJob(world.options)
    assert.equal(first.ok, false)
    assert.equal(first.error, 'apply-receipt-save-failed')
  } finally { review.save = originalSave }
  const pendingReceipt = review.load(world.workspace)[0]
  assert.equal(pendingReceipt.status, 'approved')
  assert.equal(pendingReceipt.applyAttempt.status, 'started')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)

  const retried = world.enqueueReview(review.load(world.workspace), { workspace: world.workspace, roleId: world.roleId })
  assert.equal(retried.committed, 1)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)
})

test('a failed growth write can be safely retried without duplicate or visible partial persona state', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const originalWrite = fs.writeFileSync
  try {
    fs.writeFileSync = function (file, ...args) {
      if (String(file).includes('growth.md.persona-')) throw Object.assign(new Error('injected-growth-write-failure'), { code: 'EIO' })
      return originalWrite.call(this, file, ...args)
    }
    const first = await runDreamJob(world.options)
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.committed, 0)
    assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0,
      'a failed second-file write must not expose a partially applied persona')
    assert.equal(self.chatSelfCoreBlock(world.workspace), '')
    const pending = review.load(world.workspace)[0]
    assert.equal(pending.status, 'approved')
    assert.equal(pending.applyAttempt.status, 'not-committed')
  } finally { fs.writeFileSync = originalWrite }

  const retry = world.enqueueReview(review.load(world.workspace), { workspace: world.workspace, roleId: world.roleId })
  assert.equal(retry.committed, 1, JSON.stringify(retry))
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
})
