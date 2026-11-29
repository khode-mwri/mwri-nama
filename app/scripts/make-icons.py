#!/usr/bin/env python3
"""
Generate MwriFlix Android launcher icons and splash screens from the site logo.

Source of truth: <repo>/logo.jpg (512x512). Re-run after the logo changes:

    python app/scripts/make-icons.py

Outputs (overwrites Capacitor defaults):
  app/android/app/src/main/res/mipmap-*/ic_launcher.png            legacy square icon
  app/android/app/src/main/res/mipmap-*/ic_launcher_round.png      legacy circular icon
  app/android/app/src/main/res/mipmap-*/ic_launcher_foreground.png adaptive foreground (66dp safe zone)
  app/android/app/src/main/res/drawable*/splash.png                 splash screens
  app/android/app/src/main/res/values/ic_launcher_background.xml   brand background colour
"""

from pathlib import Path

from PIL import Image, ImageDraw

REPO_ROOT = Path(__file__).resolve().parents[2]
RES = REPO_ROOT / "app" / "android" / "app" / "src" / "main" / "res"
LOGO = REPO_ROOT / "logo.jpg"

BG = (11, 13, 18, 255)          # #0B0D12 — matches capacitor splash background
BRAND_RED = (229, 9, 20, 255)   # #E50914
BRAND_GOLD = (251, 191, 36, 255)  # #FBBF24

# density -> scale factor (mdpi = 1x)
DENSITIES = {"mdpi": 1.0, "hdpi": 1.5, "xhdpi": 2.0, "xxhdpi": 3.0, "xxxhdpi": 4.0}

SPLASH_PORT = {"mdpi": (320, 480), "hdpi": (480, 800), "xhdpi": (720, 1280),
               "xxhdpi": (960, 1600), "xxxhdpi": (1280, 1920)}


def load_logo(size):
    logo = Image.open(LOGO).convert("RGBA")
    if logo.size != (size, size):
        logo = logo.resize((size, size), Image.LANCZOS)
    return logo


def rounded_mask(size, radius_ratio):
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    radius = int(size * radius_ratio)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def circle_mask(size):
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.ellipse((0, 0, size - 1, size - 1), fill=255)
    return mask


def make_legacy_icon(px):
    """Square icon with rounded corners: brand background + logo inset."""
    canvas = Image.new("RGBA", (px, px), BG)
    inset = max(2, int(px * 0.08))
    inner = px - inset * 2
    canvas.alpha_composite(load_logo(inner), (inset, inset))
    canvas.putalpha(rounded_mask(px, 0.18))
    return canvas


def make_round_icon(px):
    canvas = Image.new("RGBA", (px, px), BG)
    inset = max(2, int(px * 0.10))
    inner = px - inset * 2
    canvas.alpha_composite(load_logo(inner), (inset, inset))
    canvas.putalpha(circle_mask(px))
    return canvas


def make_foreground(px_dp, scale):
    """Adaptive-icon foreground: full 108dp canvas, artwork inside the 66dp safe zone."""
    canvas_px = int(round(px_dp * scale))
    safe_px = int(round(66 * scale))
    canvas = Image.new("RGBA", (canvas_px, canvas_px), (0, 0, 0, 0))
    logo = load_logo(safe_px)
    offset = (canvas_px - safe_px) // 2
    canvas.alpha_composite(logo, (offset, offset))
    return canvas


def make_splash(width, height):
    canvas = Image.new("RGBA", (width, height), BG)
    logo_px = int(min(width, height) * 0.42)
    logo = load_logo(logo_px)
    x = (width - logo_px) // 2
    y = (height - logo_px) // 2
    # soft brand ring behind the logo
    ring = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(ring)
    pad = int(logo_px * 0.16)
    draw.ellipse((x - pad, y - pad, x + logo_px + pad, y + logo_px + pad),
                 outline=(*BRAND_RED[:3], 200), width=max(2, logo_px // 40))
    canvas.alpha_composite(ring)
    canvas.alpha_composite(logo, (x, y))
    return canvas


def write_png(img, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG", optimize=True)
    print(f"  {path.relative_to(RES)}  {img.size[0]}x{img.size[1]}")


def write_color(name, rgba):
    """Stores an opaque brand colour as a color resource."""
    path = RES / "values" / f"{name}.xml"
    path.parent.mkdir(parents=True, exist_ok=True)
    hex_value = "#{:02X}{:02X}{:02X}".format(*rgba[:3])
    path.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        f'    <color name="{name}">{hex_value}</color>\n</resources>\n',
        encoding="utf-8",
    )
    print(f"  values/{name}.xml -> {hex_value}")


def main():
    if not LOGO.exists():
        raise SystemExit(f"logo not found: {LOGO}")

    print("launcher icons")
    for density, scale in DENSITIES.items():
        folder = RES / f"mipmap-{density}"
        write_png(make_legacy_icon(int(round(48 * scale))), folder / "ic_launcher.png")
        write_png(make_round_icon(int(round(48 * scale))), folder / "ic_launcher_round.png")
        write_png(make_foreground(108, scale), folder / "ic_launcher_foreground.png")

    print("\nsplash screens")
    for density, (w, h) in SPLASH_PORT.items():
        write_png(make_splash(w, h), RES / f"drawable-port-{density}" / "splash.png")
        write_png(make_splash(h, w), RES / f"drawable-land-{density}" / "splash.png")
    write_png(make_splash(960, 1600), RES / "drawable" / "splash.png")

    print("\nbrand colours")
    write_color("ic_launcher_background", BG)
    write_color("colorPrimary", BRAND_RED)
    write_color("colorPrimaryDark", BG)
    write_color("colorAccent", BRAND_GOLD)

    print("\ndone")


if __name__ == "__main__":
    main()
