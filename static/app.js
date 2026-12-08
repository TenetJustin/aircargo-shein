import {buildYard} from './yard.js';
import {request,exportLinks} from './api.js';
import {grades,byGrade,shortVolume,compareLabels} from './cargo.js';
import {FRAME_MS,frameTime,eventClock,inventoryAt,pickupEvents,stagedAt} from './replay.js';

const $ = (id) => document.getElementById(id);
const norm = value => String(value ?? '');
const esc = value => norm(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const volume = (units, digits=4) => (units/10000).toLocaleString('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits});
const ratio = (a,b) => b ? (100*a/b).toFixed(2)+'%' : '—';
const dollars = n => n.toLocaleString('zh-CN',{style:'currency',currency:'CNY'});
const grade = grades.map(item=>item.name);
const labels = {after:'推荐 · 同轮货批互换',before:'基准 · 保留互换前',compare:'同一轮前后对比'};
const model={run:null,index:null,scene:null,selected:null,view:'after',node:'swap',query:'',choice:'after',
  kind:'campus',method:'portfolio16',comparison:null,compareIndex:null,pending:false,playing:false};
let interval, roundRequest=0, compareRequest=0, toastTimer, replayFrame=0, replayProgress=1;
const yard=buildYard($('scene-model'),selectBill,openWarehouse);
let campusFrames=new Map(), campusFrame={};
const workspace=document.querySelector('.workspace');
const emptyPlan={bills:[],quantity:0,full:0,cap:0,match:0,primary:0};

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
    solved:run?.demo?'合成样例 · 已独立核验':run?.case?'赛方原题 · 已独立核验':'导入数据 · 已独立核验'
  };
  bar.dataset.state=run?.status||'loading';
  const m=run?.metrics;
  bar.lastElementChild.textContent=(model.pending?'正在读取对照方案…':parts[run?.status]||'待导入赛方数据')+
    (m?' · '+m.full.toLocaleString()+'/'+m.tickets.toLocaleString()+' 张满配':'');
  $('open-metrics').disabled=!m;
  $('mode-tag').innerHTML='<i></i>'+(!run?'正在载入':run.demo?'样例回放':run.case?'赛方原题':'导入回放');
  btn.hidden=!run||run.demo||run.status==='solved';
  btn.disabled=!['imported','failed'].includes(run?.status);
  btn.textContent=run?.status==='failed'?'重试配载':btn.disabled?'计算中…':'运行配载';
}

function chooseOptions(root, options, selected, label){
  root.replaceChildren(...options.map(v=>new Option(label(v),v)));
  root.disabled=!options.length;
  if(options.includes(selected))root.value=selected;
}

function scopeOptions(){
  const items=[...(model.index?.options||[]),...(model.compareIndex||[])];
  return [...new Map(items.map(item=>[item.warehouse+' '+item.hour,item])).values()]
    .sort((a,b)=>a.hour.localeCompare(b.hour) || a.warehouse.localeCompare(b.warehouse,'zh-CN',{numeric:true}));
}

function refreshOptions(warehouse,hour){
  const items=scopeOptions();
  const warehouses=[...new Set(items.map(r=>r.warehouse))].sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}));
  chooseOptions($('warehouse'),warehouses,warehouse,w=>w+' 子仓');
  const selectedWarehouse=$('warehouse').value;
  const hours=new Map();
  for(const r of items){
    if(model.kind==='campus'||r.warehouse===selectedWarehouse)hours.set(r.hour,r.count?r.hour:r.hour+' · 货好');
  }
  if(hour&&!hours.has(hour)&&items.some(r=>r.hour===hour))hours.set(hour,hour);
  const keys=[...hours.keys()].sort();
  chooseOptions($('hour'),keys,hour,h=>model.kind==='campus'?h:hours.get(h));
  timeline();
}

function makeCampusFrames(index){
  const frames=new Map();
  for(const slot of index.options){
    if(!frames.has(slot.hour))frames.set(slot.hour,[]);
    frames.get(slot.hour).push(slot);
  }
  const active={};
  for(const [hour,events] of [...frames].sort(([a],[b])=>a.localeCompare(b))){
    for(const slot of events)active[slot.warehouse]=slot;
    frames.set(hour,Object.fromEntries(Object.entries(active).map(([warehouse,slot])=>{
      if(slot.hour===hour)return [warehouse,slot];
      return [warehouse,{storage:slot.storage,staging:0,volume:slot.closing,departures:[]}];
    })));
  }
  return frames;
}

function setWarehouse(value){
  stopPlayback();
  refreshOptions(value,model.scene?.hour);
  loadRound();
}

function openWarehouse(value){
  if(!$('warehouse').querySelector('option[value="'+value+'"]'))return;
  model.kind='yard';
  setWarehouse(value);
}

async function loadComparison(){
  const r=model.scene;
  const requestId=++compareRequest;
  if(!r||model.view!=='compare')return;
  if(model.method==='before'&&!r.before){
    model.method='portfolio16';
    $('compare-method').value=model.method;
  }
  if(model.method==='before'){
    model.compareIndex=null;
    model.comparison=r.before ? {plan:r.before,stock:r.stock} : null;
    model.pending=false;status();render();
    return;
  }
  const params=roundParams();
  params.set('method',model.method);
  model.pending=true;status();render();
  try{
    const result=await request(runUrl()+'/compare?'+params);
    if(requestId!==compareRequest || r!==model.scene)return;
    model.comparison=result;
    model.compareIndex=result.options;
    refreshOptions(r.warehouse,r.hour);
  }catch(error){
    if(requestId===compareRequest){
      stopPlayback();
      alertUser(error.message);
    }
  }finally{
    if(requestId===compareRequest){model.pending=false;status();render();}
  }
}

async function loadRound(){
  const active=model.run?.id;
  if(!active || !$('hour').value || !$('warehouse').value)return;
  const i=++roundRequest;
  ++compareRequest;
  cancelAnimationFrame(replayFrame);
  const params=new URLSearchParams({hour:$('hour').value,warehouse:$('warehouse').value});
  try{
    const result=await request(runUrl()+'/round?'+params);
    if(i!==roundRequest || active!==model.run.id)return;
    model.scene=result;
    campusFrame=campusFrames.get(result.hour)||{};
    $('ticket-list').scrollTop=0;
    model.comparison=null;
    model.pending=false;
    model.selected=result.after.bills.find(b=>b.id===model.selected)?.id||result.after.bills[0]?.id||null;
    model.choice=result.decision?.version==='before'?'before':'after';
    if(!result.before && model.view==='before')model.view='after';
    model.node=result.trades.length?'swap':'round';
    replayProgress=['replay','campus'].includes(model.kind)?0:1;
    if(model.view==='compare')await loadComparison();
    if(i!==roundRequest)return;
    if(!model.selected)model.selected=model.comparison?.plan.bills[0]?.id||null;
    render();
    if(model.playing)startMotion(true);
  }catch(error){
    if(i===roundRequest){stopPlayback();alertUser(error.message);}
  }
}

async function loadWorkspace(run){
  clearTimeout(interval);
  stopPlayback();
  ++roundRequest;
  ++compareRequest;
  campusFrames=new Map();campusFrame={};
  Object.assign(model,{run,index:null,scene:null,selected:null,view:'after',kind:'campus',comparison:null,compareIndex:null,pending:false});
  localStorage.setItem('cargo-workbench-run',run.id);
  status();render();
  if(run.status==='solved'){
    const data=await request(runUrl()+'/rounds');
    if(run.id!==model.run.id)return;
    model.index=data;
    campusFrames=makeCampusFrames(data);
    const initial=data.options.find(slot=>slot.hour===data.default.hour&&slot.warehouse===data.default.warehouse&&slot.count)
      ||data.options.find(slot=>slot.count)||data.default;
    refreshOptions(initial.warehouse,initial.hour);
    await loadRound();
  }else{
    refreshOptions();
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

function scopedBills(){
  const primary=currentPlan()?.bills||[];
  const extra=model.view==='compare'?(model.comparison?.plan.bills||[]):[];
  return [...new Map([...extra,...primary].map(b=>[b.id,b])).values()]
    .sort((a,b)=>Number(!a.shortfall)-Number(!b.shortfall) || a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
}

async function pickView(view){
  if(!model.scene || (view==='before'&&!model.scene.before))return;
  stopPlayback();
  const map=model.kind==='campus';
  if(map){
    model.kind='yard';
    refreshOptions(model.scene.warehouse,model.scene.hour);
  }
  model.view=view;
  if(view==='before'||view==='after'){
    model.choice=view;
    ++compareRequest;
    model.pending=false;
    status();
    model.compareIndex=null;
    const hour=model.scene.hour, warehouse=model.scene.warehouse;
    refreshOptions(warehouse,hour);
    if($('hour').value!==hour||$('warehouse').value!==warehouse){
      await loadRound();return;
    }
    render();
  }else await loadComparison();
}

function selectBill(id){
  if(!scopedBills().some(t=>t.id===id))return;
  model.selected=id;
  if(model.kind==='replay'&&!model.playing){
    model.kind='yard';
    replayProgress=1;
  }
  render();
}

function timeline(){
  const list=$('hour'),n=list.options.length;
  const i=Math.max(0,list.selectedIndex);
  $('timeline').max=Math.max(0,n-1);$('timeline').value=i;
  $('timeline').disabled=n<2;
  $('timeline').setAttribute('aria-valuetext',list.value||'无提货记录');
  drawReplayClock();
  $('play').disabled=!model.scene;
  $('prev').disabled=i===0;
  $('next').disabled=i>=n-1;
  $('play').firstElementChild.textContent=model.playing?'Ⅱ':'▶';
  $('play').lastElementChild.textContent=model.playing?'暂停':'播放';
}

function stopPlayback(){
  model.playing=false;
  cancelAnimationFrame(replayFrame);
  timeline();
}

function startMotion(restart){
  cancelAnimationFrame(replayFrame);
  if(!model.scene)return;
  if(restart||replayProgress>=1)replayProgress=0;
  const distance=replayProgress, started=performance.now();
  const duration=FRAME_MS;
  yard.progress(replayProgress);
  drawReplayClock();
  function frame(now){
    replayProgress=Math.min(1,distance+(now-started)/duration);
    yard.progress(replayProgress);
    drawReplayClock();
    if(replayProgress<1){replayFrame=requestAnimationFrame(frame);return;}
    if(!model.playing)return;
    if($('hour').selectedIndex+1>=$('hour').options.length){
      stopPlayback();
      if(model.kind==='replay'){
        model.kind='yard';
        render();
      }
      return;
    }
    $('hour').selectedIndex++;
    loadRound();
  }
  replayFrame=requestAnimationFrame(frame);
}

let replayLedger=[];
function drawReplayClock(){
  const r=model.scene, output=$('play-time');
  const seconds=frameTime(replayProgress);
  const stamp=r?eventClock(r.hour,model.kind==='yard'?0:seconds):'—';
  if(output.value!==stamp)output.value=stamp;
  if(model.kind==='campus'){
    const profiles=model.index?.campus?.warehouses||[];
    let storage=0,stage=0,storageLimit=0,stageLimit=0;
    for(const profile of profiles){
      const state=campusFrame[profile.warehouse];
      const departed=(state?.departures||[]).filter(([time])=>seconds>=time);
      const atStorage=(state?.storage||[]).reduce((sum,n)=>sum+n,0);
      const atStage=(state?.staging||0)-departed.reduce((sum,[,[slots]])=>sum+slots,0);
      storage+=atStorage;stage+=atStage;
      storageLimit+=profile.stockSlots;stageLimit+=profile.stagingSlots;
      const occupancy=document.querySelector('[data-yard="'+profile.warehouse+'"] span');
      const text='存货 '+atStorage+'/'+profile.stockSlots+' 位 · 集货 '+atStage+'/'+profile.stagingSlots+' 位';
      if(occupancy&&occupancy.textContent!==text)occupancy.textContent=text;
    }
    const load=$('campus-load');
    if(load)load.textContent='存货 '+storage+' / '+storageLimit+' 位 · 集货 '+stage+' / '+stageLimit+' 位';
    return;
  }
  if(!replayLedger.length)return;
  const replay=model.kind==='replay';
  const quantities=replayLedger.map(({stock,events,planned})=>replay?inventoryAt(stock,events,seconds):planned);
  const staged=$('staging-volume');
  if(replay&&staged){
    const waiting=replayLedger.map(({events})=>shortVolume(stagedAt(events,seconds).reduce((sum,amount)=>sum+amount,0)));
    const text='待提货 '+waiting.join(' / ')+' m³';
    if(staged.textContent!==text)staged.textContent=text;
  }
  for(const [grade,element] of [...$('scene-key').querySelectorAll('small')].entries()){
    const text=quantities.map(amounts=>shortVolume(amounts[grade])).join(' / ')+' m³';
    if(element.textContent!==text)element.textContent=text;
  }
}

function drawCampus(){
  const campus=model.index?.campus, profiles=campus?.warehouses||[];
  $('ticket-count').textContent=profiles.length||'—';
  $('list-note').textContent='点击子仓进入本轮明细';
  $('ticket-list').innerHTML=profiles.map(profile=>{
    const id=profile.warehouse,state=campusFrame[id];
    const storage=(state?.storage||[]).reduce((sum,slots)=>sum+slots,0);
    const staging=state?.staging||0;
    return '<button class="ticket-item campus-card" type="button" data-yard="'+esc(id)+'" aria-current="'+
      (id===model.scene?.warehouse)+'"><strong>子仓 '+esc(id)+'</strong><span>存货 '+storage+'/'+profile.stockSlots+
      ' 位 · 集货 '+staging+'/'+profile.stagingSlots+' 位</span></button>';
  }).join('');
}

function drawTickets(plan){
  const all=scopedBills();
  const bills=all.filter(b=>(b.id+' '+b.port).toLowerCase().includes(model.query.toLowerCase()));
  $('ticket-count').textContent=plan?all.length:'—';
  const planned=new Set(plan?.bills.map(b=>b.id));
  const compared=model.comparison?.plan;
  const alternative=new Set(compared?.bills.map(b=>b.id));
  $('ticket-list').innerHTML=bills.map(b=>{
    const only=model.view==='compare'&&compared
      ?(!planned.has(b.id)?'仅对照':!alternative.has(b.id)?'仅推荐':''):'';
    const width=b.cap?Math.max(0,Math.min(100,100*b.allocated/b.cap)):0;
    return '<button type="button" class="ticket-item" data-bill="'+esc(b.id)+'" aria-current="'+(model.selected===b.id)+'"><span class="ticket-id">'+esc(b.id)+
      '</span><span class="ticket-port">'+esc(b.port)+'</span><span class="ticket-volume'+(b.shortfall?' partial':'')+'">'+volume(b.allocated,2)+
      ' 方<span class="volume-bar"><i style="width:'+width+'%"></i></span>'+ (only||(b.shortfall?'部分':'满配'))+'</span></button>';
  }).join('') || '<p class="summary-note">'+(plan?'没有匹配的提单':'求解完成后显示本轮提单')+'</p>';
  $('list-note').textContent='点击提单定位对应集货位';
}

function drawFacts(plan){
  const rec=model.scene?.after,before=model.scene?.before;
  const bill=plan?.bills.find(t=>t.id===model.selected);
  const other=model.view==='compare'?model.comparison?.plan.bills.find(t=>t.id===model.selected):null;
  $('audit-badge').textContent=plan?'✓ 独立核验通过':'待核验';
  $('audit-badge').className='audit-pill'+(plan?' passed':'');
  if(!plan){
    $('review-summary').innerHTML='<p class="summary-note">求解完成后显示方案和核验结果。</p>';
    $('review-trades').replaceChildren();$('line-list').replaceChildren();$('line-count').textContent='';
    return;
  }
  let delta='';
  if(model.view==='compare' && model.method==='before' && before){
    delta='<p class="summary-note">同一批次与提单承诺保持不变。主注入点 '+ratio(before.primary,before.quantity)+' → '+ratio(rec.primary,rec.quantity)+'。</p>';
  }
  $('review-summary').innerHTML='<p class="review-label">'+esc(model.view==='compare'?'推荐 × '+compareLabels[model.method]:labels[model.view])+'</p><div class="summary-card"><div class="summary-top"><strong>'+esc(bill?.id||other?.id||'本轮')+
    '</strong><span>'+esc(bill?bill.port+' · '+grade[bill.grade]:'')+'</span></div><div class="summary-metrics"><div><strong>'+volume(bill?.allocated??plan.quantity,2)+'</strong><small>已配方数（m³）</small></div><div><strong>'+
    (bill?volume(bill.cap,2):plan.full+'/'+plan.bills.length)+'</strong><small>'+(bill?'提单计划（m³）':'满配张数')+'</small></div></div>'+
    (bill?'<p class="summary-note">提货 '+esc(bill.pickup.slice(11,16))+' · '+(bill.corrected?'原表时间倒置，按 F3 规则修正。':'截止 '+esc(bill.due.slice(5,16)))+
      (bill.shortfall?' · 缺口 '+volume(bill.shortfall,2)+' 方 · '+esc(bill.reason||'部分配货'):' · 已满配')+'</p>':other?'<p class="summary-note">推荐方案在本仓本轮未配此票。</p>':'')+delta+'</div>';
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
  const grouped=(lines,isMain)=>lines.map(l=>{
    const related=isMain&&focused.some(t=>(String(t.left)===l.channel && t.left_hour===l.produced)||(String(t.right)===l.channel && t.right_hour===l.produced));
    return '<div class="line-row'+(related?' related':'')+'"><span class="grade-chip" style="--cargo:'+grades[l.grade].color+'"><i></i>'+esc(grade[l.grade])+
      '</span><span>'+esc(l.channel)+' · '+esc(l.port)+'<br>货好 '+esc(l.ready?.slice(5,16)||'—')+'</span><span>'+volume(l.quantity)+' 方</span></div>';
  }).join('');
  $('line-list').innerHTML=grouped(bill?.lines||[],true)
    +(model.view==='compare'&&other?'<p class="summary-note">'+esc(compareLabels[model.method])+'</p>'+grouped(other.lines,false):'');
}

function drawMetrics(){
  const m=model.run?.metrics;
  if(!m)return;
  const c=model.view==='compare'?model.comparison?.metrics:null;
  const sources=model.run.demo?'合成样例':'当前导入工作簿';
  const formatNum=(number,digits=4)=>number.toLocaleString('zh-CN',{maximumFractionDigits:digits});
  const rows=[
    ['提单配满率',x=>ratio(x.full,x.tickets)+'（'+formatNum(x.full)+' / '+formatNum(x.tickets)+' 张）',
      '满配票数 ÷ 评估票数，按提单最早提货日期入组。'],
    ['敏感品完全匹配率',x=>ratio(x.exact,1),
      '货源和提单敏感等级完全一致的方量 ÷ 评估货源实提方量。'],
    ['时效积压（小时/方）',x=>x.backlog_hours.toFixed(6),
      '货好满 24 小时后累计的方小时 ÷ 评估货源产出方量。已配部分算到计划提货，未配部分算到统一结算。'],
    ['主注入点选择率',x=>ratio(x.main,1),
      '渠道注入点与提单目的港一致的方量 ÷ 评估货源实提方量。'],
    ['运输成本（元）',x=>formatNum(x.cost,2),
      '评估货源实提方量 × 产出日实际密度 × 目的港公斤单价，包机货在本模型中计 0 元。'],
    ['未配货量（m³）',x=>formatNum(x.unshipped),
      '评估期货源产出方量减实提方量。'],
    ['虚仓提单数（张）',x=>formatNum(x.empty),
      '评估提单中实际分配方量为零的票数。']
  ];
  $('metrics-title').textContent=model.run.demo?'合成样例指标':'F3 评估期指标';
  const before=model.view==='before'||model.view==='compare'&&model.method==='before';
  const header='<p class="metric-context"><strong>'+sources+'</strong> · 10 月 3 日至 17 日（含首尾）<br>'+
    '提单按最早提货日期、货源按产出日期筛选。期外货源可参与配载，货源类指标只统计期内产出。</p>';
  const denominators='<p class="metric-context">评估货源产出 '+formatNum(m.supply)+' m³ · 实提 '+formatNum(m.shipped)+' m³'+
    (c?'<br>对照方案实提 '+formatNum(c.shipped)+' m³':'')+'</p>';
  const table='<div class="metric-box"><table><thead><tr><th>指标</th><td>推荐方案</td>'+
    (c?'<td>'+esc(compareLabels[model.method])+'</td>':'')+'</tr></thead><tbody>'+
    rows.map(([name,format])=>'<tr><th scope="row">'+name+'</th><td>'+format(m)+'</td>'+
    (c?'<td>'+format(c)+'</td>':'')+'</tr>').join('')+'</tbody></table></div>';
  const rules='<details class="metric-rules"><summary>计算公式</summary><dl>'+
    rows.map(([name,,formula])=>'<dt>'+name+'</dt><dd>'+formula+'</dd>').join('')+'</dl></details>';
  $('metric-comparison').innerHTML=header+
    (before?'<p class="metric-context">同轮互换前供本轮审阅。全期指标对应完整推荐方案。</p>':'')+
    (model.pending?'<p class="metric-context">正在读取同范围的对照指标。</p>':'')+table+denominators+rules;
}

function drawInsight(){
  const r=model.scene, run=model.run;
  const snapshot=r?.snapshot;
  const changed=r?.trades?.length;
  const content={
    input:['输入快照',run?.files?.map(f=>esc(f.name)+' · '+esc(f.rows)+' 行 · '+esc(f.fingerprint.slice(0,8))).join('<br>') || '导入提单和每小时货源表。'],
    round:['本轮范围',r?esc(r.warehouse)+' 子仓 · '+esc(r.hour)+
      ' · 期初 '+shortVolume(r.stock?.opening.reduce((a,b)=>a+b,0)||0)+' 方 · 新货好 '+
      shortVolume(r.stock?.arrivals.reduce((a,b)=>a+b,0)||0)+' 方'+(snapshot?'。该整点全仓现货 '+snapshot.supply.toFixed(2)+' 方，到期 '+snapshot.due+' 张。':'。'):'等待计算。'],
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
  $('defer').disabled = $('confirm').disabled = !r?.enabled.length;
  const output=$('decision-state');
  output.className='decision-state'+(!decision?'':decision.version==='defer'?' deferred':' confirmed');
  output.textContent=!decision?(model.view==='compare'&&model.method!=='before'?'对照结果用于试算。请选择可下发版本。':'待人工审阅'):decision.version==='defer'?'已暂缓 · '+decision.reason:
    '✓ 已确认 '+(decision.version==='before'?'互换前方案':'推荐方案')+' · '+decision.id;
  $('exports').hidden=!decision||decision.version==='defer';
  if(r&&decision&&decision.version!=='defer'){
    const links=exportLinks(runUrl(),roundParams());
    $('export-csv').href=links.csv;$('export-record').href=links.record;
    if(links.filename){
      $('export-csv').download=links.filename+'.csv';$('export-record').download=links.filename+'.json';
    }
  }
}

function viewLabels(r,plan,other){
  $('view-labels').hidden=!r;
  if(!r)return;
  const summarize=(p,name)=>{
    const selected=scopedBills().find(t=>t.id===model.selected);
    const assigned=p?.bills.find(b=>b.id===model.selected);
    const a=selected?(assigned?.allocated||0):p?.quantity;
    const b=selected?selected.cap:p?.cap;
    return '<div><strong>'+esc(name)+'</strong><small class="'+(a<b?'shortfall':'')+'">'+
      (!p?(model.pending?'计算中…':'本仓本轮无可用对照'):a===0&&selected?'本仓本轮 0 / '+shortVolume(b)+' m³':
        b?shortVolume(a)+' / '+shortVolume(b)+' m³ · '+(a===b?'满配':ratio(a,b)):'本仓本轮无配货')+'</small></div>';
  };
  $('view-labels').classList.toggle('single',model.view!=='compare');
  $('view-labels').innerHTML=summarize(plan,model.view==='before'?'同轮互换前':'Portfolio16 + Swap')+
    (model.view==='compare'?summarize(other,compareLabels[model.method]):'');
}

function render(){
  const r=model.scene,plan=currentPlan(),other=model.view==='compare'?model.comparison?.plan:null;
  const map=model.kind==='campus';
  $('left-title').textContent=map?'厂区子仓':'本轮提单';
  $('ticket-filter').hidden=map;
  if(map)drawCampus();else drawTickets(plan);
  drawFacts(plan);drawInsight();drawDecision();timeline();viewLabels(map?null:r,plan,other);
  $('scene-empty').hidden=!!r;
  $('method-label').hidden=model.view!=='compare';
  $('method-label').querySelector('[value=before]').disabled=!r?.before;
  for(const b of document.querySelectorAll('[data-view]')){
    b.setAttribute('aria-pressed',String(b.dataset.view===model.view));
    b.disabled=!r||b.dataset.view==='before'&&!r.before;
    if(b.dataset.view==='before')b.hidden=!r?.before;
  }
  for(const b of document.querySelectorAll('[data-scene]')) b.setAttribute('aria-pressed',String(b.dataset.scene===model.kind));
  const ledger=(p,stock)=>{
    const lines=p.bills.flatMap(bill=>bill.lines);
    return {stock,events:pickupEvents(p.bills),planned:byGrade(lines),
      stagedArrivals:byGrade(lines.filter(line=>line.ready?.slice(0,16)===r.hour))};
  };
  replayLedger=r?[ledger(plan,r.stock)]:[];
  if(other)replayLedger.push(ledger(other,model.comparison.stock));
  const legend=model.kind==='replay'?'当前现货':'计划配货';
  $('scene-key').setAttribute('aria-label',legend+'方量');
  $('scene-key').innerHTML=r?'<span class="stock-legend-title">'+legend+(other?'（推荐 / 对照）':'')+'</span>'+
    (model.kind==='replay'?'<span id="staging-volume"></span>':'')+grades.map(g=>'<span style="--cargo:'+g.color+'"><i></i>'+g.name+' <small></small></span>').join(''):'';
  if(map&&r)$('scene-key').innerHTML='<span class="stock-legend-title" id="campus-load"></span><span>每个示意位 '+model.index.campus.slotM3+' m³</span>';
  drawReplayClock();
  if($('metrics-dialog').open)drawMetrics();
  workspace.dataset.compare=String(!map&&model.view==='compare');
  const bills=scopedBills();
  const visible=map?[]:bills;
  const align=p=>visible.map(ref=>p?.bills.find(b=>b.id===ref.id)||{...ref,allocated:0,shortfall:ref.cap,lines:[],absent:true});
  const swaps=r?.trades||[];
  const changesAfter=new Map(),changesBefore=new Map();
  for(const t of swaps){
    if(changesBefore.has(t.first)||changesBefore.has(t.second))continue;
    changesBefore.set(t.first,{tone:'swap',channel:t.left,amount:t.amount});
    changesBefore.set(t.second,{tone:'peer',channel:t.right,amount:t.amount});
    changesAfter.set(t.first,changesBefore.get(t.second));
    changesAfter.set(t.second,changesBefore.get(t.first));
  }
  yard.update({left:align(plan),right:other?align(other):[],compare:!map&&model.view==='compare',selected:model.selected,
    campus:model.index?.campus,campusState:campusFrame,warehouse:r?.warehouse,
    kind:model.kind,ledgers:replayLedger,progress:replayProgress,
    changesLeft:model.view==='before'?changesBefore:changesAfter,
    changesRight:model.method==='before'?changesBefore:null});
  const mode=$('scene-model').querySelector('canvas')?.dataset.mode;
  document.querySelector('.camera-group').hidden=mode==='2d';
  const descriptions={
    campus:'厂区平面与货位容量为示意 · 点击子仓查看逐批货物',
    yard:'按提单显示计划配货 · 集货布位示意',
    replay:'集货位存放 → 叉车提货 · 布位与搬运示意',
    capacity:'按提单计划方数显示 · 舱容示意'
  };
  $('scene-mode').textContent=(mode==='2d'?'平面示意 · ':'')+descriptions[model.kind];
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
      if(version!=='defer'){
        ++compareRequest;
        model.pending=false;
        model.view=model.choice=version;
        status();
      }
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

$('open-metrics').addEventListener('click',()=>{drawMetrics();$('metrics-dialog').showModal();});
$('start-import').addEventListener('click',()=>$('import-dialog').showModal());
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
$('hour').addEventListener('change',()=>{stopPlayback();loadRound();});
$('timeline').addEventListener('input',event=>{
  stopPlayback();$('hour').selectedIndex=Number(event.target.value);loadRound();
});
for(const [id,offset] of [['prev',-1],['next',1]]) $(id).addEventListener('click',()=>{
  stopPlayback();$('hour').selectedIndex+=offset;loadRound();
});
$('play').addEventListener('click',()=>{
  if(model.playing){stopPlayback();return;}
  if(model.kind==='yard'){
    model.kind='replay';
    replayProgress=0;
  }
  model.playing=true;
  render();
  startMotion(false);
});
$('compare-method').addEventListener('change',async event=>{
  stopPlayback();
  model.method=event.target.value;
  model.comparison=null;
  model.compareIndex=null;
  await loadComparison();
});
for(const b of document.querySelectorAll('[data-scene]')) b.addEventListener('click',()=>{
  if(model.kind===b.dataset.scene||!model.scene)return;
  stopPlayback();
  model.kind=b.dataset.scene;
  if(model.kind==='campus'){
    ++compareRequest;
    Object.assign(model,{view:'after',compareIndex:null,comparison:null,pending:false});
    status();
  }
  replayProgress=['replay','campus'].includes(model.kind)?0:1;
  refreshOptions(model.scene.warehouse,model.scene.hour);
  render();
  yard.camera('iso');
});
const docks=['top','left','right','bottom'];
function setDock(key,shown){
  $(key+'-dock').hidden=!shown;
  document.querySelector('[data-open='+key+']').hidden=shown;
  workspace.classList.toggle(key+'-closed',!shown);
  yard.reframe();
}
for(const b of document.querySelectorAll('[data-open]')) b.addEventListener('click',()=>setDock(b.dataset.open,true));
for(const b of document.querySelectorAll('[data-close]')) b.addEventListener('click',()=>setDock(b.dataset.close,false));
let savedDocks;
$('focus-toggle').addEventListener('click',event=>{
  const button=event.currentTarget;
  if(savedDocks){savedDocks.forEach(([key,shown])=>setDock(key,shown));savedDocks=null;}
  else{savedDocks=docks.map(key=>[key,!$(key+'-dock').hidden]);docks.forEach(key=>setDock(key,false));}
  button.setAttribute('aria-pressed',String(!!savedDocks));
  button.lastElementChild.textContent=savedDocks?'恢复面板':'专注场景';
});
setDock('right',false);
if(matchMedia('(max-width: 910px)').matches)setDock('left',false);
$('scene-model').addEventListener('yard-mode',render);
$('search').addEventListener('input',event=>{model.query=event.target.value;drawTickets(currentPlan());});
$('ticket-list').addEventListener('click',event=>{const el=event.target.closest('[data-bill]');
  const shed=event.target.closest('[data-yard]');
  if(el)selectBill(el.dataset.bill);
  if(shed)openWarehouse(shed.dataset.yard);});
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
    const official=await request('/api/case');
    if(official)await loadWorkspace(official);
    else if(restored&&!restored.demo)await loadWorkspace(restored);
    else{status();render();}
  }catch(error){model.run=null;render();$('statusbar').dataset.state='failed';$('statusbar').lastElementChild.textContent=error.message;}
}
start();
