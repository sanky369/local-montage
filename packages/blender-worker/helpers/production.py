"""Reusable animation, instancing, rigid body and multi-pass setups for Blender 5.3."""
import bpy
import math
from mathutils import Vector
from . import lookdev


def stagger(objects, first, step=3, duration=12, travel=(0,0,-.3), overshoot=.06):
    for i, obj in enumerate(objects):
        f = first+i*step
        start, size = obj.location.copy(), obj.scale.copy()
        for t, progress in [(0,0),(.72,1+overshoot),(1,1)]:
            obj.location = start + Vector(travel)*(1-progress)
            obj.scale = size*max(.0001,progress)
            for prop in ("location","scale"):
                obj.keyframe_insert(prop,frame=f+round(duration*t))


def explode(objects, center, first, last, distance=1, reverse=False):
    for obj in objects:
        base = obj.location.copy()
        delta = (base-Vector(center)).normalized()*distance
        for f, amount in [(first,int(reverse)),(last,int(not reverse))]:
            obj.location = base + delta*amount
            obj.keyframe_insert("location",frame=f)


def instances(points, prototype, radius=1, name="Array"):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(list(points),[],[])
    obj = bpy.data.objects.new(name,mesh)
    bpy.context.collection.objects.link(obj)
    modifier = obj.modifiers.new(name,'NODES')
    group = modifier.node_group = bpy.data.node_groups.new(name,'GeometryNodeTree')
    for direction in ('INPUT','OUTPUT'):
        group.interface.new_socket(name="Geometry",in_out=direction,socket_type="NodeSocketGeometry")
    src = group.nodes.new("NodeGroupInput")
    dest = group.nodes.new("NodeGroupOutput")
    ref = group.nodes.new("GeometryNodeObjectInfo")
    ref.inputs["Object"].default_value = prototype
    scatter = group.nodes.new("GeometryNodeInstanceOnPoints")
    scatter.inputs["Scale"].default_value = (radius,)*3
    for a,b in [(src.outputs[0],scatter.inputs["Points"]),(ref.outputs["Geometry"],scatter.inputs["Instance"]),
                (scatter.outputs[0],dest.inputs[0])]:
        group.links.new(a,b)
    return obj


def rigid(obj, fixed=False, shape="CONVEX_HULL", mass=1, bounce=.25):
    with bpy.context.temp_override(object=obj,active_object=obj,selected_objects=[obj]):
        bpy.ops.rigidbody.object_add()
    body=obj.rigid_body
    body.type="PASSIVE" if fixed else "ACTIVE"
    body.mass, body.collision_shape, body.restitution = mass, shape, bounce
    return body


def finish_layers(scene, subjects=(), shade=.25):
    """Enable Z, normals, object IDs and composite ambient occlusion over the beauty pass."""
    layer = scene.view_layers[0]
    layer.use_pass_z = layer.use_pass_normal = layer.use_pass_object_index = layer.use_pass_ambient_occlusion = True
    for i,obj in enumerate(subjects,1):
        obj.pass_index=i
    nt=scene.compositing_node_group
    if nt is None:
        nt=scene.compositing_node_group=bpy.data.node_groups.new("Layers","CompositorNodeTree")
        nt.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        nt.nodes.new("NodeGroupOutput")
    source = next((node for node in nt.nodes if node.type=="R_LAYERS"),None) or nt.nodes.new("CompositorNodeRLayers")
    target = next(node for node in nt.nodes if node.type=="GROUP_OUTPUT")
    mix = nt.nodes.new("ShaderNodeMix")
    mix.data_type='RGBA'
    a,b=[x for x in mix.inputs if x.type=='RGBA']
    mix.blend_type='MULTIPLY'
    mix.inputs[0].default_value=shade
    beauty = target.inputs[0].links[0].from_socket if target.inputs[0].links else source.outputs["Image"]
    nt.links.new(beauty,a)
    nt.links.new(source.outputs["Ambient Occlusion"],b)
    nt.links.new(next(x for x in mix.outputs if x.type=='RGBA'),target.inputs[0])


def studio_material(name, color, metal=0, roughness=.42, coat=0):
    mat=bpy.data.materials.new(name)
    mat.use_nodes=True
    mat.diffuse_color=tuple(color[:3])+(1,)
    sockets=mat.node_tree.nodes.get("Principled BSDF").inputs
    for key,value in [("Base Color",mat.diffuse_color),("Metallic",metal),("Roughness",roughness),("Coat Weight",coat)]:
        sockets[key].default_value=value
    return mat


def apply_pack(pack, target=(0,0,0)):
    lookdev.setup_studio_lighting(target=target,mood=pack["lighting"])
    return {key:studio_material(key,**spec) for key,spec in pack["materials"].items()}
