import os
for key in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS','MKL_NUM_THREADS'):
    os.environ[key]='1'
import argparse, csv, json, hashlib, platform
from collections import defaultdict, Counter, deque
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from dataclasses import dataclass
import numpy as np
import scipy
from openpyxl import load_workbook
from transport import improve
from round_swaps import improve_same_hour
from strategies import Planner,Ticket,capacity
from switch_policy import proposal,select

ROOT=Path(__file__).resolve().parent
INPUT_DIR=ROOT.parent/'data'
OUT=ROOT/'results'
EPOCH=datetime(2026,10,1)
PER_TICK=.5
TOTAL=300
ROUND_TRACE=None
AGE_GUARD_HOURS=24
ENABLE_ROUND_SWAPS=False
SWAP_PRIORITY='official'
NAMES=['FCFS','局部移除重插','整数选仓与批次流','到货情景前瞻','截止优先与超载剔除','递减最佳适配','最大后悔插入','随机贪心多启动','LP影子价格','束搜索','变邻域搜索','滚动动态切换']
SPLITS={'select':(3,10),'holdout':(11,17),'full':(3,17)}
def sec(x):return int((datetime.fromisoformat(str(x))-EPOCH).total_seconds())
def stamp(t):return (EPOCH+timedelta(seconds=t)).isoformat(' ')
def grade(s):return 3 if '锂电' in s else 2 if '干电' in s else 1 if '敏感普货' in s else 0
def writecsv(p,cols,rows):
    with p.open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.writer(f);w.writerow(cols);w.writerows(rows)
@dataclass(frozen=True)
class Lot:
    channel:int
    warehouse:int
    port:str
    grade:int
    produced:int
    volume:int
    density:float
    estimate:float
    delay:int=0

    @property
    def ready(self):
        return self.produced + 3600 + self.delay

@lru_cache(maxsize=1)
def load():
    files=sorted(p for p in INPUT_DIR.rglob('*.xlsx') if not p.name.startswith('~$'))
    src=load_workbook(next(p for p in files if '每小时' in p.name),read_only=True,data_only=True)
    bills=load_workbook(next(p for p in files if '提单' in p.name),read_only=True,data_only=True)
    price=dict(list(bills.worksheets[1].values)[1:])
    tickets=[]
    for r in list(bills.worksheets[0].values)[1:]:
        s,e=sec(r[8]),sec(r[7])
        tickets.append(Ticket(r[0],s,e if s<=e else s+86400,grade(r[12]),round(r[4]*10000),r[3],0 if r[9]=='包机' else price[r[3]]))
    den={(r[0],r[2],sec(str(r[4])[:10])//86400):r[7] for r in list(src.worksheets[2].values)[1:]}
    head,*rows=list(src.worksheets[1].values)
    hours=[sec(c[:16]) for c in head[5:]]
    warehouses=sorted({r[2] for r in rows})
    lots=[]
    for r in rows:
        for t,v in zip(hours,r[5:]):
            if not v:continue
            day=t//86400
            rho=den[r[0],r[2],day]
            prev=den.get((r[0],r[2],day-1)) or 150
            lots.append(Lot(r[0],warehouses.index(r[2]),r[1],grade(r[3]),t,round(v*10000),rho,prev))
    return lots,tickets,warehouses

class Features(dict):
    def __init__(self,stock,age,rho,port):
        self.stock,self.age,self.rho,self.port=stock,age,rho,port
    def __missing__(self,key):
        w,g,p=key
        q=max(1,capacity(self.stock,w,g))
        v=(sum(self.age[w][:g+1])/q,sum(self.port[w,k].get(p,0) for k in range(g+1))/q,sum(self.rho[w][:g+1])/q)
        self[key]=v
        return v

def run(split,code,inputs=None):
    lots,alljobs,whs=load() if inputs is None else inputs
    if hasattr(os,"sched_setaffinity"):
        os.sched_setaffinity(0,{min(os.sched_getaffinity(0))})
    start_time=perf_counter()
    path=OUT/split/f'{code:02}';path.mkdir(parents=True,exist_ok=True)
    lo,hi=SPLITS[split];begin=(lo-1)*86400;end=hi*86400
    jobs=[j for j in alljobs if begin<=j.start<end]
    final=max(end,max(j.end for j in jobs))
    releases=defaultdict(list)
    for i,l in enumerate(lots):
        if begin<=l.produced<end:releases[l.ready].append(i)
    final=max(final,max(releases,default=final))
    active={j.id:j for j in jobs}; stock=[[0]*4 for _ in whs]
    groups=defaultdict(dict);actions=[];diag=[];hist=deque(maxlen=24)
    ticks=0;peak=0;over=0
    switches=[]
    for t in range(begin,final+1,3600):
        clock=perf_counter()
        delta=[[0]*4 for _ in whs]
        for i in releases.get(t,[]):
            l=lots[i];w,g=l.warehouse,l.grade
            groups[w,g][i]=l.volume;stock[w][g]+=l.volume;delta[w][g]+=l.volume
        visible=[j for j in active.values() if j.start<(t//86400+3)*86400 and j.end>=t]
        due=[j for j in visible if j.end<t+3600]
        # Retain all imminently expiring tickets, plus earliest deadlines and future alternatives.
        shortlist=sorted(visible,key=lambda j:(j.end,j.id))[:max(48,len(due))]
        shortlist=list(dict.fromkeys(shortlist+sorted((j for j in visible if j.start>=t+3600),key=lambda j:(j.start,j.id))[:8]))
        if not shortlist or not any(sum(row) for row in stock):
            for j in due:
                diag.append((j.id,stamp(j.end),j.volume/10000,0,'截止时无现货',0,j.volume/10000));active.pop(j.id)
            hist.append(delta);continue
        age=[[0]*4 for _ in whs];rho=[[0]*4 for _ in whs];ports=defaultdict(Counter)
        for (w,g),inv in groups.items():
            for i,v in inv.items():
                l=lots[i];age[w][g]+=v*max(0,(t-l.ready)/3600-24)
                rho[w][g]+=v*l.estimate;ports[w,g][l.port]+=v
        features=Features(stock,age,rho,ports)
        planner=Planner(shortlist,stock,features,t,list(hist),clock+PER_TICK-.10,42+t//3600)
        planner.all_visible=shortlist
        before={j:max(capacity(stock,w,j.grade) for w in range(8)) for j in due}
        action_start=len(actions)
        acting_code = code
        if code==11:
            acting_code,schedule,comparisons=select(planner,shortlist,due)
            switches.append((stamp(t),acting_code,len(due),sum(map(sum,stock))/10000,
                             json.dumps(comparisons)))
        else:
            schedule=proposal(planner,shortlist,due,code)
        def execute(j,w,v):
            pickup=max(t,j.start) if v==j.volume else j.end
            assert t<=pickup<t+3600 and pickup<=j.end
            rest=v
            # Fixed ticket, warehouse and grade, with one demand node. Cheapest
            # source arcs are saturated in marginal-cost order (single-sink transport).
            for g in range(j.grade,-1,-1):
                if rest==0:break
                inv=groups[w,g]
                if acting_code==0:
                    ordered=sorted(inv,key=lambda i:(lots[i].ready,i))
                else:
                    ordered=sorted(inv,key=lambda i:(-max(0,pickup-lots[i].ready-AGE_GUARD_HOURS*3600),lots[i].port!=j.port,j.rate*lots[i].estimate,lots[i].ready,i))
                for i in ordered:
                    n=min(rest,inv[i]);rest-=n;stock[w][g]-=n;inv[i]-=n
                    actions.append((j.id,i,pickup,n))
                    if not inv[i]:del inv[i]
                    if not rest:break
            assert rest==0
            active.pop(j.id)
        for j,w,v in schedule:
            execute(j,w,v)
            if v<j.volume:
                diag.append((j.id,stamp(j.end),j.volume/10000,v/10000,'单仓兼容货不足' if before[j]<j.volume else '库存竞争或基线预留',before[j]/10000,(j.volume-v)/10000))
        for j in sorted(due,key=lambda j:(j.end,j.id)):
            if j.id not in active:continue
            w=max(range(8),key=lambda k:capacity(stock,k,j.grade))
            v=min(j.volume,capacity(stock,w,j.grade));execute(j,w,v)
            if v<j.volume:
                reason='同轮其他提货占用' if before[j]>=j.volume else '轮初单仓兼容货不足'
                diag.append((j.id,stamp(j.end),j.volume/10000,v/10000,reason,before[j]/10000,(j.volume-v)/10000))
        if acting_code==2:
            actions[action_start:]=improve(actions[action_start:],lots,{j.id:j for j in shortlist})
        if ENABLE_ROUND_SWAPS:
            before_swap=actions[action_start:]
            swaps=[] if ROUND_TRACE is not None else None
            actions[action_start:]=improve_same_hour(before_swap,lots,{j.id:j for j in shortlist},clock+PER_TICK-.05,
                                                            allow_compatible_grade=(ENABLE_ROUND_SWAPS=="fullswap"),priority=SWAP_PRIORITY,trace=swaps)
            if swaps:
                def trace_row(row):
                    bid,idx,pickup,amount=row
                    lot=lots[idx]
                    return [bid,lot.channel,whs[lot.warehouse],stamp(lot.produced),stamp(pickup),amount]
                records=[dict(first=a,second=b,warehouse=whs[lots[i].warehouse],left=lots[i].channel,
                              right=lots[k].channel,left_hour=stamp(lots[i].produced),right_hour=stamp(lots[k].produced),
                              amount=n,estimated_saving=-delta*n/10000,primary_gain=primary*n,
                              overdue_saved_seconds=age*n,grade=lots[i].grade)
                         for a,b,i,k,n,delta,primary,age in swaps]
                affected={item['warehouse'] for item in records}
                ROUND_TRACE(dict(hour=stamp(t),trades=records,
                                 before=[trace_row(row) for row in before_swap if whs[lots[row[1]].warehouse] in affected]))
        hist.append(delta)
        elapsed=perf_counter()-clock;ticks+=1;peak=max(peak,elapsed);over+=elapsed>PER_TICK
    assert not active
    out=path/'allocation.csv'
    writecsv(out,['提单号','货源渠道','子仓','产出小时','提货时刻','配货方数'],((j,lots[i].channel,whs[lots[i].warehouse],stamp(lots[i].produced),stamp(t),f'{n/10000:.4f}') for j,i,t,n in actions))
    writecsv(path/'diagnostics.csv',['提单号','截止','计划方','实提方','观察到的限制','轮初最佳单仓兼容方','缺口方'],diag)
    if code==11:
        writecsv(path/'switches.csv',['决策时刻','策略','本轮到期提单数','现货方量','候选评分'],switches)
    res=audit(out,jobs,lots,releases,whs,final)
    assert len(diag)==len(jobs)-res['full'] and len({d[0] for d in diag})==len(diag)
    res.update(strategy=code,name=NAMES[code],split=split,seconds=round(perf_counter()-start_time,3),max_tick=round(peak,4),over_tick=over,planning_ticks=ticks)
    if res['seconds']>TOTAL:raise RuntimeError('Replay time budget exceeded')
    (path/'metrics.json').write_text(json.dumps(res,ensure_ascii=False,indent=2))
    return res

def audit(file,jobs,lots,releases,whs,stop):
    from decimal import Decimal
    orders={j.id:j for j in jobs}
    source={(lots[i].channel,whs[lots[i].warehouse],lots[i].produced):i for ids in releases.values() for i in ids}
    used=Counter(); totals=Counter(); pickup={}; exact=main=cost=over=latevol=0
    with file.open(encoding='utf-8-sig') as f:
        for bid,ch,w,prod,t,n in list(csv.reader(f))[1:]:
            j=orders[bid];ts=sec(t);n=int(Decimal(n)*10000)
            i=source[int(ch),int(w),sec(prod)];l=lots[i]
            assert n>0 and j.start<=ts<=j.end and ts>=l.ready and l.grade<=j.grade
            assert pickup.setdefault(bid,(w,ts))==(w,ts)
            used[i]+=n;totals[bid]+=n
            assert used[i]<=l.volume and totals[bid]<=j.volume
            exact+=n*(l.grade==j.grade);main+=n*(l.port==j.port);cost+=n/10000*l.density*j.rate
            overtime=max(0,(ts-l.ready)/3600-24);over+=overtime*n;latevol+=n*(overtime>0)
    supply=sum(lots[i].volume for i in source.values()); shipped=sum(totals.values())
    for i in source.values():
        n=lots[i].volume-used[i];overtime=max(0,(stop-lots[i].ready)/3600-24)
        over+=n*overtime;latevol+=n*(overtime>0)
    full=sum(totals[j.id]==j.volume for j in jobs)
    return dict(tickets=len(jobs),full=full,fill_rate=full/len(jobs),exact=exact/max(1,shipped),backlog_hours=over/supply,backlog_m3h=over/10000,late_rate=latevol/supply,main=main/max(1,shipped),cost=cost,unshipped=(supply-shipped)/10000,empty=len(jobs)-len(totals),shipped=shipped/10000,supply=supply/10000,end=stamp(stop),violations=0)

def ranking(a):
    return (-a['fill_rate'],-a['exact'],a['backlog_hours'],-a['main'],a['cost'],a['strategy'])

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('split',choices=SPLITS);ap.add_argument('codes',nargs='+',type=int)
    args=ap.parse_args()
    for code in args.codes:
        r=run(args.split,code)
        print(args.split,code,r['full'],r['seconds'],r['over_tick'],flush=True)
