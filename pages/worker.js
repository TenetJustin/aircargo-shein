/* Excel files remain inside this browser's worker. */
const dataRoot = new URL('../pages-data/', self.location);
const runtimeRoot = new URL('runtime/', dataRoot);
const input = '/job/inputs/';
const output = '/job/result/';
const names = {bills:'提单.xlsx', stock:'每小时货源.xlsx'};
const resultFiles = ['allocation.csv','diagnostics.csv','switches.csv','trades.jsonl','evaluation_metrics.json','verification.json'];
let engine, currentRun;
async function response(path) {
  const res=await fetch(new URL(path,dataRoot),{cache:'no-cache'});
  if(!res.ok)throw Error('网页计算组件加载失败，请刷新后重试。');
  return res;
}
async function runtime(){
  if (!engine) {
    engine = (async()=>{
      importScripts(new URL('pyodide.js',runtimeRoot));
      const python=await loadPyodide({indexURL:runtimeRoot.href});
      await python.loadPackage(['numpy','scipy','et_xmlfile-2.0.0-py3-none-any.whl','openpyxl-3.1.5-py2.py3-none-any.whl']
        .map((name,i)=>i<2?name:new URL(name,runtimeRoot).href));
      python.unpackArchive(await (await response('engine.zip')).arrayBuffer(),'zip',{extractDir:'/app'});
      python.FS.mkdirTree(input); python.FS.mkdirTree(output);
      python.runPython('import sys\nsys.path.insert(0,"/app")\nfrom browser_runner import solve, round_json, index_json, results_for');
      return python;
    })();
    engine.catch(()=>{engine=null;});
  }
  return engine;
}
async function writeInputs(python, entries){
  for(const entry of entries)
    python.FS.writeFile(input+names[entry.role],new Uint8Array(entry.data));
}
function collect(python){
  return Object.fromEntries(resultFiles.filter(name=>python.FS.analyzePath(output+name).exists)
    .map(name=>[name,python.FS.readFile(output+name)]));
}
let queue=Promise.resolve();
self.onmessage=({data})=>{queue=queue.then(()=>handle(data));};

async function handle({id,type,run,entries,artifacts,scope,method='selected'}){
  try {
    const python=await runtime();
    let result;
    if(type==='inspect'){
      python.FS.mkdirTree('/upload');
      // Validate in a separate virtual directory to preserve the active replay.
      try {
        for(const e of entries) python.FS.writeFile('/upload/'+names[e.role],new Uint8Array(e.data));
        python.globals.set('check_paths',JSON.stringify(entries.map(e=>[e.role,names[e.role],e.name])));
        result=JSON.parse(python.runPython('import json\nfrom pathlib import Path\nfrom workbench_data import verify_upload\njson.dumps([verify_upload(role,Path("/upload",local).read_bytes(),name) for role,local,name in json.loads(check_paths)],ensure_ascii=False)'));
      } finally {
        for(const e of entries) python.FS.unlink('/upload/'+names[e.role]);
      }
    } else if(type==='solve') {
      await writeInputs(python,entries);
      python.globals.set('run_method',method);
      result={...JSON.parse(python.runPython('solve(run_method)')),artifacts:collect(python)};
      currentRun=run;
    } else if(type==='round'||type==='index'){
      if(currentRun!==run){
        await writeInputs(python,entries);
        const optional=output+'switches.csv';
        if(!artifacts['switches.csv']&&python.FS.analyzePath(optional).exists)python.FS.unlink(optional);
        for(const [name,content] of Object.entries(artifacts)) python.FS.writeFile(output+name,content);
        python.runPython('results_for.cache_clear()');
        currentRun=run;
      }
      if(type==='index') result=JSON.parse(python.runPython('index_json()'));
      else{
        python.globals.set('round_hour',scope.hour);
        python.globals.set('round_warehouse',scope.warehouse);
        result=JSON.parse(python.runPython('round_json(round_hour,round_warehouse)'));
      }
    }
    self.postMessage({id,result});
  } catch (e) {
    currentRun=null;
    self.postMessage({id,error:String(e.message).trim().split('\n').filter(Boolean).at(-1)||'计算失败'});
  }
}
