"""Exercise interrupted PNG recovery with real Blender output, offline."""
import sys
import os
from pathlib import Path
import tempfile
root = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'packages/blender-worker'))
import worker
from checkpoints import complete
worker.STATE = worker.WorkerState()
(root/'.tools').mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(dir=root/'.tools') as tmp:
    params = dict(project_dir=str(root),output_dir=tmp,frame_start=3,frame_end=5,quality='animatic',
                  resume=True,clean=True,width=160,height=90,source="""import bpy
bpy.ops.mesh.primitive_cube_add()
bpy.ops.object.camera_add(location=(0,0,6))
bpy.context.scene.camera=bpy.context.object""")
    def render():
        status,payload=worker._execute_task('/render',params)
        assert status==200 and payload['frame_count']==3
    render()
    files = [Path(tmp)/f"frame_{i:04d}.png" for i in range(3,6)]
    os.utime(files[0],(1000000000,1000000000))
    files[1].write_bytes(files[1].read_bytes()[:-32])
    files[2].unlink()
    render()
    assert files[0].stat().st_mtime==1000000000
    assert all(complete(f,160,90) for f in files)
    print("Retained intact frame, regenerated truncated and missing frames")
