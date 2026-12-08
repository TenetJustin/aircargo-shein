export async function request(url, args){
  const r=await fetch(url,args);
  const data=await r.json().catch(()=>({}));
  if (!r.ok) throw Error(typeof data.detail==='string' ? data.detail : '请求未完成，请检查输入后重试。');
  return data;
}

export function exportLinks(runUrl, params) {
  const url=runUrl+'/export?'+params;
  return {csv:url, record:url+'&kind=json'};
}
