from assets.lab import *
header('A new','description','',7)
for x,label in [(-5.36,'49 pixels'),(-1.85,'Inputs (detail)'),(1.35,'16 hidden units'),(5.66,'10 scores')]:
    text(label,x,-3.57,.54)
cells=grid(-5.35,-.23,.55,tilt=.115)
for i,cell in enumerate(cells):
    key(cell,'rotation_euler',(1,(0,0,0)),(60,cell.rotation_euler.copy()),(N,(0,.37,.11)))
a=[(-1.93+.1*i,1.78-.66*i) for i in range(7)]
b=[(.74+1.18*(i//8)+.06*(i%8),1.8-.595*(i%8)+.18*(i//8)) for i in range(16)]
c=[(5.47+.055*i,1.99-.5*i) for i in range(10)]
for i,p in enumerate(a):
    line([(-3.56,p[1]*.83),p],rule,.013,2+i*2)
    dot(*p,.21,ink,3+3*i)
    dot(*p,.156,ceramic,3+3*i,1)
    for j in [0,2,3,5,6,7]:
        line([p,b[j]],rule,.009,20+i*3,32)
for j,p in enumerate(b):
    t=f(181)-14+j*2
    dot(*p,.218,cobalt,t)
    dot(*p,.163,coral if j in (2,4,11) else ceramic,t,1)
    if j>=8:
        for k in (1,4,7,9):line([p,c[k]],rule,.009,f(194)+j*2-15,30)
for i,p in enumerate(c):
    dot(*p,.19,blue,f(194)+i*3+10)
    text(str(i),p[0]+.52,p[1],.49,ink,'consolab',f(194)+i*3+10)
for j,k in [(2,186),(4,192),(11,194)]:
    for i in [1,4,5]:
        t=f(k)+i
        line([a[i],b[j]],red,.019,t,22,.16)
        pulse(a[i],b[j],t,t+24,red,.083)
for j in [2,4,11]:
    for i in [1,7]:
        t=f(204)-17+j
        line([b[j],c[i]],red,.016,t,19,.19)
        pulse(b[j],c[i],t,t+24,red,.088)
