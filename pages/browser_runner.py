"""Run the audited solver in a Pyodide worker using its virtual filesystem."""
import json
from functools import lru_cache
from pathlib import Path
import runpy
import sys

from workbench_data import Results, read_json, round_view

ROOT = Path(__file__).resolve().parent
INPUT = Path("/job/inputs")
OUTPUT = Path("/job/result")
ENGINE_MODULES = ("benchmark", "continuous", "stress", "switch_policy", "beam_tuning",
                  "strategies", "round_swaps", "transport")


@lru_cache(maxsize=2)
def results_for(inputs, output):
    return Results(inputs, output)


def result_payload(inputs, output):
    result = results_for(inputs, output)
    audit = read_json(output / "verification.json")
    return dict(timelineVersion=2, metrics=read_json(output / "evaluation_metrics.json"), hash=audit["allocation_sha256"],
                options=result.options, default=result.default,
                warehouses=sorted({r["warehouse"] for r in result.options}))


def solve(method='selected'):
    results_for.cache_clear()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    (OUTPUT / "switches.csv").unlink(missing_ok=True)
    for key in ENGINE_MODULES:
        sys.modules.pop(key, None)
    original = sys.argv
    try:
        for script, args in (
            ("运行配载.py", ["--output-dir", str(OUTPUT), "--workbench-trace", str(OUTPUT / "trades.jsonl")]),
            ("核验交付.py", ["--result-dir", str(OUTPUT)]),
        ):
            filename = str(ROOT / "engine" / script)
            sys.argv = [filename, "--input-dir", str(INPUT), "--method", method, *args]
            runpy.run_path(filename, run_name="__main__")
    finally:
        sys.argv = original
    return json.dumps(result_payload(INPUT, OUTPUT), ensure_ascii=False)


def index_json():
    return json.dumps(result_payload(INPUT, OUTPUT), ensure_ascii=False)


def round_json(hour, warehouse):
    return json.dumps(round_view(results_for(INPUT, OUTPUT), (hour, warehouse)), ensure_ascii=False)
