"""Direct existing rigs, procedural props and deterministic rigid body bakes."""
import math
import bpy


def perform(rig, face, poses=(), expressions=()):
    """Poses are (frame, bone name, xyz degrees), expressions (frame, shape key, weight)."""
    for frame, name, angles in poses:
        bone=rig.pose.bones[name]
        bone.rotation_mode='XYZ'
        bone.rotation_euler=tuple(map(math.radians, angles))
        bone.keyframe_insert("rotation_euler",frame=frame)
    for frame, name, weight in expressions:
        key=face.data.shape_keys.key_blocks[name]
        key.value=min(key.slider_max,max(key.slider_min,weight))
        key.keyframe_insert("value",frame=frame)


def speak(face, words, fps, jaw="JawOpen", blink="Blink", start=1):
    """Approximate syllabic jaw motion from word timings on an existing facial rig."""
    frames={}
    for word in words:
        a=start+round(word['start']*fps)
        b=max(a+2,start+round(word['end']*fps))
        frames[a]=0
        frames[b]=0
        for pulse in range(a+1,b,max(3,round(fps*.18))):
            frames[pulse]=.32 if len(word["word"])<4 else .56
            frames[min(pulse+2,b)]=0
    expressions=[(f,jaw,v) for f,v in sorted(frames.items())]
    if blink and frames:
        for f in range(start+fps*3,max(frames)-4,fps*4):
            expressions.extend([(f,blink,0),(f+2,blink,1),(f+4,blink,0)])
    perform(None,face,expressions=expressions)


def lathe(name, profile, segments=48):
    """Generate a rotational prop from a sequence of radius, height samples."""
    if len(profile)<2 or segments<3 or any(r<=0 for r,z in profile):
        raise ValueError("Expected at least two positive radii and three segments")
    vertices=[(r*math.cos(i*math.tau/segments),r*math.sin(i*math.tau/segments),z)
              for r,z in profile for i in range(segments)]
    faces=[]
    for row in range(len(profile)-1):
        for i in range(segments):
            a=row*segments+i
            b=row*segments+(i+1)%segments
            faces.append((a,b,b+segments,a+segments))
    faces.extend([list(reversed(range(segments))),list(range(len(vertices)-segments,len(vertices)))])
    mesh=bpy.data.meshes.new(name)
    mesh.from_pydata(vertices,[],faces)
    mesh.update()
    obj=bpy.data.objects.new(name,mesh)
    bpy.context.collection.objects.link(obj)
    return obj


def bake_rigid(scene, start, end, substeps=12, iterations=20):
    world=scene.rigidbody_world
    if not world or end<=start:
        raise ValueError("Build rigid bodies and specify a nonempty range first")
    cache=world.point_cache
    if cache.is_baked:
        raise ValueError("Existing bake is locked. Free it explicitly before rebaking.")
    world.substeps_per_frame=substeps
    world.solver_iterations=iterations
    cache.frame_start,cache.frame_end=start,end
    scene.frame_set(start)
    with bpy.context.temp_override(scene=scene, point_cache=cache):
        bpy.ops.ptcache.bake(bake=True)
    if not cache.is_baked:
        raise RuntimeError("Bake failed")
    return cache
