"""Replay the complete timeline, then score fixed date cohorts from actual dispatches."""
import benchmark as replay

import csv
from collections import Counter
from dataclasses import dataclass
from decimal import Decimal
from hashlib import sha256
import json

OUT = replay.ROOT / 'continuous_results'
WINDOWS = {'official': (3, 17), 'first': (3, 10), 'second': (11, 17)}
DAY = 86400
UNIT = 10000


@dataclass
class Score:
    used: Counter
    delivered: Counter
    exact: int = 0
    main: int = 0
    backlog: int = 0
    late: int = 0
    cost: float = 0.0
    outside_volume: int = 0
    outside_departures: int = 0


def inside(timestamp, window):
    low, high = window
    return (low - 1) * DAY <= timestamp < high * DAY


def score_replay(path, all_lots, all_tickets, warehouses, stop):
    sources = {(lot.channel, warehouses[lot.warehouse], lot.produced): i for i, lot in enumerate(all_lots)}
    tickets = {t.id: t for t in all_tickets}
    scores = {name: Score(Counter(), Counter()) for name in WINDOWS}
    releases = {name: [i for i, lot in enumerate(all_lots) if inside(lot.produced, window)]
                for name, window in WINDOWS.items()}
    cohorts = {name: [t for t in all_tickets if inside(t.start, window)] for name, window in WINDOWS.items()}
    boundary = 10 * DAY
    before_boundary = end_inventory = 0
    with (path / 'allocation.csv').open(encoding='utf-8-sig') as handle:
        for bid, channel, warehouse, produced, pickup, volume in list(csv.reader(handle))[1:]:
            timestamp = replay.sec(pickup)
            source = sources[int(channel), int(warehouse), replay.sec(produced)]
            lot, ticket = all_lots[source], tickets[bid]
            units = int(Decimal(volume) * UNIT)
            end_inventory += units
            if timestamp < boundary:
                before_boundary += units
            for name, window in WINDOWS.items():
                s = scores[name]
                tracked_lot = inside(lot.produced, window)
                tracked_ticket = inside(ticket.start, window)
                if tracked_ticket:
                    s.delivered[bid] += units
                    if not tracked_lot:
                        s.outside_volume += units
                if tracked_lot:
                    s.used[source] += units
                    s.exact += units * (lot.grade == ticket.grade)
                    s.main += units * (lot.port == ticket.port)
                    s.cost += units / UNIT * lot.density * ticket.rate
                    wait = max(0, timestamp - lot.ready - 24 * 3600)
                    s.backlog += units * wait
                    s.late += units * (wait > 0)
                    if not tracked_ticket:
                        s.outside_departures += units

    initial_volume = sum(l.volume for l in all_lots if l.ready < boundary)
    assert initial_volume >= before_boundary
    assert end_inventory <= sum(l.volume for l in all_lots)
    for name, s in scores.items():
        for i in releases[name]:
            lot = all_lots[i]
            remaining = lot.volume - s.used[i]
            wait = max(0, stop - lot.ready - 24 * 3600)
            s.backlog += remaining * wait
            s.late += remaining * (wait > 0)

    results = {}
    for name, s in scores.items():
        cohort = cohorts[name]
        shipped = sum(s.used.values())
        supply = sum(all_lots[i].volume for i in releases[name])
        full = sum(s.delivered[t.id] == t.volume for t in cohort)
        ticket_shipped = sum(s.delivered.values())
        results[name] = dict(
            tickets=len(cohort), full=full, fill_rate=full/len(cohort), exact=s.exact/max(1,shipped),
            backlog_hours=s.backlog/supply/3600, main=s.main/max(1,shipped), cost=s.cost,
            unshipped=(supply-shipped)/UNIT, supply=supply/UNIT, shipped=shipped/UNIT,
            empty=sum(not s.delivered[t.id] for t in cohort),
            fill_volume=ticket_shipped/sum(t.volume for t in cohort),
            backlog_m3h=s.backlog/UNIT/3600, late_rate=s.late/supply, batches=len(releases[name]),
            outside_supply_to_tickets=s.outside_volume/UNIT, supply_to_outside_tickets=s.outside_departures/UNIT,
            stock_before_oct11=(initial_volume-before_boundary)/UNIT
        )
    primary, first, second = (results[name] for name in WINDOWS)
    for key in ('full','tickets','batches','empty'):
        assert primary[key] == first[key] + second[key]
    for key in ('supply','shipped','unshipped','cost','backlog_m3h'):
        assert abs(primary[key] - first[key] - second[key]) < 1e-5
    diagnostics = path / 'diagnostics.csv'
    with diagnostics.open(encoding='utf-8-sig') as handle:
        rows = csv.DictReader(handle)
        scoped = [row for row in rows if inside(tickets[row['提单号']].start, WINDOWS['official'])]
        assert len(scoped) == primary['tickets'] - primary['full']
        assert len({row['提单号'] for row in scoped}) == len(scoped)
        assert {row['提单号']: int(Decimal(row['缺口方'])*UNIT) for row in scoped} == {
            t.id: t.volume - scores['official'].delivered[t.id]
            for t in cohorts['official'] if t.volume != scores['official'].delivered[t.id]
        }
        replay.writecsv(path/'evaluation_diagnostics.csv', rows.fieldnames,
                        ([r[key] for key in rows.fieldnames] for r in scoped))
    return results


def write_ranking(name, rows):
    baseline = next(r for r in rows if r['strategy']==0)
    candidates = sorted((r for r in rows if r['strategy']), key=replay.ranking)
    columns = ['strategy','name','tickets','full','fill_rate','exact','backlog_hours','main',
               'cost','unshipped','empty','shipped','supply','fill_volume','backlog_m3h','late_rate',
               'batches','outside_supply_to_tickets','supply_to_outside_tickets','stock_before_oct11',
               'seconds','over_tick','max_tick','violations']
    replay.writecsv(OUT/f'{name}.csv', ['rank','vs_fcfs']+columns, (
        (rank if r['strategy'] else 'FCFS', r['full']-baseline['full'], *(r[k] for k in columns))
        for rank,r in enumerate(candidates+[baseline],1)
    ))


def main():
    lots, tickets, warehouses = replay.load()
    earliest = min(min(t.start for t in tickets), min(l.produced for l in lots))
    latest = max(max(t.start for t in tickets), max(l.produced for l in lots))
    replay.OUT = OUT
    label = 'timeline'
    lo, hi = earliest//DAY+1, latest//DAY+1
    replay.SPLITS[label] = (lo, hi)
    stop = max(hi*DAY, max(t.end for t in tickets))
    OUT.mkdir(exist_ok=True)
    inputs = sorted((replay.ROOT.parent/'attachments').rglob('*.xlsx'))
    code = [replay.ROOT/name for name in ('benchmark.py','strategies.py','transport.py','continuous.py')]
    protocol = dict(timeline_start=replay.stamp((lo-1)*DAY), timeline_end=replay.stamp(stop),
                    windows=WINDOWS, tickets=len(tickets), batches=len(lots), initial_inventory_m3=0,
                    seconds_budget=replay.TOTAL, tick_target=replay.PER_TICK,
                    hashes={str(p.name):sha256(p.read_bytes()).hexdigest() for p in inputs+code})
    (OUT/'protocol.json').write_text(json.dumps(protocol,ensure_ascii=False,indent=2))
    scores = {name: [] for name in WINDOWS}
    scores['all_orders'] = []
    for strategy in range(11):
        wall = replay.run(label,strategy)
        scoped = score_replay(OUT/label/f'{strategy:02}',lots,tickets,warehouses,stop)
        timings = {k:wall[k] for k in ('strategy','name','seconds','over_tick','max_tick','violations')}
        scores['all_orders'].append(dict(wall,batches=len(lots),fill_volume=wall['shipped']/(sum(t.volume for t in tickets)/UNIT),
             outside_supply_to_tickets=0,supply_to_outside_tickets=0,
             stock_before_oct11=scoped['official']['stock_before_oct11']))
        for name,result in scoped.items():
            scores[name].append(dict(result,**timings))
        print(f"{strategy:02} {wall['name']} {wall['seconds']:.3f}s / all {wall['full']} / official {scoped['official']['full']}",flush=True)
    for name,rows in scores.items():
        write_ranking(name, rows)
    (OUT/'summary.json').write_text(json.dumps(scores,ensure_ascii=False,indent=2))


if __name__ == '__main__':
    main()
