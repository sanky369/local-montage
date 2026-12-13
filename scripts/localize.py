"""Generate episode translations locally from a trusted Marian-style text-to-text model."""
import json
from pathlib import Path
import argparse


def translate(lines, folder):
    from transformers import AutoModelForSeq2SeqLM, AutoTokenizer
    import torch
    tokenizer=AutoTokenizer.from_pretrained(folder,local_files_only=True,trust_remote_code=False)
    model=AutoModelForSeq2SeqLM.from_pretrained(folder,local_files_only=True,trust_remote_code=False,use_safetensors=True)
    model.to('cuda' if torch.cuda.is_available() else 'cpu').eval()
    with torch.inference_mode():
        for i in range(0,len(lines),8):
            batch=lines[i:i+8]
            inputs=tokenizer(batch,return_tensors='pt',padding=True).to(model.device)
            tokens=model.generate(**inputs,max_new_tokens=384,num_beams=4)
            yield from tokenizer.batch_decode(tokens,skip_special_tokens=True)


def expand(story,episodes,generate):
    for ep in episodes:
        memory=ep.setdefault('translations',{})
        lines=[ep.get('transcripts',{}).get(s['id'],s['transcript']) for s in story['shots']]
        missing=list(dict.fromkeys(line for line in lines if line and line not in memory))
        if not missing:
            continue
        translated=list(generate(missing,ep["model"]))
        if len(translated)!=len(missing) or not all(v.strip() for v in translated):
            raise ValueError('Incomplete translation: '+ep["slug"])
        memory.update(zip(missing,translated))
    return episodes


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    for key in ['story','episodes','output']:
        cli.add_argument(key,type=Path)
    args=cli.parse_args()
    result=expand(json.loads(args.story.read_text(encoding="utf8")),json.loads(args.episodes.read_text(encoding="utf8")),translate)
    with args.output.open("x",encoding="utf8") as file:
        json.dump(result,file,ensure_ascii=False,indent=2)
