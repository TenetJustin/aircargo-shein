"""Reproduce F3 outputs from the original two organizer workbooks."""
from pathlib import Path
import argparse
import csv
import json
import sys
import shutil
from decimal import Decimal

ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'src'))
import benchmark as replay
import continuous
from continuous import score_replay
import stress
import switch_policy
from round_swaps import ALTERNATE_ORDERS
from beam_tuning import grade_beam

DAY=86400


def main():
    parser=argparse.ArgumentParser(description='SHEIN F3 航空货运滚动配载与履约反馈（正式配载核心）')
    parser.add_argument('--input-dir',type=Path,default=ROOT/'data')
    parser.add_argument('--output-dir',type=Path,default=ROOT/'results'/'official')
    parser.add_argument('--method',choices=('selected','portfolio16','original09','fcfs'),default='selected')
    parser.add_argument('--priority',choices=('official',*ALTERNATE_ORDERS),default='official')
    parser.add_argument('--size',choices=('small','medium','full'),default='full')
    parser.add_argument('--shock',choices=('control','cut_20','delay_cut'),default='control')
    parser.add_argument('--workbench-trace',type=Path,help='保存工作台的同轮互换证据')
    args=parser.parse_args()
    if args.method!='selected' and args.priority!='official':
        parser.error('优先级对照仅用于当轮货批互换版本')
    root=args.output_dir.resolve()
    root.mkdir(parents=True,exist_ok=True)
    replay.INPUT_DIR=args.input_dir.resolve()
    files=[p for p in replay.INPUT_DIR.rglob('*.xlsx') if not p.name.startswith('~$')]
    for part in ('提单','每小时'):
        if sum(part in p.name for p in files)!=1:
            parser.error(f'请输入目录中包含且仅包含一份文件名带“{part}”的赛方工作簿')
    lots,tickets,warehouses=replay.load()
    begin=min(min(lot.produced for lot in lots),min(ticket.start for ticket in tickets))//DAY+1
    if args.size=='full':
        limit=max(max(lot.produced for lot in lots),max(ticket.start for ticket in tickets))//DAY+1
        continuous.WINDOWS.update(official=(3,17),first=(3,10),second=(11,17))
    else:
        limit={'small':7,'medium':12}[args.size]
        middle=(3+limit)//2
        continuous.WINDOWS.update(official=(3,limit),first=(3,middle),second=(middle+1,limit))
        lots=[l for l in lots if l.produced<limit*DAY]
        tickets=[j for j in tickets if j.start<limit*DAY]
    shock=next(s for s in stress.SHOCKS if s.name==args.shock)
    if args.shock!='control':
        lots,_,_=stress.perturb(lots,warehouses,shock,stress.largest_warehouse(lots))
    # Native preheat and hourly visible set are shared by all comparison runs.
    replay.OUT=root
    label='_audit'
    replay.SPLITS[label]=begin,limit
    switch_policy.BACKUPS=(8,0,1,2,3,4,5,6,7,10)
    if args.method in ('selected','portfolio16'):
        replay.Planner.beam = lambda planner: grade_beam(planner, 'portfolio16')
    replay.ENABLE_ROUND_SWAPS='swap' if args.method=='selected' else False
    replay.SWAP_PRIORITY=args.priority
    code={'fcfs':0,'original09':9}.get(args.method,11)
    if args.workbench_trace:
        with args.workbench_trace.open('w',encoding='utf-8') as trace:
            replay.ROUND_TRACE=lambda event: trace.write(json.dumps(event,ensure_ascii=False)+'\n')
            timing=replay.run(label,code,(lots,tickets,warehouses))
        replay.ROUND_TRACE=None
    else:
        timing=replay.run(label,code,(lots,tickets,warehouses))
    checkpoint=max(limit*DAY,max(j.end for j in tickets),max(l.ready for l in lots))
    path=root/label/f'{code:02d}'
    scores=score_replay(path,lots,tickets,warehouses,checkpoint)
    official=scores['official']
    with (path/'evaluation_diagnostics.csv').open(encoding='utf-8-sig') as f:
        official['ticket_shortfall_m3']=float(sum(Decimal(r['缺口方']) for r in csv.DictReader(f)))
    for name in ('allocation.csv','diagnostics.csv','evaluation_diagnostics.csv','switches.csv'):
        file=path/name
        if file.is_file():
            shutil.copyfile(file,root/name)
    s=official
    rows=[
        ('提单配满率',s['fill_rate'],'比例','评估票中满配张数除以评估票数'),
        ('敏感品完全匹配率',s['exact'],'比例','等级完全相同的评估货源实提方数除以评估货源实提方数'),
        ('时效积压',s['backlog_hours'],'小时/方','评估货源超过货好后24小时的方小时除以评估货源产出方数'),
        ('主注入点选择率',s['main'],'比例','评估货源注入点等于提单目的港的实提方数除以评估货源实提方数'),
        ('运输成本',s['cost'],'元','评估货源实际方量乘当日密度和到港单价求和，包机为零'),
        ('未配提单货量',s['unshipped'],'方','评估货源方量减已配给提单的评估货源方量'),
        ('虚仓提单数量',s['empty'],'张','固定评估票中最终实提方量为零的票数'),
        ('提单缺口方量',s['ticket_shortfall_m3'],'方','评估票计划方量减实际方量之和，补充诊断'),
    ]
    replay.writecsv(root/'indicators.csv',['指标','数值','单位','口径说明'],rows)
    bundle=dict(s,seconds=timing['seconds'],max_tick=timing['max_tick'],over_tick=timing['over_tick'],
                violations=timing['violations'],method=args.method,priority=args.priority,scope=args.size,shock=args.shock)
    (root/'evaluation_metrics.json').write_text(json.dumps(bundle,ensure_ascii=False,indent=2),encoding='utf-8')
    print(json.dumps(bundle,ensure_ascii=False))


if __name__=='__main__':
    main()
