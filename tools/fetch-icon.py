#!/usr/bin/env python3
"""
应用图标：直接取网易云网页官方 logo（不是手绘、不是放大糊图）。

素材优先级：
  1. 网页 HTML 里 `logo` 字段指向的 163 图床地址，用 ?param=1024y1024 拉原尺寸（实测就是 1024×1024 原生图）
  2. 退路：网页 favicon.ico（32×32），放大重建

拿到方形原图后按 macOS 图标惯例裁成圆角方形（squircle 近似），四周留透明边。

用法: fetch-icon.py <out.png> [--preview <dir>] [--flat]
      --flat  不裁圆角，保留原始方形（用于网页内嵌展示）
"""

import io
import os
import re
import subprocess
import sys

from PIL import Image, ImageDraw

PROXY = os.environ.get("NMW_PAC_PROXY", "http://127.0.0.1:8080")
CANVAS = 1024
CONTENT_RATIO = 0.90          # macOS 图标内容占比（其余为透明留边）
CORNER_RATIO = 0.2237         # Apple squircle 近似：圆角半径 ≈ 22.37%

HOMEPAGE = "https://music.163.com/"
FAVICON_FALLBACK = "https://s1.music.126.net/style/favicon.ico?v20180823"


def curl(url, timeout=15):
    out = subprocess.run(
        ["curl", "-sS", "-x", PROXY, "--max-time", str(timeout),
         "-A", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
               "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
         url],
        capture_output=True, check=False)
    return out.stdout if out.returncode == 0 else b""


def official_logo_url():
    """从网页 HTML 的 `logo` 字段解析官方 logo 地址。"""
    html = curl(HOMEPAGE).decode("utf-8", "ignore")
    m = re.search(r'"logo"\s*:\s*"(https?://[^"]+)"', html)
    if not m:
        m = re.search(r'og:image"\s+content="(https?://[^"]+)"', html)
    if not m:
        return None
    url = m.group(1).replace("\\/", "/")
    # 163 图床：把 param 换成 1024 拿原尺寸
    base = url.split("?")[0]
    return base + "?param=1024y1024"


def load_source(cache_dir):
    os.makedirs(cache_dir, exist_ok=True)
    cached = os.path.join(cache_dir, "logo-1024.jpg")

    if os.path.exists(cached) and os.path.getsize(cached) > 20000:
        im = Image.open(cached)
        print(f"  复用缓存 {cached} {im.size}")
        return im.convert("RGB"), "cache"

    url = official_logo_url()
    if url:
        blob = curl(url)
        if blob and len(blob) > 20000:
            open(cached, "wb").write(blob)
            im = Image.open(io.BytesIO(blob))
            print(f"  官方 logo ← {url} ({len(blob)}B) {im.size}")
            return im.convert("RGB"), "official"
        print("  官方 logo 拉取失败，回退 favicon")
    else:
        print("  HTML 里没找到 logo 字段，回退 favicon")

    blob = curl(FAVICON_FALLBACK)
    if not blob:
        raise SystemExit("无法获取任何图标素材")
    im = Image.open(io.BytesIO(blob))
    im.load()
    if hasattr(im, "ico") and im.ico.sizes():
        im = im.ico.getimage(sorted(im.ico.sizes())[-1])
    im = im.convert("RGBA")
    print(f"  favicon 回退 {im.size}（放大重建）")
    big = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    scaled = im.resize((1024, 1024), Image.LANCZOS)
    big.paste(scaled, (0, 0), scaled)
    return big.convert("RGB"), "favicon"


def squircle_mask(size, radius_ratio=CORNER_RATIO):
    """Apple 风格圆角方形（用超椭圆近似 squircle）。"""
    S = 4
    big = size * S
    mask = Image.new("L", (big, big), 0)
    d = ImageDraw.Draw(mask)
    r = int(big * radius_ratio)
    # 圆角矩形 + 超椭圆修正：先画圆角矩形，再叠加四角圆，视觉上接近 squircle
    d.rounded_rectangle([0, 0, big - 1, big - 1], radius=r, fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def build(src, canvas=CANVAS, ratio=CONTENT_RATIO, flat=False):
    content = int(canvas * ratio)
    art = src.resize((content, content), Image.LANCZOS).convert("RGBA")

    if not flat:
        art.putalpha(squircle_mask(content))

    out = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    off = (canvas - content) // 2
    out.paste(art, (off, off), art)
    return out


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    dst = sys.argv[1]
    preview = None
    if "--preview" in sys.argv:
        preview = sys.argv[sys.argv.index("--preview") + 1]
    flat = "--flat" in sys.argv

    cache = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build")
    src, kind = load_source(cache)
    icon = build(src, flat=flat)

    os.makedirs(os.path.dirname(os.path.abspath(dst)) or ".", exist_ok=True)
    icon.save(dst)
    print(f"wrote {dst} {icon.size} (source={kind}, flat={flat})")

    if preview:
        os.makedirs(preview, exist_ok=True)
        for s in (256, 128, 32):
            icon.resize((s, s), Image.LANCZOS).save(os.path.join(preview, f"preview-{s}.png"))
        print(f"  preview → {preview}")


if __name__ == "__main__":
    main()
