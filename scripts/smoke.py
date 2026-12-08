"""HTTP acceptance checks for the release container and its synthetic example."""
from urllib.request import Request, urlopen
from urllib.parse import urlencode
from time import sleep
from uuid import uuid4
import csv
import io
import json
import os

BASE = os.environ.get("WORKBENCH_URL", "http://127.0.0.1:3000")


def exchange(route, data=None, content_type="application/json"):
    req = Request(BASE + route, data=data, headers={"Content-Type": content_type})
    with urlopen(req, timeout=10) as response:
        return response.read()


def get(route):
    return json.loads(exchange(route))


def post(route, body=None):
    return json.loads(exchange(route, json.dumps(body or {}).encode()))


def main():
    for _ in range(100):
        try:
            assert "<title>航空货运配载工作台</title>" in exchange("/").decode()
            break
        except OSError:
            sleep(.15)
    else:
        raise RuntimeError("Service did not start")

    demo = post("/api/demo")
    assert (demo["metrics"]["full"], demo["metrics"]["tickets"]) == (28, 32)
    boundary = uuid4().hex
    parts = []
    for role in ("bills", "stock"):
        header = (f"--{boundary}\r\n"
                  f'Content-Disposition: form-data; name="{role}"; filename="{role}.xlsx"\r\n'
                  "Content-Type: application/octet-stream\r\n\r\n").encode()
        parts.append(header + exchange(f"/api/sample/{role}") + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    run = json.loads(exchange("/api/runs", b"".join(parts), f"multipart/form-data; boundary={boundary}"))
    root = f"/api/runs/{run['id']}"
    post(root + "/solve")
    for _ in range(100):
        run = get(root)
        if run["status"] in ("solved", "failed"):
            break
        sleep(.15)
    assert run["status"] == "solved", run
    assert run["hash"] == demo["hash"]

    layout = get(root + "/rounds")
    assert layout["campus"]["slotM3"] == 3
    for profile in layout["campus"]["warehouses"]:
        options = [x for x in layout["options"] if x["warehouse"] == profile["warehouse"]]
        assert profile["stagingSlots"] == max(x["staging"] for x in options)
        assert profile["stockSlots"] == max(sum(x["storage"]) for x in options)
        assert profile["maxTickets"] == max(x["count"] for x in options)
    scope = layout["default"]
    query = urlencode({"hour": scope["hour"], "warehouse": scope["warehouse"]})
    round_data = get(root + "/round?" + query)
    assert round_data["enabled"] == ["after", "before"], round_data["enabled"]
    assert round_data["trades"][0]["amount"] == 100000
    assert round_data["stock"]["opening"] == [0, 0, 0, 0]
    assert round_data["stock"]["arrivals"] == [240000, 40000, 50000, 60000]
    assert all(line["ready"] <= line["pickup"] for bill in round_data["after"]["bills"] for line in bill["lines"])
    later = urlencode({"hour": "2026-10-06 10:00", "warehouse": scope["warehouse"]})
    stock_event = get(root + "/round?" + later)
    assert stock_event["stock"]["arrivals"][3] == 50000
    assert next(bill for bill in stock_event["after"]["bills"] if bill["grade"] == 3)["pickup"].endswith("10:30:00")
    assert {line["grade"] for bill in round_data["after"]["bills"] for line in bill["lines"]} == {0,1,2,3}
    comparison = {}
    for method in ("fcfs", "original09", "portfolio16"):
        result = get(root + "/compare?" + query + "&method=" + method)
        assert result["method"] == method and result["metrics"]["violations"] == 0
        assert result["plan"]["quantity"] == round_data["after"]["quantity"]
        comparison[method] = result
    assert comparison["fcfs"]["metrics"]["full"] < run["metrics"]["full"]
    assert comparison["portfolio16"]["metrics"]["cost"] > run["metrics"]["cost"]
    choice = post(root + "/decision", {"hour": scope["hour"], "warehouse": scope["warehouse"],
                                        "version": "before", "revision": run["revision"]})
    assert choice["decision"]["version"] == "before"
    exported = exchange(root + "/export?" + query).decode("utf-8-sig")
    assert len(next(csv.reader(io.StringIO(exported)))) == 6
    decision = get(root + "/export?" + query + "&kind=json")
    assert decision["decision"]["version"] == "before"
    print("Verified synthetic upload, solver SHA, inventory events, alternatives, review and export")


if __name__ == "__main__":
    main()
