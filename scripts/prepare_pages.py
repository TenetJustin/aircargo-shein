"""Prepare a static Pages site with synthetic data and a pinned browser runtime."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile, ZIP_DEFLATED
import json
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT),str(ROOT / "pages")]
from workbench_data import verify_upload, Results, round_view
from browser_runner import result_payload

SITE = ROOT / "_site"
DATA = SITE / "pages-data"
SAMPLES = ROOT / "samples"
DEMO = ROOT / "demo"
PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.29.3/full/"
FILES = {"pyodide.js", "pyodide.asm.js", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"}


def fetch(url):
    with urlopen(url, timeout=30) as response:
        return response.read()


def download(target, url):
    if not target.is_file():
        target.write_bytes(fetch(url))


def prepare_runtime():
    dst = DATA / "runtime"
    dst.mkdir(exist_ok=True)
    download(dst/"pyodide-lock.json", PYODIDE + "pyodide-lock.json")
    download(dst/"PYODIDE_LICENSE.txt", "https://raw.githubusercontent.com/pyodide/pyodide/0.29.3/LICENSE")
    pack = json.loads((dst/"pyodide-lock.json").read_text())["packages"]
    pending = ["numpy", "scipy"]
    while pending:
        package = pack[pending.pop()]
        if package["file_name"] not in FILES:
            FILES.add(package["file_name"])
            pending.extend(package["depends"])
    urls = [(f, PYODIDE + f) for f in FILES]
    for name, version in (("openpyxl","3.1.5"),("et_xmlfile","2.0.0")):
        release = json.loads(fetch(f"https://pypi.org/pypi/{name}/{version}/json"))
        wheel = next(item for item in release["urls"] if item["filename"].endswith(".whl"))
        urls.append((wheel["filename"], wheel["url"]))
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda pair: download(dst / pair[0], pair[1]), urls))


def main():
    SITE.mkdir(exist_ok=True)
    DATA.mkdir(exist_ok=True)
    shutil.copytree(ROOT/"static", SITE/"assets", dirs_exist_ok=True)
    for name in ("api.js","worker.js"):
        shutil.copy2(ROOT/"pages"/name, SITE/"assets"/name)
    source = (ROOT/"static"/"index.html").read_text(encoding="utf-8")
    source = source.replace("/assets/", "./assets/").replace("/api/sample/bills", "./pages-data/bills.xlsx").replace("/api/sample/stock", "./pages-data/stock.xlsx")
    source = source.replace("每次导入形成独立的输入版本。", "导入文件与审阅记录保存在当前浏览器。首次导入需加载计算引擎。")
    (SITE/"index.html").write_text(source, encoding="utf-8")
    (SITE/".nojekyll").touch()
    for name in ("LICENSE", "NOTICE", "COMMERCIAL-LICENSING.md"):
        shutil.copy2(ROOT/name, SITE/name)
    payload = result_payload(SAMPLES, DEMO)
    payload["files"] = []
    for role, pattern in (("bills","*提单*.xlsx"), ("stock","*每小时*.xlsx")):
        sample = next(SAMPLES.glob(pattern))
        payload["files"].append(verify_upload(role, sample.read_bytes(), sample.name))
        shutil.copy2(sample, DATA/f"{role}.xlsx")
    demo = Results(SAMPLES, DEMO)
    payload["rounds"] = [round_view(demo, (r["hour"], r["warehouse"])) for r in demo.options]
    (DATA/"demo.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    with ZipFile(DATA/"engine.zip", "w", ZIP_DEFLATED) as z:
        for f in (*ROOT.glob("engine/**/*.py"), ROOT/"workbench_data.py"):
            z.write(f, f.relative_to(ROOT))
        z.write(ROOT/"pages"/"browser_runner.py", "browser_runner.py")
    prepare_runtime()


if __name__ == "__main__":
    main()
