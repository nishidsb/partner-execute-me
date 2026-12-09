'use strict'
const { register } = require('./helpers/partner-npc-p2/run-case.cjs')
const test = require('node:test')
register(test, 'p201-spec.json', 'activity-worker.cjs')
register(test, 'p204-spec.json')
register(test, 'review-spec.json')
register(test, 'repair-spec.json')
