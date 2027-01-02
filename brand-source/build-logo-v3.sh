#!/usr/bin/env bash
# Builds the v3 brand assets from the three unmodified uploads in
# brand-source/logo-v3-originals/. The artwork is never recoloured, shifted,
# sharpened or redrawn: the JPEGs are gradient letters on pure black, so
# "transparency" is colour-to-alpha (alpha = max(r,g,b) above a small noise
# floor, then RGB divided back out so the anti-aliased edge keeps its own
# colour and leaves no dark fringe over light surfaces).
#
#   ./brand-source/build-logo-v3.sh
#
# Outputs (new file names; the six root icons keep their spec'd names and are
# refreshed in place, with their previous bytes kept in brand-source):
#   assets/logo-wordmark-v3.{png,webp}         400x280  header/footer/age gate/admin
#   assets/logo-mark-v3.{png,webp}             320x227  preloader
#   assets/logo-mark-square-v3.{png,webp}      256x256  drawer 34x34 slot
#   assets/og-logo-v3.png                     1200x630  link preview fallback
#   favicon.ico (16+32+48), favicon-48x48.png, favicon-96x96.png,
#   favicon-192x192.png, apple-touch-icon.png (180), icon-512.png,
#   icon-maskable-512.png                       solid black, BM mark
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=brand-source/logo-v3-originals
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# Keep the bytes of every root icon this script replaces, once, so the previous
# art is never lost: brand-source/logo-v3-originals/old-root-icons/
if [ ! -d "$SRC/old-root-icons" ]; then
  mkdir -p "$SRC/old-root-icons"
  for f in favicon.ico favicon-48x48.png favicon-96x96.png favicon-192x192.png \
           apple-touch-icon.png icon-512.png site.webmanifest; do
    [ -f "$f" ] && cp "$f" "$SRC/old-root-icons/$f"
  done
fi

FLOOR=0.06   # background JPEG noise sits below max(r,g,b)=15/255
DEN=0.94     # 1 - FLOOR

# Black -> transparent. $1 src, $2 dst
transparent() {
  convert "$1" -fuzz 8% -trim +repage -alpha set \
    -channel A -fx "(max(max(r,g,b),0)>$FLOOR?((max(max(r,g,b),0)-$FLOOR)/$DEN):0)" \
    -channel RGB -fx "u/(a>0.004?a:1)" +channel -strip "png32:$2"
}

# --- wordmark (BOOTY over MANSION) ----------------------------------------
# Image 3 is the same artwork as image 2 at a higher resolution (829x581 after
# trimming vs 644x449), so it is the master for every on-page use.
transparent "$SRC/wordmark-square-1024.jpg" "$TMP/word.png"
convert "$TMP/word.png" -bordercolor none -border 3% -filter Lanczos -resize 400x \
  -strip "png32:assets/logo-wordmark-v3.png"
convert "assets/logo-wordmark-v3.png" -quality 72 -define webp:alpha-quality=100 \
  -define webp:method=6 -define webp:sharp-yuv=true "assets/logo-wordmark-v3.webp"

# --- BM mark ---------------------------------------------------------------
transparent "$SRC/bm-icon-1024.jpg" "$TMP/mark.png"
# preloader: 1.4:1, 4% padding, 320px wide (drawn at <=210px there)
convert "$TMP/mark.png" -bordercolor none -border 4% -filter Lanczos -resize 320x \
  -strip "png32:assets/logo-mark-v3.png"
convert "assets/logo-mark-v3.png" -quality 72 -define webp:alpha-quality=100 \
  -define webp:method=6 -define webp:sharp-yuv=true "assets/logo-mark-v3.webp"
# drawer: letters at 84% of a square canvas so the 34x34 slot is filled evenly
convert "$TMP/mark.png" -filter Lanczos -resize $((256 * 84 / 100))x \
  -background none -gravity center -extent 256x256 -strip "png32:assets/logo-mark-square-v3.png"
convert "assets/logo-mark-square-v3.png" -quality 72 -define webp:alpha-quality=100 \
  -define webp:method=6 -define webp:sharp-yuv=true "assets/logo-mark-square-v3.webp"

# --- link-preview card: square wordmark centred on solid black -------------
convert -size 1200x630 xc:black \( "$TMP/word.png" -filter Lanczos -resize x378 \) \
  -gravity center -composite -dither FloydSteinberg -colors 256 -strip "assets/og-logo-v3.png"

# --- icons: BM mark on solid black, 8% padding (maskable 20%) --------------
convert -size 512x512 xc:black \
  \( "$TMP/mark.png" -filter Lanczos -resize $((512 * 84 / 100))x \) \
  -gravity center -composite "$TMP/icon.png"
convert -size 512x512 xc:black \
  \( "$TMP/mark.png" -filter Lanczos -resize $((512 * 60 / 100))x \) \
  -gravity center -composite "$TMP/icon-maskable.png"

png_icon() { convert "$1" -filter Lanczos -resize "$2" -dither FloydSteinberg -colors 256 -strip "$3"; }
png_icon "$TMP/icon.png" 48x48   favicon-48x48.png
png_icon "$TMP/icon.png" 96x96   favicon-96x96.png
png_icon "$TMP/icon.png" 192x192 favicon-192x192.png
png_icon "$TMP/icon.png" 180x180 apple-touch-icon.png
png_icon "$TMP/icon.png" 512x512 icon-512.png
png_icon "$TMP/icon-maskable.png" 512x512 icon-maskable-512.png
convert "$TMP/icon.png" -filter Lanczos -dither FloydSteinberg -colors 256 \
  -define icon:auto-resize=48,32,16 favicon.ico

echo "--- built ---"
identify -format "%f  %wx%h\n" assets/logo-wordmark-v3.png assets/logo-mark-v3.png \
  assets/logo-mark-square-v3.png assets/og-logo-v3.png favicon.ico favicon-*.png \
  apple-touch-icon.png icon-512.png icon-maskable-512.png
echo "--- bytes ---"
ls -l assets/logo-*-v3.* assets/og-logo-v3.png favicon.ico favicon-*.png \
  apple-touch-icon.png icon-*.png | awk '{printf "%-36s %7d\n", $9, $5}'
