"""Build dist from src deterministically."""

import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "src"
OUTPUT = ROOT / "dist"

shutil.rmtree(OUTPUT, ignore_errors=True)
for source in sorted(SOURCE.rglob("*")):
    if source.is_dir():
        continue
    destination = OUTPUT / source.relative_to(SOURCE)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if source.suffix == ".html":
        destination.write_text(source.read_text(encoding="utf-8").replace("{{ANO}}", "2026"), encoding="utf-8")
    else:
        shutil.copyfile(source, destination)
print(f"Generated dist at {OUTPUT}")
