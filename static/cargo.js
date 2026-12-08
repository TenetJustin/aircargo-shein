export const grades=[
  {name:'普货', mark:'普', color:'#b87332', trim:0xe0ae70, body:0xb87332},
  {name:'敏感普货', mark:'敏', color:'#298568', trim:0x8ac7a7, body:0x298568},
  {name:'干电', mark:'干', color:'#357bbd', trim:0x8bc7eb, body:0x357bbd},
  {name:'锂电', mark:'锂', color:'#bf4e47', trim:0xf2a78c, body:0xbf4e47}
];

export function byGrade(lines=[]){
  const sums=Array(grades.length).fill(0);
  for(const line of lines) sums[line.grade]+=line.quantity;
  return sums;
}

export const shortVolume=units=>(units/10000).toLocaleString('zh-CN',{maximumFractionDigits:4});
export const compareLabels={portfolio16:'Portfolio16',original09:'固定 09 束搜索',fcfs:'先到先得',before:'同轮互换前'};
