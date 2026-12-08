"""Additional beam retention policies for the existing 09 search."""
from time import perf_counter
from strategies import capacity, clone, draw


def grade_beam(self, mode):
    """Keep enough stock diversity to score quality before pruning otherwise equal states."""
    width=8 if mode=='quality8' else 16
    # Plan, inventory, cumulative exact fraction numerator, volume, age, main, cost.
    beam=[((),self.stock,0,0,0.,0.,0.)]
    for job in self.small:
        if perf_counter()>=self.cutoff:
            break
        expanded=list(beam)
        for plan,state,match,volume,aged,main,cost in beam:
            for w in self.options[job]:
                if capacity(state,w,job.grade)<job.volume:
                    continue
                actual_match=min(job.volume,state[w][job.grade])
                future=clone(state)
                draw(future,w,job.grade,job.volume)
                age_hint,port_hint,density=self.info[w,job.grade,job.port]
                expanded.append((plan+((job,w),),future,match+actual_match,volume+job.volume,
                                 aged+age_hint*job.volume,main+port_hint*job.volume,
                                 cost+density*job.volume*job.rate))
        def capacity_key(node):
            return len(node[0]),sum(map(max,node[1]))
        def quality_key(node):
            return len(node[0]),node[2]/max(1,node[3]),node[4],node[5]/max(1,node[3]),-node[6]
        by_quality=sorted(expanded,key=quality_key,reverse=True)
        if mode=='quality8':
            ordered=by_quality
        else:
            by_slack=sorted(expanded,key=capacity_key,reverse=True)
            # Explicitly share slots between legacy inventory slack and the quality view.
            ordered=[node for pair in zip(by_slack,by_quality) for node in pair]
        beam=[]
        seen=set()
        for node in ordered:
            signature=tuple(map(tuple,node[1]))
            if signature in seen:
                continue
            seen.add(signature)
            beam.append(node)
            if len(beam)==width:
                break
    return list(max(beam,key=lambda node:self.score(node[0]))[0])
