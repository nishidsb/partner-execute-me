const fs=require('fs'),path=require('path');
const root=path.resolve(__dirname,'..'),source=path.join(root,'derived/ryza3-profile-rig'),out=path.join(root,'derived/ryza3-profile-study-bound');fs.mkdirSync(out,{recursive:true});
const j=JSON.parse(fs.readFileSync(path.join(source,'profile-rig.json'))),art=path.join(root,'derived/ryza3-profile-pixel-study'),p=JSON.parse(fs.readFileSync(path.join(art,'provenance.json'))),skin=j.skins.find(s=>s.name==='default');
const prefix='exp_profile_left_',names=p.parts.map(x=>x.name);
// All draft layers share one canvas; region centers align in head-local coordinates.
const slots={};
for(const s of j.slots)if(s.attachment)slots[s.name]={attachment:[{name:null}]};
for(const part of p.parts){const slot=prefix+part.name+'_slot',name='study_'+part.name;skin.attachments[slot]={[name]:{path:name,x:0,y:210,width:400,height:512}};slots[slot]={attachment:[{name}]};}
j.animations.candidate_profile_pixel_study={slots,bones:{[prefix+'mouth']:{translate:[{}, {time:.25,y:-6},{time:.5,y:0},{time:.75,y:-4},{time:1,y:0}]}}};
fs.writeFileSync(path.join(out,'profile-study.json'),JSON.stringify(j));
const atlas=fs.readFileSync(path.join(source,'profile-rig.atlas'),'utf8').trimEnd()+'\n\nprofile-parts.png\nsize:'+p.atlasSize.join(',')+'\nfilter:Linear,Linear\npma:false\n'+p.parts.map(x=>'study_'+x.name+'\nbounds:'+ [x.x,x.y,x.width,x.height].join(',')).join('\n')+'\n';
fs.writeFileSync(path.join(out,'profile-study.atlas'),atlas);fs.copyFileSync(path.join(art,'profile-parts.png'),path.join(out,'profile-parts.png'));fs.copyFileSync(path.join(source,'crf_skn_002_0001_99.png'),path.join(out,'crf_skn_002_0001_99.png'));
console.log({out,parts:names,status:'isolated rough geometry study; not character-view approval'});
