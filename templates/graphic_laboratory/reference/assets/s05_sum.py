from assets.lab import *
header('The weighted','sum','A worked example with three inputs and one bias.',5)
for x,cap in [(-5.92,'Input'),(-2.68,'Weight'),(.76,'Result')]:
    text(cap,x,1.96,.51,ink,'consolab')
line([(2.56,2.05),(2.56,-2.49)],rule,.017)
for i,(a,b,c,word) in enumerate([('1','2','+2',116),('0.5','−2','−1',121),('0','3','0',128)]):
    y=.98-i*1.06
    u=f(word)-3
    for x,n,d in [(-5.92,a,0),(-4.28,'×',5),(-2.68,b,9),(-.93,'=',18),(.76,c,25)]:
        text(n,x,y,.8,blue if x==.76 and i==0 else red if n.startswith('−') else ink,'consolab',(3+i*9 if x==-5.92 else u+d))
    line([(-6.85,y-.54),(1.8,y-.54)],rule,.01,u,20)
text('Bias',-2.68,-2.21,.66,red,'georgiai',f(135)-10)
text('+0.5',.76,-2.21,.8,red,'consolab',f(135))
dot(4.9,-.25,1.69,blue,f(135)+6)
text('Total',4.9,.47,.53,white,'arialbd',f(135)+8)
text('1.5',4.9,-.54,1.45,white,'consolab',f(142)-6)
ring(4.9,-.25,1.82,f(142)-4,red)
