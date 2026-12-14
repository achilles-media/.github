"""Gera dist/ a partir de src/. Sempre dá o mesmo resultado para a mesma fonte."""

import shutil
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
FONTE = RAIZ / "src"
SAIDA = RAIZ / "dist"

shutil.rmtree(SAIDA, ignore_errors=True)
for origem in sorted(FONTE.rglob("*")):
    if origem.is_dir():
        continue
    destino = SAIDA / origem.relative_to(FONTE)
    destino.parent.mkdir(parents=True, exist_ok=True)
    if origem.suffix == ".html":
        destino.write_text(origem.read_text(encoding="utf-8").replace("{{ANO}}", "2026"), encoding="utf-8")
    else:
        shutil.copyfile(origem, destino)
print(f"dist gerado em {SAIDA}")
