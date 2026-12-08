"""Regenerate the deployment's synthetic F3-format workbook and audited demo."""
from pathlib import Path
import subprocess
import sys
from openpyxl import Workbook

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from workbench_data import COMPARISONS
SAMPLES = ROOT / "samples"
OUT = ROOT / "demo"
PERIODS = [(6, 10, 14), (12, 8, 13)]
TYPES = ("普货", "敏感普货", "干电", "锂电")
BILLS = (
    "提单号", "提交时间", "航班路由", "目的港代码", "计划体积(m³)", "计划起飞时间",
    "计划到达时间", "需求到站时间", "最早提货时间", "计费类型", "锁版舱位号", "舱位编码", "舱位可走敏感品类型",
)


def make_workbooks():
    SAMPLES.mkdir(exist_ok=True)
    bills = Workbook()
    detail = bills.active
    detail.title = "提单明细"
    detail.append(BILLS)
    for n, (day, first, second) in enumerate(PERIODS, 1):
        pickup = f"2026-10-{day:02d} 08:00:00"
        due = f"2026-10-{day:02d} 08:30:00"
        for i, (qty, billing) in enumerate(((first, "包机"), (second, "按重量")), 1):
            detail.append((f"DEMO-{n:02}{i}", pickup, "HKG–DWC", "DWC", qty, None, None, due,
                           pickup, billing, f"DEMO-ULD-{n:02}", None, "普货"))
        for i, grade in enumerate(TYPES[1:], 1):
            detail.append((f"DEMO-{n:02}0{i}", pickup, "HKG–DWC", "DWC", i + 3,
                           None, None, due, pickup, "按重量", None, None, grade))
        for shift, hour in enumerate((10, 12), 1):
            pickup = f"2026-10-{day:02d} {hour:02d}:00:00"
            due = f"2026-10-{day:02d} {hour:02d}:30:00"
            for i, grade in enumerate(TYPES):
                cap = (3, 3, 4, 8)[i] if shift == 1 else (4, 3, 4, 5)[i]
                detail.append((f"DEMO-{n:02}{shift}{i+1}", pickup, "HKG–DWC", "DWC",
                               cap, None, None, due, pickup, "按重量", None, None, grade))
        for suffix, cap in (("A", 12), ("B", 6), ("C", 6)):
            detail.append((f"DEMO-{n:02}{suffix}", pickup, "HKG–DWC", "DWC", cap,
                           None, None, due, pickup, "按重量", None, None, "普货"))
    price = bills.create_sheet("目的港单kg成本")
    price.append(("目的港代码", "单价"))
    price.append(("DWC", 12))
    bills.save(SAMPLES / "演示提单.xlsx")

    stock = Workbook()
    stock.active.title = "使用备注"
    stock.active.append(("合成样例，所有提单、渠道、运价和仓位为演示数据。",))
    hourly = stock.create_sheet("每小时体积_宽表")
    hours = [(day, hour) for day, _, _ in PERIODS for hour in (7, 9, 11)]
    hourly.append(("渠道ID", "渠道注入点", "子仓ID", "敏感品", "合计体积",
                   *(f"2026-10-{day:02d} {hour:02d}:00-{hour+1:02d}:00" for day, hour in hours)))
    density = stock.create_sheet("每天体积重量密度")
    density.append(("渠道ID", "渠道注入点", "子仓ID", "敏感品", "日期", "体积", "重量", "密度"))
    def add(channel, port, warehouse, grade, day, hour, quantity, rho):
        vols = [0] * len(hours)
        vols[hours.index((day,hour))] = quantity
        ids = (channel, port, warehouse, grade)
        hourly.append((*ids, quantity, *vols))
        for d in (day-1, day):
            density.append((*ids, f"2026-10-{d:02d}", quantity, rho*quantity, rho))

    for n, (day, first, second) in enumerate(PERIODS):
        add(91001+n*100, "DWC", 601, "普货", day, 7, first, 120)
        add(91002+n*100, "DXB", 601, "普货", day, 7, second, 180)
        for i, grade in enumerate(TYPES[1:], 1):
            add(91002+n*100+i, "DWC", 601, grade, day, 7, i+3, 120+i*15)
        add(91006+n*100, "DWC", 601, "普货", day, 11, 12, 120)
        for shift, hour in enumerate((9,11), 1):
            for i, grade in enumerate(TYPES):
                qty = (3, 3, 4, 5)[i] if shift == 1 else (4, 3, 4, 5)[i]
                add(91000+n*100+shift*10+i, "DWC", 601, grade, day, hour, qty, 130+i*15)
    for w in range(602,609):
        hourly.append((99000+w, "DWC", w, "普货", 0, *([0]*len(hours))))
    stock.save(SAMPLES / "演示每小时货源.xlsx")


def main():
    make_workbooks()
    for method in ("selected", *COMPARISONS):
        folder = OUT if method == "selected" else OUT / method
        folder.mkdir(parents=True, exist_ok=True)
        for script, flag in (("运行配载.py", "--output-dir"), ("核验交付.py", "--result-dir")):
            extra = ["--workbench-trace", str(folder / "trades.jsonl")] if flag == "--output-dir" else []
            subprocess.run([sys.executable, str(ROOT / "engine" / script), "--input-dir", str(SAMPLES),
                            flag, str(folder), "--method", method, *extra], check=True)



if __name__ == "__main__":
    main()
