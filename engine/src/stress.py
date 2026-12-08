"""Compare FCFS and two finalists under shared, causal supply perturbations."""
import benchmark as replay

import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
import json
import os
from statistics import mean

from continuous import DAY, UNIT, inside, score_replay

OUT = replay.ROOT / 'stress_results'
OFFICIAL = (3,17)
CODES = (0,8,9)
HOUR = 3600


@dataclass(frozen=True)
class Shock:
    name: str
    title: str
    delay_hours: int = 0
    delayed_percent: int = 0
    cut_percent: int = 0
    warehouse_only: bool = False


SHOCKS = (
    Shock('control', '原始货源'),
    Shock('delay_2', '25% 仓小时晚到 2h', 2, 25),
    Shock('delay_6', '50% 仓小时晚到 6h', 6, 50),
    Shock('warehouse_delay', '最大子仓连续三日全部货物晚到 8h', 8, 100, warehouse_only=True),
    Shock('cut_05', '评估期货量减 5%', cut_percent=5),
    Shock('cut_10', '评估期货量减 10%', cut_percent=10),
    Shock('cut_20', '评估期货量减 20%', cut_percent=20),
    Shock('delay_cut', '货量减 10% + 40% 仓小时晚到 4h', 4, 40, 10),
    Shock('warehouse_delay_cut', '最大子仓连续三日减量 30% 且晚到 8h', 8, 100, 30, True),
)


def largest_warehouse(lots):
    # Fix the warehouse using the common, already observed warm-up period.
    totals = Counter()
    for lot in lots:
        if inside(lot.produced,(1,2)):
            totals[lot.warehouse] += lot.volume
    return max(totals,key=lambda w:(totals[w],-w))


def delay_score(warehouse, produced):
    key = f'20261208:{warehouse}:{produced}'.encode()
    return int.from_bytes(sha256(key).digest()[:8], 'big') % 100


def perturb(lots, warehouses, shock, warehouse):
    changes, shifted = [], []
    scoped_volume = 0
    for lot in lots:
        in_scope = inside(lot.produced,OFFICIAL)
        affected = in_scope and (not shock.warehouse_only or (
            lot.warehouse==warehouse and inside(lot.produced,(10,12))
        ))
        new = lot
        if affected:
            delay = shock.delay_hours * HOUR if delay_score(lot.warehouse,lot.produced) < shock.delayed_percent else 0
            volume = (lot.volume * (100-shock.cut_percent) + 50)//100
            new = replace(lot, volume=volume, delay=delay)
        shifted.append(new)
        if in_scope:
            scoped_volume += lot.volume
        if new != lot:
            changes.append((lot.channel, warehouses[lot.warehouse], replay.stamp(lot.produced),
                            replay.stamp(lot.ready), replay.stamp(new.ready), lot.volume,
                            new.volume, new.delay//HOUR))
    removed = sum(a[5]-a[6] for a in changes)
    delayed = sum(a[6] for a in changes if a[7]>0)
    assert [k.produced for k in lots] == [k.produced for k in shifted]
    assert all(new.ready>=old.ready and 0<new.volume<=old.volume
               for old,new in zip(lots,shifted))
    assert sum(l.volume for l in lots)-sum(l.volume for l in shifted)==removed
    assert not shock.cut_percent or removed>0
    assert not shock.delay_hours or delayed>0
    return shifted,changes,dict(
        removed_m3=removed/UNIT,scoped_original_m3=scoped_volume/UNIT,
        delayed_m3=delayed/UNIT,delayed_batches=sum(a[7]>0 for a in changes),
        affected_batches=len(changes),
    )


def simulate(shock, lots, tickets, warehouses, warehouse, lo, hi, stop):
    modified, changes, stats = perturb(lots,warehouses,shock,warehouse)
    (OUT/shock.name).mkdir(parents=True,exist_ok=True)
    replay.writecsv(OUT/shock.name/'shock.csv',
        ['渠道','子仓','原产出小时','原货好','实际货好','原体积单位','实际体积单位','延迟小时'], changes)
    replay.OUT = OUT
    replay.SPLITS[shock.name] = (lo,hi)
    results = {}
    for code in CODES:
        full = replay.run(shock.name,code,(modified,tickets,warehouses))
        details = OUT/shock.name/f'{code:02}'
        assert full['end']==replay.stamp(stop) and full['violations']==0
        scoped = score_replay(details,modified,tickets,warehouses,stop)['official']
        scoped.update({k:full[k] for k in ('name','strategy','seconds','max_tick','over_tick','violations')},
                      all_full=full['full'])
        assert scoped['supply']==(round(stats['scoped_original_m3']*UNIT)-round(stats['removed_m3']*UNIT))/UNIT
        results[str(code)] = scoped
        print(shock.name,code,scoped['full'],round(scoped['exact']*100,3),flush=True)
    return dict(shock=asdict(shock),actual=stats,results=results)


def worker(cpu, shocks):
    if cpu is not None:
        os.sched_setaffinity(0,{cpu})
    lots,tickets,warehouses = replay.load()
    main_warehouse = largest_warehouse(lots)
    lo = min(min(t.start for t in tickets),min(l.produced for l in lots))//DAY+1
    hi = max(max(t.start for t in tickets),max(l.produced for l in lots))//DAY+1
    stop = max(hi*DAY,max(t.end for t in tickets))
    return [simulate(shock,lots,tickets,warehouses,main_warehouse,lo,hi,stop) for shock in shocks]


def summarize(results):
    criteria = ['full','exact','backlog_hours','main','cost','empty','unshipped','fill_volume',
                'supply','seconds','max_tick','over_tick','violations','all_full']
    csv_rows = []
    rankings = {}
    controls = results['control']['results']
    for shock in SHOCKS:
        case = results[shock.name]
        scores = case['results']
        rankings[shock.name] = min((scores['8'],scores['9']),key=replay.ranking)['strategy']
        for code in CODES:
            row = scores[str(code)]
            csv_rows.append((shock.name,shock.title,code,row['tickets'],
                             row['full']-controls[str(code)]['full'],row['full']-scores['0']['full'],
                             *(row[k] for k in criteria)))
    replay.writecsv(OUT/'scenario_comparison.csv',
                    ['scenario','情景','方案','提单数','比正常满票差','比FCFS满票差']+criteria,csv_rows)
    drops = [s for s in SHOCKS if s.name!='control']
    stability = []
    for code in CODES:
        cases = [results[s.name]['results'][str(code)] for s in drops]
        lowest = min(s['full'] for s in cases)
        average = {k:mean(r[k] for r in cases) for k in ('full','exact','backlog_hours','main','cost')}
        stability.append(dict(code=code,worst_full=lowest,mean=average,
                              wins=sum(rankings[s.name]==code for s in drops),
                              worst_scenarios=[s.name for s,r in zip(drops,cases) if r['full']==lowest]))
    def robust_rank(x):
        a = x['mean']
        # Use the predeclared worst-case criterion, then the remaining competition priorities.
        return (-x['worst_full'],-a['full'],-a['exact'],a['backlog_hours'],-a['main'],a['cost'],x['code'])
    selected = min((x for x in stability if x['code']),key=robust_rank)['code']
    obj = dict(chosen=selected, paired_winners=rankings, stability=stability, scenarios=results)
    (OUT/'summary.json').write_text(json.dumps(obj,ensure_ascii=False,indent=2))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--workers',type=int,default=3)
    args = parser.parse_args()
    if args.workers<1:
        parser.error('--workers must be positive')
    lots,_,warehouses = replay.load()
    OUT.mkdir(exist_ok=True)
    inputs=sorted((replay.ROOT.parent/'attachments').rglob('*.xlsx'))
    source=[replay.ROOT/f for f in ('benchmark.py','continuous.py','strategies.py','transport.py','stress.py')]
    protocol = dict(
        cases=[asdict(s) for s in SHOCKS], evaluation=OFFICIAL, seed=20261208,
        perturbation_source='original production dates; warehouse/time blocks for delay; all relevant batches for reduction',
        warehouse_id=warehouses[largest_warehouse(lots)], warehouse_window=[10,12],
        decision='exclude control; maximize worst full, then mean full, then mean exact, min mean backlog, max mean main, min mean cost',
        budgets=dict(replay_seconds=replay.TOTAL,tick_target_seconds=replay.PER_TICK),
        hashes={p.name:sha256(p.read_bytes()).hexdigest() for p in inputs+source},
    )
    (OUT/'protocol.json').write_text(json.dumps(protocol,ensure_ascii=False,indent=2))

    cpus=sorted(os.sched_getaffinity(0)) if hasattr(os,'sched_getaffinity') else [None]
    count=min(args.workers,len(cpus),len(SHOCKS))
    if count==1:
        groups=[worker(cpus[0],SHOCKS)]
    else:
        with ProcessPoolExecutor(max_workers=count) as pool:
            futures=[pool.submit(worker,cpus[i],SHOCKS[i::count]) for i in range(count)]
            groups=[future.result() for future in futures]
    results={case['shock']['name']:case for group in groups for case in group}
    summarize(results)


if __name__=='__main__':
    main()
