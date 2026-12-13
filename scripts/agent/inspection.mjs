import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../../src/api/agent-model.js';
import { reconcile } from './reconcile.mjs';
import { report } from './report.mjs';
import { budget } from './budget.mjs';

export async function inspection(items, receipts, {directory,bindings=[],remember=false,period='daily'}={}) {
  if (remember && !directory) throw Error('未指定本地核对目录');
  const rows=reconcile(items,receipts,bindings);
  const result={period,checked:rows.length,receipts:rows};
  const stats=report(items,{days:period==='daily'?7:30});
  result.overdue=stats.overdue;
  result.upcoming=stats.upcoming;
  if (period!=='daily') {
    const forecast=budget(items);
    result.duplicates=forecast.duplicates;
    result.increases=forecast.increases;
    if (period==='monthly') result.budget=forecast;
  }
  if(!directory) return result;
  if(remember) await mkdir(directory,{recursive:true,mode:0o700});
  for (const [i,row] of rows.entries()) {
    const r=receipts[i];
    const key=await digest([r.mailboxId??null,r.sourceId]);
    const value=await digest([r.name,r.event,r.date,r.amount,r.currency]);
    const path=join(directory,key+'.receipt');
    if (remember) {
      try {
        await writeFile(path,value,{flag:'wx',mode:0o600});
        row.history='首次记录';
        continue;
      } catch(error) { if(error.code!=='EEXIST') throw error; }
    }
    try {
      row.history=(await readFile(path,'utf8'))===value?'已核对过':'同一来源内容有变化';
    } catch(error) {
      if(error.code!=='ENOENT') throw error;
      row.history='未记录';
    }
  }
  return result;
}
