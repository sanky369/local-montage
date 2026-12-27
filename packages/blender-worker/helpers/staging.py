"""Shot-local motion and character controls. Use frame one as the default origin."""
import math
from mathutils import Vector


def event(params, name, first=1):
    for item in params.get("events", []):
        if item["id"] == name:
            return first + item["frame"]
    raise ValueError("Missing event " + name)


def orbit_detail(camera, target, start, end, radius, finish_radius, angle, elevation=.35):
    """Orbit about a fixed point, easing to a closer inspection view."""
    if end <= start or min(radius, finish_radius) <= 0 or camera.parent or camera.constraints:
        raise ValueError("Use a free camera, positive distances and an increasing frame range")
    target = Vector(target)
    camera.rotation_mode = 'QUATERNION'
    last = None
    for frame in range(start, end + 1):
        t = (frame - start) / (end - start)
        u = t*t*(3 - 2*t)
        r = radius + u*(finish_radius - radius)
        camera.location = target + r*Vector((math.sin(angle*u), -math.cos(angle*u), elevation))
        rot = (target-camera.location).to_track_quat('-Z', 'Y')
        if last is not None and last.dot(rot) < 0:
            rot.negate()
        last = rot.copy()
        camera.rotation_quaternion = rot
        camera.keyframe_insert("location", frame=frame)
        camera.keyframe_insert("rotation_quaternion", frame=frame)


def assembly(parts, axis, separation, start, end, reverse=False):
    """Animate matched components along a common axis in their parent space."""
    if not Vector(axis).length or start >= end:
        raise ValueError("Invalid assembly axis or range")
    step = Vector(axis).normalized() * separation
    for i, part in enumerate(parts):
        home = part.location.copy()
        apart = home + (i - (len(parts)-1)/2)*step
        for frame, pos in zip((start, end), (apart, home) if reverse else (home, apart)):
            part.location = pos
            part.keyframe_insert("location", frame=frame)


def cutaway(subject, cutter, start, end, travel):
    """Animate an exact difference with a dedicated, non-rendering cutter."""
    if subject == cutter or subject.type != 'MESH' or cutter.type != 'MESH' or start >= end:
        raise ValueError('Use separate mesh objects and an increasing range')
    modifier = subject.modifiers.new('Montage section', 'BOOLEAN')
    modifier.operation = 'DIFFERENCE'
    modifier.solver = 'EXACT'
    modifier.object = cutter
    cutter.hide_render = True
    cutter.display_type = 'WIRE'
    cutter.keyframe_insert('location', frame=start)
    cutter.location += Vector(travel)
    cutter.keyframe_insert('location', frame=end)
    return modifier


def look_at(eyes, target, start, end, strength=1.0, axis='TRACK_NEGATIVE_Z'):
    if not 0 <= strength <= 1 or start >= end:
        raise ValueError('Invalid gaze range or weight')
    for eye in eyes:
        constraint = eye.constraints.new('DAMPED_TRACK')
        constraint.target = target
        constraint.track_axis = axis
        for frame, weight in ((start, 0), (end, strength)):
            constraint.influence = weight
            constraint.keyframe_insert('influence', frame=frame)


def visemes(face, mouth_cues, mapping, fps, first=1):
    """Blend Rhubarb mouthCues into existing shape keys. X can be a neutral rest."""
    keys = face.data.shape_keys.key_blocks
    names = set(mapping.values())
    if not names or any(name not in keys for name in names):
        raise ValueError("Check rig shape names")
    cursor = 0
    closed = first  # First frame not used by the cue before
    for cue in mouth_cues:
        value = cue["value"]
        if value != "X" and value not in mapping:
            raise ValueError("Missing mouth shape " + value)
        if cue["start"] < cursor or cue["end"] <= cue["start"]:
            raise ValueError("Unordered mouth cues")
        cursor = cue["end"]
        # Sounds shorter than a frame still get one of their own.
        a = max(closed, first + round(fps*cue["start"]))
        b = max(a+1, first + round(fps*cursor))
        # Back-to-back cues hold until the next shape starts, so only a pause needs a closed key first.
        lead = () if a == closed and a > first else ((a-1, 0),)
        closed = b
        for name in names:
            key = keys[name]
            for frame, weight in (*lead, (a, 1), (b-1, 1), (b, 0)):
                key.value = weight if name == mapping.get(value) else 0
                key.keyframe_insert("value", frame=frame)
