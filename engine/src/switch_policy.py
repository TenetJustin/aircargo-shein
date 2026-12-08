"""Select a rolling policy using only the current state and visible orders."""
from time import perf_counter

from strategies import capacity, clone, draw

HOUR = 3600
MEMBERS = (9, 8, 0)
LOOKAHEAD = 6 * HOUR


def proposal(planner, orders, due, code):
    now = planner.now
    if code:
        proposed = planner.run(code)
        refined = planner.pack(sorted((j for j, _ in proposed), key=lambda j: (j.grade,j.end,j.id)))
        chosen = max((proposed, refined), key=planner.score)
        chosen.sort(key=lambda a:(a[0].grade,a[0].end,a[0].id))
        return [(j,w,j.volume) for j,w in chosen if j.start<now+HOUR]
    shadow = clone(planner.stock)
    schedule = []
    for j in sorted(orders,key=lambda j:(j.start,j.end,j.id)):
        w = max(range(len(shadow)),key=lambda k:capacity(shadow,k,j.grade))
        volume = min(j.volume,capacity(shadow,w,j.grade))
        draw(shadow,w,j.grade,volume)
        if j.start<now+HOUR and (volume==j.volume or j in due):
            schedule.append((j,w,volume))
    return schedule


def score_schedule(planner, schedule, orders, due):
    shadow = clone(planner.stock)
    closed = {j for j,_,_ in schedule}
    exact = age = main = cost = volume = full = full_due = 0
    deadline_set = set(due)

    def apply(j,w,v):
        nonlocal exact,age,main,cost,volume,full,full_due
        if v<0 or v>capacity(shadow,w,j.grade) or v>j.volume:
            raise ValueError('Infeasible policy proposal')
        exact += min(v,shadow[w][j.grade])
        hours,primary,density = planner.info[w,j.grade,j.port]
        age += hours*v
        main += primary*v
        cost += density*j.rate*v
        volume += v
        is_full = v == j.volume
        full += is_full
        full_due += is_full and j in deadline_set
        draw(shadow,w,j.grade,v)

    for j,w,v in schedule:
        apply(j,w,v)
    for j in sorted(deadline_set - closed,key=lambda j:(j.end,j.id)):
        w = max(range(len(shadow)),key=lambda k:capacity(shadow,k,j.grade))
        apply(j,w,min(j.volume,capacity(shadow,w,j.grade)))

    # Estimate what the remaining stock alone can cover, using one shared
    # conservative dispatch heuristic and only already visible orders.
    next_full = 0
    upcoming = [j for j in orders if j not in closed and planner.now+HOUR<=j.end<planner.now+LOOKAHEAD]
    for j in sorted(upcoming,key=lambda j:(j.end,j.volume,j.grade,j.id)):
        options = [w for w in range(len(shadow)) if capacity(shadow,w,j.grade)>=j.volume]
        if options:
            w = min(options,key=lambda w:(capacity(shadow,w,j.grade)-j.volume,w))
            draw(shadow,w,j.grade,j.volume)
            next_full += 1
    return full_due,full+next_full,full,exact/max(1,volume),age,main/max(1,volume),-cost


BACKUPS = (8,0)


def select(planner, orders, due):
    default = proposal(planner,orders,due,9)
    base_score = score_schedule(planner,default,orders,due)
    best_code,best_schedule,best_score = 9,default,base_score
    scores = {9:base_score}
    if base_score[0]==len(due):
        return best_code,best_schedule,scores
    seed_state = planner.rng.getstate()
    for code in BACKUPS:
        reserve = {2:.12,8:.08}.get(code,.015)
        if perf_counter()+reserve>planner.cutoff:
            continue
        planner.rng.setstate(seed_state)
        plan = proposal(planner,orders,due,code)
        score = score_schedule(planner,plan,orders,due)
        scores[code] = score
        # Preserve the main policy unless the replacement saves an expiring
        # ticket and preserves six-hour coverage on the same available stock.
        if score[0]>base_score[0] and score[1]>=base_score[1] and score>best_score:
            best_code,best_schedule,best_score = code,plan,score
    return best_code,best_schedule,scores
