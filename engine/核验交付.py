"""Independently audit the F3 deliverable from the two original workbooks and CSVs."""
import argparse
from collections import Counter
import csv
from decimal import Decimal
from hashlib import sha256
import json
from math import isclose
from pathlib import Path
import re
import sys

ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'src'))
import benchmark as data

DAY=86400
HOUR=3600
UNIT=10000
HEADER=['提单号','货源渠道','子仓','产出小时','提货时刻','配货方数']
INDICATORS={'提单配满率':'fill_rate','敏感品完全匹配率':'exact','时效积压':'backlog_hours',
            '主注入点选择率':'main','运输成本':'cost','未配提单货量':'unshipped','虚仓提单数量':'empty',
            '提单缺口方量':'ticket_shortfall_m3'}
CHECKS=('货源体积守恒','提单计划体积上限','提单单一子仓','敏感品等级兼容','提货时间窗')


def require(valid,message):
    if not valid:
        raise ValueError(message)


def evaluate(path, lots, tickets, warehouses, stop):
    by_ticket={j.id:j for j in tickets}
    keys={(l.channel,warehouses[l.warehouse],l.produced):i for i,l in enumerate(lots)}
    scoped_lots={n for n,l in enumerate(lots) if 2*DAY<=l.produced<17*DAY}
    scoped_tickets=[j for j in tickets if 2*DAY<=j.start<17*DAY]
    used=Counter()
    quotas=Counter()
    picks={}
    shipped=exact=main=age=0
    cost=0.0
    rows=0
    with path.open(encoding='utf-8-sig',newline='') as handle:
        reader=csv.reader(handle)
        require(next(reader,None)==HEADER,'配货 CSV 表头不是规定六列')
        for number,row in enumerate(reader,start=2):
            require(len(row)==6,f'第 {number} 行列数错误')
            bid,channel,warehouse,hour,pickup,volume=row
            require(re.fullmatch(r'[0-9]+\.[0-9]{4}',volume) is not None,f'第 {number} 行方量不是四位小数')
            require(bid in by_ticket,f'第 {number} 行提单不存在')
            key=int(channel),int(warehouse),data.sec(hour)
            require(key in keys,f'第 {number} 行找不到原始货批')
            j=by_ticket[bid]
            idx=keys[key]
            lot=lots[idx]
            when=data.sec(pickup)
            tick=when//HOUR*HOUR
            amount=int(Decimal(volume)*UNIT)
            require(amount>0,f'第 {number} 行方量须为正')
            used[idx]+=amount
            quotas[bid]+=amount
            require(used[idx]<=lot.volume,f'第 {number} 行超过货批体积')
            require(quotas[bid]<=j.volume,f'第 {number} 行超过提单计划体积')
            require(lot.grade<=j.grade,f'第 {number} 行敏感品等级不兼容')
            require(picks.setdefault(bid,(lot.warehouse,when))==(lot.warehouse,when),f'第 {number} 行跨仓或重复提货')
            require(j.start<=when<=j.end,f'第 {number} 行超出提货时间窗')
            require(lot.ready<=tick and j.start<(tick//DAY+3)*DAY,f'第 {number} 行使用未货好批次或不可见提单')
            rows+=1
            if idx in scoped_lots:
                shipped+=amount
                exact+=amount*(lot.grade==j.grade)
                main+=amount*(lot.port==j.port)
                age+=amount*max(0,when-lot.ready-DAY)
                cost+=amount/UNIT*lot.density*j.rate
    require(rows>0,'配货文件为空')
    supply=sum(lots[i].volume for i in scoped_lots)
    for i in scoped_lots:
        age+=(lots[i].volume-used[i])*max(0,stop-lots[i].ready-DAY)
    full=sum(quotas[j.id]==j.volume for j in scoped_tickets)
    return dict(tickets=len(scoped_tickets),full=full,fill_rate=full/len(scoped_tickets),
                exact=exact/max(1,shipped),backlog_hours=age/supply/HOUR,main=main/max(1,shipped),cost=cost,
                unshipped=(supply-shipped)/UNIT,empty=sum(not quotas[j.id] for j in scoped_tickets),
                ticket_shortfall_m3=sum(j.volume-quotas[j.id] for j in scoped_tickets)/UNIT),rows


def compare(published,computed):
    return all(isclose(float(v),float(published[name]),rel_tol=1e-12,abs_tol=1e-9)
               for name,v in computed.items())


def main():
    parser=argparse.ArgumentParser(description='独立复算正式原题明细与指标')
    parser.add_argument('--input-dir',type=Path,default=ROOT/'data')
    parser.add_argument('--result-dir',type=Path,default=ROOT/'results'/'official')
    parser.add_argument('--method',choices=('selected','portfolio16','original09','fcfs'),default='selected')
    args=parser.parse_args()
    data.INPUT_DIR=args.input_dir.resolve()
    lots,tickets,warehouses=data.load()
    stop=max((max(max(l.produced for l in lots),max(j.start for j in tickets))//DAY+1)*DAY,
             max(j.end for j in tickets),max(l.ready for l in lots))
    folder=args.result_dir.resolve()
    dispatch=folder/'allocation.csv'
    official,rows=evaluate(dispatch,lots,tickets,warehouses,stop)
    published=json.loads((folder/'evaluation_metrics.json').read_text(encoding='utf-8'))
    require((published['scope'],published['shock'],published['method'],published['priority'])==
            ('full','control',args.method,'official'),'运行范围、扰动或算法与审计参数不符')
    require(compare(published,official),'根据配货复算的值与指标 JSON 不一致')
    with (folder/'indicators.csv').open(encoding='utf-8-sig',newline='') as h:
        reader=csv.DictReader(h)
        require(reader.fieldnames==['指标','数值','单位','口径说明'],'指标 CSV 表头不符')
        lines=list(reader)
    require(len(lines)==len(INDICATORS) and {row['指标'] for row in lines}==set(INDICATORS),'指标缺失或重列')
    require(all(row['单位'].strip() and row['口径说明'].strip() for row in lines),'指标单位或统计口径缺失')
    mapped={INDICATORS[row['指标']]:row['数值'] for row in lines}
    require(compare(mapped,{k:official[k] for k in INDICATORS.values()}),'指标 CSV 与独立复算不符')
    process_checks={'货好后使用':0,'滚动提单可见性':0,'单次提货':0}
    result=dict(status='通过',method='portfolio16+swap' if args.method=='selected' else args.method,rows=rows,hard_rules={name:0 for name in CHECKS},
                process_checks=process_checks,
                violations=0,scope='未扰动原题',settlement=data.stamp(stop),
                inputs={p.name:sha256(p.read_bytes()).hexdigest() for p in sorted(data.INPUT_DIR.rglob('*.xlsx'))
                        if not p.name.startswith('~$')},
                allocation_sha256=sha256(dispatch.read_bytes()).hexdigest(),metrics=official)
    (folder/'verification.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result,ensure_ascii=False))


if __name__=='__main__':
    main()
