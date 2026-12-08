import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';

const P = {slab:0xcdd2ce, curb:0x8e9b9e, concrete:0xe0e4e1, steel:0x657b81,
  beam:0x465762, strip:0xe4af52, wood:0x987552, crate:0xba936d, active:0x6093c1, swap:0xe7a342, peer:0x54b1a7};
const bays = [[-7.25,-2.35],[-2.65,-2.35],[1.95,-2.35],[6.55,-2.35],[-7.25,3.15],[-2.65,3.15],[1.95,3.15],[6.55,3.15]];
const place = (number) => String(number+1).padStart(2,'0');
const colorByStatus = (bill, selected) => bill?.id===selected ? P.active : P.crate;
const parcelColor = (trade) => trade?.tone==='peer' ? P.peer : P.swap;

export function buildYard(element, onSelect) {
  try { return new Yard(element,onSelect); }
  catch (error) {
    console.info('正在使用集货区平面视图', error.message);
    return new PlanView(element,onSelect);
  }
}

class Yard {
  constructor(element, onSelect) {
    this.root = element;
    this.onSelect = onSelect;
    this.renderer = new THREE.WebGLRenderer({antialias:true, alpha:false});
    this.renderer.setPixelRatio(Math.min(1.6,window.devicePixelRatio));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0xc2cece);
    this.renderer.outputColorSpace=THREE.SRGBColorSpace;
    this.renderer.domElement.setAttribute('aria-label','可旋转的三维集货区');
    this.renderer.domElement.dataset.mode='3d';
    this.root.replaceChildren(this.renderer.domElement);
    this.main = new THREE.OrthographicCamera(-16,16,12,-12,.1,160);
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
      this.recovered = new PlanView(this.root,this.onSelect);
      if (this.state) this.recovered.update(this.state);
    });
    this.renderer.domElement.addEventListener('pointerdown',e=>{this.press=[e.clientX,e.clientY];});
    this.renderer.domElement.addEventListener('pointerup',e=>this.pick(e));
  }

  makeScene(){
    const scene=new THREE.Scene();
    scene.background=new THREE.Color(0xc2cece);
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
    return {scene,stock,targets:[]};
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
    if(type==='top')this.main.position.set(.01,34,.01);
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

  setFrustum(camera,aspect,compare){
    const h = Math.max(compare ? 16 : 17, 29.3/aspect);
    camera.left=-h*aspect/2;camera.right=h*aspect/2;camera.top=h/2;camera.bottom=-h/2;
    camera.updateProjectionMatrix();
  }

  draw(){
    if(!this.width || this.recovered) return;
    const {width:w,height:h}=this;
    const split=this.state?.view==='compare';
    this.renderer.setScissorTest(split);
    const left=split ? Math.floor(w/2) : w;
    this.setFrustum(this.main,left/h,split);
    this.renderer.setViewport(0,0,left,h);
    this.renderer.setScissor(0,0,left,h);
    this.renderer.render(this.scenes[0].scene,this.main);
    if(split){
      this.alt.position.copy(this.main.position);this.alt.quaternion.copy(this.main.quaternion);this.alt.zoom=this.main.zoom;
      this.setFrustum(this.alt,(w-left)/h,true);
      this.renderer.setViewport(left,0,w-left,h);this.renderer.setScissor(left,0,w-left,h);
      this.renderer.render(this.scenes[1].scene,this.alt);
    }
    this.renderer.setScissorTest(false);
  }

  update(state){
    this.state=state;
    if(this.recovered){this.recovered.update(state);return;}
    for(const [index,side] of this.scenes.entries()){
      const bills= state.view==='compare' ? (index===0 ? state.before : state.after) :
        (state.view==='before' ? state.before : state.after);
      clearStock(side);
      const usesBefore=state.view==='before'||state.view==='compare'&&index===0;
      cargo(side,bills,state.selected,usesBefore?state.changesBefore:state.changesAfter);
    }
    this.schedule();
  }

  pick(event){
    if(!this.press || Math.hypot(event.clientX-this.press[0],event.clientY-this.press[1])>5 || !this.width) return;
    const box=this.renderer.domElement.getBoundingClientRect();
    const {width,height}=box;
    const split=this.state?.view==='compare';
    const half=split ? Math.floor(width/2) : width;
    const second=split && event.clientX-box.left>=half;
    const x=event.clientX-box.left-(second?half:0);
    const hit=new THREE.Raycaster();
    hit.setFromCamera(new THREE.Vector2(x/(second?width-half:half)*2-1,-(event.clientY-box.top)/height*2+1),
      second?this.alt:this.main);
    const item=hit.intersectObjects(this.scenes[second?1:0].targets,false)[0]?.object;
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
  ctx.fillStyle=accent==='swap'?'#ffe6b8':accent==='peer'?'#c6eee5':accent?'#273f53':'#e9efeb'; ctx.roundRect(0,0,512,110,16);ctx.fill();
  ctx.strokeStyle=accent==='swap'?'#b87d2b':accent==='peer'?'#327b73':accent?'#76b5ec':'#a4b3ad'; ctx.lineWidth=6;ctx.stroke();
  ctx.fillStyle=accent===true?'#f4f8fc':'#2a3b44';ctx.font='700 48px Arial';ctx.textAlign='center';ctx.textBaseline='middle';
  ctx.fillText(text,256,57,475);
  const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:t,depthTest:false}));
  sprite.scale.set(3.25,.65,1);sprite.position.set(x,y,z);sprite.renderOrder=8;parent.add(sprite);
}

function structures(g){
  box(g,0,-1.05,0,150,.35,150,0xbac6c7);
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
  for(const [n,[x,z]] of bays.entries()) {
    for(const side of [-1,1]){
      box(g,x+side*2.02,.013,z,.035,.011,3.3,0xf5f5e9);
      box(g,x,.014,z+side*1.65,4.06,.012,.041,0xf5f5e9);
    }
    slabLabel(g,'STG  '+place(n),x,z+1.29,.50,{wide:2.28});
  }
  slabLabel(g,'OUTBOUND STAGING',-.80,7.06,.62,{wide:8.0,ink:'#577072'});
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

function forklift(parent,x,z){
  const g=new THREE.Group();g.position.set(x,0,z);g.rotation.y=-.85;parent.add(g);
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
}

function clearStock(side){
  side.stock.traverse(o=>{
    if(o.isSprite){o.material.map.dispose();o.material.dispose();}
  });
  side.stock.clear();side.targets.length=0;
}

function cargo(side,bills,selected,changes){
  for(const [j,bill] of bills.slice(0,bays.length).entries()){
    const [x,z]=bays[j];
    const isSelected=bill.id===selected;
    const trade=changes?.get(bill.id);
    const isChanged=!!trade;
    const c=colorByStatus(bill,selected);
    if(isSelected||isChanged){
      const gc=isChanged?parcelColor(trade):0x628db6;
      for(const s of [-1,1]){
        box(side.stock,x+s*1.87,.027,z,.055,.014,2.8,gc);
        box(side.stock,x,.027,z+s*1.4,3.77,.014,.062,gc);
      }
    }
    const piles = Math.max(1,Math.min(4,Math.ceil(bill.allocated/65000)));
    const pickups=[[-.70,-.37],[.64,-.37],[-.70,.66],[.64,.66]];
    for(let i=0;i<piles;i++){
      const [dx,dz]=pickups[i];
      pallet(side.stock,x+dx,z+dz,.9);
      for(let j=0;j<2+(i%2===0);j++){
        const w=(1.05-j*.12)*.84,h=.33+(i%2)*.065,d=(.97-j*.08)*.86;
        const useMarker=isChanged&&i===0&&j===2;
        const item=crate(side.stock,x+dx+j*.018,.166+(j+.5)*h,z+dz,w,h,d,useMarker?parcelColor(trade):c);
        item.userData.bill=bill.id;side.targets.push(item);
      }
    }
    if(isSelected||isChanged||j<2) tag(side.stock,bill.id,x,2.04,z-.4,isSelected);
    if(trade)tag(side.stock,trade.channel+'  /  '+(trade.amount/10000).toFixed(4),x,1.46,z+.46,trade.tone);
  }
}

class PlanView {
  constructor(element,select){
    this.root=element;this.select=select;
    this.canvas=document.createElement('canvas');
    this.canvas.dataset.mode='2d';
    this.canvas.setAttribute('aria-label','集货区平面图');
    this.state={before:[],after:[],view:'after'};
    this.root.replaceChildren(this.canvas);
    this.observer=new ResizeObserver(()=>this.draw());this.observer.observe(element);
    this.canvas.addEventListener('click',event=>{
      const box=this.canvas.getBoundingClientRect();
      const x=event.clientX-box.left,y=event.clientY-box.top;
      const item=this.hit?.find(b=>x>=b.x && x<=b.x+b.w && y>=b.y && y<=b.y+b.h);
      if(item) this.select(item.id);
    });
  }
  update(state){this.state=state;this.draw();}
  camera(){this.draw();}
  draw(){
    const w=this.root.clientWidth,h=this.root.clientHeight;
    if(!w||!h)return;
    const ratio=Math.min(2,devicePixelRatio), c=this.canvas.getContext('2d');
    this.canvas.width=w*ratio;this.canvas.height=h*ratio;c.scale(ratio,ratio);this.hit=[];
    const split=this.state.view==='compare';
    c.fillStyle='#c2cece';c.fillRect(0,0,w,h);
    const run=(xs,zs,width,view)=>{
      const margin=Math.max(9,width*.05),size=(width-2*margin)/4, start=xs+margin, base=h*.35;
      c.fillStyle='#e3e8e3';c.fillRect(start,h*.29,width-margin*2,h*.49);
      c.fillStyle='#627c83';c.fillRect(start,h*.26,width-margin*2,13);
      const bills=view==='before'?this.state.before:this.state.after;
      for(let j=0;j<8;j++){
        const x=start+j%4*size+2,y=base+Math.floor(j/4)*h*.216,ww=size-4,hh=h*.188;
        c.strokeStyle='#9ba9a3';c.strokeRect(x,y,ww,hh);
        const bill=bills[j];
        if(!bill)continue;
        const change=(view==='before'?this.state.changesBefore:this.state.changesAfter)?.get(bill.id);
        for(let block=0;block<4;block++){
          const color=block===0&&change?parcelColor(change):colorByStatus(bill,this.state.selected);
          c.fillStyle='#'+color.toString(16).padStart(6,'0');
          c.fillRect(x+ww*.19+(block%2)*ww*.33,y+hh*.16+Math.floor(block/2)*hh*.29,ww*.26,hh*.22);
        }
        c.fillStyle='#223743';c.font='600 '+Math.min(12,ww/8)+'px monospace';
        c.textAlign='center';c.fillText(ww>=85?bill.id:bill.id.slice(-6),x+ww/2,y+hh*.9);
        this.hit.push({id:bill.id,x,y,w:ww,h:hh});
      }
    };
    run(0,0,split?w/2:w,split?'before':this.state.view);
    if(split)run(w/2,0,w/2,'after');
  }
}
