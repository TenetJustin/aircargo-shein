"""Shared workbook ingestion and round views for server and browser runtimes."""
from bisect import bisect_left
from collections import Counter, defaultdict
import csv
from datetime import datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
from itertools import chain
import json
from zipfile import BadZipFile, ZipFile
from openpyxl import load_workbook


LIMIT = 24 * 1024**2
HEADER = ['提单号', '货源渠道', '子仓', '产出小时', '提货时刻', '配货方数']
GRADES = ['普货', '敏感普货', '干电', '锂电']
ROLES = {
    'bills': ('提单.xlsx', ('提单明细', '目的港单kg成本'), ('提单号', '目的港代码', '计划体积(m³)', '最早提货时间', '需求到站时间')),
    'stock': ('每小时货源.xlsx', ('每小时体积_宽表', '每天体积重量密度'), ('渠道ID', '渠道注入点', '子仓ID', '敏感品')),
}


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def verify_upload(role, raw, name):
    if not name.lower().endswith('.xlsx') or not raw or len(raw) > LIMIT:
        raise ValueError('请上传不超过 24 MB 的 .xlsx 工作簿')
    _, sheets, columns = ROLES[role]
    try:
        with ZipFile(BytesIO(raw)) as z:
            if sum(f.file_size for f in z.infolist()) > 95 * 1024**2:
                raise ValueError('工作簿解压后的数据超过处理上限')
        with BytesIO(raw) as stream:
            wb = load_workbook(stream, read_only=True, data_only=True)
            try:
                if not set(sheets) <= set(wb.sheetnames):
                    raise ValueError(f'工作簿缺少「{sheets[0]}」或「{sheets[1]}」表，请检查是否放反')
                table = wb[sheets[0]]
                header = next(table.values, ())
                if not set(columns) <= set(header):
                    raise ValueError(f'「{sheets[0]}」表缺少所需列，请参照样例')
                if role == 'stock' and not any(str(c).startswith('2026-10-') for c in header[5:]):
                    raise ValueError('该版求解器使用 F3 的 2026 年 10 月逐小时货源格式，请参照样例')
                count = sum(bool(row and row[0] is not None) for row in table.iter_rows(min_row=2, values_only=True))
            finally:
                wb.close()
    except (BadZipFile, KeyError, OSError) as e:
        raise ValueError('无法读取该工作簿，请重新保存为 .xlsx 后上传') from e
    if count == 0:
        raise ValueError(f'「{sheets[0]}」表中没有可读数据')
    return dict(role=role, name=name.replace(chr(92), '/').rsplit('/', 1)[-1], rows=count,
                fingerprint=sha256(raw).hexdigest())


def plan_row(row, from_csv=False):
    bill, channel, warehouse, produced, pickup, volume = row
    return (bill, str(channel), str(warehouse), produced, pickup,
            int(Decimal(volume)*10_000) if from_csv else int(volume))


def at_hour(pickup):
    return pickup[:13] + ':00'


COMPARISONS = ('portfolio16', 'original09', 'fcfs')
FLOOR_SLOT_UNITS = 30_000  # 3 m³ per illustrative floor position.


def floor_slots(units):
    return (units + FLOOR_SLOT_UNITS - 1) // FLOOR_SLOT_UNITS


class Results:
    def __init__(self, inputs, output):
        self.rows = defaultdict(list)
        with (output / 'allocation.csv').open(encoding='utf-8-sig', newline='') as handle:
            for line in csv.reader(handle):
                if line[0] != HEADER[0]:
                    row = plan_row(line, from_csv=True)
                    self.rows[at_hour(row[4]),row[2]].append(row)
        self.before = defaultdict(list)
        self.trades = defaultdict(list)
        with (output / 'trades.jsonl').open(encoding='utf-8') as handle:
            for line in handle:
                event = json.loads(line)
                hour = at_hour(event['hour'])
                for row in map(plan_row, event['before']):
                    self.before[hour,row[2]].append(row)
                for trade in event['trades']:
                    self.trades[hour,str(trade['warehouse'])].append(trade)
        self.tickets, self.lots = {}, {}
        self.hard_rules = read_json(output / 'verification.json')['hard_rules']
        self.reasons = {}
        with (output / 'diagnostics.csv').open(encoding='utf-8-sig', newline='') as handle:
            for row in csv.DictReader(handle):
                self.reasons[row['提单号']] = row['观察到的限制']
        bill_file = next(inputs.rglob('*提单*.xlsx'))
        stock_file = next(inputs.rglob('*每小时*.xlsx'))
        wb = load_workbook(bill_file, read_only=True, data_only=True)
        try:
            ws = wb['提单明细']
            for r in ws.iter_rows(min_row=2, values_only=True):
                if not r[0]:
                    continue
                start, due = str(r[8]), str(r[7])
                self.tickets[str(r[0])] = dict(id=str(r[0]), route=str(r[2]), port=str(r[3]),
                    cap=int(Decimal(str(r[4]))*10_000), earliest=start, due=due,
                    grade=get_grade(r[12]), billing=str(r[9]), corrected=start>due)
        finally:
            wb.close()
        self.arrivals = defaultdict(Counter)
        wb = load_workbook(stock_file, read_only=True, data_only=True)
        try:
            ws = wb['每小时体积_宽表']
            rows = ws.values
            hours = []
            for label in next(rows)[5:]:
                produced = str(label)[:16]
                ready = datetime.fromisoformat(produced) + timedelta(hours=1)
                hours.append((produced + ':00', ready.isoformat(sep=' ', timespec='minutes')))
            used = {(r[1], r[2], r[3]) for r in chain.from_iterable(chain(self.rows.values(), self.before.values()))}
            for r in rows:
                if r[0] is None:
                    continue
                source = dict(port=str(r[1]), grade=get_grade(r[3]))
                channel, warehouse = str(r[0]), str(r[2])
                for (produced, ready), quantity in zip(hours, r[5:]):
                    if not quantity:
                        continue
                    self.arrivals[ready, warehouse][source['grade']] += round(quantity * 10_000)
                    key = channel, warehouse, produced
                    if key in used:
                        self.lots[key] = dict(source, ready=ready + ':00')
        finally:
            wb.close()
        self.snapshots = {}
        switches = output / 'switches.csv'
        if switches.exists():
            with switches.open(encoding='utf-8-sig', newline='') as handle:
                for r in csv.DictReader(handle):
                    self.snapshots[at_hour(r['决策时刻'])] = dict(
                        supply=float(r['现货方量']), due=int(r['本轮到期提单数']), examined=len(json.loads(r['候选评分'])))
        self.options = []
        self.inventory = {}
        self.campus = {}
        balances = defaultdict(Counter)
        for hour, warehouse in sorted(self.rows.keys() | self.arrivals.keys()):
            rows = self.rows.get((hour, warehouse), ())
            arrivals = self.arrivals.get((hour, warehouse), {})
            balance = balances[warehouse]
            balance.update(arrivals)
            volume_by_ticket = Counter()
            pickup_times = {}
            available = sum(balance.values())
            for ticket, channel, _, produced, pickup, amount in rows:
                balance[self.lots[channel, warehouse, produced]['grade']] -= amount
                volume_by_ticket[ticket] += amount
                pickup_times[ticket] = pickup
            hours, closing = self.inventory.setdefault(warehouse, ([], []))
            hours.append(hour)
            closing.append(tuple(balance[grade] for grade in range(len(GRADES))))
            storage = [floor_slots(amount) for amount in closing[-1]]
            departures = defaultdict(lambda: [0, 0])
            for ticket, amount in volume_by_ticket.items():
                pickup = pickup_times[ticket]
                minute = int(pickup[14:16]) * 60 + int(pickup[17:19])
                departures[minute][0] += floor_slots(amount)
                departures[minute][1] += amount
            staging = sum(slots for slots, _ in departures.values())
            quantity = sum(volume_by_ticket.values())
            self.options.append(dict(hour=hour, warehouse=warehouse, count=len(volume_by_ticket),
                                     arrivals=sum(arrivals.values()), swaps=len(self.trades.get((hour, warehouse), ())),
                                     storage=storage, staging=staging, volume=available,
                                     closing=sum(balance.values()), departures=sorted(departures.items())))
            profile = self.campus.setdefault(warehouse, dict(warehouse=warehouse, stockSlots=0,
                stagingSlots=0, maxTickets=0, peakStock=0, peakStaging=0))
            profile['stockSlots'] = max(profile['stockSlots'], sum(storage))
            profile['stagingSlots'] = max(profile['stagingSlots'], staging)
            profile['maxTickets'] = max(profile['maxTickets'], len(volume_by_ticket))
            profile['peakStock'] = max(profile['peakStock'], available)
            profile['peakStaging'] = max(profile['peakStaging'], quantity)
        preferred = ('2026-10-07 00:00','475')
        self.default = (dict(hour=preferred[0],warehouse=preferred[1]) if preferred in self.trades
                        else next((r for r in self.options if r['swaps']), next(iter(self.options), {})))

    def layout(self):
        return dict(options=self.options, default=self.default,
                    warehouses=sorted(self.campus, key=int),
                    campus=dict(slotM3=FLOOR_SLOT_UNITS / 10_000,
                                warehouses=sorted(self.campus.values(), key=lambda p: int(p['warehouse']))))

    def stock_at(self, hour, warehouse):
        hours, closing = self.inventory.get(warehouse, ((), ()))
        previous = bisect_left(hours, hour)
        amounts = self.arrivals.get((hour, warehouse), {})
        return dict(opening=closing[previous-1] if previous else (0,)*len(GRADES),
                    arrivals=[amounts.get(grade, 0) for grade in range(len(GRADES))])


def get_grade(value):
    value = str(value)
    return 3 if '锂电' in value else 2 if '干电' in value else 1 if '敏感普货' in value else 0


def totals(rows, index):
    sums = Counter()
    for row in rows:
        sums[index(row)] += row[-1]
    return sums


def same_commitments(after, before, data):
    return bool(before) and (
        totals(after, lambda r: (r[0],r[2],r[4])) == totals(before, lambda r: (r[0],r[2],r[4]))
        and totals(after, lambda r: (r[1],r[2],r[3],r[4][:13])) ==
            totals(before, lambda r: (r[1],r[2],r[3],r[4][:13]))
        and all(data.lots[r[1],r[2],r[3]]['grade'] <= data.tickets[r[0]]['grade'] for r in before)
    )


def summarize(rows, data, totals_after=None):
    by_bill = defaultdict(list)
    quantity = match = primary = 0
    for bid,ch,wh,prod,pick,n in rows:
        lot = data.lots[ch,wh,prod]
        order = data.tickets[bid]
        quantity += n
        match += n * (order['grade'] == lot.get('grade'))
        primary += n * (order['port'] == lot.get('port'))
        by_bill[bid].append(dict(channel=ch, produced=prod, pickup=pick, quantity=n, **lot))
    bills = []
    for bid,lines in by_bill.items():
        ticket = data.tickets[bid]
        n = sum(r['quantity'] for r in lines)
        bills.append(dict(ticket, allocated=n, shortfall=ticket['cap']-n, pickup=lines[0]['pickup'],
                          lines=lines, reason=data.reasons.get(bid)))
    bills.sort(key=lambda b: (not b['shortfall'], -(totals_after or {}).get(b['id'],0), b['due'], b['id']))
    return dict(bills=bills, quantity=quantity, full=sum(not b['shortfall'] for b in bills),
                cap=sum(b['cap'] for b in bills), match=match, primary=primary)


def round_view(data, key):
    hour, warehouse = key
    final, baseline = data.rows.get(key, ()), data.before.get(key)
    verified = same_commitments(final, baseline, data)
    trades = data.trades.get(key, []) if verified else []
    affected = Counter()
    for trade in trades:
        affected[trade['first']] += trade['amount']
        affected[trade['second']] += trade['amount']
    return dict(hour=hour,warehouse=warehouse,
                after=summarize(final,data,affected), before=summarize(baseline,data,affected) if verified else None,
                trades=trades, saving=sum(row['estimated_saving'] for row in trades),
                stock=data.stock_at(hour, warehouse), snapshot=data.snapshots.get(hour), hard_rules=data.hard_rules,
                enabled=['after','before'] if verified else ['after'] if final else [])
