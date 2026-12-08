"""Exchange concrete stock between same-hour shipments without changing their inventory debits."""
from collections import Counter, defaultdict
from time import perf_counter

DAY=86400
ALTERNATE_ORDERS={
    'cost_first':('cost','exact','age','port'),
    'port_first':('port','exact','age','cost'),
    'age_first':('age','exact','port','cost'),
}



def improve_same_hour(rows,lots,orders,deadline,allow_compatible_grade=False,priority="official",trace=None):
    """Protect exact grade, improve aged stock or primary port, and cap estimated cost."""
    grouped=defaultdict(Counter)
    for bid,i,t,n in rows:
        l=lots[i]
        scope=2*DAY<=l.produced<17*DAY
        grouped[l.warehouse,None if allow_compatible_grade else l.grade,scope][bid,i,t]+=n
    for charges in grouped.values():
        original=list(charges)
        if len({bid for bid,i,t in original})<2:
            continue
        # Keep candidate arcs bounded to swaps of real selected lots. The quantity ledger is conserved.
        for index,a in enumerate(original):
            if perf_counter()>=deadline:
                break
            first,i,pickup=a
            left=lots[i]
            j=orders[first]
            if not charges[a]:
                continue
            for b in original[index+1:]:
                if not charges[a]:
                    break
                second,k,other=b
                if first==second or i==k or not charges[b]:
                    continue
                right=lots[k]
                o=orders[second]
                if right.grade>j.grade or left.grade>o.grade:
                    continue
                exact_before=int(left.grade==j.grade)+int(right.grade==o.grade)
                exact_after=int(right.grade==j.grade)+int(left.grade==o.grade)
                age_before=max(0,pickup-left.ready-DAY)+max(0,other-right.ready-DAY)
                age_after=max(0,pickup-right.ready-DAY)+max(0,other-left.ready-DAY)
                port_before=int(left.port==j.port)+int(right.port==o.port)
                port_after=int(right.port==j.port)+int(left.port==o.port)
                cost_delta=(right.estimate-left.estimate)*(j.rate-o.rate)
                if priority=='official':
                    if exact_after<exact_before or age_after>age_before or port_after<port_before or cost_delta>1e-7:
                        continue
                    if exact_after==exact_before and age_after==age_before and port_after==port_before and cost_delta>=-1e-7:
                        continue
                else:
                    differences=dict(exact=exact_after-exact_before,age=age_before-age_after,
                                     port=port_after-port_before,cost=-cost_delta if abs(cost_delta)>1e-7 else 0)
                    if tuple(differences[key] for key in ALTERNATE_ORDERS[priority])<=(0,0,0,0):
                        continue
                amount=min(charges[a],charges[b])
                charges[a]-=amount
                charges[b]-=amount
                charges[first,k,pickup]+=amount
                charges[second,i,other]+=amount
                if trace is not None:
                    trace.append((first,second,i,k,amount,cost_delta,port_after-port_before,age_before-age_after))
    # Dict preserves order for unchanged rows, but the official audit uses assigned pickup times.
    return [(bid,i,t,n) for group in grouped.values() for (bid,i,t),n in group.items() if n]
