import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import {grades,byGrade,shortVolume} from './cargo.js';
import {buildCampus,campusSites,paintCampus} from './campus.js';
import {TRANSIT_SECONDS,eventSeconds,frameTime,inventoryAt,stagedAt} from './replay.js';

const P = {slab:0xcdd2ce, curb:0x8e9b9e, concrete:0xe0e4e1, steel:0x657b81,
  beam:0x465762, strip:0xe4af52, wood:0x987552, crate:0xba936d, active:0x507fa9, swap:0xe7a342, peer:0x54b1a7};
const bays = [[-7.25,-2.35],[-2.65,-2.35],[1.95,-2.35],[6.55,-2.35],[-7.25,3.15],[-2.65,3.15],[1.95,3.15],[6.55,3.15]];

function yardBays(count){
  if(count<=bays.length)return bays.slice(0,count).map(([x,z])=>({x,z,scale:1}));
  const cols=Math.max(5,Math.min(8,Math.ceil(Math.sqrt(count*1.45))));
  const rows=Math.ceil(count/cols), rear=Math.ceil(rows/2), front=rows-rear;
  const scale=Math.min(.88,19.8/cols/4.6,4.6/Math.max(rear,front)/3.4);
  return Array.from({length:count},(_,i)=>{
    const row=Math.floor(i/cols);
    const x=(i%cols-(cols-1)/2)*19.8/cols;
    const z=row<rear?-5.1+(row+.5)*4.6/rear:1.45+(row-rear+.5)*4.9/front;
    return {x,z,scale};
  });
}
const place = (number) => String(number+1).padStart(2,'0');
const parcelColor = (trade) => trade?.tone==='peer' ? P.peer : P.swap;

const clamp = number => Math.max(0,Math.min(1,number));
const ease = number => {const t=clamp(number);return t*t*(3-2*t);};
const STACK_CAPACITY=8;
const PALLET_DISPLAY_UNITS=30000;
const hex = color => '#'+color.toString(16).padStart(6,'0');

function scopeRect(root,width,height,index,split){
  const el=root.closest('.workspace');
  const style=getComputedStyle(el);
  const margin=parseFloat(style.getPropertyValue('--gutter'))||10;
  const side=key=>el.classList.contains(key+'-closed')||width<911
    ?margin+5:parseFloat(style.getPropertyValue('--'+key+'-width'))+2*margin;
  const docks=['top','bottom'].map(key=>document.getElementById(key+'-dock'));
  const top=docks[0].hidden?96:docks[0].offsetHeight+margin+76;
  const bottom=docks[1].hidden?54:docks[1].offsetHeight+margin;
  const left=index===1?8:side('left');
  const right=split&&index===0?8:side('right');
  const pane=split?Math.floor(width/2):width;
  return {left,right,top:Math.min(top,height*.36),bottom:Math.min(bottom,height*.26),
    width:Math.max(80,pane-left-right)};
}

function cargoGroups(bill){
  const byType=grades.map(()=>new Map());
  for(const row of bill.lines){
    const grouped=byType[row.grade];
    grouped.set(row.channel,(grouped.get(row.channel)||0)+row.quantity);
  }
  const groups=[];
  byType.forEach((channels,grade)=>{
    const sorted=[...channels].sort((a,b)=>b[1]-a[1]||String(a[0]).localeCompare(String(b[0])));
    if(!sorted.length)return;
    const [channel,quantity]=sorted[0];
    groups.push({grade,channel,quantity});
    if(sorted.length>1){
      const [second]=sorted[1];
      groups.push({grade,channel:second,quantity:sorted.slice(1).reduce((v,[,q])=>v+q,0),extra:sorted.length-2});
    }
  });
  return groups;
}

const binX=[-8.7,-3.0,3.0,8.7];

function onRoute(path,progress){
  const segments=path.slice(1).map(([x,z],i)=>Math.hypot(x-path[i][0],z-path[i][1]));
  let distance=ease(progress)*segments.reduce((sum,length)=>sum+length,0);
  for(let i=0;i<segments.length;i++){
    const length=segments[i];
    if(distance>length&&i<segments.length-1){distance-=length;continue;}
    const [x,z]=path[i], [nextX,nextZ]=path[i+1];
    const mix=length?clamp(distance/length):0;
    return [x+(nextX-x)*mix,z+(nextZ-z)*mix,Math.atan2(x-nextX,z-nextZ)];
  }
}

function stockLevel(ledger,seconds){
  if(!ledger)return [0,0,0,0];
  const held=stagedAt(ledger.events,seconds);
  return inventoryAt(ledger.stock,ledger.events,seconds).map((amount,i)=>Math.max(0,amount-held[i]));
}

function stagingPallets(groups){
  const stacks=groups.map(entry=>({entry,count:1}));
  const total=groups.reduce((amount,entry)=>amount+entry.quantity,0);
  const count=Math.min(STACK_CAPACITY,Math.ceil(total/PALLET_DISPLAY_UNITS));
  for(let i=stacks.length;i<count;i++){
    const largest=stacks.reduce((best,stack)=>
      stack.entry.quantity/stack.count>best.entry.quantity/best.count?stack:best);
    largest.count++;
  }
  return stacks.flatMap(({entry,count})=>Array.from({length:count},(_,i)=>({entry,label:i===0})));
}

export function buildYard(element, onSelect, onWarehouse) {
  try { return new Yard(element,onSelect,onWarehouse); }
  catch (error) {
    console.info('正在使用集货区平面视图', error.message);
    return new PlanView(element,onSelect,onWarehouse);
  }
}

class Yard {
  constructor(element, onSelect, onWarehouse) {
    this.root = element;
    this.onSelect = onSelect;
    this.onWarehouse=onWarehouse;
    this.renderer = new THREE.WebGLRenderer({antialias:true, alpha:false});
    this.renderer.setPixelRatio(Math.min(1.6,window.devicePixelRatio));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0xf0f3f5);
    this.renderer.outputColorSpace=THREE.SRGBColorSpace;
    this.renderer.domElement.setAttribute('aria-label','可旋转的三维集货区');
    this.renderer.domElement.dataset.mode='3d';
    this.root.replaceChildren(this.renderer.domElement);
    this.main = new THREE.OrthographicCamera(-16,16,12,-12,.1,550);
    this.alt = this.main.clone();
    this.controls = new OrbitControls(this.main,this.renderer.domElement);
    this.controls.enablePan=true;
    this.controls.maxPolarAngle=Math.PI*.48;
    this.controls.minZoom=.65;
    this.controls.maxZoom=3.5;
    this.controls.addEventListener('change',()=>this.schedule());
    this.scenes=[this.makeScene(),this.makeScene()];
    this.camera('iso');
    this.observer = new ResizeObserver(()=>this.resize());
    this.observer.observe(element);
    this.renderer.domElement.addEventListener('webglcontextlost',event=>{
      event.preventDefault();
      this.controls.dispose();
      this.observer.disconnect();
      this.recovered = new PlanView(this.root,this.onSelect,this.onWarehouse);
      if (this.state) this.recovered.update(this.state);
      this.root.dispatchEvent(new Event('yard-mode'));
    });
    this.renderer.domElement.addEventListener('pointerdown',e=>{this.press=[e.clientX,e.clientY];});
    this.renderer.domElement.addEventListener('pointerup',e=>this.pick(e));
  }

  makeScene(){
    const scene=new THREE.Scene();
    scene.background=new THREE.Color(0xf0f3f5);
    scene.add(new THREE.HemisphereLight(0xfff9ea,0x788e9c,2.08));
    const key=new THREE.DirectionalLight(0xfff5dd,2.25);
    key.position.set(-12,22,14);key.castShadow=true;
    Object.assign(key.shadow.camera,{left:-22,right:22,top:19,bottom:-19,near:1,far:62});
    key.shadow.mapSize.set(1024,1024);key.shadow.bias=-0.00025;key.shadow.normalBias=.027;
    scene.add(key);
    const fill=new THREE.DirectionalLight(0xdff4ff,.38);fill.position.set(12,8,-18);scene.add(fill);
    const set=new THREE.Group();
    scene.add(set);
    structures(set);
    const stock=new THREE.Group();
    scene.add(stock);
    const capacity=new THREE.Group();
    scene.add(capacity);
    box(capacity,0,-.68,0,150,.35,150,0xe9eef0);
    box(capacity,0,-.25,0,24.3,.45,14,0xd8e2e6);
    return {scene,stock,targets:[],motions:[],racks:[],staging:[],yard:set,capacity};
  }

  resize(){
    if(this.recovered) return;
    const w=this.root.clientWidth,h=this.root.clientHeight;
    if(!w || !h) return;
    this.width=w;this.height=h;
    this.renderer.setSize(w,h,false);
    this.schedule();
  }

  camera(type){
    if(this.recovered){this.recovered.camera(type);return;}
    const campus=this.state?.kind==='campus';
    if(type==='top')this.main.position.set(.01,campus?230:34,.01);
    else if(campus)this.main.position.set(95,170,162);
    else this.main.position.set(19,20,22);
    this.controls.target.set(0,.1,0);
    this.main.zoom=1;
    this.controls.update();
    this.schedule();
  }

  schedule(){
    if(this.pending || this.recovered) return;
    this.pending=requestAnimationFrame(()=>{this.pending=0;this.draw();});
  }

  reframe(){if(this.recovered)this.recovered.reframe();else this.schedule();}

  setFrustum(camera,width,height,{left,right,top,bottom},scale){
    camera.left=-(width+left-right)/(2*scale);camera.right=(width-left+right)/(2*scale);
    camera.top=(height+top-bottom)/(2*scale);camera.bottom=-(height-top+bottom)/(2*scale);
    camera.updateProjectionMatrix();
  }

  draw(){
    if(!this.width || this.recovered) return;
    const {width:w,height:h}=this;
    const split=this.state?.compare;
    this.renderer.setScissorTest(!!split);
    const left=split ? Math.floor(w/2) : w;
    const first=scopeRect(this.root,w,h,0,split);
    const second=split?scopeRect(this.root,w,h,1,true):first;
    const campus=!!this.campus?.group.visible;
    const sceneWidth=campus?this.campus.width*.90+this.campus.depth*.50:this.state?.kind==='capacity'?22:28.2;
    const sceneHeight=campus?this.campus.width*.39+this.campus.depth*.65:this.state?.kind==='capacity'?12.5:16.8;
    const scale=Math.min(Math.min(first.width,second.width)/sceneWidth,
      Math.max(45,h-first.top-first.bottom)/sceneHeight);
    this.setFrustum(this.main,left,h,first,scale);
    this.renderer.setViewport(0,0,left,h);
    this.renderer.setScissor(0,0,left,h);
    this.renderer.render(this.scenes[0].scene,this.main);
    if(split){
      this.alt.position.copy(this.main.position);this.alt.quaternion.copy(this.main.quaternion);this.alt.zoom=this.main.zoom;
      this.setFrustum(this.alt,w-left,h,second,scale);
      this.renderer.setViewport(left,0,w-left,h);this.renderer.setScissor(left,0,w-left,h);
      this.renderer.render(this.scenes[1].scene,this.alt);
    }
    this.renderer.setScissorTest(false);
  }

  update(state){
    const previous=this.state?.kind;
    this.state=state;
    if(this.recovered){this.recovered.update(state);return;}
    if(state.campus?.warehouses!==this.campusProfiles){
      if(this.campus){
        this.campus.group.removeFromParent();
        this.campus.group.traverse(object=>{
          if(object.isSprite){object.material.map.dispose();object.material.dispose();}
          if(object.isInstancedMesh){object.dispose();object.material.dispose();}
        });
      }
      this.campusProfiles=state.campus?.warehouses;
      this.campus=this.campusProfiles?.length?buildCampus(this.scenes[0].scene,this.campusProfiles):null;
    }
    const map=state.kind==='campus';
    if(this.campus)this.campus.group.visible=map;
    if(previous!==state.kind&&(map||previous==='campus'))this.camera('iso');
    const slots=yardBays(Math.max(state.left.length,state.right.length));
    for(const [index,side] of this.scenes.entries()){
      const inYard=state.kind!=='capacity'&&!map;
      side.yard.visible=inYard;side.capacity.visible=!inYard&&!map;
      side.scene.background.setHex(inYard?0xf0f3f5:0xf2f5f6);
      clearStock(side);
      const bills=index===0?state.left:state.right;
      const changes=index===0?state.changesLeft:state.changesRight;
      const replay=state.kind==='replay';
      if(inYard){
        if(replay)addStock(side,state.ledgers[index]);
        loadYard(side,bills,state.selected,changes,replay,slots);
      }else if(!map)loadCapacity(side,bills,state.selected,slots);
    }
    this.progress(state.progress);
  }

  progress(value){
    this.state.progress=value;
    if(this.recovered){this.recovered.progress(value);return;}
    const seconds=frameTime(value);
    if(this.campus?.group.visible){
      paintCampus(this.campus,this.state.campusState,this.state.warehouse,seconds);
      this.schedule();
      return;
    }
    for(const [index,side] of this.scenes.entries()){
      const ledger=this.state.ledgers[index];
      const balances=stockLevel(ledger,seconds);
      side.racks.forEach(({blocks,capacity},grade)=>{
        const active=balances[grade]>0?Math.ceil(blocks.length*balances[grade]/capacity):0;
        blocks.forEach((item,i)=>{item.visible=i<active;});
      });
      for(const {group,time} of side.staging)group.visible=seconds<time;
      for(const item of side.motions){
        const progress=(seconds-item.time)/item.duration;
        if(item.capacity){
          const t=ease(progress);
          item.group.scale.y=Math.max(.001,t);
          item.group.visible=t>.003;
        }else{
          const [x,z,heading]=onRoute(item.path,progress);
          item.group.position.set(x,0,z);
          item.group.rotation.y=heading;
          item.group.visible=progress>=0&&progress<1;
        }
      }
    }
    this.schedule();
  }

  pick(event){
    if(!this.press || Math.hypot(event.clientX-this.press[0],event.clientY-this.press[1])>5 || !this.width) return;
    const box=this.renderer.domElement.getBoundingClientRect();
    const {width,height}=box;
    const split=this.state?.compare;
    const half=split ? Math.floor(width/2) : width;
    const second=split && event.clientX-box.left>=half;
    const x=event.clientX-box.left-(second?half:0);
    const hit=new THREE.Raycaster();
    hit.setFromCamera(new THREE.Vector2(x/(second?width-half:half)*2-1,-(event.clientY-box.top)/height*2+1),
      second?this.alt:this.main);
    if(this.campus?.group.visible){
      const warehouse=hit.intersectObjects(this.campus.targets,false)[0]?.object.userData.warehouse;
      if(warehouse)this.onWarehouse(warehouse);
      return;
    }
    const active=this.scenes[second?1:0].targets.filter(o=>o.visible&&o.parent.visible);
    const item=hit.intersectObjects(active,false)[0]?.object;
    if(item?.userData.bill) this.onSelect(item.userData.bill);
  }
}

const geometries = new Map();
const materials = new Map();

function geom(w,h,d){
  const key=[w,h,d].join(',');
  if(!geometries.has(key)) geometries.set(key,new THREE.BoxGeometry(w,h,d));
  return geometries.get(key);
}

function mat(color){
  if(!materials.has(color)) materials.set(color,new THREE.MeshStandardMaterial({color,roughness:.89}));
  return materials.get(color);
}

function box(g, x,y,z,w,h,d,c){
  const item=new THREE.Mesh(geom(w,h,d),mat(c));
  item.position.set(x,y,z);item.castShadow=h>.09;item.receiveShadow=true;
  g.add(item);
  return item;
}

function slabLabel(parent,text,x,z,size,{ink='#385055',wide=3.6,align='center'}={}){
  const canvas=document.createElement('canvas');canvas.width=512;canvas.height=128;
  const ctx=canvas.getContext('2d');ctx.font='700 70px Arial';ctx.textBaseline='middle';ctx.textAlign=align;
  ctx.fillStyle=ink;ctx.fillText(text,align==='left'?10:256,65,485);
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;
  const tile=new THREE.Mesh(new THREE.PlaneGeometry(wide,size),
    new THREE.MeshBasicMaterial({map:texture,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2}));
  tile.rotation.x=-Math.PI/2;tile.position.set(x,.019,z);parent.add(tile);
}

function tag(parent,text,x,y,z,accent){
  const c=document.createElement('canvas');c.width=512;c.height=110;
  const ctx=c.getContext('2d');
  ctx.fillStyle=accent==='swap'?'#ffe6b8':accent==='peer'?'#c6eee5':accent?'#e2eff8':'#f4f8f8'; ctx.roundRect(0,0,512,110,16);ctx.fill();
  ctx.strokeStyle=accent==='swap'?'#b87d2b':accent==='peer'?'#327b73':accent?'#76b5ec':'#a4b3ad'; ctx.lineWidth=6;ctx.stroke();
  ctx.fillStyle=accent===true?'#1d4e6f':'#2a3b44';ctx.font='700 48px Arial';ctx.textAlign='center';ctx.textBaseline='middle';
  ctx.fillText(text,256,57,475);
  const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:t,depthTest:false}));
  sprite.scale.set(3.25,.65,1);sprite.position.set(x,y,z);sprite.renderOrder=8;parent.add(sprite);
}

function structures(g){
  box(g,0,-1.05,0,150,.35,150,0xe8eef0);
  const grid=new THREE.GridHelper(56,28,0xd0dce1,0xdbe5e9);
  grid.position.y=-.867;g.add(grid);
  box(g,0,-.45,0,25.2,.85,16.4,P.curb);
  box(g,0,-.07,0,24.9,.13,16.1,P.slab);
  box(g,0,.004,-4.8,24.1,.012,4.6,P.concrete);
  box(g,0,.005,.78,24.1,.013,1.65,0xb7c2c0);
  for(let x=-10;x<=10;x+=2.4) box(g,x,.014,.8,1.08,.012,.043,0xdee6dc);
  for(let x=-10; x<11; x+=1.7) box(g,x,.014,-7.66,.85,.012,.085,P.strip);
  for(let side of [-1,1]){
    box(g,side*11.7,.009,1, .075,.011,12.5,P.strip);
    box(g,side*11.25,.011,2.15,.035,.01,10,0xf1eee3);
  }
  for(let j=0;j<5;j++){
    let x=-9.9+j*4.9;
    box(g,x,1.1,-7.87,4.65,2.17,.14,0xb1bfc0);
    box(g,x,1.04,-7.74,3.1,2.03,.15,P.beam);
    box(g,x,1.03,-7.63,2.77,1.84,.13,0xa2b4b8);
    for(let k=0;k<6;k++) box(g,x,.24+k*.268,-7.54,2.7,.028,.029,0x788e91);
    box(g,x,2.43,-7.81,4.78,.53,.23,0x73868c);
    box(g,x,1.6,-7.52,.54,.29,.08,0x40545b);
    slabLabel(g,'D'+place(j),x,-6.8,.52,{wide:1.75});
    for(let side of [-1,1]) {
      box(g,x+side*1.65,.3,-7.25,.13,.61,.13,0xd89d3b);
      box(g,x+side*1.65,.45,-7.25,.135,.12,.135,0x303d42);
    }
  }
  for(let x=-12;x<=12;x+=4.8){
    box(g,x,1.42,-7.66,.22,2.9,.22,P.steel);
    box(g,x,.2,-7.66,.43,.41,.4,0xd3a54f);
  }
  box(g,-11.95,1.12,-5.6,.19,2.28,4.31,0xafbcbf);
  box(g,-11.81,2.08,-5.6,.15,.2,4.25,P.beam);
  box(g,-11.9,1.3,-3.35,.24,2.66,.25,P.steel);
  rack(g,10.25,-3.05);
  rack(g,10.25,3.17);
  forklift(g,8.88,6.08);
  pallet(g,-10.18,6.04,.76);
  pallet(g,-8.5,6.14,.70);
  slabLabel(g,'待交运集货区 / OUTBOUND',-.80,7.06,.62,{wide:8.5,ink:'#48616c'});
  slabLabel(g,'搬运通道',.0,.68,.56,{wide:3.8,ink:'#607c80'});
  for(const [x,z] of [[-9.85,.87],[8.1,.87],[-4.95,5.89]]){
    box(g,x,.016,z,.62,.014,.04,0x607e7f);
    for(const side of [-1,1]){
      const item=box(g,x+.28,.016,z+side*.108,.28,.013,.039,0x607e7f);
      item.rotation.y=side*.72;
    }
  }
}

function pallet(g,x,z,k=1){
  for(let i=-1;i<=1;i++) box(g,x+i*.34*k,.057,z,.108*k,.104,1.02*k,P.wood);
  for(let j=-2;j<=2;j++) box(g,x,.13,z+j*.197*k,.96*k,.05,.156*k,0xa98759);
}

function crate(g,x,y,z,w,h,d,c){
  const item=box(g,x,y,z,w,h,d,c);
  box(g,x,y+h/2+.009,z,w*.121,.012,d*.98,0xe7d0a8);
  box(g,x,y+h*.07,z+d/2+.007,w*.24,h*.24,.012,0xe8e5d9);
  return item;
}

function rack(g,x,z){
  for(let u of [-1,1]) for(let v of [-1,1]) box(g,x+u*.775,1.15,z+v*.85,.092,2.32,.09,P.steel);
  for(let y of [.22,.97,1.62]){
    box(g,x,y,z,1.63,.095,1.78,0xc18f4b);
    for(let v of [-.39,.39]) crate(g,x,y+.26,z+v,1.21,.4,.53,0xb69d79);
  }
}

function forklift(parent,x,z,heading=-.85){
  const g=new THREE.Group();g.position.set(x,0,z);g.rotation.y=heading;parent.add(g);
  box(g,0,.35,0,.72,.49,1.15,0xc9943d);
  box(g,0,.573,.16,.63,.46,.53,0xd5a14c);
  box(g,0,.78,-.12,.38,.13,.36,0x435056);
  for(let u of [-1,1]){
    for(let v of [-1,1]){
      const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.21,.21,.14,12),mat(0x344249));
      wheel.rotation.z=Math.PI/2;wheel.position.set(u*.37,.21,v*.35);wheel.castShadow=true;g.add(wheel);
    }
    for(let v of [-.33,.24]) box(g,u*.26,.99,v,.04,.77,.043,P.beam);
    box(g,u*.25,.62,-.56,.061,1.21,.071,P.beam);
    box(g,u*.22,.13,-.95,.075,.047,.83,0x536368);
  }
  box(g,0,1.36,-.047,.61,.07,.71,0x394d52);
  return g;
}

function clearStock(side){
  side.stock.traverse(o=>{
    if(o.isSprite){o.material.map.dispose();o.material.dispose();}
    if(o.userData.disposeMaterial)o.material.dispose();
  });
  side.stock.clear();side.targets.length=0;side.motions.length=0;side.racks.length=0;side.staging.length=0;
}

function plate(group,text,x,y,z,w,d){
  const canvas=document.createElement('canvas');
  canvas.width=192;canvas.height=75;
  const c=canvas.getContext('2d');
  c.fillStyle='#f1f6ee';c.fillRect(0,0,192,75);
  c.fillStyle='#2a3b42';c.font='700 37px sans-serif';c.textAlign='center';c.textBaseline='middle';
  c.fillText(text,96,39,178);
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;
  const badge=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,depthTest:true,depthWrite:false}));
  badge.scale.set(w,d,1);badge.position.set(x,y,z);badge.renderOrder=6;
  group.add(badge);
}

function outline(g,x,z,gc){
  for(const s of [-1,1]){
    box(g,x+s*1.87,.027,z,.068,.014,2.8,gc);
    box(g,x,.027,z+s*1.4,3.77,.014,.068,gc);
  }
}

function packageStack(g,entry,label=true){
  const {body,trim,mark}=grades[entry.grade];
  const grade=entry.grade;
  pallet(g,0,0,.65);
  let target;
  if(grade===0){
    target=crate(g,0,.34,0,.73,.42,.68,body);
    crate(g,.03,.67,-.055,.56,.25,.54,trim);
  }else if(grade===1){
    target=box(g,0,.43,0,.73,.57,.70,body);
    box(g,0,.733,0,.76,.043,.72,trim);
    for(const x of [-.32,0,.32]) box(g,x,.44,.358,.034,.49,.026,trim);
  }else if(grade===2){
    target=box(g,0,.31,0,.74,.34,.64,body);
    box(g,0,.57,0,.74,.14,.64,trim);
    box(g,0,.646,0,.49,.046,.49,body);
  }else{
    target=box(g,0,.38,0,.77,.44,.72,body);
    box(g,0,.61,0,.84,.07,.75,trim);
    for(const x of [-.25,.25]) box(g,x,.624,0,.06,.035,.77,0x663a36);
  }
  if(label)plate(g,mark+' '+String(entry.channel).slice(-6)+(entry.extra?' +'+entry.extra:''),0,.93,.16,.79,.27);
  return target;
}

function addStock(side,ledger){
  if(!ledger)return;
  for(const [i,grade] of grades.entries()){
    const x=binX[i],z=-5.55;
    const capacity=Math.max(1,(ledger.stock?.opening[i]||0)+(ledger.stock?.arrivals[i]||0));
    const platform=new THREE.Group();
    platform.position.set(x,0,z);side.stock.add(platform);
    box(platform,0,.025,0,2.90,.049,1.13,grade.trim);
    const blocks=Array.from({length:4},(_,index)=>
      box(platform,-.97+index*.65,.33,0,.55,.56,.77,grade.body));
    tag(platform,grade.name,0,1.09,0,false);
    side.racks.push({blocks,capacity});
    if((ledger.stock?.arrivals[i]||0)<=ledger.stagedArrivals[i])continue;
    const carrier=new THREE.Group();
    side.stock.add(carrier);
    forklift(carrier,0,0,0);
    box(carrier,0,.34,-1,.67,.48,.57,grade.body);
    side.motions.push({group:carrier,time:0,duration:TRANSIT_SECONDS*.65,
      path:[[x,-7.14],[x,-5.90]]});
  }
}

function loadPickup(side,bill,groups,x,z,scale){
  const mover=new THREE.Group();
  side.stock.add(mover);
  mover.scale.setScalar(scale);
  forklift(mover,0,0,0);
  const cart=new THREE.Group();
  cart.position.set(0,.06,-1.02);
  mover.add(cart);
  box(cart,0,.075,0,1.32,.119,.90,0x69787b);
  const cols=Math.min(4,groups.length);
  for(const [j,entry] of groups.entries()){
    const parcel=new THREE.Group();
    parcel.scale.setScalar(.48);
    parcel.position.set(((j%cols)-(cols-1)/2)*.34,.15+Math.floor(j/cols)*.38,0);
    cart.add(parcel);
    const target=packageStack(parcel,entry);
    target.userData.bill=bill.id;side.targets.push(target);
  }
  const lane=z<0?-3.65:.69, exit=x<0?-11.1:11.1;
  side.motions.push({group:mover,time:eventSeconds(bill.pickup),duration:TRANSIT_SECONDS,
    path:[[x,z],[x,lane],[exit,lane],[exit,-7.25]]});
}

function loadYard(side,bills,selected,changes,replay,slots){
  for(const [i,bill] of bills.entries()){
    const {x,z,scale}=slots[i];
    const isSelected=bill.id===selected;
    const trade=changes?.get(bill.id);
    const bay=new THREE.Group();
    bay.position.set(x,0,z);bay.scale.setScalar(scale);side.stock.add(bay);
    outline(bay,0,0,isSelected?P.active:trade?parcelColor(trade):0xf1f3ea);
    const groups=cargoGroups(bill);
    if(groups.length){
      const pallets=stagingPallets(groups), cols=Math.min(pallets.length,4);
      const staging=new THREE.Group();
      bay.add(staging);
      for(const [j,{entry,label}] of pallets.entries()){
        const parcel=new THREE.Group();
        parcel.position.set((j%cols-(cols-1)/2)*.86,0,pallets.length>4?(Math.floor(j/cols)-.5)*1.04:0);
        staging.add(parcel);
        const target=packageStack(parcel,entry,label);
        target.userData.bill=bill.id;side.targets.push(target);
      }
      if(replay){
        side.staging.push({group:staging,time:eventSeconds(bill.pickup)});
        loadPickup(side,bill,groups,x,z,scale);
      }
      const hit=box(bay,0,.018,0,3.65,.008,2.72,0xdce3e0);
      hit.castShadow=false;hit.material=hit.material.clone();hit.material.colorWrite=false;hit.material.depthWrite=false;
      hit.userData.bill=bill.id;hit.userData.disposeMaterial=true;side.targets.push(hit);
    }
    const details=replay?bill.pickup.slice(11,16):shortVolume(bill.allocated)+' m³';
    const label=bill.absent?'本仓无提货':details+' · '+bill.id;
    if(isSelected||i<4||bill.absent)tag(bay,label,0,1.64,.66,isSelected);
  }
}

function loadCapacity(side,bills,selected,slots){
  const W=3.1,H=1.82,D=1.75;
  for(const [i,bill] of bills.entries()){
    const plot=new THREE.Group();
    const slot=slots[i];
    plot.position.set(slot.x,0,slot.z);plot.scale.setScalar(slot.scale);side.stock.add(plot);
    const x=0,z=0;
    const picked=bill.id===selected, edge=picked?0x286182:0x678087;
    box(plot,x,.032,z,W+.1,.065,D+.13,bill.shortfall?0xd7bca5:0xc1d6cb);
    for(const sx of [-1,1]){
      for(const sz of [-1,1])box(plot,x+sx*W/2,H/2,z+sz*D/2,.038,H,.039,edge);
      box(plot,x+sx*W/2,H,z,.038,.037,D,edge);
      box(plot,x,H,z+sx*D/2,W,.037,.039,edge);
    }
    let base=0;
    const group=new THREE.Group();
    group.position.set(x,.068,z);plot.add(group);
    const totals=byGrade(bill.lines);
    for(const [j,amount] of totals.entries()){
      if(!amount||!bill.cap)continue;
      const h=(H-.07)*amount/bill.cap;
      const segment=box(group,0,base+h/2,0,W-.09,Math.max(.001,h-.005),D-.09,grades[j].body);
      segment.userData.bill=bill.id;side.targets.push(segment);
      base+=h;
    }
    const hit=box(plot,x,.03,z,W,.06,D,edge);
    hit.userData.bill=bill.id;side.targets.push(hit);
    const label=shortVolume(bill.allocated)+' / '+shortVolume(bill.cap)+' m³';
    tag(plot,bill.id,x,H+.57,z,picked);
    tag(plot,label,x,H+.18,z+D*.20,bill.shortfall?'swap':'peer');
    if(bill.lines.length)side.motions.push({group,capacity:true,time:eventSeconds(bill.pickup),duration:TRANSIT_SECONDS});
    else group.visible=false;
  }
}

class PlanView {
  constructor(element,select,warehouse){
    this.root=element;this.select=select;this.warehouse=warehouse;
    this.canvas=document.createElement('canvas');
    this.canvas.dataset.mode='2d';
    this.canvas.setAttribute('aria-label','动态集货与舱容平面回放');
    this.state={left:[],right:[],progress:1};
    this.root.replaceChildren(this.canvas);
    this.observer=new ResizeObserver(()=>this.draw());this.observer.observe(element);
    this.canvas.addEventListener('click',event=>{
      const box=this.canvas.getBoundingClientRect();
      const x=event.clientX-box.left,y=event.clientY-box.top;
      const item=this.hit?.find(b=>x>=b.x && x<=b.x+b.w && y>=b.y && y<=b.y+b.h);
      if(item?.warehouse)this.warehouse(item.warehouse);
      else if(item)this.select(item.id);
    });
  }
  update(state){this.state=state;this.draw();}
  progress(progress){this.state.progress=progress;this.draw();}
  reframe(){this.draw();}
  camera(){this.draw();}
  draw(){
    const w=this.root.clientWidth,h=this.root.clientHeight;
    if(!w||!h)return;
    const ratio=Math.min(2,devicePixelRatio), c=this.canvas.getContext('2d');
    if(this.canvas.width!==Math.round(w*ratio)||this.canvas.height!==Math.round(h*ratio)){
      this.canvas.width=Math.round(w*ratio);this.canvas.height=Math.round(h*ratio);
    }
    c.setTransform(ratio,0,0,ratio,0,0);this.hit=[];
    const split=this.state.compare, capacity=this.state.kind==='capacity';
    const replay=this.state.kind==='replay';
    const seconds=frameTime(this.state.progress);
    c.fillStyle='#eef3f5';c.fillRect(0,0,w,h);
    c.strokeStyle='#dce7eb';c.lineWidth=1;
    for(let x=0;x<w;x+=24){c.beginPath();c.moveTo(x,0);c.lineTo(x,h);c.stroke();}
    for(let y=0;y<h;y+=24){c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke();}
    if(this.state.kind==='campus'&&this.state.campus?.warehouses.length){
      const sites=campusSites(this.state.campus.warehouses);
      const r=scopeRect(this.root,w,h,0,false);
      const size=Math.min(r.width/(46*Math.min(4,sites.length)),(h-r.top-r.bottom)/(54*Math.ceil(sites.length/4)));
      const originX=r.left+r.width/2,originY=(h+r.top-r.bottom)/2;
      for(const {profile,x,z} of sites){
        const left=originX+(x-20)*size, top=originY+(z-22)*size, width=40*size,height=44*size;
        c.fillStyle='#f1f6f5';c.fillRect(left,top,width,height);
        c.strokeStyle=profile.warehouse===this.state.warehouse?'#3a7893':'#95aab0';
        c.lineWidth=profile.warehouse===this.state.warehouse?2:1;c.strokeRect(left,top,width,height);
        const state=this.state.campusState?.[profile.warehouse];
        const stock=(state?.storage||[]).reduce((amount,n)=>amount+n,0);
        const used=(state?.staging||0)-(state?.departures||[])
          .reduce((n,[time,[slots]])=>seconds>=time?n+slots:n,0);
        c.fillStyle='#355666';c.textAlign='left';c.font='600 '+Math.max(10,Math.min(15,width/10))+'px sans-serif';
        c.fillText('子仓 '+profile.warehouse,left+6,top+20,width-12);
        for(const [i,[capacity,occupied,tint]] of [[profile.stockSlots,stock,'#779cb4'],[profile.stagingSlots,used,'#438c80']].entries()){
          const row=top+height*(.35+i*.31), span=width-12;
          c.fillStyle='#dce8e9';c.fillRect(left+6,row,span,9);
          c.fillStyle=tint;c.fillRect(left+6,row,capacity?span*occupied/capacity:0,9);
          c.fillText(occupied+' / '+capacity+' 位',left+6,row+24,span);
        }
        this.hit.push({warehouse:profile.warehouse,x:left,y:top,w:width,h:height});
      }
      return;
    }
    const run=(xs,index,bills)=>{
      const r=scopeRect(this.root,w,h,index,split);
      const start=xs+r.left, width=r.width, height=h-r.top-r.bottom;
      const gridWidth=Math.min(width,height*1.8,split?scopeRect(this.root,w,h,1-index,true).width:width);
      const a=start+(width-gridWidth)/2, b=r.top+height*.12;
      const count=Math.max(this.state.left.length,this.state.right.length);
      const columns=gridWidth<260?2:count<=8?4:Math.max(5,Math.min(8,Math.ceil(Math.sqrt(count*1.45))));
      const rows=Math.max(2,Math.ceil(count/columns));
      const boxw=gridWidth/columns, boxh=height*.75/rows;
      c.fillStyle='#dce6e0';c.fillRect(a,b,gridWidth,height*.78);
      c.fillStyle='#677e85';c.fillRect(a,b-15,gridWidth,12);
      for(let j=0;j<5;j++){
        c.fillStyle='#a7bec1';c.fillRect(a+(j+.15)*gridWidth/5,b-14,gridWidth/8,9);
      }
      if(replay){
        const balances=stockLevel(this.state.ledgers?.[index],seconds);
        for(const [i,amount] of balances.entries()){
          if(!amount)continue;
          const x=a+i*gridWidth/4+5;
          c.fillStyle=grades[i].color;c.fillRect(x,b-12,Math.max(2,gridWidth/4-10),6);
        }
      }
      const placements=[];
      for(const [j,bill] of bills.entries()){
        const x=a+j%columns*boxw+3, y=b+Math.floor(j/columns)*boxh+3, ww=boxw-6, hh=boxh-6;
        const active=bill.id===this.state.selected;
        const trade=(!capacity&&(index?this.state.changesRight:this.state.changesLeft)?.get(bill.id));
        c.strokeStyle=active?'#366d9c':trade?hex(parcelColor(trade)):'#8fa2a3';c.lineWidth=active?2:1;
        c.strokeRect(x,y,ww,hh);
        if(capacity){
          const t=bill.lines.length?ease((seconds-eventSeconds(bill.pickup))/TRANSIT_SECONDS):0;
          let base=x+4;
          for(const [i,amount] of byGrade(bill.lines).entries()){
            const span=(ww-8)*t*amount/Math.max(1,bill.cap);
            c.fillStyle=grades[i].color;c.fillRect(base,y+hh*.25,span,hh*.36);
            base+=span;
          }
        }else{
          const groups=cargoGroups(bill);
          if(groups.length){
            const progress=replay?(seconds-eventSeconds(bill.pickup))/TRANSIT_SECONDS:-1;
            const parked=progress<0;
            const parcels=parked?stagingPallets(groups):groups.map(entry=>({entry}));
            const columns=Math.min(parcels.length,4);
            if(progress<1)for(const [i,{entry}] of parcels.entries()){
              const dx=x+ww*(.42+(i%columns-(columns-1)/2)*.22);
              const dy=y+hh*(.24+Math.floor(i/columns)*.25);
              const [px,py]=parked?[dx,dy]:onRoute([[dx,dy],[dx,dy-hh*.6],[a+gridWidth,b-8]],progress);
              placements.push({entry,x:px,y:py,w:ww*.17,h:Math.max(7,hh*.18)});
            }
          }
        }
        c.fillStyle='#243f50';c.font='600 '+Math.max(8,Math.min(11,ww/8))+'px sans-serif';
        c.textAlign='center';
        c.fillText(capacity?shortVolume(bill.allocated)+' / '+shortVolume(bill.cap)+' m³':bill.id,x+ww/2,y+hh*.86,ww-4);
        this.hit.push({id:bill.id,x,y,w:ww,h:hh});
      }
      for(const p of placements){
        const grade=grades[p.entry.grade];
        c.fillStyle=grade.color;c.fillRect(p.x,p.y,p.w,p.h);
        c.fillStyle='#fff';c.font='600 '+Math.min(12,p.w*.66,p.h*.8)+'px sans-serif';
        c.textAlign='center';c.fillText(grade.mark,p.x+p.w/2,p.y+p.h*.72);
      }
    };
    run(0,0,this.state.left);
    if(split)run(Math.floor(w/2),1,this.state.right);
  }
}
