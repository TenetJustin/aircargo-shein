"""Local, auditable F3 dispatch review service."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import datetime, timezone
from decimal import Decimal
from functools import lru_cache
from hashlib import sha256
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from threading import RLock
from uuid import uuid4
from zipfile import BadZipFile, ZipFile

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from openpyxl import load_workbook
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent
STORE = Path(os.environ.get('F3_WORKBENCH_STATE', ROOT / '.workbench')).resolve()
STORE.mkdir(parents=True, exist_ok=True)
DEMO = ROOT / 'demo'
SAMPLE = ROOT / 'samples'
ENGINE = ROOT / 'engine'
LIMIT = 24 * 1024**2
HEADER = ['提单号', '货源渠道', '子仓', '产出小时', '提货时刻', '配货方数']
GRADES = ['普货', '敏感普货', '干电', '锂电']
ROLES = {
    'bills': ('提单.xlsx', ('提单明细', '目的港单kg成本'), ('提单号', '目的港代码', '计划体积(m³)', '最早提货时间', '需求到站时间')),
    'stock': ('每小时货源.xlsx', ('每小时体积_宽表', '每天体积重量密度'), ('渠道ID', '渠道注入点', '子仓ID', '敏感品')),
}
app = FastAPI(title='航空货运配载工作台')
lock = RLock()
workers = ThreadPoolExecutor(max_workers=1)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def save(path, value):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(path)


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def folder(run_id):
    if not re.fullmatch(r'[0-9a-f]{32}', run_id) or not (STORE / run_id / 'run.json').is_file():
        raise HTTPException(404, '未找到工作区')
    return STORE / run_id


def paths(p, state):
    if state['demo']:
        return SAMPLE, DEMO
    return p / 'inputs', p / 'result'


def state_at(p):
    state = read_json(p / 'run.json')
    if state['status'] == 'solved':
        _, result = paths(p, state)
        metrics = read_json(result / 'evaluation_metrics.json')
        book = read_json(result / 'verification.json')
        state.update(metrics=metrics, hash=book['allocation_sha256'])
    return state


def make_run(files, demo=False):
    run_id = uuid4().hex
    p = STORE / run_id
    p.mkdir()
    (p / 'inputs').mkdir()
    state = dict(id=run_id, demo=demo, files=files, created=now(),
                 status='solved' if demo else 'imported', revision=0, decisions=[])
    save(p / 'run.json', state)
    return p, state_at(p)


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


@app.post('/api/demo')
def demo_run():
    if not (DEMO / 'verification.json').is_file():
        raise HTTPException(503, '示例正在准备，请稍后重试')
    return make_run(sample_metadata(), demo=True)[1]


@lru_cache(maxsize=1)
def sample_metadata():
    source = read_json(DEMO / 'verification.json')['inputs']
    return [verify_upload('bills' if '提单' in name else 'stock',
                          (SAMPLE / name).read_bytes(), name) for name in source]


@app.get('/api/sample/{role}')
def download_sample(role: str):
    if role not in ROLES:
        raise HTTPException(404)
    sample = next(SAMPLE.glob('*提单*.xlsx' if role == 'bills' else '*每小时*.xlsx'), None)
    if sample is None:
        raise HTTPException(503, '示例工作簿尚未生成')
    return FileResponse(sample, filename=sample.name, media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')


@app.post('/api/runs')
def import_files(bills: UploadFile = File(...), stock: UploadFile = File(...)):
    files = []
    for role, upload in (('bills', bills), ('stock', stock)):
        raw = upload.file.read(LIMIT + 1)
        try:
            record = verify_upload(role, raw, upload.filename or '')
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        files.append((record, raw))
    p, state = make_run([meta for meta,_ in files])
    for meta, raw in files:
        (p / 'inputs' / ROLES[meta['role']][0]).write_bytes(raw)
    return state


def execute(p):
    try:
        for phase, script, args in (
            ('solving', '运行配载.py',
             ['--output-dir', str(p / 'result'), '--workbench-trace', str(p / 'result' / 'trades.jsonl')]),
            ('auditing', '核验交付.py', ['--result-dir', str(p / 'result')]),
        ):
            with lock:
                state = read_json(p / 'run.json')
                state['status'] = phase
                save(p / 'run.json', state)
            proc = subprocess.run([sys.executable, str(ENGINE / script), '--input-dir', str(p / 'inputs'), *args],
                                  capture_output=True, text=True, encoding='utf-8', timeout=320)
            if proc.returncode:
                (p / 'solver-error.log').write_text(proc.stderr, encoding='utf-8')
                raise ValueError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else '配载程序执行失败')
        status, error = 'solved', None
    except (ValueError, OSError, subprocess.TimeoutExpired) as e:
        status, error = 'failed', str(e)[:400]
    with lock:
        state = read_json(p / 'run.json')
        state.update(status=status, error=error)
        save(p / 'run.json', state)


@app.post('/api/runs/{run_id}/solve')
def start_solve(run_id: str):
    p = folder(run_id)
    with lock:
        state = state_at(p)
        if state['status'] in ('imported', 'failed') and not state['demo']:
            state.update(status='queued', error=None)
            save(p / 'run.json', state)
            workers.submit(execute, p)
    return state


@app.get('/api/runs/{run_id}')
def get_run(run_id: str):
    return state_at(folder(run_id))


def plan_row(row, from_csv=False):
    bill, channel, warehouse, produced, pickup, volume = row
    return (bill, str(channel), str(warehouse), produced, pickup,
            int(Decimal(volume)*10_000) if from_csv else int(volume))


def at_hour(pickup):
    return pickup[:13] + ':00'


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
        bill_file = next(inputs.glob('*提单*.xlsx'))
        stock_file = next(inputs.glob('*每小时*.xlsx'))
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
        wb = load_workbook(stock_file, read_only=True, data_only=True)
        try:
            ws = wb['每小时体积_宽表']
            for r in ws.iter_rows(min_row=2, values_only=True):
                if r[0] is not None:
                    self.lots[str(r[0]),str(r[2])] = dict(port=str(r[1]), grade=get_grade(r[3]))
        finally:
            wb.close()
        self.snapshots = {}
        with (output / 'switches.csv').open(encoding='utf-8-sig', newline='') as handle:
            for r in csv.DictReader(handle):
                self.snapshots[at_hour(r['决策时刻'])] = dict(
                    supply=float(r['现货方量']), due=int(r['本轮到期提单数']), examined=len(json.loads(r['候选评分'])))
        self.options = [dict(hour=h, warehouse=w, count=len({r[0] for r in rows}),
                             swaps=len(self.trades.get((h,w), ()))) for (h,w),rows in sorted(self.rows.items())]
        if not self.options:
            raise ValueError('本次计算没有可审阅的配货记录')
        preferred = ('2026-10-07 00:00','475')
        self.default = (dict(hour=preferred[0],warehouse=preferred[1]) if preferred in self.trades
                        else next((r for r in self.options if r['swaps']), self.options[0]))


def get_grade(value):
    value = str(value)
    return 3 if '锂电' in value else 2 if '干电' in value else 1 if '敏感普货' in value else 0


@lru_cache(maxsize=4)
def load_results(inputs, output, revision):
    return Results(inputs, output)


def source(run_id):
    p = folder(run_id)
    state = state_at(p)
    if state['status'] != 'solved':
        raise HTTPException(409, '请先完成求解与独立核验')
    inputs, output = paths(p, state)
    return p, state, load_results(inputs, output, state['hash'])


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
        and all(data.lots[r[1],r[2]]['grade'] <= data.tickets[r[0]]['grade'] for r in before)
    )


def summarize(rows, data, totals_after=None):
    by_bill = defaultdict(list)
    quantity = match = primary = 0
    for bid,ch,wh,prod,pick,n in rows:
        lot = data.lots.get((ch,wh), {})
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


@app.get('/api/runs/{run_id}/rounds')
def rounds(run_id: str):
    _,_,data = source(run_id)
    return dict(options=data.options, default=data.default, warehouses=sorted({r['warehouse'] for r in data.options}))


@app.get('/api/runs/{run_id}/round')
def get_round(run_id: str, hour: str, warehouse: str):
    _, state, data = source(run_id)
    key = hour, warehouse
    if key not in data.rows:
        raise HTTPException(404, '该仓该轮没有配货')
    final, baseline = data.rows[key], data.before.get(key)
    verified = same_commitments(final, baseline, data)
    trades = data.trades.get(key, []) if verified else []
    affected = Counter()
    for trade in trades:
        affected[trade['first']] += trade['amount']
        affected[trade['second']] += trade['amount']
    group = [d for d in state['decisions'] if (d['hour'],d['warehouse']) == key]
    return dict(hour=hour,warehouse=warehouse,
                after=summarize(final,data,affected), before=summarize(baseline,data,affected) if verified else None,
                trades=trades, saving=sum(row['estimated_saving'] for row in trades),
                snapshot=data.snapshots.get(hour), hard_rules=data.hard_rules,
                decision=group[-1] if group else None,
                enabled=['after','before'] if verified else ['after'])


class Choice(BaseModel):
    hour: str
    warehouse: str
    version: str
    reason: str = Field('',max_length=500)
    operator: str = Field('工作台操作员',max_length=80)
    revision: int = Field(ge=0)


@app.post('/api/runs/{run_id}/decision')
def choose(run_id: str, choice: Choice):
    p,_,data = source(run_id)
    key = choice.hour, choice.warehouse
    if key not in data.rows:
        raise HTTPException(404,'该仓该轮没有可确认的方案')
    if choice.version not in ('after','before','defer'):
        raise HTTPException(422,'请选择有效版本')
    if choice.version == 'before' and not same_commitments(data.rows[key],data.before.get(key),data):
        raise HTTPException(409,'没有通过同轮守恒校验的基准方案')
    if choice.version == 'defer' and not choice.reason.strip():
        raise HTTPException(422,'请填写暂缓原因')
    with lock:
        state = read_json(p / 'run.json')
        if choice.revision != state['revision']:
            raise HTTPException(409,'已有更新的审阅记录，刷新该轮再确认')
        state['revision'] += 1
        record = choice.model_dump()
        record.update(revision=state['revision'], id=uuid4().hex[:12], time=now())
        state['decisions'].append(record)
        save(p / 'run.json', state)
    return dict(decision=record, revision=state['revision'])


@app.get('/api/runs/{run_id}/export')
def export(run_id: str, hour: str, warehouse: str, kind: str = 'csv'):
    _, state, data = source(run_id)
    key = hour, warehouse
    chosen = next((d for d in reversed(state['decisions']) if (d['hour'],d['warehouse']) == key),None)
    if not chosen or chosen['version'] == 'defer':
        raise HTTPException(409,'请先确认此仓本轮的方案')
    stem=f"F3_{warehouse}_{hour[:13].replace(' ','_')}_{chosen['id']}"
    if kind == 'json':
        out = json.dumps(dict(run=run_id, inputs=state['files'], decision=chosen, solver='portfolio16+swap',
                              algorithm_run_sha256=state['hash'], facility_positions='示意'),ensure_ascii=False,indent=2)+'\n'
        return Response(out,media_type='application/json',headers={'Content-Disposition':f'attachment; filename="{stem}.json"'})
    if kind != 'csv':
        raise HTTPException(422,'仅支持 CSV 或 JSON')
    rows = data.rows[key] if chosen['version'] == 'after' else data.before[key]
    buf = StringIO(newline='')
    writer = csv.writer(buf)
    writer.writerow(HEADER)
    writer.writerows((*r[:-1],f'{Decimal(r[-1])/10_000:.4f}') for r in rows)
    return Response(buf.getvalue().encode('utf-8-sig'),media_type='text/csv',
                    headers={'Content-Disposition':f'attachment; filename="{stem}.csv"'})


app.mount('/assets', StaticFiles(directory=ROOT / 'static'), name='static')


@app.get('/')
def home():
    return FileResponse(ROOT / 'static' / 'index.html')


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host=os.environ.get('F3_HOST','127.0.0.1'), port=int(os.environ.get('PORT','3000')))
