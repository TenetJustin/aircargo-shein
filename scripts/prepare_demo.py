"""Regenerate the deployment's synthetic F3-format workbook and audited demo."""
from pathlib import Path
import subprocess
import sys
from openpyxl import Workbook

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"
OUT = ROOT / "demo"
PERIODS = [(6, 10, 14), (12, 8, 13)]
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
    price = bills.create_sheet("目的港单kg成本")
    price.append(("目的港代码", "单价"))
    price.append(("DWC", 12))
    bills.save(SAMPLES / "演示提单.xlsx")

    stock = Workbook()
    stock.active.title = "使用备注"
    stock.active.append(("合成样例，所有提单、渠道、运价和仓位为演示数据。",))
    hourly = stock.create_sheet("每小时体积_宽表")
    hourly.append(("渠道ID", "渠道注入点", "子仓ID", "敏感品", "合计体积",
                   *(f"2026-10-{day:02d} 07:00-08:00" for day, _, _ in PERIODS)))
    density = stock.create_sheet("每天体积重量密度")
    density.append(("渠道ID", "渠道注入点", "子仓ID", "敏感品", "日期", "体积", "重量", "密度"))
    for n, (day, first, second) in enumerate(PERIODS):
        for channel, quantity, rho in ((91001, first, 120), (91002, second, 180)):
            vols = [0] * len(PERIODS)
            vols[n] = quantity
            # Periods use unique channels so each hourly wide-table key remains unique.
            ids = (channel+n*10, "DWC", 601, "普货")
            hourly.append((*ids, quantity, *vols))
            for d in (day-1, day):
                density.append((*ids, f"2026-10-{d:02d}", quantity, rho*quantity, rho))
    for w in range(602,609):
        hourly.append((99000+w, "DWC", w, "普货", 0, 0, 0))
    stock.save(SAMPLES / "演示每小时货源.xlsx")


def main():
    make_workbooks()
    OUT.mkdir(exist_ok=True)
    for script, flag in (("运行配载.py", "--output-dir"), ("核验交付.py", "--result-dir")):
        extra = ["--workbench-trace", str(OUT / "trades.jsonl")] if flag == "--output-dir" else []
        subprocess.run([sys.executable, str(ROOT / "engine" / script), "--input-dir", str(SAMPLES),
                        flag, str(OUT), *extra], check=True)


if __name__ == "__main__":
    main()
