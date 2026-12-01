"""
Builds Hartlof The Bull, the professor bull boss, from the game's own bull model, in Blender 4.3 headless.

    /Applications/Blender.app/Contents/MacOS/Blender -b --python tools/build-hartloff.py -- \
        [--src client/public/models/animals/bull.glb] [--out client/public/models/animals/hartloff.glb] \
        [--preview <folder for PNG renders>]

Input: client/public/models/animals/bull.glb (Quaternius CC0 bull, rebuilt by tools/build-animals.mjs). It is only
read, never written: the Black Aurochs still uses it.

What it does (all procedural, no outside assets):
  * Keeps the armature, all 42 bone names and the six clips (renamed back to Attack_Headbutt, Death, Gallop, Idle,
    Idle_HitReact1, Walk).
  * Swaps the stubby horns for long crescent horns swept out, up and forward, ivory fading to gold, ringed with
    etched binary bands (rigid on Head).
  * Raises a shoulder hump and a bony ridge along the spine, set with obsidian spikes whose tips glow.
  * Drapes a scholar's mantle over the shoulders (a shell of the hide, so it bends exactly like it) with two stole
    ends hanging down the chest, crimson-violet with gold trim and glowing 0s and 1s.
  * Gold rims on obsidian hooves, and a glowing crystal glyph at the tip of the tail.
  * Unwraps everything into one 512 x 512 atlas and paints two textures in numpy from each texel's rest position,
    normal and part: a colour map (near-black hide with a blue-violet sheen, chalk-streaked slate, the stole) and a
    glow mask (R: circuit veins, G: gold etching, B: eyes and rune tips, A: the veins' pulse phase). The browser
    (client/src/game/creatures.ts) turns the glow mask into light with its own colours and timing.
  * One skinned mesh, one material: a single draw call for the whole body.
Output: client/public/models/animals/hartloff.glb (glTF binary, no Draco, no meshopt).
"""
import math
import os
import random
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    if name in ARGS:
        return ARGS[ARGS.index(name) + 1]
    return default


SRC = os.path.abspath(arg('--src', os.path.join(ROOT, 'client/public/models/animals/bull.glb')))
OUT = os.path.abspath(arg('--out', os.path.join(ROOT, 'client/public/models/animals/hartloff.glb')))
PREVIEW = arg('--preview')
SIZE = 512
CLIPS = ['Attack_Headbutt', 'Death', 'Gallop', 'Idle', 'Idle_HitReact1', 'Walk']

# Part ids, stored per face. 0..6 are the bull's own materials in its order.
FUR, FUR_LIGHT, HOOF, MUZZLE, EYES, EYE_WHITE, HORN_OLD = range(7)
HORN, SPIKE, MANTLE, RIM, TAIL_GLYPH, STOLE = 10, 11, 12, 13, 14, 15

random.seed(312)
# How far the horns reach, as a share of the drawn crescent.
HORN_SCALE = 0.86


def log(*parts):
    print('[hartloff]', *parts, flush=True)


# ----------------------------------------------------------------------------------------------------------------
# Import

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC, bone_heuristic='BLENDER')
arm = bpy.data.objects['AnimalArmature']
cow = bpy.data.objects['Cow']
for ob in list(bpy.data.objects):
    if ob not in (arm, cow):
        bpy.data.objects.remove(ob, do_unlink=True)
arm.data.pose_position = 'REST'
me = cow.data
group_names = {g.index: g.name for g in cow.vertex_groups}
bone_rest = {b.name: (b.head_local.copy(), b.tail_local.copy()) for b in arm.data.bones}
log('imported', len(me.vertices), 'verts', len(me.polygons), 'faces', len(bpy.data.actions), 'actions')

# The part id of every body face is its material, before the materials go.
part_attr = me.attributes.new('part', 'INT', 'FACE')
part_attr.data.foreach_set('value', [p.material_index for p in me.polygons])


def weights_of(vertex):
    return {group_names[g.group]: g.weight for g in vertex.groups if g.weight > 1e-4}


# ----------------------------------------------------------------------------------------------------------------
# Reshape the hide: drop the old horns, raise a hump over the shoulders and a ridge along the spine.

bm = bmesh.new()
bm.from_mesh(me)
part_layer = bm.faces.layers.int['part']
old_horn = [f for f in bm.faces if f[part_layer] == HORN_OLD]
horn_verts = {v for f in old_horn for v in f.verts}
bmesh.ops.delete(bm, geom=old_horn, context='FACES_ONLY')
bmesh.ops.delete(bm, geom=[v for v in horn_verts if not v.link_faces], context='VERTS')
# The file stores every flat face with its own corners. Weld them, so the hide is one surface again (its faces stay
# flat-shaded: the exporter splits the corners back where it needs to).
before = len(bm.verts)
bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-5)
log('welded', before, '->', len(bm.verts))
bm.normal_update()
deform = bm.verts.layers.deform.active


def gauss(x):
    return math.exp(-x * x)


for v in bm.verts:
    weights = {group_names[k]: w for k, w in v[deform].items()} if deform else {}
    if weights.get('Head', 0) > 0.4:
        continue
    co = v.co
    up = max(0.0, v.normal.z)
    # A heavy hump of matted fur over the front shoulders.
    hump = 0.42 * gauss((co.y + 1.65) / 0.95) * up ** 1.5
    # A bony ridge right along the spine, from the neck to the haunches.
    if -3.2 < co.y < 2.6:
        ridge = 0.16 * gauss(co.x / 0.2) * up * min(1.0, (2.6 - co.y) / 0.6, (co.y + 3.2) / 0.6)
    else:
        ridge = 0.0
    co.z += hump + ridge
    # Broader at the shoulders, above the legs.
    if co.z > 2.6:
        co.x *= 1 + 0.09 * gauss((co.y + 1.7) / 0.9) * min(1.0, (co.z - 2.6) / 1.0)
bm.normal_update()
bm.to_mesh(me)
bm.free()
me.update()

body_kd = KDTree(len(me.vertices))
for v in me.vertices:
    body_kd.insert(v.co, v.index)
body_kd.balance()
body_weights = [weights_of(v) for v in me.vertices]
body_bvh = BVHTree.FromPolygons([v.co.copy() for v in me.vertices], [list(p.vertices) for p in me.polygons])


def nearest_weights(co, limit=None):
    """The skin weights of the nearest hide vertex (optionally only among vertices passing limit)."""
    if limit is None:
        _, index, _ = body_kd.find(co)
        return dict(body_weights[index])
    for _, index, _ in body_kd.find_n(co, 64):
        if limit(index):
            return dict(body_weights[index])
    _, index, _ = body_kd.find(co)
    return dict(body_weights[index])


def top_at(y, x=0.0):
    """Height of the hide's top at (x, y), by casting down."""
    hit = body_bvh.ray_cast(Vector((x, y, 9.0)), Vector((0, 0, -1)))
    return hit[0].z if hit[0] is not None else 4.4


# ----------------------------------------------------------------------------------------------------------------
# Part builder: each part is its own object with the same two UV layers and the same face attribute as the hide,
# so they all join cleanly into the one skinned mesh.

class Part:
    def __init__(self, name, part_id):
        self.name = name
        self.part_id = part_id
        self.verts = []
        self.weights = []
        self.faces = []  # (indices, params per corner, part id)

    def vert(self, co, weights):
        self.verts.append(Vector(co))
        self.weights.append(weights)
        return len(self.verts) - 1

    def face(self, indices, params=None, part_id=None):
        self.faces.append((list(indices), params or [(0.0, 0.0)] * len(indices), self.part_id if part_id is None else part_id))

    def build(self):
        mesh = bpy.data.meshes.new(self.name)
        mesh.from_pydata([tuple(v) for v in self.verts], [], [f[0] for f in self.faces])
        mesh.uv_layers.new(name='atlas')
        param = mesh.uv_layers.new(name='param')
        attr = mesh.attributes.new('part', 'INT', 'FACE')
        attr.data.foreach_set('value', [f[2] for f in self.faces])
        for poly, (_, params, _) in zip(mesh.polygons, self.faces):
            for corner, loop_index in enumerate(poly.loop_indices):
                param.data[loop_index].uv = params[corner]
        mesh.validate()
        mesh.update()
        obj = bpy.data.objects.new(self.name, mesh)
        bpy.context.scene.collection.objects.link(obj)
        for index, weights in enumerate(self.weights):
            total = sum(weights.values()) or 1.0
            for bone, weight in weights.items():
                group = obj.vertex_groups.get(bone) or obj.vertex_groups.new(name=bone)
                group.add([index], weight / total, 'REPLACE')
        return obj


def frames_along(points):
    """Parallel-transport frames (tangent, normal, binormal) along a polyline."""
    tangents = []
    for i in range(len(points)):
        a = points[max(0, i - 1)]
        b = points[min(len(points) - 1, i + 1)]
        tangents.append((b - a).normalized())
    normal = tangents[0].cross(Vector((0, 0, 1)))
    if normal.length < 1e-3:
        normal = tangents[0].cross(Vector((1, 0, 0)))
    normal.normalize()
    out = []
    for t in tangents:
        normal = (normal - t * normal.dot(t)).normalized()
        out.append((t, normal, t.cross(normal).normalized()))
    return out


def catmull(points, samples):
    out = []
    n = len(points) - 1
    for s in range(samples):
        u = s / (samples - 1) * n
        i = min(int(u), n - 1)
        t = u - i
        p0 = points[max(0, i - 1)]
        p1 = points[i]
        p2 = points[i + 1]
        p3 = points[min(n, i + 2)]
        t2, t3 = t * t, t * t * t
        out.append(0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3))
    return out


def tube(part, points, radii, sides, weights_at, closed_tip=True, u_turns=1.0):
    frames = frames_along(points)
    rings = []
    count = len(points)
    for i, (p, (t, n, b)) in enumerate(zip(points, frames)):
        ring = []
        for s in range(sides):
            a = 2 * math.pi * s / sides
            co = p + (n * math.cos(a) + b * math.sin(a)) * radii[i]
            ring.append(part.vert(co, weights_at(i, co)))
        rings.append(ring)
    for i in range(count - 1):
        v0 = i / (count - 1)
        v1 = (i + 1) / (count - 1)
        for s in range(sides):
            s1 = (s + 1) % sides
            u0 = s / sides * u_turns
            u1 = (s + 1) / sides * u_turns
            part.face([rings[i][s], rings[i][s1], rings[i + 1][s1], rings[i + 1][s]],
                      [(u0, v0), (u1, v0), (u1, v1), (u0, v1)])
    if closed_tip:
        tip = part.vert(points[-1] + frames[-1][0] * radii[-1] * 1.5, weights_at(count - 1, points[-1]))
        for s in range(sides):
            s1 = (s + 1) % sides
            part.face([rings[-1][s], rings[-1][s1], tip], [(s / sides, 0.97), ((s + 1) / sides, 0.97), (s / sides, 1.0)])
    return rings


# --- Horns: long crescents, out, up and forward, tips turning in. Rigid on the head.
horns = Part('horns', HORN)
for side in (1, -1):
    base = Vector((0.26, -3.96, 4.28))
    shape = [Vector(p) for p in (
        (0.26, -3.96, 4.28), (1.0, -3.88, 4.40), (1.88, -3.92, 4.52), (2.5, -4.25, 4.74),
        (2.72, -4.9, 5.08), (2.5, -5.5, 5.46), (2.05, -5.88, 5.74))]
    control = [base + (p - base) * HORN_SCALE for p in shape]
    control = [Vector((side * p.x, p.y, p.z)) for p in control]
    path = catmull(control, 17)
    radii = [0.27 * (1 - i / (len(path) - 1)) ** 0.85 + 0.018 for i in range(len(path))]
    tube(horns, path, radii, 8, lambda i, co: {'Head': 1.0})
horns_obj = horns.build()

# --- Spine spikes: obsidian blades along the ridge, biggest over the hump, leaning back.
spikes = Part('spikes', SPIKE)
spike_rows = []
for k in range(12):
    y = -3.05 + k * 0.47
    size = 0.38 + 0.62 * gauss((y + 1.5) / 1.4)
    spike_rows.append((0.0, y, size, 1.0))
for side in (1, -1):
    for y, size in ((-2.05, 0.55), (-1.45, 0.62), (-0.85, 0.45)):
        spike_rows.append((side * 0.62, y, size, 0.75))
for x, y, size, scale in spike_rows:
    z = top_at(y, x)
    base = Vector((x, y, z - 0.05))
    hit = body_bvh.ray_cast(Vector((x, y, 9.0)), Vector((0, 0, -1)))
    up = hit[1].normalized() if hit[1] is not None else Vector((0, 0, 1))
    up = (up + Vector((0, 0, 1))).normalized()
    if x != 0:
        up = (up + Vector((math.copysign(0.5, x), 0, 0))).normalized()
    lean = Vector((0, 1, 0))
    height = 0.95 * size * scale
    apex = base + up * height + lean * height * 0.42
    width = 0.17 * size + 0.06
    forward = Vector((0, -1, 0))
    across = up.cross(forward).normalized()
    ring = [base + forward * width * 1.3, base + across * width, base - forward * width * 0.9, base - across * width]
    weights = nearest_weights(base)
    ids = [spikes.vert(co, weights) for co in ring]
    tip = spikes.vert(apex, weights)
    for s in range(4):
        s1 = (s + 1) % 4
        spikes.face([ids[s], ids[s1], tip], [(s / 4, 0.0), ((s + 1) / 4, 0.0), (s / 4 + 0.125, 1.0)])
spikes_obj = spikes.build()

# --- Mantle: a shell lifted off the hide over the shoulders and round the neck, so it bends exactly as the hide does.
def in_mantle(center, normal, weights):
    if weights.get('Head', 0) > 0.35:
        return False
    y, z = center.y, center.z
    if not (-3.45 < y < -0.95):
        return False
    # The lower edge sweeps down toward the chest at the front, a cape-like line.
    t = (y + 3.45) / 2.5
    edge = 2.55 + 0.75 * t * t
    if z < edge:
        return False
    return normal.z > -0.35


mantle = Part('mantle', MANTLE)
src = bmesh.new()
src.from_mesh(me)
src.normal_update()
deform = src.verts.layers.deform.active
src_parts = src.faces.layers.int['part']
chosen = []
for f in src.faces:
    if f[src_parts] not in (FUR, FUR_LIGHT):
        continue
    center = f.calc_center_median()
    w = {}
    for v in f.verts:
        for k, val in v[deform].items():
            w[group_names[k]] = w.get(group_names[k], 0) + val / len(f.verts)
    if in_mantle(center, f.normal, w):
        chosen.append(f)
chosen_set = set(chosen)
# Distance of each shell vertex from the shell's border, along edges, for the gold trim.
shell_verts = {v for f in chosen for v in f.verts}
border = set()
for f in chosen:
    for e in f.edges:
        inside = sum(1 for lf in e.link_faces if lf in chosen_set)
        if inside == 1:
            border.update(e.verts)
dist = {v: (0.0 if v in border else 1e9) for v in shell_verts}
frontier = list(border)
while frontier:
    nxt = []
    for v in frontier:
        for e in v.link_edges:
            o = e.other_vert(v)
            if o not in dist:
                continue
            d = dist[v] + e.calc_length()
            if d < dist[o] - 1e-6:
                dist[o] = d
                nxt.append(o)
    frontier = nxt
index_of = {}
for v in shell_verts:
    offset = v.normal * 0.075 + Vector((0, 0, 0.02))
    weights = {group_names[k]: val for k, val in v[deform].items() if val > 1e-4}
    index_of[v] = mantle.vert(v.co + offset, weights)
for f in chosen:
    mantle.face([index_of[v] for v in f.verts], [(min(1.0, dist[v]), 0.0) for v in f.verts])
# A thick hem: the border edges dropped down a little, so the cloth has an edge you can see.
for f in chosen:
    for e in f.edges:
        if sum(1 for lf in e.link_faces if lf in chosen_set) != 1:
            continue
        a, b = e.verts
        ia, ib = index_of[a], index_of[b]
        wa, wb = mantle.weights[ia], mantle.weights[ib]
        da = mantle.vert(mantle.verts[ia] - a.normal * 0.07 - Vector((0, 0, 0.05)), wa)
        db = mantle.vert(mantle.verts[ib] - b.normal * 0.07 - Vector((0, 0, 0.05)), wb)
        # Wound so it faces outward: same order as the face that owns the edge.
        loop = next(l for l in e.link_loops if l.face in chosen_set)
        if loop.vert is a:
            mantle.face([ib, ia, da, db], [(0.0, 0.0)] * 4)
        else:
            mantle.face([ia, ib, db, da], [(0.0, 0.0)] * 4)
log('mantle dist', 'max', max(dist.values()), 'mean', sum(dist.values()) / len(dist), 'border', len(border), 'verts', len(shell_verts))
src.free()
mantle_obj = mantle.build()
log('mantle faces', len(chosen))

# --- The stole's two ends, hanging down the chest from the mantle's front edge.
stole = Part('stole', STOLE)
for side in (1, -1):
    rows = []
    zs = [3.2 - i * 0.2 for i in range(9)]
    for i, z in enumerate(zs):
        row = []
        for x in (side * 0.30, side * 0.74):
            # Cast from inside the chest out through its front, so the head in front of it isn't hit.
            hit = body_bvh.ray_cast(Vector((x, -1.9, z)), Vector((0, -1, 0)))
            y = hit[0].y if hit[0] is not None else -2.8
            row.append(Vector((x, y - 0.09 - 0.02 * i, z)))
        rows.append(row)
    # A pointed tip.
    tip = Vector((side * 0.52, rows[-1][0].y - 0.02, zs[-1] - 0.32))
    front, back = [], []
    for i, row in enumerate(rows):
        fr = []
        bk = []
        for j, co in enumerate(row):
            w = nearest_weights(co, lambda k: 'Head' not in body_weights[k] or body_weights[k]['Head'] < 0.2)
            fr.append(stole.vert(co, w))
            bk.append(stole.vert(co + Vector((0, 0.04, 0)), w))
        front.append(fr)
        back.append(bk)
    tw = nearest_weights(tip)
    t_front = stole.vert(tip, tw)
    t_back = stole.vert(tip + Vector((0, 0.04, 0)), tw)
    n = len(rows)
    for i in range(n - 1):
        v0, v1 = i / n, (i + 1) / n
        a, b = (0, 1) if side < 0 else (1, 0)
        stole.face([front[i][a], front[i][b], front[i + 1][b], front[i + 1][a]], [(1, v0), (0, v0), (0, v1), (1, v1)] if a else [(0, v0), (1, v0), (1, v1), (0, v1)])
        stole.face([back[i][b], back[i][a], back[i + 1][a], back[i + 1][b]], [(0.5, 0.5)] * 4)
        for j in (0, 1):
            c = (front[i][j], front[i + 1][j], back[i + 1][j], back[i][j])
            stole.face(list(c) if (j == 0) == (side > 0) else list(reversed(c)), [(0.02, 0.5)] * 4)
    a, b = (0, 1) if side < 0 else (1, 0)
    stole.face([front[-1][a], front[-1][b], t_front], [(1 if a else 0, (n - 1) / n), (0 if a else 1, (n - 1) / n), (0.5, 1.0)])
    stole.face([back[-1][b], back[-1][a], t_back], [(0.5, 0.5)] * 3)
stole_obj = stole.build()

# --- Gold rims round the top of each hoof, weighted like the hoof beneath.
rims = Part('rims', RIM)
hoof_verts = [v for v in me.vertices if any(me.polygons[p].material_index == HOOF for p in [])]
hoof_set = set()
for p in me.polygons:
    if p.material_index == HOOF:
        hoof_set.update(p.vertices)
clusters = {}
for i in hoof_set:
    co = me.vertices[i].co
    key = (co.x > 0, co.y > 0)
    clusters.setdefault(key, []).append(i)
for key, ids in clusters.items():
    top_z = max(me.vertices[i].co.z for i in ids)
    upper = [i for i in ids if me.vertices[i].co.z > top_z - 0.12]
    cx = sum(me.vertices[i].co.x for i in upper) / len(upper)
    cy = sum(me.vertices[i].co.y for i in upper) / len(upper)
    radius = max(math.hypot(me.vertices[i].co.x - cx, me.vertices[i].co.y - cy) for i in upper) + 0.05
    w = dict(body_weights[max(upper, key=lambda i: me.vertices[i].co.z)])
    sides = 10
    rings = []
    for (r, z) in ((radius - 0.02, top_z - 0.12), (radius + 0.04, top_z - 0.07), (radius + 0.03, top_z + 0.01), (radius - 0.04, top_z + 0.03)):
        rings.append([rims.vert((cx + r * math.cos(2 * math.pi * s / sides), cy + r * math.sin(2 * math.pi * s / sides), z), w) for s in range(sides)])
    for k in range(len(rings) - 1):
        for s in range(sides):
            s1 = (s + 1) % sides
            rims.face([rings[k][s], rings[k][s1], rings[k + 1][s1], rings[k + 1][s]], [(s / sides, k / 3)] * 4)
rims_obj = rims.build()

# --- The tail's glyph: a small glowing crystal at Tail7's end, with a ring round it.
glyph = Part('tailglyph', TAIL_GLYPH)
tail_head, tail_tail = bone_rest['Tail7']
axis = (tail_tail - tail_head).normalized()
center = tail_tail + axis * 0.42
w = {'Tail7': 1.0}
side_a = axis.cross(Vector((1, 0, 0))).normalized()
side_b = axis.cross(side_a).normalized()
top = glyph.vert(center - axis * 0.55, w)
bottom = glyph.vert(center + axis * 0.7, w)
mid = [glyph.vert(center + (side_a * math.cos(a) + side_b * math.sin(a)) * 0.3, w) for a in (0, math.pi / 2, math.pi, 3 * math.pi / 2)]
for s in range(4):
    s1 = (s + 1) % 4
    glyph.face([mid[s], mid[s1], top], [(0, 1)] * 3)
    glyph.face([mid[s1], mid[s], bottom], [(0, 1)] * 3)
ring_in = [glyph.vert(center + (side_a * math.cos(a) + side_b * math.sin(a)) * 0.44, w) for a in [2 * math.pi * s / 10 for s in range(10)]]
ring_out = [glyph.vert(center + (side_a * math.cos(a) + side_b * math.sin(a)) * 0.54, w) for a in [2 * math.pi * s / 10 for s in range(10)]]
for s in range(10):
    s1 = (s + 1) % 10
    glyph.face([ring_in[s], ring_out[s], ring_out[s1], ring_in[s1]], [(0, 1)] * 4)
    glyph.face([ring_in[s1], ring_out[s1], ring_out[s], ring_in[s]], [(0, 1)] * 4)
glyph_obj = glyph.build()

# ----------------------------------------------------------------------------------------------------------------
# Join into the one skinned mesh.

me.uv_layers.new(name='atlas')
me.uv_layers.new(name='param')
bpy.ops.object.select_all(action='DESELECT')
for ob in (horns_obj, spikes_obj, mantle_obj, stole_obj, rims_obj, glyph_obj, cow):
    ob.select_set(True)
bpy.context.view_layer.objects.active = cow
bpy.ops.object.join()
me = cow.data
for mat in list(me.materials):
    pass
me.materials.clear()
log('joined', len(me.vertices), 'verts', len(me.polygons), 'faces', sum(len(p.vertices) - 2 for p in me.polygons), 'tris')

# Unwrap everything into one atlas.
me.uv_layers.active = me.uv_layers['atlas']
log('uv layers', [u.name for u in me.uv_layers], 'active', me.uv_layers.active.name)
bpy.ops.object.select_all(action='DESELECT')
cow.select_set(True)
bpy.context.view_layer.objects.active = cow
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.004, area_weight=0.0, scale_to_bounds=True)
bpy.ops.uv.pack_islands(rotate=True, margin=0.004, shape_method='CONCAVE')
bpy.ops.object.mode_set(mode='OBJECT')
_uv = np.array([d.uv[:] for d in me.uv_layers['atlas'].data])
log('atlas uv bounds', _uv.min(0), _uv.max(0))

# ----------------------------------------------------------------------------------------------------------------
# Rasterise every triangle into the atlas: rest position, normal, part, and the part's own parameters per texel.

me.calc_loop_triangles()
uv_atlas = me.uv_layers['atlas'].data
uv_param = me.uv_layers['param'].data
parts = [0] * len(me.polygons)
me.attributes['part'].data.foreach_get('value', parts)
pos = np.zeros((SIZE, SIZE, 3), np.float32)
nor = np.zeros((SIZE, SIZE, 3), np.float32)
par = np.zeros((SIZE, SIZE, 2), np.float32)
pid = np.full((SIZE, SIZE), -1, np.int32)
vco = np.array([v.co[:] for v in me.vertices], np.float32)
vno = np.array([v.normal[:] for v in me.vertices], np.float32)
for tri in me.loop_triangles:
    loops = tri.loops
    uv = np.array([uv_atlas[l].uv[:] for l in loops], np.float32) * SIZE
    x0, y0 = np.floor(uv.min(0)).astype(int)
    x1, y1 = np.ceil(uv.max(0)).astype(int)
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(SIZE, x1 + 1), min(SIZE, y1 + 1)
    if x1 <= x0 or y1 <= y0:
        continue
    gx, gy = np.meshgrid(np.arange(x0, x1) + 0.5, np.arange(y0, y1) + 0.5)
    (ax, ay), (bx, by), (cx, cy) = uv
    det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
    if abs(det) < 1e-9:
        continue
    w0 = ((by - cy) * (gx - cx) + (cx - bx) * (gy - cy)) / det
    w1 = ((cy - ay) * (gx - cx) + (ax - cx) * (gy - cy)) / det
    w2 = 1 - w0 - w1
    inside = (w0 >= -0.02) & (w1 >= -0.02) & (w2 >= -0.02)
    if not inside.any():
        continue
    ys, xs = gy[inside].astype(int), gx[inside].astype(int)
    ws = np.stack([w0[inside], w1[inside], w2[inside]], 1)
    verts = list(tri.vertices)
    pos[ys, xs] = ws @ vco[verts]
    nor[ys, xs] = ws @ vno[verts]
    par[ys, xs] = ws @ np.array([uv_param[l].uv[:] for l in loops], np.float32)
    pid[ys, xs] = parts[tri.polygon_index]
covered = pid >= 0
log('atlas coverage', round(float(covered.mean()), 3))
nor /= np.maximum(1e-6, np.linalg.norm(nor, axis=2, keepdims=True))


# ----------------------------------------------------------------------------------------------------------------
# Procedural helpers (numpy, all deterministic).

def hash3(i, j, k):
    h = (i.astype(np.int64) * 73856093) ^ (j.astype(np.int64) * 19349663) ^ (k.astype(np.int64) * 83492791)
    h = (h ^ (h >> 13)) * 1274126177
    h = h ^ (h >> 16)
    return (h & 0xFFFF).astype(np.float32) / 65535.0


def value_noise(p, scale, seed=0):
    q = p * scale
    i = np.floor(q).astype(np.int64)
    f = q - i
    f = f * f * (3 - 2 * f)
    out = 0.0
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                w = (f[..., 0] if dx else 1 - f[..., 0]) * (f[..., 1] if dy else 1 - f[..., 1]) * (f[..., 2] if dz else 1 - f[..., 2])
                out = out + w * hash3(i[..., 0] + dx + seed * 7, i[..., 1] + dy, i[..., 2] + dz)
    return out


def fbm(p, scale, seed=0):
    return 0.55 * value_noise(p, scale, seed) + 0.3 * value_noise(p, scale * 2.1, seed + 1) + 0.15 * value_noise(p, scale * 4.3, seed + 2)


def smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


FONT = {
    0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
    1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
}
FONT_ARR = np.array([[[c == '#' for c in row] for row in FONT[d]] for d in (0, 1)], np.float32)  # (2, 7, 5)


def digits(a, b, cell, seed=0, fill=1.0):
    """1 where a 0 or 1 glyph is drawn at 2D coords (a, b) on a grid of cells this size (b grows up)."""
    ca = np.floor(a / cell)
    cb = np.floor(b / cell)
    la = a / cell - ca
    lb = b / cell - cb
    col = np.floor(la * 7 - 1).astype(int)
    row = 6 - np.floor(lb * 9 - 1).astype(int)
    ok = (col >= 0) & (col < 5) & (row >= 0) & (row < 7)
    bit = (hash3(ca.astype(np.int64), cb.astype(np.int64), np.full_like(ca, seed, dtype=np.int64)) > 0.5).astype(int)
    present = hash3(ca.astype(np.int64) + 11, cb.astype(np.int64), np.full_like(ca, seed + 3, dtype=np.int64)) < fill
    lit = np.zeros(a.shape, np.float32)
    lit[ok] = FONT_ARR[bit[ok], np.clip(row[ok], 0, 6), np.clip(col[ok], 0, 4)]
    return lit * present


def planar(p, n):
    """2D coords on the plane the normal mostly faces, for patterns laid flat on the hide."""
    ax = np.abs(n)
    a = np.where(ax[..., 0] >= np.maximum(ax[..., 1], ax[..., 2]), p[..., 1] * np.sign(n[..., 0] + 1e-6),
                 np.where(ax[..., 2] >= ax[..., 1], p[..., 1], p[..., 0]))
    b = np.where(ax[..., 0] >= np.maximum(ax[..., 1], ax[..., 2]), p[..., 2],
                 np.where(ax[..., 2] >= ax[..., 1], p[..., 0], p[..., 2]))
    return a, b


def circuit(a, b, cell=0.5, width=0.032, pad=0.06, seed=0):
    """Circuit-board traces: long runs along a with jogs along b, and round pads where runs end."""
    r = np.floor(b / cell)
    line = (r + 0.5 + 0.5 * (hash3(r.astype(np.int64), np.zeros_like(r, dtype=np.int64), np.full_like(r, seed, dtype=np.int64)) - 0.5)) * cell
    c = np.floor(a / cell)
    on = hash3(c.astype(np.int64), r.astype(np.int64), np.full_like(r, seed + 1, dtype=np.int64)) < 0.58
    on_next = hash3(c.astype(np.int64) + 1, r.astype(np.int64), np.full_like(r, seed + 1, dtype=np.int64)) < 0.58
    on_prev = hash3(c.astype(np.int64) - 1, r.astype(np.int64), np.full_like(r, seed + 1, dtype=np.int64)) < 0.58
    trace = (np.abs(b - line) < width) & on
    # Pads at the ends of a run.
    end_next = on & ~on_next
    end_prev = on & ~on_prev
    d_next = np.hypot(a - (c + 1) * cell, b - line)
    d_prev = np.hypot(a - c * cell, b - line)
    pads = (end_next & (d_next < pad)) | (end_prev & (d_prev < pad))
    rings = (end_next & (np.abs(d_next - pad * 1.6) < width * 0.7)) | (end_prev & (np.abs(d_prev - pad * 1.6) < width * 0.7))
    # Jogs: a run turning up to the next row at the end of its cell.
    r_up = r + 1
    line_up = (r_up + 0.5 + 0.5 * (hash3(r_up.astype(np.int64), np.zeros_like(r, dtype=np.int64), np.full_like(r, seed, dtype=np.int64)) - 0.5)) * cell
    jog_here = on & (hash3(c.astype(np.int64), r.astype(np.int64), np.full_like(r, seed + 2, dtype=np.int64)) < 0.35)
    jx = (c + 1) * cell - cell * 0.15
    jog = jog_here & (np.abs(a - jx) < width) & (b > line) & (b < line_up)
    return np.clip(trace.astype(np.float32) + jog + pads + 0.7 * rings, 0, 1)


def srgb(*rgb):
    return np.array(rgb, np.float32) / 255.0


# ----------------------------------------------------------------------------------------------------------------
# Paint.

color = np.zeros((SIZE, SIZE, 3), np.float32)
glow = np.zeros((SIZE, SIZE, 4), np.float32)
glow[..., 3] = 1.0
P = pos
N = nor
U = par[..., 0]
V = par[..., 1]


def paint(mask, rgb):
    color[mask] = rgb[mask] if rgb.ndim == 3 else rgb


# Hide: near-black with a blue-violet sheen on top, mottled.
hide = covered & ((pid == FUR) | (pid == FUR_LIGHT) | (pid == MUZZLE))
mott = fbm(P, 1.4, 1)
sheen = np.clip(N[..., 2] * 0.5 + 0.5, 0, 1) ** 2
base_dark = srgb(22, 20, 30)
base_sheen = srgb(58, 48, 92)
c_hide = base_dark + (base_sheen - base_dark) * (0.65 * sheen + 0.35 * mott)[..., None]
# Matted streaks along the body.
streak = value_noise(P * np.array([2.2, 0.35, 2.2], np.float32), 1.0, 5)
c_hide *= (0.82 + 0.3 * streak)[..., None]
paint(hide & (pid == FUR), c_hide)
# Slate patches (face and tail tuft), streaked with chalk.
slate = srgb(66, 70, 84) * (0.85 + 0.3 * mott)[..., None]
chalk_streak = value_noise(P * np.array([5.0, 1.0, 5.0], np.float32), 1.0, 9)
chalk = smooth(0.62, 0.78, chalk_streak) * (0.6 + 0.4 * value_noise(P, 3.0, 4))
c_slate = slate + (srgb(214, 216, 210) - slate) * (0.85 * chalk)[..., None]
paint(covered & (pid == FUR_LIGHT), c_slate)
paint(covered & (pid == MUZZLE), srgb(24, 18, 24) * (0.8 + 0.4 * mott)[..., None])
# Chalk smears on the hide too: a professor who leans on the board.
smear = smooth(0.7, 0.82, value_noise(P * np.array([3.5, 0.8, 3.5], np.float32), 1.0, 21)) * smooth(0.45, 0.6, value_noise(P, 0.9, 22))
fur_mask = covered & (pid == FUR)
color[fur_mask] = color[fur_mask] + (srgb(170, 172, 168) - color[fur_mask]) * (0.45 * smear[fur_mask])[..., None]

# Circuit veins in the hide (R), stronger on flanks, legs, neck and face; none on the belly.
a2, b2 = planar(P, N)
veins = circuit(a2, b2, 0.46, 0.03, 0.065, 3)
region = smooth(0.38, 0.55, fbm(P, 0.55, 7)) * smooth(-0.55, -0.2, N[..., 2])
veins_mask = hide & (pid != FUR_LIGHT)
vein_value = veins * region
glow[..., 0] = np.where(veins_mask, vein_value, 0)
# The veins are drawn in the colour map too, as faint etched lines, so they read even when dim.
color[veins_mask] = color[veins_mask] + (srgb(60, 120, 130) - color[veins_mask]) * (0.55 * vein_value[veins_mask])[..., None]
# Pulse phase: pulses start at the heart and run outward.
heart = np.array([0.0, -1.6, 2.9], np.float32)
phase = np.linalg.norm(P - heart, axis=2) / 6.0
glow[..., 3] = np.where(hide, 0.25 + 0.75 * np.clip(phase, 0, 1), 1.0)

# Hooves: obsidian with a faint violet glint.
paint(covered & (pid == HOOF), srgb(16, 13, 24) + srgb(30, 20, 50) * (mott * 0.5)[..., None])
# Eyes: black, and hot (B).
eye = covered & ((pid == EYES) | (pid == EYE_WHITE))
paint(eye, srgb(250, 235, 190))
glow[..., 2] = np.where(eye, 1.0, glow[..., 2])

# Horns: dark at the root, ivory, then gold at the tips, with etched glowing binary bands.
horn = covered & (pid == HORN)
t = np.clip(V, 0, 1)
ivory = srgb(214, 198, 160)
gold = srgb(226, 164, 52)
root = srgb(46, 36, 30)
c_horn = ivory + (gold - ivory) * smooth(0.45, 0.95, t)[..., None]
c_horn = root + (c_horn - root) * smooth(0.02, 0.2, t)[..., None]
c_horn *= (0.88 + 0.22 * value_noise(P, 6.0, 12))[..., None]
band_g = np.zeros(t.shape, np.float32)
band_c = np.zeros(t.shape, np.float32)
for k, centre in enumerate((0.2, 0.33, 0.46, 0.59, 0.71, 0.82)):
    half = 0.026 - 0.002 * k
    inband = np.abs(t - centre) < half
    edge = np.abs(np.abs(t - centre) - half) < 0.006
    seg = np.floor(U * 12).astype(np.int64)
    bit = hash3(seg, np.full_like(seg, k), np.full_like(seg, 40)) > 0.45
    gap = np.abs((U * 12) % 1 - 0.5) < 0.38
    band_c = np.maximum(band_c, edge.astype(np.float32))
    band_g = np.maximum(band_g, (inband & bit & gap).astype(np.float32) + 0.35 * edge)
paint(horn, c_horn)
# Engraved borders, then the lit bits between them.
color[horn & (band_c > 0)] = srgb(84, 56, 22)
color[horn & (band_g > 0.9)] = srgb(255, 222, 140)
glow[..., 1] = np.where(horn, np.clip(band_g + 0.5 * smooth(0.9, 1.0, t), 0, 1), glow[..., 1])

# Spikes: obsidian, violet at the edges, tips glowing (B).
spike = covered & (pid == SPIKE)
c_spike = srgb(18, 14, 30) + (srgb(90, 60, 160) - srgb(18, 14, 30)) * smooth(0.45, 0.8, V)[..., None]
c_spike = c_spike + (srgb(240, 225, 255) - c_spike) * smooth(0.78, 0.95, V)[..., None]
paint(spike, c_spike)
glow[..., 2] = np.where(spike, smooth(0.62, 0.92, V), glow[..., 2])

# Mantle: crimson-violet cloth with gold trim and rows of glowing 0s and 1s.
mantle_m = covered & (pid == MANTLE)
cloth = srgb(92, 18, 58) * (0.8 + 0.35 * fbm(P, 2.0, 30))[..., None]
weave = (np.sin(P[..., 1] * 120) * np.sin((P[..., 0] + P[..., 2]) * 120) > 0.5)
cloth *= (1 - 0.1 * weave)[..., None]
trim = U < 0.1
trim_line = (U > 0.14) & (U < 0.17)
ma, mb = planar(P, N)
glyphs = digits(ma + 0.07, mb, 0.24, 7, 0.8) * (U > 0.24)
c_mantle = cloth.copy()
c_mantle[trim] = srgb(208, 156, 56)
c_mantle[trim_line] = srgb(190, 140, 50)
c_mantle[glyphs > 0.5] = srgb(255, 210, 110)
paint(mantle_m, c_mantle)
glow[..., 1] = np.where(mantle_m, np.clip(glyphs + 0.25 * trim, 0, 1), glow[..., 1])

# Stole ends: gold trim at the sides and tip, one column of glowing digits down the middle.
stole_m = covered & (pid == STOLE)
side_trim = (U < 0.16) | (U > 0.84) | (V > 0.9)
column = digits((U - 0.18) * 0.64 * 0.4 / 0.4, (1 - V) * 2.4, 0.4 * 0.64, 13, 1.0) * (U > 0.2) * (U < 0.8) * (V < 0.88)
c_stole = cloth.copy()
c_stole[side_trim] = srgb(214, 160, 58)
c_stole[column > 0.5] = srgb(255, 214, 120)
paint(stole_m, c_stole)
glow[..., 1] = np.where(stole_m, np.clip(column + 0.3 * side_trim, 0, 1), glow[..., 1])

# Hoof rims: gold.
rim = covered & (pid == RIM)
paint(rim, srgb(196, 146, 52) * (0.85 + 0.3 * value_noise(P, 8.0, 50))[..., None])
glow[..., 1] = np.where(rim, 0.45, glow[..., 1])
# Tail glyph: white-gold, hot.
tg = covered & (pid == TAIL_GLYPH)
paint(tg, srgb(250, 236, 196))
glow[..., 2] = np.where(tg, 1.0, glow[..., 2])

# Grow every island a few texels so nearest sampling at seams never hits the empty background.
def dilate(img, mask, steps=4):
    img = img.copy()
    mask = mask.copy()
    for _ in range(steps):
        acc = np.zeros_like(img)
        cnt = np.zeros(mask.shape, np.float32)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            shifted = np.roll(np.roll(img, dy, 0), dx, 1)
            m = np.roll(np.roll(mask, dy, 0), dx, 1)
            acc += shifted * m[..., None]
            cnt += m
        grow = (~mask) & (cnt > 0)
        img[grow] = acc[grow] / cnt[grow][..., None]
        mask = mask | grow
    return img


color = dilate(color, covered)
glow = dilate(glow, covered)
glow[~covered & (glow[..., 3] == 0)] = (0, 0, 0, 1)


def to_image(name, data, non_color):
    img = bpy.data.images.new(name, SIZE, SIZE, alpha=True)
    rgba = data if data.shape[2] == 4 else np.concatenate([data, np.ones((SIZE, SIZE, 1), np.float32)], 2)
    img.pixels.foreach_set(np.clip(rgba, 0, 1).astype(np.float32).ravel())
    if non_color:
        img.colorspace_settings.name = 'Non-Color'
    img.file_format = 'PNG'
    img.pack()
    return img


color_img = to_image('hartloff_color', color, False)
glow_img = to_image('hartloff_glow', glow, True)

# The one material: colour map, and the glow mask in the emissive slot (the browser reads its channels itself).
mat = bpy.data.materials.new('hartloff')
mat.use_nodes = True
mat.use_backface_culling = True
nt = mat.node_tree
bsdf = nt.nodes['Principled BSDF']
tex_c = nt.nodes.new('ShaderNodeTexImage')
tex_c.image = color_img
tex_c.interpolation = 'Closest'
tex_g = nt.nodes.new('ShaderNodeTexImage')
tex_g.image = glow_img
tex_g.interpolation = 'Closest'
nt.links.new(tex_c.outputs['Color'], bsdf.inputs['Base Color'])
nt.links.new(tex_g.outputs['Color'], bsdf.inputs['Emission Color'])
bsdf.inputs['Emission Strength'].default_value = 1.0
bsdf.inputs['Roughness'].default_value = 1.0
me.materials.append(mat)
for p in me.polygons:
    p.material_index = 0
me.uv_layers.remove(me.uv_layers['param'])
me.attributes.remove(me.attributes['part'])
me.uv_layers.active = me.uv_layers['atlas']

# Clips keep the bull's names.
for action in bpy.data.actions:
    for clip in CLIPS:
        if action.name.startswith(clip + '_') and not action.name.startswith(clip + '_H'):
            action.name = clip
    if action.name.startswith('Idle_HitReact1'):
        action.name = 'Idle_HitReact1'
log('actions', sorted(a.name for a in bpy.data.actions))
arm.data.pose_position = 'POSE'

# ----------------------------------------------------------------------------------------------------------------
# Preview renders (optional): the boss in its rest pose and mid-headbutt, glow added on top.

if PREVIEW:
    os.makedirs(PREVIEW, exist_ok=True)
    scene = bpy.context.scene
    try:
        scene.render.engine = 'BLENDER_EEVEE_NEXT'
    except TypeError:
        scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 900
    scene.render.resolution_y = 700
    world = bpy.data.worlds.new('w')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.05, 0.05, 0.07, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    # The preview's emission: the mask's channels mixed into colours like the game does.
    pv = mat.copy()
    pv.name = 'preview'
    pnt = pv.node_tree
    pb = pnt.nodes['Principled BSDF']
    ptg = next(n for n in pnt.nodes if n.type == 'TEX_IMAGE' and n.image == glow_img)
    sep = pnt.nodes.new('ShaderNodeSeparateColor')
    pnt.links.new(ptg.outputs['Color'], sep.inputs['Color'])
    def scaled(output, rgb, strength):
        m = pnt.nodes.new('ShaderNodeMix')
        m.data_type = 'RGBA'
        m.blend_type = 'MULTIPLY'
        m.inputs['Factor'].default_value = 1.0
        rgbn = pnt.nodes.new('ShaderNodeCombineColor')
        pnt.links.new(output, rgbn.inputs[0])
        pnt.links.new(output, rgbn.inputs[1])
        pnt.links.new(output, rgbn.inputs[2])
        pnt.links.new(rgbn.outputs[0], m.inputs[6])
        m.inputs[7].default_value = (rgb[0] * strength, rgb[1] * strength, rgb[2] * strength, 1)
        return m.outputs[2]
    r = scaled(sep.outputs[0], (0.2, 0.9, 1.0), 2.0)
    g = scaled(sep.outputs[1], (1.0, 0.7, 0.25), 2.0)
    b = scaled(sep.outputs[2], (1.0, 0.95, 0.8), 3.0)
    add1 = pnt.nodes.new('ShaderNodeMix'); add1.data_type = 'RGBA'; add1.blend_type = 'ADD'; add1.inputs['Factor'].default_value = 1
    pnt.links.new(r, add1.inputs[6]); pnt.links.new(g, add1.inputs[7])
    add2 = pnt.nodes.new('ShaderNodeMix'); add2.data_type = 'RGBA'; add2.blend_type = 'ADD'; add2.inputs['Factor'].default_value = 1
    pnt.links.new(add1.outputs[2], add2.inputs[6]); pnt.links.new(b, add2.inputs[7])
    pnt.links.new(add2.outputs[2], pb.inputs['Emission Color'])
    me.materials[0] = pv
    sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN'))
    sun.data.energy = 2.5
    sun.rotation_euler = (math.radians(50), 0, math.radians(30))
    scene.collection.objects.link(sun)
    fill = bpy.data.objects.new('fill', bpy.data.lights.new('fill', 'SUN'))
    fill.data.energy = 0.6
    fill.rotation_euler = (math.radians(70), 0, math.radians(200))
    scene.collection.objects.link(fill)
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.data.lens = 40
    target = Vector((0, -1.2, 3.2))
    def shoot(name, yaw_deg, pitch_deg, dist, action=None, frame=0):
        if action:
            arm.animation_data_create()
            arm.animation_data.action = bpy.data.actions[action]
            scene.frame_set(frame)
        else:
            if arm.animation_data:
                arm.animation_data.action = None
            for pb_ in arm.pose.bones:
                pb_.matrix_basis = Matrix()
            scene.frame_set(0)
        yaw = math.radians(yaw_deg)
        pitch = math.radians(pitch_deg)
        cam.location = target + Vector((math.sin(yaw) * math.cos(pitch), -math.cos(yaw) * math.cos(pitch), math.sin(pitch))) * dist
        cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(PREVIEW, name + '.png')
        bpy.ops.render.render(write_still=True)
    shoot('front34', 35, 12, 15)
    shoot('side', 90, 5, 16)
    shoot('front', 0, 8, 13)
    shoot('top', 140, 55, 15)
    shoot('attack', 30, 10, 15, 'Attack_Headbutt', 10)
    shoot('gallop', 60, 10, 16, 'Gallop', 6)
    me.materials[0] = mat
    if arm.animation_data:
        arm.animation_data.action = None

# ----------------------------------------------------------------------------------------------------------------
# Export.

bpy.ops.object.select_all(action='DESELECT')
arm.select_set(True)
cow.select_set(True)
for ob in list(bpy.data.objects):
    if ob not in (arm, cow):
        bpy.data.objects.remove(ob, do_unlink=True)
if arm.animation_data:
    arm.animation_data.action = None
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format='GLB',
    export_texcoords=True,
    export_normals=True,
    export_tangents=False,
    export_materials='EXPORT',
    export_image_format='AUTO',
    export_skins=True,
    export_all_influences=False,
    export_animations=True,
    export_animation_mode='ACTIONS',
    export_force_sampling=True,
    export_optimize_animation_size=True,
    export_def_bones=False,
    export_apply=False,
    export_yup=True,
    export_draco_mesh_compression_enable=False,
    export_morph=False,
    export_lights=False,
    export_cameras=False,
)
log('wrote', OUT, os.path.getsize(OUT), 'bytes')
