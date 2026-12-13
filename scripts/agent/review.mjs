// Run on the approver's device, never inside the MCP process.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, env } from 'node:process';

const id = process.argv[2];
async function send(action,nonce) {
  const url = new URL(env.SUBS_URL);
  if (url.origin !== env.SUBS_URL || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error();
  const headers = {Authorization:'Bearer '+env.SUBS_REVIEW_TOKEN,'Content-Type':'application/json'};
  if (nonce) headers['X-Review-Nonce']=nonce;
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id']=env.CF_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret']=env.CF_ACCESS_CLIENT_SECRET;
  }
  const res=await fetch(url.origin+'/api/agent/v1/proposals/'+id+'/'+action,{
    method:'POST',headers,body:'{}',redirect:'error',signal:AbortSignal.timeout(12000)
  });
  if (!res.ok) throw Error();
  return res.json();
}

async function review() {
  if (!stdin.isTTY || !stdout.isTTY || !/^[a-f0-9]{64}$/.test(id) ||
    !/^st_review_[a-f0-9]{64}$/.test(env.SUBS_REVIEW_TOKEN)) throw Error();
  const preview=await send('preview');
  if (!preview.nonce || preview.item?.id!==id) throw Error();
  console.log(JSON.stringify(preview.item,null,2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'?'));
  const rl=createInterface({input:stdin,output:stdout});
  try {
    const signal=AbortSignal.timeout(300000);
    const decision=await rl.question('仅修改台账。输入 YES 批准、NO 驳回，其他输入退出 ',{signal});
    if (!['YES','NO'].includes(decision)) return;
    let result=await send(decision==='YES'?'approve':'reject',preview.nonce);
    if (result.second) {
      const check=await rl.question('移入回收站会停止提醒，30 天内可恢复。再次输入 TRASH 确认 ',{signal});
      if (check!=='TRASH') return;
      result=await send('approve',result.nonce);
    }
    if (!result.status) throw Error();
    console.log(result.status);
  } finally { rl.close(); }
}
try { await review(); } catch {
  console.error('未确认结果。请检查独立终端、建议编号、凭据和有效期，写入超时先查询状态。');
  process.exitCode=1;
}
