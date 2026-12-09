'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = path.resolve(__dirname, '..');
const app = path.resolve(dir, '../..');
const id = 'crf_skn_002_0001_99';
const source = path.join(app, 'resources/spine/ryza', id);
const baseline = path.join(dir, 'derived/baseline-json/standing.json');
const output = path.join(dir, 'derived/standing-glance');
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const rig = JSON.parse(fs.readFileSync(baseline, 'utf8'));
const timings = {
  control_aim_eye: [[0, 0], [.22, 32], [.36, 32], [1.23, 32], [1.49, 0], [1.68, 0]],
  control_aim_head: [[0, 0], [.10, 0], [.42, 32], [.56, 32], [1.30, 32], [1.62, 0], [1.68, 0]],
};
const bones = {};
for (const [name, keys] of Object.entries(timings)) {
  if (!rig.bones.some(b => b.name === name)) throw new Error(`Missing ${name}`);
  // Additive track offsets leave idle and expression tracks available.
  bones[name] = { translate: keys.map(([time, x]) => ({time, x, y: 0})) };
}
const clip = 'candidate_glance_hold_return';
rig.animations[clip] = { bones };
fs.mkdirSync(output, {recursive: true});
for (const ext of ['atlas', 'png']) {
  fs.copyFileSync(path.join(source, `${id}.${ext}`), path.join(output, `${ext === 'atlas' ? 'standing-glance' : id}.${ext}`));
}
const derived = path.join(output, 'standing-glance.json');
fs.writeFileSync(derived, JSON.stringify(rig));
fs.writeFileSync(path.join(output, 'provenance.json'), JSON.stringify({
  clip, duration: 1.68, blend: 'add', timings,
  baselineSha256: sha(baseline), sourceSkeletonSha256: sha(path.join(source, `${id}.skel`)),
  atlasSha256: sha(path.join(source, `${id}.atlas`)), textureSha256: sha(path.join(source, `${id}.png`)),
  outputSha256: sha(derived), approval: 'candidate',
}, null, 2));
