"""Rolling full-ticket selection. Volumes are integers in 1e-4 m³."""
from dataclasses import dataclass
from random import Random
from time import perf_counter
import numpy as np
from scipy.optimize import Bounds, LinearConstraint, linprog, milp
from scipy.sparse import coo_matrix

@dataclass(frozen=True)
class Ticket:
    id: str
    start: int
    end: int
    grade: int
    volume: int
    port: str
    rate: float

def capacity(stock, w, grade):
    return sum(stock[w][:grade+1])

def draw(stock, w, grade, amount):
    for k in range(grade, -1, -1):
        take = min(stock[w][k], amount)
        stock[w][k] -= take
        amount -= take
        if not amount:
            break

def clone(stock):
    return [row.copy() for row in stock]

class Planner:
    def __init__(self, orders, stock, features, now, history, cutoff, seed):
        self.jobs, self.stock, self.info = orders, stock, features
        self.now, self.history, self.cutoff = now, history, cutoff
        self.rng = Random(seed)
        self.options = {j:[w for w in range(len(stock)) if capacity(stock,w,j.grade)>=j.volume] for j in orders}
        self.jobs = [j for j in orders if self.options[j]]
        self.scarce = sorted(self.jobs,key=lambda j:(len(self.options[j]),j.end,j.volume,j.id))
        self.small = sorted(self.jobs,key=lambda j:(j.volume,j.end,j.id))

    def wh_score(self,j,w,s):
        stock = s[w]
        age, main, rho = self.info[w,j.grade,j.port]
        return (min(j.volume,stock[j.grade]),age,main,-rho*j.rate,-capacity(s,w,j.grade),-w)

    def pack(self,order,mode='quality',preferred=None):
        s=clone(self.stock)
        plan=[]
        for j in order:
            opts=[w for w in self.options[j] if capacity(s,w,j.grade)>=j.volume]
            if not opts: continue
            if preferred and preferred.get(j) in opts:
                w=preferred[j]
            elif mode=='tight':
                w=min(opts,key=lambda w:(capacity(s,w,j.grade)-j.volume,-s[w][j.grade],w))
            elif mode=='big':
                w=max(opts,key=lambda w:capacity(s,w,j.grade))
            else:
                w=max(opts,key=lambda w:self.wh_score(j,w,s))
            draw(s,w,j.grade,j.volume)
            plan.append((j,w))
        return plan

    def score(self,p):
        s=clone(self.stock)
        exact=age=main=cost=vol=0
        for j,w in sorted(p,key=lambda a:a[0].grade):
            v=j.volume
            exact+=min(v,s[w][j.grade])
            a,m,r=self.info[w,j.grade,j.port]
            age+=v*a; main+=v*m; cost+=v*r*j.rate; vol+=v
            draw(s,w,j.grade,v)
        return len(p),exact/max(1,vol),age,main/max(1,vol),-cost

    def local(self,order,iterations,variable=False):
        cur=list(order)
        best=self.pack(cur)
        score=self.score(best)
        radius=1
        for i in range(iterations):
            if perf_counter()>self.cutoff or len(cur)<2: break
            trial=cur.copy()
            if variable:
                if radius==1:
                    a,b=self.rng.sample(range(len(cur)),2)
                    trial[a],trial[b]=trial[b],trial[a]
                elif radius==2:
                    a,b=sorted(self.rng.sample(range(len(cur)),2))
                    trial[a:b+1]=reversed(trial[a:b+1])
                else:
                    self.rng.shuffle(trial)
            else:
                # Destroy a competing warehouse neighbourhood and reinsert its tickets.
                w=self.rng.randrange(len(self.stock))
                group=[j for j in cur if w in self.options[j]]
                if not group: continue
                take=set(self.rng.sample(group,min(len(group),max(2,len(group)//3))))
                repair=sorted(sorted(take,key=lambda j:j.id),key=lambda j:(len(self.options[j]),j.volume*self.rng.uniform(.5,1.5),j.id))
                trial=repair+[j for j in trial if j not in take]
            p=self.pack(trial)
            val=self.score(p)
            if val>score:
                cur,best,score=trial,p,val
                radius=1
            else: radius=1+radius%3
        return best

    def master(self,relax):
        jobs=self.jobs
        vs=[(j,w) for j in jobs for w in self.options[j]]
        if not vs:return []
        index={j:i for i,j in enumerate(jobs)}
        rows=[]; cols=[]; values=[]
        for i,(j,w) in enumerate(vs):
            rows.append(index[j]); cols.append(i); values.append(1.)
            for k in range(j.grade,4):
                rows.append(len(jobs)+4*w+k); cols.append(i); values.append(j.volume/10000)
        ub=np.array([1.]*len(jobs)+[capacity(self.stock,w,g)/10000 for w in range(8) for g in range(4)])
        mat=coo_matrix((values,(rows,cols)),shape=(len(ub),len(vs))).tocsc()
        c=-np.ones(len(vs))
        fallback=self.pack(self.small)
        if relax:
            sol=linprog(c,A_ub=mat,b_ub=ub,bounds=(0,1),method='highs',options={'time_limit':.08})
            if not sol.success:return fallback
            prices=-sol.ineqlin.marginals[len(jobs):].reshape(8,4)
            opp=lambda j,w:j.volume/10000*sum(prices[w,j.grade:])
            pref={j:min(self.options[j],key=lambda w:(opp(j,w),-self.stock[w][j.grade])) for j in jobs}
            order=sorted(jobs,key=lambda j:(opp(j,pref[j]),j.volume,j.end))
            return self.pack(order,preferred=pref)
        # A bounded secondary preference cannot outweigh a one-ticket difference.
        for i,(j,w) in enumerate(vs):
            quality=self.wh_score(j,w,self.stock)
            c[i]-=.1*quality[0]/j.volume/max(1,len(jobs))
        sol=milp(c,integrality=np.ones(len(vs)),bounds=Bounds(0,1),
                 constraints=LinearConstraint(mat,0,ub),options={'time_limit':.12,'mip_rel_gap':0})
        if sol.x is None:return fallback
        plan=[v for v,x in zip(vs,sol.x) if x>.5]
        return max([plan,fallback],key=self.score)

    def moore(self):
        bins=[[] for _ in self.stock]
        for j in sorted(self.jobs,key=lambda j:(j.end,j.volume,j.id)):
            choices=[]
            for w in self.options[j]:
                group=bins[w]+[j]
                removed=0
                for k in range(4):
                    low=[o for o in group if o.grade<=k]
                    total=sum(o.volume for o in low)
                    cap=capacity(self.stock,w,k)
                    for o in sorted(low,key=lambda z:z.volume,reverse=True):
                        if total<=cap:break
                        group.remove(o);total-=o.volume;removed+=1
                choices.append((removed,sum(o.volume for o in group),w,group))
            _,_,w,group=min(choices,key=lambda z:z[:3]);bins[w]=group
        return [(j,w) for w,group in enumerate(bins) for j in group]

    def regret(self):
        s=clone(self.stock);left=list(self.jobs);out=[]
        while left and perf_counter()<self.cutoff:
            moves=[]
            for j in left:
                opts=sorted(((self.wh_score(j,w,s),w) for w in self.options[j] if capacity(s,w,j.grade)>=j.volume),reverse=True)
                if opts:
                    gap=1 if len(opts)==1 else (opts[0][0][0]-opts[1][0][0])/j.volume
                    moves.append(((len(opts)==1,gap,-len(opts),-j.volume,-j.end),j,opts[0][1]))
            if not moves:break
            _,j,w=max(moves,key=lambda v:v[0]);left.remove(j);out.append((j,w));draw(s,w,j.grade,j.volume)
        return out

    def beam(self):
        beam=[((),self.stock)]
        for j in self.small:
            if perf_counter()>self.cutoff:break
            cand=list(beam)
            for p,s in beam:
                for w in self.options[j]:
                    if capacity(s,w,j.grade)<j.volume:continue
                    nxt=clone(s);draw(nxt,w,j.grade,j.volume)
                    cand.append((p+((j,w),),nxt))
            cand.sort(key=lambda z:(len(z[0]),sum(max(row) for row in z[1])),reverse=True)
            seen=set();beam=[]
            for state in cand:
                key=tuple(tuple(r) for r in state[1])
                if key in seen:continue
                seen.add(key);beam.append(state)
                if len(beam)==6:break
        return list(max(beam,key=lambda z:self.score(z[0]))[0])

    def scenario(self):
        # All candidates share an immediate action across three scenarios.
        # Only releases observed BEFORE this tick are sampled as next-hour supply.
        current=[j for j in self.jobs if j.start<self.now+3600]
        candidates=[self.pack(current),self.pack(sorted(current,key=lambda j:j.volume)),
                    self.pack([j for j in current if j.end<self.now+3600 or len(self.options[j])==1])]
        if not self.history:return candidates[0]
        samples=[self.history[self.rng.randrange(len(self.history))] for _ in range(3)]
        def lookahead(p):
            total=0; used={j for j,w in p}
            for extra in samples:
                s=clone(self.stock)
                for j,w in sorted(p,key=lambda z:z[0].grade):draw(s,w,j.grade,j.volume)
                for w in range(8):
                    for g in range(4):s[w][g]+=extra[w][g]
                n=0
                for j in sorted(self.all_visible,key=lambda j:(j.volume,j.end)):
                    if j in used or j.end<self.now+3600:continue
                    w=max(range(8),key=lambda w:capacity(s,w,j.grade))
                    if capacity(s,w,j.grade)>=j.volume:draw(s,w,j.grade,j.volume);n+=1
                total+=len(p)+n
            return (total,self.score(p))
        return max(candidates,key=lookahead)

    def run(self,code):
        if not self.jobs:return []
        if code==1:return self.local(self.scarce,12)
        if code==2:return self.master(False)
        if code==3:return self.scenario()
        if code==4:return self.moore()
        if code==5:return self.pack(sorted(self.jobs,key=lambda j:(-j.volume,j.end)),'tight')
        if code==6:return self.regret()
        if code==7:
            best=self.pack(self.small)
            for _ in range(8):
                if perf_counter()>self.cutoff:break
                pool=self.small.copy();order=[]
                while pool:order.append(pool.pop(self.rng.randrange(min(4,len(pool)))))
                p=self.local(order,1)
                if self.score(p)>self.score(best):best=p
            return best
        if code==8:return self.master(True)
        if code==9:return self.beam()
        if code==10:return self.local(self.small,16,True)
        raise ValueError(code)
