'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const expansion = path.resolve(__dirname, '..');
const app = path.resolve(expansion, '../..');
const id = 'crf_skn_002_0001_99';
const baseline = path.join(expansion, 'derived/baseline-json/standing.json');
const original = path.join(app, 'resources/spine/ryza', id);
const output = path.join(expansion, 'derived/standing-listen');
const clip = 'candidate_notice_listen_return';
const duration = 2.4;
const releaseDuration = 0.35;
const timings = {
  control_aim_eye: [[0,0,0],[.18,24,2],[1.82,24,2],[2.17,0,0],[duration,0,0]],
  control_aim_head: [[0,0,0],[.08,0,0],[.48,27,6],[.83,27,3],[1.12,27,6],[1.87,27,6],[2.32,0,0],[duration,0,0]],
  control_aim_body: [[0,0,0],[.19,0,0],[.63,10,3],[1.96,10,3],[duration,0,0]],
};

function releaseAlpha(time, cancelAt) {
  const progress = Math.min(1, Math.max(0, (time - cancelAt) / releaseDuration));
  return 1 - progress * progress * (3 - 2 * progress);
}

function build() {
  const rig = JSON.parse(fs.readFileSync(baseline, 'utf8'));
  const bones = {};
  for (const [name, keys] of Object.entries(timings)) {
    if (!rig.bones.some(bone => bone.name === name)) throw new Error(`Missing control: ${name}`);
    bones[name] = { translate: keys.map(([time, x, y]) => ({time, x, y})) };
  }
  rig.animations[clip] = {bones};
  fs.mkdirSync(output, {recursive: true});
  for (const ext of ['atlas', 'png']) {
    fs.copyFileSync(path.join(original, `${id}.${ext}`), path.join(output, `${ext === 'atlas' ? 'standing-listen' : id}.${ext}`));
  }
  const derived = path.join(output, 'standing-listen.json');
  fs.writeFileSync(derived, JSON.stringify(rig));
  const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(path.join(output, 'provenance.json'), JSON.stringify({
    clip, duration, releaseDuration, timings, blend: 'add',
    pose: 'standing', purpose: 'notice, listen, return using existing front-facing controls',
    status: 'isolated candidate',
    inputs: Object.fromEntries([baseline, ...['skel', 'atlas', 'png'].map(ext => path.join(original, `${id}.${ext}`))].map(file => [path.basename(file), sha(file)])),
    outputSha256: sha(derived),
  }, null, 2));
}

if (require.main === module) build();
module.exports = { clip, duration, releaseDuration, releaseAlpha, output };
