"""Lexicographic batch transport for tickets sharing a warehouse and pickup time."""
from collections import defaultdict
from scipy.optimize import linprog
from scipy.sparse import coo_matrix, vstack
import numpy as np

def improve(actions,lots,orders):
    blocks=defaultdict(list)
    for bid,i,t,n in actions:
        blocks[t,lots[i].warehouse].append((bid,i,t,n))
    out=[]
    for (t,_),rows in blocks.items():
        bids=sorted({row[0] for row in rows})
        if len(bids)<2:
            out.extend(rows);continue
        supplies=defaultdict(lambda: defaultdict(int));demand=defaultdict(int);original_exact=0
        for bid,i,_,n in rows:
            lot=lots[i]
            supplies[lot.grade,lot.port,lot.estimate][i]+=n
            demand[bid]+=n
            original_exact+=n*(orders[bid].grade==lot.grade)
        keys=list(supplies)
        arcs=[(k,b) for k,key in enumerate(keys) for b,bid in enumerate(bids) if key[0]<=orders[bid].grade]
        m=len(arcs)
        indices=np.arange(m)
        eq=coo_matrix((np.ones(2*m),([k for k,b in arcs]+[len(keys)+b for k,b in arcs],np.tile(indices,2))),shape=(len(keys)+len(bids),m)).tocsr()
        rhs=[sum(supplies[key].values()) for key in keys]+[demand[b] for b in bids]
        exact=np.array([int(keys[k][0]==orders[bids[b]].grade) for k,b in arcs])
        primary=np.array([int(keys[k][1]==orders[bids[b]].port) for k,b in arcs])
        costs=np.array([keys[k][2]*orders[bids[b]].rate for k,b in arcs])
        # Pickup times and dispatched lots stay fixed, so backlog and full count are fixed.
        r=linprog(-exact,A_eq=eq,b_eq=rhs,method='highs')
        if not r.success:out.extend(rows);continue
        eq=vstack([eq,exact]);rhs.append(round(-r.fun))
        r=linprog(-primary,A_eq=eq,b_eq=rhs,method='highs')
        if not r.success:out.extend(rows);continue
        eq=vstack([eq,primary]);rhs.append(round(-r.fun))
        r=linprog(costs,A_eq=eq,b_eq=rhs,method='highs')
        if not r.success:out.extend(rows);continue
        x=np.rint(r.x).astype(int)
        if (x<0).any() or np.max(abs(eq@x-rhs))>0:out.extend(rows);continue
        for (k,b),n in zip(arcs,x):
            pool=supplies[keys[k]]
            while n:
                i=next(iter(pool));amt=min(n,pool[i]);n-=amt;pool[i]-=amt
                if not pool[i]:del pool[i]
                out.append((bids[b],i,t,amt))
    return out
