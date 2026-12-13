import bpy, math
from mathutils import Vector
from pathlib import Path
from helpers import lookdev
s=bpy.context.scene
lookdev.setup_cinematic_render(s,engine="EEVEE_NEXT",quality="draft",bloom=False,width=1920,height=1080)
s.view_settings.view_transform='Standard'
s.view_settings.look='None'
s.world=bpy.data.worlds.new('Paper')
s.world.color=(.32,.32,.32)
bpy.ops.object.camera_add(location=(0,0,20))
cam=s.camera=bpy.context.object
cam.data.type='ORTHO'
cam.data.ortho_scale=16

def mat(hex,shade=0):
    m=bpy.data.materials.new(hex)
    m.use_nodes=True
    color=tuple((int(hex[i:i+2],16)/255)**2.2 for i in [0,2,4])+(1,)
    bs=m.node_tree.nodes['Principled BSDF']
    bs.inputs['Base Color'].default_value=color
    bs.inputs['Emission Color'].default_value=color
    bs.inputs['Emission Strength'].default_value=1-shade
    bs.inputs['Roughness'].default_value=.72
    bs.inputs['Specular IOR Level'].default_value=.07
    if shade==0:
        bs.inputs['Base Color'].default_value=(0,0,0,1)
        bs.inputs['Specular IOR Level'].default_value=0
    return m

paper,ink,red,blue,rule,faint,white=[mat(c) for c in ['f6f2e8','102745','e84924','2146ad','a7afa9','e6e4dc','fffef7']]
ceramic=mat("ccd8e9",.84)
cobalt=mat('163877',.74)
coral=mat('f7461b',.7)
def assign(obj,m):
    obj.data.materials.append(m)
    return obj

def box(p,d,m,bevel=0):
    bpy.ops.mesh.primitive_cube_add(size=1,location=p)
    o=assign(bpy.context.object,m)
    o.dimensions=d
    if bevel:
        bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
        mod=o.modifiers.new('Fillet','BEVEL')
        mod.width=bevel
        mod.segments=4
    return o

def path(points,m,r=.012):
    c=bpy.data.curves.new('Trace','CURVE')
    c.dimensions='3D'
    c.bevel_depth=r
    c.bevel_resolution=2
    spl=c.splines.new('POLY')
    spl.points.add(len(points)-1)
    for a,b in zip(spl.points,points): a.co=(*b,1)
    obj=bpy.data.objects.new('Trace',c)
    s.collection.objects.link(obj)
    return assign(obj,m)

def disc(p,r,m,h=.05):
    bpy.ops.mesh.primitive_cylinder_add(vertices=64,radius=r,depth=h,location=p)
    obj=assign(bpy.context.object,m)
    b=obj.modifiers.new('Rim','BEVEL')
    b.width=min(.04,h*.25)
    b.segments=3
    return obj

fonts={}
def txt(text,x,y,size,m=ink,style='arialbd',align='LEFT',z=3):
    if style not in fonts:
        names = {
            'arialbd': ['Arial Bold.ttf'],
            'georgiai': ['Georgia Italic.ttf'],
            'consolab': ['Consolas Bold.ttf', 'Courier New Bold.ttf'],
        }
        roots = [Path('C:/Windows/Fonts'), Path.home()/'Library/Fonts',
                 Path('/Library/Fonts'), Path('/System/Library/Fonts/Supplemental')]
        f = next((root/name for name in [style+'.ttf', *names.get(style, [])]
                  for root in roots if (root/name).is_file()), None)
        fonts[style]=bpy.data.fonts.load(str(f)) if f else bpy.data.fonts[0]
    c=bpy.data.curves.new(text,'FONT')
    c.body=text
    c.font=fonts[style]
    c.size=size
    c.align_x=align
    c.align_y='CENTER'
    o=bpy.data.objects.new(text,c)
    s.collection.objects.link(o)
    o.location=(x,y,z)
    return assign(o,m)

box((0,0,-2),(20,12,.01),paper)
bpy.ops.object.light_add(type='AREA',location=(-3,4,9))
light=bpy.context.object
light.data.energy=1250
light.data.shape='DISK'
light.data.size=6

import json
from helpers.animation import ease_in_out
data=json.loads(Path(__file__).with_name('evidence.json').read_text())
demo=data['example']
def start(index,n,cues):
    global N,C
    N=n
    C={int(k):v for k,v in cues.items()}
    s.frame_start=1
    s.frame_end=N
    s.render.fps=24
    s.render.use_motion_blur=False

def f(word):return C[word]
def key(o,prop,*pairs):
    ease_in_out(o,prop,list(pairs))
    return o
def at(o,t,d=12):
    v=o.scale.copy()
    key(o,'scale',(t,v*.00001),(t+d,v))
    return o
def off(o,t,d=9):
    v=o.scale.copy()
    key(o,'scale',(t,v),(t+d,v*.00001))
    return o
def move(o,t,u,to):
    return key(o,'location',(t,o.location.copy()),(u,to))
def text(a,x,y,sz=.56,m=ink,font='arialbd',t=None,z=3,align='CENTER'):
    o=txt(a,x,y,sz,m,font,align,z)
    if t!=None:at(o,t)
    return o
def line(points,m=ink,r=.022,t=None,d=18,z=0):
    o=path([(x,y,z) for x,y in points],m,r)
    if t!=None:key(o.data,'bevel_factor_end',(t,0),(t+d,1))
    return o
def header(title,accent,footer,number):
    a=text(title,-7.2,3.28,.93,align='LEFT')
    bpy.context.view_layer.update()
    if accent:text(accent,-7.2+a.dimensions.x+.25,3.28,1,red,'georgiai',align='LEFT')
    text(f'FIG. {number:02}',7.16,3.28,.51,ink,'consolab',align='RIGHT')
    line([(-7.16,2.56),(7.16,2.56)],ink,.015)
    line([(-7.16,-3.02),(7.16,-3.02)],rule,.015)
    if footer:text(footer,0,-3.62,.55)
def grid(x,y,step=.6,rows=demo,t=None,tilt=0):
    cells=[]
    for j,row in enumerate(rows):
        for i,v in enumerate(row):
            color=ink if int(v)>5 else blue if int(v)>1 else rule if int(v) else faint
            o=box((x+(i-3)*step,y+(3-j)*step+(i-3)*tilt*.2,(3-i)*tilt),(.93*step,.93*step,.11),color,.034)
            o.rotation_euler=(0,tilt*1.8,tilt*.7)
            if t!=None:at(o,t+j*3+i,10)
            cells.append(o)
    return cells
def dot(x,y,r=.15,m=red,t=None,z=.85):
    o=disc((x,y,z),r,m,.09)
    return at(o,t) if t!=None else o
def pulse(p,q,t,u,m=red,r=.112,z=1.45):
    ob=dot(*p,r,m,z=z)
    move(ob,t,u,(*q,z))
    at(ob,t-3,4)
    off(ob,u,4)
    return ob
def arrow(p,q,t=None,m=red,r=.032,d=18):
    a,b=Vector(p),Vector(q)
    v=(b-a).normalized()
    w=Vector((-v.y,v.x))
    line([a,b],m,r,t,d,.48)
    line([b-v*.24+w*.18,b,b-v*.24-w*.18],m,r,None if t==None else t+d-4,6,.5)
def ring(x,y,r,t=None,m=red,z=1.2):
    pts=[(x+r*math.cos(i*math.pi/36),y+r*math.sin(i*math.pi/36)) for i in range(73)]
    return line(pts,m,.032,t,20,z)
def bar(x,y,w,h,m,t,d=22):
    o=box((x+w/2,y,.2),(w,h,.08),m)
    key(o,'scale',(t,(.001,h,.08)),(t+d,(w,h,.08)))
    key(o,'location',(t,(x,y,.2)),(t+d,(x+w/2,y,.2)))
    return o
def trace7(x,y,scale,t,d,m=ink):
    return line([(x+i*scale,y+j*scale) for i,j in [(-1.25,.86),(-1.18,1.43),(-.4,1.51),(.49,1.44),(1.3,1.52),(.65,.7),(.08,-.2),(-.27,-.98),(-.48,-1.68)]],m,.145*scale,t,d,1.2)
