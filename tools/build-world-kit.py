"""
Builds client/public/models/world/kit.glb: a handful of CC0 KayKit Halloween Bits pieces (gravestones, grave
markers, a standing lantern, a broken fence pillar) gathered into one file for the world's props.

Each piece becomes one top-level node named after it, with its transforms applied, its origin at the middle of its
base and the ground at y = 0. They keep the pack's small colour-swatch texture, which world.ts turns into a flat
Lambert material like every other prop. No Draco or meshopt compression, so three.js loads it with no decoder.

Run (Blender 4.3, headless):
  /Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup --python tools/build-world-kit.py
Optional: -- --render <png> also renders a contact sheet of the pieces, for checking them.
"""
import os
import sys

import bpy
from mathutils import Vector

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SOURCE = os.path.join(ROOT, 'game-assets', 'kaykit-halloween-bits', 'models')
OUT = os.path.join(ROOT, 'client', 'public', 'models', 'world', 'kit.glb')
PIECES = [
    'gravestone',
    'grave_A',
    'grave_A_destroyed',
    'gravemarker_A',
    'gravemarker_B',
    'lantern_standing',
    'fence_pillar_broken',
]

args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
render_path = args[args.index('--render') + 1] if '--render' in args else None

# Start from an empty scene.
bpy.ops.wm.read_factory_settings(use_empty=True)

material = None
roots = []
for index, name in enumerate(PIECES):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=os.path.join(SOURCE, f'{name}.gltf'))
    added = [obj for obj in bpy.data.objects if obj not in before]
    meshes = [obj for obj in added if obj.type == 'MESH']
    if not meshes:
        raise SystemExit(f'{name}: no mesh in the file')
    # Bake every transform into the vertices, then join into a single mesh.
    bpy.ops.object.select_all(action='DESELECT')
    for obj in added:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    for obj in meshes:
        world = obj.matrix_world.copy()
        obj.parent = None
        obj.matrix_world = world
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.ops.object.select_all(action='DESELECT')
    for obj in meshes:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    piece = bpy.context.view_layer.objects.active
    for obj in added:
        if obj != piece and obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)
    piece.name = name
    piece.data.name = name
    # Origin at the middle of the base, standing on y = 0 (Blender's z is up).
    corners = [piece.matrix_world @ Vector(corner) for corner in piece.bound_box]
    low = min(c.z for c in corners)
    cx = (min(c.x for c in corners) + max(c.x for c in corners)) / 2
    cy = (min(c.y for c in corners) + max(c.y for c in corners)) / 2
    piece.data.transform(__import__('mathutils').Matrix.Translation((-cx, -cy, -low)))
    piece.location = (0, 0, 0)
    # One shared material for every piece, so the game converts it once.
    for slot in piece.material_slots:
        if material is None:
            material = slot.material
            material.name = 'kit'
        slot.material = material
    dims = piece.dimensions
    print(f'{name}: {dims.x:.2f} x {dims.y:.2f} x {dims.z:.2f} m, {len(piece.data.polygons)} faces')
    roots.append(piece)

# Spread them out for the contact sheet only; the export puts each back at the origin.
if render_path:
    for index, piece in enumerate(roots):
        piece.location = ((index % 4) * 3.2 - 4.8, (index // 4) * 3.2, 0)
    bpy.ops.object.light_add(type='SUN', location=(0, 0, 10))
    bpy.context.object.data.energy = 3
    bpy.context.object.rotation_euler = (0.7, 0.2, 0.6)
    bpy.ops.object.camera_add(location=(0, -12, 7))
    camera = bpy.context.object
    camera.rotation_euler = (1.08, 0, 0)
    bpy.context.scene.camera = camera
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE_NEXT'
    scene.render.resolution_x = 900
    scene.render.resolution_y = 560
    scene.render.filepath = render_path
    world = bpy.data.worlds.new('sheet')
    world.color = (0.2, 0.2, 0.22)
    scene.world = world
    bpy.ops.render.render(write_still=True)
    for piece in roots:
        piece.location = (0, 0, 0)

bpy.ops.object.select_all(action='DESELECT')
for piece in roots:
    piece.select_set(True)
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format='GLB',
    use_selection=True,
    export_yup=True,
    export_apply=True,
    export_draco_mesh_compression_enable=False,
    export_animations=False,
    export_skins=False,
    export_morph=False,
    export_cameras=False,
    export_lights=False,
)
print(f'wrote {OUT}: {os.path.getsize(OUT)} bytes, {len(roots)} pieces')
