"""Build every new logo asset from the two uploads."""
from PIL import Image, ImageDraw
import numpy as np, shutil, os
from collections import deque
from scipy import ndimage

REPO = "/home/user/ceejaydavicks.github.io"
OUT = "/tmp/logowork/out"
BG = (5, 5, 7)          # #050507
TOL = 12
PAD = 0.04
os.makedirs(OUT, exist_ok=True)

def flood(rgb, tol=TOL):
    lum = np.max(rgb, axis=2); dark = lum <= tol
    h, w = lum.shape
    out = np.zeros((h, w), bool); q = deque()
    for x in range(w):
        for y in (0, h-1):
            if dark[y, x] and not out[y, x]: out[y, x] = True; q.append((y, x))
    for y in range(h):
        for x in (0, w-1):
            if dark[y, x] and not out[y, x]: out[y, x] = True; q.append((y, x))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1,0),(-1,0),(0,1),(0,-1)):
            ny, nx = y+dy, x+dx
            if 0 <= ny < h and 0 <= nx < w and dark[ny, nx] and not out[ny, nx]:
                out[ny, nx] = True; q.append((ny, nx))
    return out

def cut(path):
    rgb = np.asarray(Image.open(path).convert("RGB")).astype(np.float64)
    outside = flood(rgb); art = ~outside
    ring = np.ones((3, 3), bool)
    edge = art & ndimage.binary_dilation(outside, ring)
    interior = art & ~edge
    _, (iy, ix) = ndimage.distance_transform_edt(~interior, return_indices=True)
    L = rgb[iy, ix]
    peak = L.max(axis=2)
    a = np.where(peak > 8, rgb.max(axis=2) / np.maximum(peak, 1), 1.0)
    out = np.zeros(rgb.shape[:2] + (4,), np.float64)
    out[..., :3] = rgb
    out[..., 3] = np.where(outside, 0.0, 255.0)
    for y, x in zip(*np.nonzero(edge)):
        if peak[y, x] <= 8: continue
        if a[y, x] <= 0.05: out[y, x, 3] = 0.0; continue
        out[y, x, :3] = L[y, x]; out[y, x, 3] = 255.0 * min(a[y, x], 1.0)
    img = Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGBA")
    x0, y0, x1, y1 = img.getbbox()
    aw, ah = x1 - x0, y1 - y0
    pad = int(round(max(aw, ah) * PAD))
    return img.crop((x0-pad, y0-pad, x1+pad, y1+pad)), (aw, ah)

wide, wdims = cut("/tmp/arena-coding-uploads/20261209_111110_0000.png")
icon, idims = cut("/tmp/arena-coding-uploads/20261209_110605_0000.png")
print("wide", wdims, "->", wide.size, " icon", idims, "->", icon.size)

def save_both(img, name):
    img.save(f"{OUT}/{name}.png", optimize=True)
    img.save(f"{OUT}/{name}.webp", lossless=True, method=6, quality=100)
    print("  ", name, img.size)

save_both(wide, "logo-v2")
save_both(icon, "logo-icon-v2")

# --- favicons / app icons: icon on a #050507 square, ~12% padding ----------
def tile(size, pad_ratio=0.12, radius_ratio=None):
    base = Image.new("RGBA", (size, size), BG + (255,))
    inner = size * (1 - 2*pad_ratio)
    scale = inner / icon.height
    w = round(icon.width * scale); h = round(icon.height * scale)
    art = icon.resize((w, h), Image.LANCZOS)
    base.alpha_composite(art, ((size - w)//2, (size - h)//2))
    return base

for size, name in ((16, "favicon-v2-16"), (32, "favicon-v2-32"),
                   (180, "apple-touch-icon-v2"), (192, "favicon-v2-192"),
                   (512, "favicon-v2-512")):
    tile(size).save(f"{OUT}/{name}.png", optimize=True)
    print("   favicon", name, (size, size))
# the 16px glyph is tiny: give it a touch more room so the figure is legible
tile(16, 0.06).save(f"{OUT}/favicon-v2-16.png", optimize=True)

# --- og fallback: wide logo centred on 1200x630 #050507 -------------------
og = Image.new("RGBA", (1200, 630), BG + (255,))
target_h = 300
w = round(wide.width * target_h / wide.height)
og.alpha_composite(wide.resize((w, target_h), Image.LANCZOS), ((1200 - w)//2, (630 - target_h)//2))
og.convert("RGB").save(f"{OUT}/og-logo-v2.png", optimize=True)
print("   og-logo-v2.png", og.size)
