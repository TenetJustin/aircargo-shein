"""Local, auditable F3 dispatch review service."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import datetime, timezone
from decimal import Decimal
from functools import lru_cache
from io import StringIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from threading import Lock, RLock
from uuid import uuid4

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from workbench_data import COMPARISONS, HEADER, LIMIT, ROLES, Results, read_json, round_view, same_commitments, verify_upload

ROOT = Path(__file__).resolve().parent
STORE = Path(os.environ.get('F3_WORKBENCH_STATE', ROOT / '.workbench')).resolve()
STORE.mkdir(parents=True, exist_ok=True)
DEMO = ROOT / 'demo'
SAMPLE = ROOT / 'samples'
ENGINE = ROOT / 'engine'
app = FastAPI(title='航空货运配载工作台')
lock = RLock()
workers = ThreadPoolExecutor(max_workers=1)
comparison_locks = defaultdict(Lock)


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


@app.get('/api/case')
def ready_case():
    run_id = os.environ.get('F3_DEFAULT_RUN')
    if not run_id:
        return None
    state = state_at(folder(run_id))
    if state['status'] != 'solved' or state['demo']:
        raise HTTPException(503, '赛方原题工作区尚未就绪')
    return state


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


@app.get('/api/runs/{run_id}/rounds')
def rounds(run_id: str):
    _,_,data = source(run_id)
    return data.layout()


@app.get('/api/runs/{run_id}/round')
def get_round(run_id: str, hour: str, warehouse: str):
    _, state, data = source(run_id)
    key = hour, warehouse
    group = [d for d in state['decisions'] if (d['hour'],d['warehouse']) == key]
    return dict(round_view(data,key), decision=group[-1] if group else None)


@app.get('/api/runs/{run_id}/compare')
def compare_round(run_id: str, method: str, hour: str, warehouse: str):
    if method not in COMPARISONS:
        raise HTTPException(422, '请选择已知对照算法')
    p, state, _ = source(run_id)
    inputs, root = paths(p, state)
    output = root / method
    marker = output / 'verification.json'
    with comparison_locks[output]:
        if not marker.is_file():
            output.mkdir(parents=True, exist_ok=True)
            common = ['--input-dir', str(inputs), '--method', method]
            try:
                for script, args in (
                    ('运行配载.py', ['--output-dir', str(output), '--workbench-trace', str(output / 'trades.jsonl')]),
                    ('核验交付.py', ['--result-dir', str(output)]),
                ):
                    subprocess.run([sys.executable, str(ENGINE / script), *common, *args],
                                   capture_output=True, check=True, timeout=320)
            except (OSError, subprocess.SubprocessError) as e:
                marker.unlink(missing_ok=True)
                raise HTTPException(500, '对照算法未通过计算或独立核验') from e
        checksum = read_json(marker)['allocation_sha256']
    data = load_results(inputs, output, checksum)
    detail = round_view(data, (hour, warehouse))
    return dict(method=method, metrics=read_json(output / 'evaluation_metrics.json'),
                options=data.options, plan=detail['after'], stock=detail['stock'])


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
