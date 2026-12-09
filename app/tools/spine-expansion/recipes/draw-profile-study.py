import json,hashlib,math
from pathlib import Path
from PIL import Image,ImageDraw
import numpy as np
ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'derived/ryza3-profile-pixel-study';OUT.mkdir(parents=True,exist_ok=True)
source=ROOT/'inspect/parts/crf_skn_002_0001_99/034_face.png'
a=np.asarray(Image.open(source).convert('RGBA'))
rgb=a[:,:,:3];mask=(a[:,:,3]>240)&(rgb[:,:,0]>rgb[:,:,1])&(rgb[:,:,1]>rgb[:,:,2])&(rgb[:,:,0]>190)
colors=rgb[mask];assert len(colors)>100
skin=tuple(np.median(colors,axis=0).astype(int).tolist())
outline=(87,57,50);shade=tuple(max(0,c-d) for c,d in zip(skin,(17,29,30)));light=tuple(min(255,c+8) for c in skin)
S=3;W,H=400,512
# Cubic paths define genuinely different profile geometry, not a scaled frontal image.
def path(points):
    result=[];current=points[0];result.append(current)
    for c1,c2,end in points[1:]:
        x0,y0=current
        for i in range(1,25):
            t=i/24;u=1-t
            result.append((u**3*x0+3*u*u*t*c1[0]+3*u*t*t*c2[0]+t**3*end[0],u**3*y0+3*u*u*t*c1[1]+3*u*t*t*c2[1]+t**3*end[1]))
        current=end
    return result

def drawpart(name,shapes,lines=[]):
    im=Image.new('RGBA',(W*S,H*S));d=ImageDraw.Draw(im)
    for points,color,stroke in shapes:
        p=path(points);q=[(round(x*S),round(y*S)) for x,y in p];d.polygon(q,fill=color)
        if stroke:d.line(q+[q[0]],fill=outline,width=3*S,joint='curve')
    for points,color,width in lines:d.line([(int(x*S),int(y*S)) for x,y in path(points)],fill=color,width=int(width*S),joint='curve')
    im=im.resize((W,H),Image.Resampling.LANCZOS);im.save(OUT/(name+'.png'));return im
face=[(134,87),((163,41),(259,51),(291,118)),((322,179),(305,244),(280,285)),((266,309),(255,322),(237,333)),((217,349),(200,356),(184,350)),((166,343),(151,327),(142,314)),((126,294),(130,275),(124,257)),((116,241),(112,225),(114,207)),((119,190),(120,174),(119,157)),((118,129),(121,105),(134,87))]
neck=[(211,312),((225,326),(245,324),(258,310)),((251,353),(256,385),(277,420)),((245,442),(194,441),(173,421)),((195,390),(205,348),(211,312))]
nose=[(123,176),((119,190),(112,203),(100,211)),((92,216),(86,221),(90,227)),((97,233),(112,234),(122,229)),((127,213),(129,194),(123,176))]
parts={}
parts['neck_overlap']=drawpart('neck_overlap',[(neck,skin,True)],[( [(213,327),((218,355),(215,381),(201,408))],shade,10)])
parts['face']=drawpart('face',[(face,skin,True)],[( [(276,128),((288,185),(272,242),(254,267))],shade,12)])
parts['nose']=drawpart('nose',[(nose,skin,False)],[( [(120,178),((115,196),(108,206),(96,216)),((81,228),(101,235),(115,228))],outline,2.4)])
mouth=[(123,272),((131,269),(141,269),(149,273)),((142,278),(133,280),(125,277)),((124,276),(124,274),(123,272))]
parts['mouth']=drawpart('mouth',[(mouth,(184,104,95),False)],[( [(124,273),((132,274),(139,274),(146,273))],outline,1.8)])
eye=[(123,195),((137,183),(156,184),(168,198)),((152,210),(135,211),(123,195))]
parts['eye']=drawpart('eye',[(eye,(251,248,239),True)],[( [(142,188),((133,197),(138,205),(145,206))],(68,112,127),7), ([(148,189),((144,195),(146,201),(149,202))],(25,53,70),4)])
parts['brow']=drawpart('brow',[],[( [(125,177),((139,167),(156,169),(169,178))],(108,75,53),4)])
# Additional parts are construction drafts; original pixels provide palette and ear anatomy.
hair_source=ROOT/'inspect/parts/crf_skn_002_0001_99/018_hair.png'
ha=np.asarray(Image.open(hair_source).convert('RGBA'));hc=ha[:,:,:3];hm=(ha[:,:,3]>230)&(hc[:,:,0]>hc[:,:,2]+15)&(hc[:,:,0]>70)&(hc[:,:,0]<220)
hair=tuple(np.median(hc[hm],axis=0).astype(int).tolist());hair_dark=tuple(max(0,c-25) for c in hair);hair_light=tuple(min(255,c+24) for c in hair)
rear=[(214,62),((285,49),(328,104),(324,188)),((328,231),(311,277),(321,313)),((305,308),(293,295),(288,286)),((295,332),(281,358),(263,365)),((272,333),(256,307),(250,279)),((225,242),(205,196),(214,62))]
parts['rear_hair']=drawpart('rear_hair',[(rear,hair_dark,True)],[( [(292,110),((313,176),(294,239),(302,286))],hair_light,3)])
far=Image.new('RGBA',(W,H));parts['far_ear']=far;far.save(OUT/'far_ear.png')
ear_source=ROOT/'inspect/parts/crf_skn_002_0001_99/035_ear.png'
ear=Image.open(ear_source).convert('RGBA');ear=ear.crop(ear.getchannel('A').getbbox());ear.thumbnail((47,76))
near=Image.new('RGBA',(W,H));near.alpha_composite(ear,(221,213));parts['near_ear']=near;near.save(OUT/'near_ear.png')
front=[(121,151),((103,111),(130,58),(174,52)),((220,34),(287,58),(306,102)),((321,133),(315,182),(290,224)),((280,244),(274,256),(266,262)),((267,225),(256,205),(243,191)),((226,168),(216,143),(216,119)),((201,154),(182,179),(161,191)),((170,160),(169,140),(166,122)),((151,147),(136,168),(117,177)),((127,160),(127,153),(121,151))]
parts['front_hair']=drawpart('front_hair',[(front,hair,True)],[( [(150,90),((180,65),(225,65),(260,88))],hair_light,9), ([(215,82),((220,139),(247,172),(260,202))],hair_dark,3), ([(168,80),((165,117),(149,149),(132,162))],hair_dark,2)])
# Headwear construction block: explicitly not the final Ryza 3 accessory design.
cap=[(111,91),((123,56),(167,30),(220,35)),((263,36),(290,58),(296,90)),((244,75),(177,74),(111,91))]
parts['accessory']=drawpart('accessory',[(cap,(235,230,211),True)],[( [(116,91),((171,76),(243,76),(296,90))],(155,128,78),5)])
order=['rear_hair','far_ear','neck_overlap','face','nose','near_ear','eye','brow','mouth','front_hair','accessory'];assembled=Image.new('RGBA',(W,H))
for n in order:assembled.alpha_composite(parts[n])
assembled.save(OUT/'assembled-profile-study.png')
bg=Image.new('RGBA',(W,H),(225,229,233,255));bg.alpha_composite(assembled);bg.convert('RGB').save(OUT/'profile-study-preview.png')
atlas_height=math.ceil(len(order)/3)*H
atlas=Image.new('RGBA',(1200,atlas_height));regions=[]
for i,n in enumerate(order):x=(i%3)*W;y=(i//3)*H;atlas.paste(parts[n],(x,y));regions.append({'name':n,'x':x,'y':y,'width':W,'height':H})
atlas.save(OUT/'profile-parts.png')
(OUT/'provenance.json').write_text(json.dumps({'status':'rough manual cubic-path pixel study; not identity/style approved','sourcePalette':str(source),'sourceSHA256':hashlib.sha256(source.read_bytes()).hexdigest(),'medianSkinRGB':skin,'parts':regions,'canvas':[W,H],'method':'Supersampled authored cubic outlines, separate PNG layers, local source skin palette; no generated or Ryza2 design pixels','atlasSize':[1200,atlas_height],'sources':{'ear':str(ear_source),'earSHA256':hashlib.sha256(ear_source.read_bytes()).hexdigest(),'hairPalette':str(hair_source),'hairSHA256':hashlib.sha256(hair_source.read_bytes()).hexdigest()},'limitations':['Hair geometry and headwear are rough construction drafts, not Ryza3-accurate designs.','Far ear deliberately hidden as a transparent layer; visibility not validated.','Draft proportions not matched/visually approved against Ryza3 baseline.','No final expression or phoneme set.'],'production':False},indent=2))
print(json.dumps({'parts':len(parts),'skinRGB':skin,'output':str(OUT)}))
