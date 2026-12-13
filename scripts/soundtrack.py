"""Offline stereo score and synchronized tactile accents. Requires NumPy."""
import json, wave, sys, math
from pathlib import Path
import numpy as np

def score(duration, accents, output, pack, rate=48000):
    mix=np.zeros((round(rate*duration),2),dtype=np.float32)
    rng=np.random.default_rng(137)
    def sound(start,length,freq,gain,pan=0,attack=.01,decay=2,noise=0):
        i=round(start*rate)
        if i<0 or i>=len(mix):
            return
        buf=mix[i:i+round(length*rate)]
        t=np.arange(len(buf))/rate
        env=np.minimum(t/attack,1)*np.exp(-decay*t)*np.minimum((length-t)*15,1)
        phase=t*math.tau*freq
        tone=np.sin(phase+.14*np.sin(phase*2.003))+.13*np.sin(phase*2.001)
        if noise:
            tone+=noise*rng.standard_normal(len(t))
        for channel,level in enumerate([(1-pan)/2,(1+pan)/2]):
            buf[:,channel]+=gain*math.sqrt(level)*tone*env
    chords=pack["chords"]
    for i in range(math.ceil(duration/4)):
        chord=chords[i%len(chords)]
        for k,hz in enumerate(chord):
            sound(i*4+k*.045,6.5,hz,.062,k*.38-.57,.8,.42)
        for j,k in enumerate([0,2,1,3,2,1]):
            sound(i*4+j*.5+.5,1.5,chord[k]*(2 if j%2 else 1),.04,.45*(-1)**j,.012,3)
    for i,at in enumerate(accents):
        sound(at,.12,175,.15,0,.002,35,.55)
        sound(at,.65,659.25 if i%2 else 880,.085,.36*(-1)**i,.003,7)
    n=min(len(mix),rate*3)
    mix[-n:]*=np.linspace(1,0,n)[:,None]
    with wave.open(str(output),'wb') as wav:
        wav.setparams((2,2,rate,len(mix),'NONE',''))
        wav.writeframes((np.tanh(mix)*32767).astype('<i2').tobytes())

if __name__=='__main__':
    score(float(sys.argv[2]),list(map(float,sys.argv[3:])),sys.argv[1],
          json.loads((Path(__file__).resolve().parents[1]/'packs/ink.json').read_text()))
