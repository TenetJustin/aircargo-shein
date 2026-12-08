/* GitHub Pages transport. Uploaded Excel and review history live only in IndexedDB. */
const db = new Promise((resolve, reject) => {
  const open = indexedDB.open('air-cargo-workbench', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('runs', {keyPath:'id'});
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
let worker;
let serial = 0;
const incoming = new Map(), active = new Set(), runs = new Map();
let demoData, demoComparisons, urls=[];
const alternatives=new Map(), scopeCache=new WeakMap(), reviewQueue=new Map();
const comparisonMethods=['portfolio16','original09','fcfs'];
const emptyRound=scope=>({...scope,after:{bills:[],quantity:0,full:0,cap:0,match:0,primary:0},
  before:null,stock:{opening:[0,0,0,0],arrivals:[0,0,0,0]},trades:[],saving:0,snapshot:null,hard_rules:{},enabled:[]});

async function readDemo(name) {
  const res=await fetch(new URL('../pages-data/'+name+'.json',import.meta.url),{cache:'no-cache'});
  if (!res.ok) throw Error('演示样例加载失败');
  return res.json();
}

function work(type, args) {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url));
    worker.onmessage = ({data:{id,result,error}}) => {
      const wait=incoming.get(id);
      incoming.delete(id);
      if (!wait) return;
      if (error) wait.reject(Error(error));
      else wait.resolve(result);
    };
    worker.onerror = () => {
      for(const wait of incoming.values()) wait.reject(Error('浏览器计算进程异常，刷新后可重试。'));
      incoming.clear();
      worker.terminate();
      worker=null;
    };
  }
  return new Promise((resolve,reject) => {
    const id=++serial;
    incoming.set(id,{resolve,reject});
    worker.postMessage({id,type,...args});
  });
}

async function store(run) {
  const conn=await db;
  await new Promise((resolve,reject) => {
    const tx=conn.transaction('runs','readwrite');
    tx.objectStore('runs').put(run);
    tx.oncomplete=resolve;
    tx.onabort=()=>reject(tx.error);
    tx.onerror=()=>reject(tx.error);
  });
  runs.set(run.id,run);
}

async function lookup(id) {
  if (!runs.has(id)) {
    const conn=await db;
    const item=await new Promise((resolve,reject) => {
      const get=conn.transaction('runs').objectStore('runs').get(id);
      get.onsuccess=()=>resolve(get.result);
      get.onerror=()=>reject(get.error);
    });
    if (!item) throw Error('未找到本机工作区');
    if(item.status==='solving' && !active.has(id)){
      item.status='failed';
      item.error='上次计算在页面关闭时中断，可以重试。';
    }
    runs.set(id,item);
  }
  return runs.get(id);
}

function metadata({entries,result,rounds,options,warehouses,default:initial,approved,key,...info}) {
  return info;
}

async function demo() {
  demoData??=await readDemo('demo');
  const {files,hash,metrics}=demoData;
  const run={id:crypto.randomUUID(),demo:true,status:'solved',files,hash,metrics,revision:0,decisions:[]};
  await store(run);
  return metadata(run);
}

async function create(form) {
  const entries=await Promise.all(['bills','stock'].map(async role=>{
    const file=form.get(role);
    if(!file?.size || file.size>24*1024**2) throw Error('请上传有效的 .xlsx 文件，每份不超过 24 MB。');
    return {name:file.name,role,data:await file.arrayBuffer()};
  }));
  const files=await work('inspect',{entries});
  const run={id:crypto.randomUUID(),status:'imported',demo:false,files,entries,revision:0,decisions:[]};
  await store(run);
  return metadata(run);
}

async function solve(run) {
  if (!['imported','failed'].includes(run.status)) return metadata(run);
  run.status='solving';
  run.error=null;
  active.add(run.id);
  try { await store(run); }
  catch(error){active.delete(run.id);throw error;}
  work('solve',{run:run.id,entries:run.entries}).then(({artifacts,metrics,hash,...index})=>{
    Object.assign(run,{metrics,hash,status:'solved',result:artifacts,...index});
  }).catch(error=>{
    Object.assign(run,{status:'failed',error:error.message});
  }).then(async()=> {
    try { await store(run); }
    catch { run.error='无法保存计算结果，浏览器存储空间不足或被禁用。';run.status='failed'; }
    finally { active.delete(run.id); }
  });
  return metadata(run);
}

const scopeValue=params=>({hour:params.get('hour'),warehouse:params.get('warehouse')});
const matches=(r,{hour,warehouse})=>r.hour===hour&&r.warehouse===warehouse;
const selected=(run,scope)=>[...run.decisions].reverse().find(d=>matches(d,scope))||null;

async function roundData(run,scope) {
  if(run.status!=='solved')throw Error('请先完成求解与独立核验');
  if(run.demo) demoData??=await readDemo('demo');
  const found=run.demo?demoData.rounds.find(r=>matches(r,scope)):
    await work('round',{run:run.id,entries:run.entries,artifacts:run.result,scope});
  const detail=found||emptyRound(scope);
  scopeCache.set(run,{scope,detail});
  return {...detail,decision:selected(run,scope)};
}

async function comparison(run,method,scope) {
  if(run.status!=='solved'||!comparisonMethods.includes(method)) throw Error('请选择已知对照算法');
  if(run.demo){
    demoComparisons??=await readDemo('comparisons');
    const candidate=demoComparisons[method];
    const detail=candidate.rounds.find(r=>matches(r,scope))||emptyRound(scope);
    return {method,metrics:candidate.metrics,options:candidate.options,plan:detail.after,stock:detail.stock};
  }
  const key=run.id+':'+method;
  if(!alternatives.has(key)){
    const job=work('solve',{run:key,entries:run.entries,method});
    alternatives.set(key,job);
    job.catch(()=>alternatives.delete(key));
  }
  const {metrics,options,artifacts}=await alternatives.get(key);
  const detail=await work('round',{run:key,entries:run.entries,artifacts,scope});
  return {method,metrics,options,plan:detail.after,stock:detail.stock};
}

async function decision(run,choice) {
  if (run.revision!==choice.revision) throw Error('已有更新的审阅记录，请刷新后确认。');
  if (!['before','after','defer'].includes(choice.version)) throw Error('无效的选择');
  if(choice.version==='defer'&&!choice.reason?.trim())throw Error('请填写暂缓原因');
  const scope=await roundData(run,choice);
  if(!scope.enabled.length)throw Error('该仓该轮没有可确认的方案');
  if(choice.version!=='defer'&&!scope.enabled.includes(choice.version))throw Error('此方案未通过同轮核验');
  const approved=scope[choice.version];
  const record={...choice,id:crypto.randomUUID().slice(0,8),time:new Date().toISOString(),
                operator:'本机工作台操作员',revision:run.revision+1};
  await store({...run,revision:record.revision,approved:{...run.approved,[record.id]:approved},
    decisions:[...run.decisions,record]});
  return {decision:record,revision:record.revision};
}

export async function request(url,args={}) {
  const {pathname,searchParams}=new URL(url,location.href);
  if (pathname==='/api/case') return null;
  if (pathname==='/api/demo') {
    if(args.method==='POST') return demo();
    throw Error('请先载入样例');
  }
  if (pathname==='/api/runs') return create(args.body);
  const [,id,op]=pathname.match(/^\/api\/runs\/([^/]+)(?:\/([^/]+))?$/)||[];
  if (!id) throw Error('未知的工作台操作');
  const run=await lookup(id);
  if (!op) {
    if(run.demo){
      demoData??=await readDemo('demo');
      if(run.hash!==demoData.hash)return demo();
    }
    return metadata(run);
  }
  if (op==='solve') return solve(run);
  if (op==='rounds') {
    if(run.demo) demoData??=await readDemo('demo');
    else if(run.status==='solved'&&run.timelineVersion!==3){
      Object.assign(run,await work('index',{run:run.id,entries:run.entries,artifacts:run.result}));
      await store(run);
    }
    const {options,warehouses,campus,default:initial}=run.demo?demoData:run;
    return {options,warehouses,campus,default:initial};
  }
  if (op==='round') return roundData(run,scopeValue(searchParams));
  if (op==='compare') return comparison(run,searchParams.get('method'),scopeValue(searchParams));
  if (op==='decision') {
    const job=(reviewQueue.get(id)||Promise.resolve()).catch(()=>{}).then(async()=>decision(await lookup(id),JSON.parse(args.body)));
    reviewQueue.set(id,job);
    try { return await job; }
    finally { if(reviewQueue.get(id)===job)reviewQueue.delete(id); }
  }
  throw Error('未知的工作台操作');
}

const encodeCSV = values => values.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',');

export function exportLinks(runUrl,params) {
  const id=runUrl.split('/').at(-1),run=runs.get(id),scope=scopeValue(params);
  const record=run&&selected(run,scope);
  const seen=run&&scopeCache.get(run);
  const choice=record&&(run.approved?.[record.id]||(seen&&matches(seen.scope,scope)?seen.detail[record.version]:null));
  if(!choice) return {};
  const lines=['提单号,货源渠道,子仓,产出小时,提货时刻,配货方数'];
  for(const bill of choice.bills)for(const row of bill.lines)
    lines.push(encodeCSV([bill.id,row.channel,scope.warehouse,row.produced,row.pickup,(row.quantity/10000).toFixed(4)]));
  for(const url of urls) URL.revokeObjectURL(url);
  const audit={run:id,inputs:run.files,decision:record,solver:'portfolio16+swap',algorithm_run_sha256:run.hash};
  urls=[URL.createObjectURL(new Blob(['\ufeff',lines.join('\r\n'),'\r\n'],{type:'text/csv'})),
        URL.createObjectURL(new Blob([JSON.stringify(audit,null,2)],{type:'application/json'}))];
  return {csv:urls[0],record:urls[1],filename:'F3_'+scope.warehouse+'_'+record.id};
}
