import * as THREE from 'three';
import {grades} from './cargo.js';

const gray=0xd4dce0, wall=0x889da5, storage=0x86a2b7, staging=0x438c80;
const emptyStorage=0xc2d1dc, emptyStage=0xbad5cc;
const geometry=new THREE.BoxGeometry(1,1,1);
const markers=new THREE.Object3D();
const materials=new Map();
const colors=new Map();

function color(value){
  if(!colors.has(value))colors.set(value,new THREE.Color(value));
  return colors.get(value);
}

function block(parent,x,y,z,width,height,depth,tint){
  if(!materials.has(tint))materials.set(tint,new THREE.MeshStandardMaterial({color:tint,roughness:.88}));
  const mesh=new THREE.Mesh(geometry,materials.get(tint));
  mesh.scale.set(width,height,depth);mesh.position.set(x,y,z);mesh.receiveShadow=true;
  parent.add(mesh);
  return mesh;
}

function label(parent,text,x,y,z,scale=1){
  const canvas=document.createElement('canvas');
  canvas.width=384;canvas.height=84;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#f6f9fa';ctx.roundRect(2,2,380,80,12);ctx.fill();
  ctx.strokeStyle='#91aab4';ctx.lineWidth=3;ctx.stroke();
  ctx.fillStyle='#274656';ctx.font='700 34px sans-serif';ctx.textBaseline='middle';ctx.textAlign='center';
  ctx.fillText(text,192,43,351);
  const texture=new THREE.CanvasTexture(canvas);
  texture.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,depthTest:false}));
  sprite.scale.set(16*scale,3.5*scale,1);sprite.position.set(x,y,z);parent.add(sprite);
}

export function campusSites(profiles){
  const columns=Math.min(4,profiles.length);
  return profiles.map((profile,index)=>({
    profile,
    x:(index%columns-(columns-1)/2)*46,
    z:(Math.floor(index/columns)-(Math.ceil(profiles.length/columns)-1)/2)*54
  }));
}

function bank(parent,slots,columns,front,tint){
  const group=new THREE.InstancedMesh(geometry,new THREE.MeshStandardMaterial({color:0xffffff,roughness:.88}),slots);
  group.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  group.frustumCulled=false;
  parent.add(group);
  const bankState={group,slots,columns,front,tint,signature:''};
  paint(bankState,[]);
  return bankState;
}

function paint(bank,counts){
  const signature=counts.join('/');
  if(bank.signature===signature&&bank.group.instanceColor)return;
  bank.signature=signature;
  const {group,slots,columns,front,tint}=bank;
  let remaining=counts[0]||0, grade=0;
  for(let i=0;i<slots;i++){
    while(remaining===0&&grade<counts.length-1)remaining=counts[++grade];
    const occupied=remaining>0;
    if(occupied)remaining--;
    const h=occupied?.86:.055;
    markers.position.set(((i%columns)-(columns-1)/2)*2.12,h/2+.11,front+Math.floor(i/columns)*1.64);
    markers.scale.set(1.91,h,1.43);
    markers.updateMatrix();group.setMatrixAt(i,markers.matrix);
    group.setColorAt(i,color(occupied?(tint===emptyStage?staging:grades[grade].body):tint));
  }
  group.instanceMatrix.needsUpdate=true;
  if(group.instanceColor)group.instanceColor.needsUpdate=true;
}

export function buildCampus(parent,profiles){
  const campus=new THREE.Group();
  parent.add(campus);
  const sites=campusSites(profiles);
  const span=46*Math.min(4,profiles.length);
  const rows=Math.ceil(profiles.length/4);
  block(campus,0,-.65,0,span+12,.72,54*rows+9,0xd4e0e3);
  const roadZ=rows===1?26:0;
  block(campus,0,-.25,roadZ,span+11,.09,6,0x98aeb4);
  for(let x=-(span/2)+2;x<span/2;x+=5)block(campus,x,-.19,roadZ,2,.03,.075,0xeaece5);
  for(const x of [-span/2-2,span/2+2])block(campus,x,-.23,0,4.2,.08,54*rows+7,0x98aeb4);
  for(const site of sites){
    const {profile,x,z}=site;
    const shed=new THREE.Group();
    shed.position.set(x,0,z);campus.add(shed);
    const cols=Math.min(15,Math.max(4,Math.ceil(Math.sqrt(Math.max(profile.stockSlots,profile.stagingSlots)*1.4))));
    const stockRows=Math.ceil(profile.stockSlots/cols), stageRows=Math.ceil(profile.stagingSlots/cols);
    const depth=(stockRows+stageRows)*1.64+7.5, width=cols*2.12+3.6;
    const front=-depth/2;
    const floor=block(shed,0,-.16,0,width,.36,depth,0xf0f2eb);
    floor.userData.warehouse=profile.warehouse;
    block(shed,0,1.6,front+.25,width,3.5,.37,wall);
    block(shed,(-width+.36)/2,1.5,-depth*.19,.37,3.3,depth*.62,wall);
    block(shed,(width-.36)/2,1.5,-depth*.19,.37,3.3,depth*.62,wall);
    block(shed,0,.08,front+stockRows*1.64+3.6,width-.25,.14,2.65,0xd4ddd6);
    const doors=Math.min(5,Math.max(2,Math.ceil(profile.maxTickets/5)));
    for(let door=0;door<doors;door++){
      const dx=(door-(doors-1)/2)*4.1;
      block(shed,dx,1.15,front+.49,3.25,2.2,.17,0x536d7b);
      block(shed,dx,.14,depth/2+.58,3.05,.15,1.05,0x98abb3);
    }
    block(shed,0,.02,depth/2+1.86,width+.15,.11,3.1,gray);
    label(shed,'子仓 '+profile.warehouse,0,4.9,front+.2);
    label(shed,'存货',-width/2+2.3,1.25,front+2,.31);
    label(shed,'集货',-width/2+2.3,1.25,front+stockRows*1.64+4.35,.31);
    if(profile.stagingSlots>=20){
      const x=width*.20, z=depth/2+2.75;
      block(shed,x,.67,z,1.83,1.20,3.6,0x718b99);
      block(shed,x,.60,z+2.33,1.75,1.05,1.05,0x48697c);
      block(shed,x,1.22,z+2.32,1.36,.18,.73,0xa6bcc4);
      for(const edge of [-1,1]){
        block(shed,x+edge*.91,.20,z-1.15,.25,.37,.52,0x374a51);
        block(shed,x+edge*.91,.20,z+1.53,.25,.37,.52,0x374a51);
      }
    }
    site.floor=floor;
    site.stock=bank(shed,profile.stockSlots,cols,front+1.65,emptyStorage);
    site.staging=bank(shed,profile.stagingSlots,cols,front+stockRows*1.64+5.35,emptyStage);
    site.highlight=block(shed,0,-.26,0,width+.66,.22,depth+.66,storage);
  }
  return {group:campus,sites,targets:sites.map(s=>s.floor),width:Math.max(span+12,50),depth:54*rows+9};
}

export function paintCampus(campus,states,warehouse,seconds){
  for(const site of campus.sites){
    const id=site.profile.warehouse,state=states?.[id];
    const stagingUnits=(state?.staging||0)-(state?.departures||[])
      .reduce((n,[time,[slots]])=>seconds>=time?n+slots:n,0);
    paint(site.stock,state?.storage||[]);
    paint(site.staging,[stagingUnits]);
    site.highlight.visible=id===warehouse;
  }
}
