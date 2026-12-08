import {buildYard} from './yard.js';

const $ = (id) => document.getElementById(id);
const norm = value => String(value ?? '');
const esc = value => norm(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const volume = (units, digits=4) => (units/10000).toLocaleString('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits});
const ratio = (a,b) => b ? (100*a/b).toFixed(2)+'%' : '—';
const dollars = n => n.toLocaleString('zh-CN',{style:'currency',currency:'CNY'});
const grade = ['普货','敏感普货','干电','锂电'];
const labels = {after:'推荐 · 同轮货批互换',before:'基准 · 保留互换前',compare:'同一轮前后对比'};
const model={run:null,index:null,scene:null,selected:null,view:'after',node:'swap',query:'',choice:'after'};
let interval, roundRequest=0, toastTimer;
const yard=buildYard($('scene-model'),selectBill);

async function request(url, args){
  const r=await fetch(url,args);
  const data=await r.json().catch(()=>({}));
  if (!r.ok) throw Error(typeof data.detail==='string' ? data.detail : '请求未完成，请检查输入后重试。');
  return data;
}
const runUrl= () => '/api/runs/'+model.run.id;
const roundParams = () => new URLSearchParams({hour:model.scene.hour,warehouse:model.scene.warehouse});
function alertUser(msg){
  const el=$('toast');el.textContent=msg;el.hidden=false;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.hidden=true,4500);
}
function status(){
  const run=model.run;
  const bar=$('statusbar'),btn=$('solve');
  const parts = {
    imported:'两份工作簿已通过格式检查，可以运行配载。',
    queued:'正在排队，等待配载进程。',
    solving:'正在逐小时回放货好和提货，计算推荐方案。',
    auditing:'配载已完成，正在用原始 Excel 独立核验。',
    failed:'计算未通过。'+(run?.error?' '+run.error:''),
    solved:run?.demo?'合成样例 · 已完成独立核验':'导入数据已求解并通过独立核验'
  };
  bar.dataset.state=run?.status||'loading';
  const m=run?.metrics;
  bar.lastElementChild.textContent=(parts[run?.status]||'正在读取工作区…')+(m?'  /  评估期 '+m.full.toLocaleString()+' / '+m.tickets.toLocaleString()+' 张满配':'');
  $('mode-tag').innerHTML='<i></i>'+(!run?'正在载入':run.demo?'样例回放':'导入回放');
  btn.hidden=!run||run.demo||run.status==='solved';
  btn.disabled=!['imported','failed'].includes(run?.status);
  btn.textContent=run?.status==='failed'?'重试配载':btn.disabled?'计算中…':'运行配载';
}

function chooseOptions(root, options, selected, label){
  root.replaceChildren(...options.map(v=>new Option(label(v),v)));
  root.disabled=!options.length;
  if(options.includes(selected))root.value=selected;
}

function setWarehouse(value){
  const options=model.index?.options||[];
  const hours=options.filter(r=>r.warehouse===value);
  const keep=model.scene?.hour;
  const fallback=hours.find(r=>r.swaps)||hours[0];
  chooseOptions($('hour'),hours.map(r=>r.hour),hours.some(r=>r.hour===keep)?keep:fallback?.hour,
    h=>h+(hours.find(r=>r.hour===h)?.swaps?' · 可对比':''));
  if(fallback)loadRound();
}

async function loadRound(){
  const active=model.run?.id;
  if(!active || !$('hour').value || !$('warehouse').value)return;
  const i=++roundRequest;
  const params=new URLSearchParams({hour:$('hour').value,warehouse:$('warehouse').value});
  try{
    const result=await request(runUrl()+'/round?'+params);
    if(i!==roundRequest || active!==model.run.id)return;
    model.scene=result;
    model.selected=result.after.bills[0]?.id||null;
    model.choice=result.decision?.version==='before'?'before':'after';
    if(!result.before) model.view='after';
    model.node=result.trades.length?'swap':'round';
    render();
  }catch(error){if(i===roundRequest)alertUser(error.message);}
}

async function loadWorkspace(run,target){
  clearTimeout(interval);
  ++roundRequest;
  model.run=run;model.index=null;model.scene=null;model.selected=null;model.view='after';
  localStorage.setItem('cargo-workbench-run',run.id);
  status();render();
  if(run.status==='solved'){
    const data=await request(runUrl()+'/rounds');
    if(run.id!==model.run.id)return;
    model.index=data;
    const preferred=target||data.default;
    chooseOptions($('warehouse'),data.warehouses,preferred.warehouse,w=>w+' 子仓');
    const hours=data.options.filter(r=>r.warehouse===$('warehouse').value);
    chooseOptions($('hour'),hours.map(r=>r.hour),preferred.hour,h=>h+(hours.find(x=>x.hour===h)?.swaps?' · 可对比':''));
    await loadRound();
  }else{
    chooseOptions($('warehouse'),[],null,String);
    chooseOptions($('hour'),[],null,String);
    if(['queued','solving','auditing'].includes(run.status))watch(run.id);
  }
}

function watch(id){
  clearTimeout(interval);
  interval=setTimeout(async()=>{
    if(id!==model.run?.id)return;
    try{
      const run=await request('/api/runs/'+id);
      if(id!==model.run?.id)return;
      if(['solved','failed'].includes(run.status))await loadWorkspace(run);
      else{model.run=run;status();watch(id);}
    }catch(error){alertUser(error.message);if(id===model.run?.id)watch(id);}
  },1000);
}

function currentPlan(){
  return model.view==='before' ? model.scene?.before || model.scene?.after : model.scene?.after;
}

function pickView(view){
  if(!model.scene || (!model.scene.before && view!=='after'))return;
  model.view=view;
  if(view!=='compare')model.choice=view;
  render();
}

function selectBill(id){
  if(!model.scene?.after.bills.some(t=>t.id===id))return;
  model.selected=id;
  render();
}

function drawTickets(plan){
  const bills=(plan?.bills||[]).filter(b=>(b.id+' '+b.port).toLowerCase().includes(model.query.toLowerCase()));
  $('ticket-count').textContent=plan?.bills.length??'—';
  $('ticket-list').innerHTML=bills.map(b=>
    '<button type="button" class="ticket-item" data-bill="'+esc(b.id)+'" aria-current="'+(model.selected===b.id)+'"><span class="ticket-id">'+esc(b.id)+
    '</span><span class="ticket-port">'+esc(b.port)+'</span><span class="ticket-volume">'+volume(b.allocated,2)+' 方<span class="volume-bar"><i style="width:'+Math.max(0,Math.min(100,100*b.allocated/b.cap))+'%"></i></span>'+ (b.shortfall?'部分':'满配')+'</span></button>'
  ).join('') || '<p class="summary-note">'+(plan?'没有匹配的提单':'求解完成后显示本轮提单')+'</p>';
  $('list-note').textContent=(plan?.bills.length||0)>8?'场景展示前 8 票及选中提单':'蓝色标记所选提单';
}

function drawFacts(plan){
  const rec=model.scene?.after,before=model.scene?.before;
  const bill=plan?.bills.find(t=>t.id===model.selected);
  $('audit-badge').textContent=plan?'✓ 独立核验通过':'待核验';
  $('audit-badge').className='audit-pill'+(plan?' passed':'');
  if(!plan){
    $('review-summary').innerHTML='<p class="summary-note">求解完成后显示方案和核验结果。</p>';
    $('review-trades').replaceChildren();$('line-list').replaceChildren();$('line-count').textContent='';
    return;
  }
  let delta='';
  if(model.view==='compare' && before){
    delta='<p class="summary-note">同一批次与提单承诺保持不变。主注入点 '+ratio(before.primary,before.quantity)+' → '+ratio(rec.primary,rec.quantity)+'。</p>';
  }
  $('review-summary').innerHTML='<p class="review-label">'+esc(labels[model.view])+'</p><div class="summary-card"><div class="summary-top"><strong>'+esc(bill?.id||'本轮')+
    '</strong><span>'+esc(bill?bill.port+' · '+grade[bill.grade]:'')+'</span></div><div class="summary-metrics"><div><strong>'+volume(bill?.allocated??plan.quantity,2)+'</strong><small>已配方数（m³）</small></div><div><strong>'+
    (bill?volume(bill.cap,2):plan.full+'/'+plan.bills.length)+'</strong><small>'+(bill?'提单计划（m³）':'满配张数')+'</small></div></div>'+
    (bill?'<p class="summary-note">提货 '+esc(bill.pickup.slice(11,16))+' · '+(bill.corrected?'原表时间倒置，按 F3 规则修正。':'截止 '+esc(bill.due.slice(5,16)))+
      (bill.shortfall?' · 缺口 '+volume(bill.shortfall,2)+' 方 · '+esc(bill.reason||'部分配货'):' · 已满配')+'</p>':'')+delta+'</div>';
  const t=model.scene.trades;
  const focused=t.filter(p=>p.first===bill?.id || p.second===bill?.id);
  const top=focused.length?focused:t;
  if(t.length){
    const changed=t.reduce((a,p)=>a+p.amount,0);
    $('review-trades').innerHTML='<div class="trade-card"><h3>同仓货批互换 · '+t.length+' 笔</h3><p>'+volume(changed)+' 方 · 全轮预计节省 <strong>'+dollars(model.scene.saving)+'</strong></p><p>同等级等量交换，提单方数、提货时间与批次扣减均保持。</p>'+
      (top.length?'<ul>'+top.slice(0,3).map(p=>'<li>'+esc(p.first)+'：渠道 '+esc(p.left)+' → '+esc(p.right)+
        '<br>'+esc(p.second)+'：渠道 '+esc(p.right)+' → '+esc(p.left)+' · 各 '+volume(p.amount)+' 方</li>').join('')+'</ul>':'')+'</div>';
  }else $('review-trades').innerHTML='<p class="summary-note">该轮没有产生可比较的互换。</p>';
  $('line-count').textContent=bill?bill.lines.length+' 条':'';
  $('line-list').innerHTML=(bill?.lines||[]).map(l=>{
    const related=focused.some(t=>(String(t.left)===l.channel && t.left_hour===l.produced)||(String(t.right)===l.channel && t.right_hour===l.produced));
    return '<div class="line-row'+(related?' related':'')+'"><span>渠道 '+esc(l.channel)+' · '+esc(l.produced.slice(5,16))+'<br>'+esc(l.port)+' · '+esc(grade[l.grade])+'</span><span>'+volume(l.quantity)+' 方</span></div>';
  }).join('');
}

function drawInsight(){
  const r=model.scene, run=model.run;
  const snapshot=r?.snapshot;
  const changed=r?.trades?.length;
  const content={
    input:['输入快照',run?.files?.map(f=>esc(f.name)+' · '+esc(f.rows)+' 行 · '+esc(f.fingerprint.slice(0,8))).join('<br>') || '导入提单和每小时货源表。'],
    round:['本轮范围',r?esc(r.warehouse)+' 子仓 · '+esc(r.hour)+(snapshot?'。该整点全仓现货 '+snapshot.supply.toFixed(2)+' 方，到期 '+snapshot.due+' 张。':'。'):'等待计算。'],
    plan:['选仓结果',r?'束搜索每步最多保留 16 个状态。本仓本轮 '+r.after.full+' / '+r.after.bills.length+' 张满配，已配 '+volume(r.after.quantity,2)+' 方。':'等待计算。'],
    swap:['货批互换',changed?'同仓、同等级并等量交换。用前后对比追溯每笔货批与相应提单。':r?'该轮没有执行互换，保留推荐方案。':'等待计算。'],
    audit:['独立核验',r?Object.keys(r.hard_rules).map(esc).join(' · ')+'通过。可确认当前方案并导出逐批明细。':'等待独立核验。']
  }[model.node];
  $('insight').innerHTML='<strong>'+content[0]+'</strong>'+content[1];
  for(const b of document.querySelectorAll('[data-node]'))b.setAttribute('aria-pressed',String(b.dataset.node===model.node));
}

function drawDecision(){
  const r=model.scene;
  const decision=r?.decision;
  const select=$('choice');
  chooseOptions(select,r?.enabled||[],model.choice,v=>labels[v]);
  $('defer').disabled = $('confirm').disabled = !r;
  const output=$('decision-state');
  output.className='decision-state'+(!decision?'':decision.version==='defer'?' deferred':' confirmed');
  output.textContent=!decision?'待人工审阅':decision.version==='defer'?'已暂缓 · '+decision.reason:
    '✓ 已确认 '+(decision.version==='before'?'互换前方案':'推荐方案')+' · '+decision.id;
  $('exports').hidden=!decision||decision.version==='defer';
  if(r&&decision&&decision.version!=='defer'){
    const url=runUrl()+'/export?'+roundParams();
    $('export-csv').href=url;$('export-record').href=url+'&kind=json';
  }
}

function render(){
  const r=model.scene,plan=currentPlan();
  drawTickets(plan);drawFacts(plan);drawInsight();drawDecision();
  $('stage-caption').textContent=r?r.hour+' · '+r.warehouse+' 子仓':'选择仓与轮次查看集货计划';
  $('scene-loc').textContent=r?r.warehouse+' / 待交运区':'待交运区';
  $('compare-overlay').hidden=model.view!=='compare';
  $('scene-empty').hidden=!!r;
  for(const b of document.querySelectorAll('[data-view]')){
    b.setAttribute('aria-pressed',String(b.dataset.view===model.view));
    b.disabled=!r||b.dataset.view!=='after'&&!r.before;
  }
  const stageBills=bills=>{
    if(!bills)return [];
    const visible=bills.slice(0,8),chosen=bills.find(b=>b.id===model.selected);
    if(chosen&&!visible.some(b=>b.id===chosen.id))visible[7]=chosen;
    return visible;
  };
  const changesBefore=new Map(),changesAfter=new Map();
  for(const t of r?.trades||[]){
    if(changesBefore.has(t.first)||changesBefore.has(t.second))continue;
    const left={tone:'swap',channel:t.left,amount:t.amount};
    const right={tone:'peer',channel:t.right,amount:t.amount};
    changesBefore.set(t.first,left);changesBefore.set(t.second,right);
    changesAfter.set(t.first,right);changesAfter.set(t.second,left);
  }
  yard.update({before:stageBills(r?.before?.bills),after:stageBills(r?.after?.bills),view:model.view,selected:model.selected,
    changesBefore:model.view==='after'?null:changesBefore,changesAfter:model.view==='after'?null:changesAfter});
}

async function decide(version,reason=''){
  const run=model.run, r=model.scene;
  if(!run||!r)return;
  $('confirm').disabled=$('defer').disabled=true;
  try{
    const answer=await request(runUrl()+'/decision',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hour:r.hour,warehouse:r.warehouse,version,reason,revision:run.revision})});
    if(run.id!==model.run?.id)return;
    model.run.revision=answer.revision;
    if(r.hour===model.scene?.hour && r.warehouse===model.scene?.warehouse){
      model.scene.decision=answer.decision;
      if(version!=='defer')model.view=model.choice=version;
      render();
    }
    alertUser(version==='defer'?'已记录暂缓原因':'方案已确认，可以导出本轮执行清单。');
  }catch(error){
    alertUser(error.message);
    if(run.id===model.run?.id){
      const latest=await request(runUrl()).catch(()=>null);
      if(latest)model.run.revision=latest.revision;
      await loadRound();
      drawDecision();
    }
  }
}

$('open-import').addEventListener('click',()=>$('import-dialog').showModal());
$('close-import').addEventListener('click',()=>$('import-dialog').close());
$('import-form').addEventListener('submit',async event=>{
  event.preventDefault();
  $('upload').disabled=true;$('import-error').hidden=true;
  try{
    const run=await request('/api/runs',{method:'POST',body:new FormData(event.currentTarget)});
    $('import-dialog').close();event.target.reset();
    await loadWorkspace(run);
    alertUser('输入已导入，点击「运行配载」。');
  }catch(error){$('import-error').textContent=error.message;$('import-error').hidden=false;}
  finally{$('upload').disabled=false;}
});
$('reload-demo').addEventListener('click',async event=>{
  event.currentTarget.disabled=true;
  try{
    const demo=await request('/api/demo',{method:'POST'});
    $('import-dialog').close();await loadWorkspace(demo);
  }catch(error){alertUser(error.message);}
  finally{$('reload-demo').disabled=false;}
});
$('solve').addEventListener('click',async()=>{
  $('solve').disabled=true;
  try{await loadWorkspace(await request(runUrl()+'/solve',{method:'POST'}));}
  catch(error){alertUser(error.message);status();}
});
$('warehouse').addEventListener('change',event=>setWarehouse(event.target.value));
$('hour').addEventListener('change',loadRound);
$('search').addEventListener('input',event=>{model.query=event.target.value;drawTickets(currentPlan());});
$('ticket-list').addEventListener('click',event=>{const el=event.target.closest('[data-bill]');if(el)selectBill(el.dataset.bill);});
for(const b of document.querySelectorAll('[data-view]'))b.addEventListener('click',()=>pickView(b.dataset.view));
for(const b of document.querySelectorAll('[data-camera]'))b.addEventListener('click',()=>yard.camera(b.dataset.camera));
for(const b of document.querySelectorAll('[data-node]'))b.addEventListener('click',()=>{model.node=b.dataset.node;drawInsight();});
$('choice').addEventListener('change',event=>{model.choice=event.target.value;});
$('confirm').addEventListener('click',()=>decide(model.choice));
$('defer').addEventListener('click',()=>$('defer-dialog').showModal());
$('cancel-defer').addEventListener('click',()=>$('defer-dialog').close());
$('defer-form').addEventListener('submit',event=>{
  event.preventDefault();
  $('defer-dialog').close();
  decide('defer',$('defer-reason').value);
});
async function start(){
  try{
    const old=localStorage.getItem('cargo-workbench-run');
    const restored=old?await request('/api/runs/'+old).catch(()=>null):null;
    await loadWorkspace(restored||await request('/api/demo',{method:'POST'}));
  }catch(error){model.run=null;render();$('statusbar').dataset.state='failed';$('statusbar').lastElementChild.textContent=error.message;}
}
start();
