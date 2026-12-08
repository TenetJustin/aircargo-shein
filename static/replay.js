// F3 time uses the workbook clock, independent of the viewer's timezone.
import {grades} from './cargo.js';

export const HOUR_SECONDS=3600;
export const TRANSIT_SECONDS=720;
export const FRAME_SECONDS=HOUR_SECONDS+TRANSIT_SECONDS;
export const FRAME_MS=5250;

export function eventSeconds(pickup){
  return Number(pickup.slice(14,16))*60+Number(pickup.slice(17,19));
}

export function pickupEvents(bills){
  const events=new Map();
  for(const bill of bills){
    if(!bill.lines.length)continue;
    const time=eventSeconds(bill.pickup);
    if(!events.has(time))events.set(time,grades.map(()=>0));
    const amounts=events.get(time);
    for(const row of bill.lines)amounts[row.grade]+=row.quantity;
  }
  return [...events].sort((a,b)=>a[0]-b[0]);
}

export function inventoryAt(stock,events,seconds){
  const opening=stock?.opening||grades.map(()=>0);
  const arrivals=stock?.arrivals||grades.map(()=>0);
  const balance=opening.map((amount,i)=>amount+(seconds>=0?arrivals[i]:0));
  for(const [time,amounts] of events){
    if(seconds<time)break;
    for(const [i,amount] of amounts.entries())balance[i]-=amount;
  }
  return balance;
}

export function eventClock(hour,seconds){
  if(!hour)return '—';
  const stamp=new Date(Date.parse(hour.replace(' ','T')+':00Z')+Math.min(seconds,HOUR_SECONDS)*1000).toISOString();
  return stamp.slice(5,10)+' '+stamp.slice(11,19);
}
