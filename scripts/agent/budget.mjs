import { addCalendarPeriodInTimezone, formatDateInputInTimezone } from '../../src/core/time.js';

const zone='Asia/Shanghai';
const round=n=>Math.round(n*100)/100;
const money=x=> (typeof x==='number' || (typeof x==='string' && x.trim())) &&
  Number.isFinite(Number(x)) && Number(x)>=0 && Number(x)<=1e9;
const valid=(amount,code)=>money(amount) && typeof code==='string' && /^[A-Z]{3}$/.test(code);
const total=(map,code,value)=>{ map[code]=(map[code]??0)+value; };
const tidy=map=>Object.fromEntries(Object.entries(map).map(([key,value])=>[key,round(value)]));
const day=d=>formatDateInputInTimezone(d,zone);

function compare(current,baseline) {
  const currencies=new Set([...Object.keys(current),...Object.keys(baseline)]);
  return [...currencies].sort().map(currency=>{
    const amount=round(current[currency]??0), previous=round(baseline[currency]??0);
    return {currency,amount,previous,change:round(amount-previous),
      percent:previous?round((amount-previous)*100/previous):null};
  });
}

export function budget(items, {rates={},category,unusedIds=[]}={}, now=new Date()) {
  const today=day(now);
  const start=new Date(today);
  const month=offset=>new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+offset,1)).toISOString().slice(0,7);
  const until=day(addCalendarPeriodInTimezone(now,1,'year',zone));
  const scheduled={},automatic={},annual={},byMonth={},totals={},past={};
  const excluded=[],duplicates=[],increases=[],unused=[],names=new Map();
  let skippedPayments=0;
  for(const s of items) {
    if(category && (s.category?.trim()||'未分类').toLowerCase()!==category.toLowerCase()) continue;
    const ref={id:s.id,name:s.name};
    const recorded=[];
    for(const p of s.payments||[]) {
      if (!['initial','manual'].includes(p.type)) continue;
      if (!p.date || !Number.isFinite(Date.parse(p.date)) || !valid(p.amount,p.currency)) {
        skippedPayments++; continue;
      }
      const paid=day(p.date);
      if (paid>today) continue;
      total(past[paid.slice(0,7)]??={},p.currency,Number(p.amount));
      recorded.push({...p,paid});
    }
    if(s.isActive!==true) continue;
    const key=s.name.normalize('NFKC').toLowerCase().replace(/\s+/g,'');
    if(!names.has(key)) names.set(key,[]);
    names.get(key).push(ref);
    recorded.sort((a,b)=>a.paid.localeCompare(b.paid));
    const last=recorded.at(-1), prev=recorded.at(-2);
    if(prev && last.currency===prev.currency && Number(last.amount)>Number(prev.amount))
      increases.push({...ref,currency:last.currency,previous:Number(prev.amount),current:Number(last.amount),date:last.paid});
    const {currency,periodUnit}=s;
    const n=Number(s.periodValue),amount=Number(s.amount);
    if(!valid(s.amount,currency) || !Number.isInteger(n) || n<1 || n>10000 ||
      !['day','month','year'].includes(periodUnit) || s.useLunar ||
      !s.expiryDate || !Number.isFinite(Date.parse(s.expiryDate)) || day(s.expiryDate)<today) {
      excluded.push(ref); continue;
    }
    const cost=amount*({day:365,month:12,year:1}[periodUnit])/n;
    total(annual,currency,cost);
    if(unusedIds.includes(s.id)) unused.push({...ref,currency,possibleAnnualSaving:round(cost)});
    let due=new Date(s.expiryDate);
    for(let count=0;count<366 && day(due)<until;count++){
      const date=day(due);
      total(byMonth[date.slice(0,7)]??={},currency,amount);
      total(scheduled,currency,amount);
      if(s.autoRenew===true) total(automatic,currency,amount);
      due=addCalendarPeriodInTimezone(due,n,periodUnit,zone,{endOfMonth:s.endOfMonth});
    }
  }
  for(const group of names.values()) if(group.length>1) duplicates.push(group);
  for(const [k,v] of Object.entries(byMonth)) byMonth[k]=tidy(v);
  const missingRates=new Set();
  for(const [label,values] of Object.entries({annual,monthly:Object.fromEntries(
    Object.entries(annual).map(([c,v])=>[c,v/12])),scheduled,automatic})){
    let sum=0,complete=true;
    for(const [code,value] of Object.entries(values)){
      const rate=code==='CNY'?1:rates[code];
      if(!Number.isFinite(rate)||rate<=0){missingRates.add(code);complete=false;}
      else sum+=value*rate;
    }
    totals[label]={byCurrency:tidy(values),cny:complete?round(sum):null};
  }
  return {today,untilExclusive:until,totals,byMonth,missingRates:[...missingRates],excluded,
    comparisonMonth:month(-1),previousMonth:month(-2),previousYear:month(-13),
    monthOverMonth:compare(past[month(-1)]||{},past[month(-2)]||{}),
    yearOverYear:compare(past[month(-1)]||{},past[month(-13)]||{}),
    skippedPayments,duplicates,increases,unused,
    caveat:'按北京时间。标准成本按年 365 天或 12 月折算。未来一年假设全部按原价续订，单列台账自动续期。排除过期、农历或字段不全的项目。上个完整月仅比较留存的初始及手工记录。涨幅和同名仅供核对。闲置由用户指定。汇率由调用方提供，每单位外币折合人民币。'};
}
