"""把 energy-icons.zip 打成插件用的单文件图标库 assets/energy-icons.json。

原始 zip 是 Energy Icons（MIT，© 2026 Sam Passmore / ItsSam），
这里只取它的 48px regular / bold 两套矢量图 + 索引（名称、分类、关键词）。
中文名来自 assets/energy-icons-zh.json（slug → 中文名，给素材库显示 + 中文搜索用）。
改图标库时：替换根目录的 energy-icons.zip，重跑本脚本，再跑测试。

    python scripts/build-energy-icons.py
"""
from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ZIP = ROOT / "energy-icons.zip"
OUT = ROOT / "assets" / "energy-icons.json"
ZH = ROOT / "assets" / "energy-icons-zh.json"


def main() -> int:
    if not ZIP.exists():
        print(f"缺少 {ZIP}", file=sys.stderr)
        return 1
    zh = json.loads(ZH.read_text("utf-8")) if ZH.exists() else {}
    with zipfile.ZipFile(ZIP) as z:
        meta = json.loads(z.read("energy-icons/icons.json"))
        icons = []
        for item in meta["icons"]:
            slug = item["slug"]
            svg = z.read(f"energy-icons/icons/{slug}/48.svg").decode("utf-8").strip()
            bold = z.read(f"energy-icons/icons/{slug}/48-bold.svg").decode("utf-8").strip()
            icons.append({
                "slug": slug,
                "name": item["name"],
                "zh": zh.get(slug, ""),
                "category": item["category"],
                "keywords": item.get("keywords", []),
                "svg": svg,
                "bold": bold,
            })
        license_text = z.read("energy-icons/LICENSE").decode("utf-8").strip()

    missing = [icon["slug"] for icon in icons if not icon["zh"]]
    if missing:
        print(f"警告：{len(missing)} 个图标没有中文名（{ZH.name}）：{missing[:8]}", file=sys.stderr)

    pack = {
        "name": meta.get("name", "Energy Icons"),
        "license": "MIT",
        "licenseText": license_text,
        "source": "energy-icons.zip (48px regular / bold)",
        "categories": meta.get("categories", []),
        "icons": icons,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{OUT} — {len(icons)} icons, {OUT.stat().st_size:,} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
