#!/usr/bin/env python3
"""Render a binary or ASCII STL into a high-contrast e-ink isometric blueprint PNG."""
import math
import os
import struct
import sys
from PIL import Image, ImageDraw, ImageFont


def read_stl_triangles(path):
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 84:
        return []
    is_ascii = data[:5].lower() == b"solid" and b"facet normal" in data[:4096].lower()
    tris = []
    if is_ascii:
        verts = []
        for line in data.decode("utf-8", errors="ignore").splitlines():
            parts = line.strip().split()
            if len(parts) == 4 and parts[0] == "vertex":
                try:
                    verts.append((float(parts[1]), float(parts[2]), float(parts[3])))
                except ValueError:
                    pass
                if len(verts) == 3:
                    tris.append((verts[0], verts[1], verts[2]))
                    verts = []
        if tris:
            return tris

    count = struct.unpack("<I", data[80:84])[0]
    expected = 84 + count * 50
    if expected <= len(data):
        step = max(1, count // 18000)
        for idx in range(0, count, step):
            off = 84 + idx * 50 + 12
            vals = struct.unpack("<9f", data[off : off + 36])
            tris.append(((vals[0], vals[1], vals[2]), (vals[3], vals[4], vals[5]), (vals[6], vals[7], vals[8])))
    return tris


def project_iso(pt):
    x, y, z = pt
    # Rotate around Z by 45 deg, then tilt X by 35.264 deg
    c45 = 0.70710678
    x1 = (x - y) * c45
    y1 = (x + y) * c45
    px = x1
    py = -(z * 0.81649658 - y1 * 0.57735027)
    depth = y1 * 0.81649658 + z * 0.57735027
    return px, py, depth


def main():
    if len(sys.argv) < 3:
        print("Usage: render-stl-blueprint.py <in.stl> <out.png> [title]", file=sys.stderr)
        sys.exit(1)
    stl_path = sys.argv[1]
    out_path = sys.argv[2]
    title = sys.argv[3] if len(sys.argv) > 3 else os.path.basename(stl_path)

    tris = read_stl_triangles(stl_path)
    W, H = 960, 640
    img = Image.new("RGB", (W, H), (248, 245, 236))
    draw = ImageDraw.Draw(img)
    draw.rectangle((4, 4, W - 5, H - 5), outline=(28, 40, 64), width=2)

    if not tris:
        draw.text((32, 32), f"CAD Blueprint: {title} (no geometry)", fill=(20, 20, 20))
        img.save(out_path)
        return

    min_x = min_y = min_z = float("inf")
    max_x = max_y = max_z = float("-inf")
    proj_tris = []
    pmin_x = pmin_y = float("inf")
    pmax_x = pmax_y = float("-inf")

    for a, b, c in tris:
        for vx, vy, vz in (a, b, c):
            if vx < min_x: min_x = vx
            if vy < min_y: min_y = vy
            if vz < min_z: min_z = vz
            if vx > max_x: max_x = vx
            if vy > max_y: max_y = vy
            if vz > max_z: max_z = vz

        pa = project_iso(a)
        pb = project_iso(b)
        pc = project_iso(c)
        for px, py, _ in (pa, pb, pc):
            if px < pmin_x: pmin_x = px
            if py < pmin_y: pmin_y = py
            if px > pmax_x: pmax_x = px
            if py > pmax_y: pmax_y = py

        # Normal in world space for directional e-ink shading
        ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
        vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
        nx = uy * vz - uz * vy
        ny = uz * vx - ux * vz
        nz = ux * vy - uy * vx
        nlen = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
        light = abs((nx * 0.45 + ny * 0.35 + nz * 0.82) / nlen)
        depth = (pa[2] + pb[2] + pc[2]) / 3.0
        proj_tris.append((depth, pa, pb, pc, light))

    span_x = max(1e-3, pmax_x - pmin_x)
    span_y = max(1e-3, pmax_y - pmin_y)
    pad_x, pad_top, pad_bot = 64, 52, 72
    scale = min((W - pad_x * 2) / span_x, (H - pad_top - pad_bot) / span_y)
    cx = W / 2.0 - ((pmin_x + pmax_x) / 2.0) * scale
    cy = pad_top + (H - pad_top - pad_bot) / 2.0 - ((pmin_y + pmax_y) / 2.0) * scale

    proj_tris.sort(key=lambda t: t[0])

    # Light blueprint grid
    for gx in range(48, W - 40, 48):
        draw.line((gx, 24, gx, H - 56), fill=(230, 226, 214), width=1)
    for gy in range(48, H - 56, 48):
        draw.line((24, gy, W - 24, gy), fill=(230, 226, 214), width=1)

    for _depth, pa, pb, pc, light in proj_tris:
        pts = [
            (pa[0] * scale + cx, pa[1] * scale + cy),
            (pb[0] * scale + cx, pb[1] * scale + cy),
            (pc[0] * scale + cx, pc[1] * scale + cy),
        ]
        shade = int(175 + min(1.0, light) * 72)
        fill = (shade - 6, shade - 2, min(255, shade + 6))
        draw.polygon(pts, fill=fill, outline=(36, 54, 84))

    dx = max_x - min_x
    dy = max_y - min_y
    dz = max_z - min_z
    caption = f"CAD 3D: {title}  |  {dx:.1f} x {dy:.1f} x {dz:.1f} mm"
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 18)
    except Exception:
        font = ImageFont.load_default()
    draw.rectangle((4, H - 46, W - 5, H - 5), fill=(236, 232, 220), outline=(28, 40, 64), width=1)
    draw.text((20, H - 34), caption, fill=(20, 32, 56), font=font)
    img.save(out_path)


if __name__ == "__main__":
    main()
