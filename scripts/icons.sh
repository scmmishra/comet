#!/bin/bash
# Renders the logo into native/assets/Comet.icon, the Icon Composer icon that macOS 26 shows, and into the
# iOS app icon. It also renders the Antigravity mark for the iOS app. The logo is black in light and dark mode alike. `scripts/package.sh` also renders Comet.icon
# into the .icns that older macOS shows. Run it after changing assets/logo.svg, and commit what it writes.
# Needs rsvg-convert (`brew install librsvg`).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
assets="$repo/assets"
out="$repo/native/assets"
ios_icon="$repo/ios/CometApp/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"

# The logo draws a whole macOS tile: its shadow, its fill (`tile`), the art and a lit rim. macOS 26 and iOS
# draw the icon's shape themselves, so each icon drops the parts that follow the shape, unclips the art and
# crops to the tile's square. $1 replaces the tile's fill.
art() {
  TILE="$1" perl -0pe 's/<use id="tile-(shadow|rim)"[^>]*\/>\n//g; s/<use id="tile" [^>]*\/>/$ENV{TILE}/; s/<g clip-path="url\(#clip\)">/<g>/; s/viewBox="0 0 1024 1024"/viewBox="100 100 824 824" width="1024" height="1024"/' "$assets/logo.svg" > "$work/art.svg"
  if grep -q 'id="tile\|#clip)' "$work/art.svg"; then
    echo "assets/logo.svg no longer has the tile parts this script drops" >&2
    exit 1
  fi
}
rm -rf "$out/Comet.icon"
mkdir -p "$out/Comet.icon/Assets"
# An Icon Composer layer is the art alone: macOS fills the shape from icon.json.
art ""
rsvg-convert -w 1024 -h 1024 "$work/art.svg" -o "$out/Comet.icon/Assets/logo.png"
# iOS takes an opaque square, so the art sits on the tile's fill, full bleed. A background colour makes
# rsvg-convert write the PNG without an alpha channel, which the App Store requires.
art '<rect width="1024" height="1024" fill="url(#bg)"/>'
rsvg-convert -w 1024 -h 1024 -b "#09090B" "$work/art.svg" -o "$ios_icon"
# The fill is the ends of the logo's tile gradient. Glass, shadow and translucency stay off, so macOS
# draws the art as it is.
cat > "$out/Comet.icon/icon.json" <<'EOF'
{
  "fill" : { "linear-gradient" : [ "srgb:0.18039,0.18039,0.20000,1.00000", "srgb:0.03529,0.03529,0.04314,1.00000" ] },
  "groups" : [
    {
      "layers" : [
        {
          "glass" : false,
          "image-name" : "logo.png",
          "name" : "Comet"
        }
      ],
      "shadow" : { "kind" : "neutral", "opacity" : 0 },
      "specular" : false,
      "translucency" : { "enabled" : false, "value" : 0 }
    }
  ],
  "supported-platforms" : { "squares" : [ "macOS" ] }
}
EOF

# iOS draws an asset catalog's SVG without its masks and blurs, so the Antigravity mark goes in as a PNG, at
# 3x of a 180 pt mark, more than the app draws it at.
agy="$repo/ios/CometApp/Assets.xcassets/Antigravity.imageset"
mkdir -p "$agy"
rsvg-convert -w 540 -h 540 "$assets/agents/antigravity.svg" -o "$agy/antigravity.png"
cat > "$agy/Contents.json" <<'EOF'
{
  "images" : [ { "filename" : "antigravity.png", "idiom" : "universal" } ],
  "info" : { "author" : "xcode", "version" : 1 }
}
EOF

echo "Wrote $out/Comet.icon, $ios_icon and $agy"
