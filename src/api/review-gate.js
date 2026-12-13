// One object per proposal. Its storage is not the ledger.
// Consume the confirmation before touching KV, even if a later write fails.
export class ReviewGate {
  constructor(state) { this.storage = state.storage; }

  async fetch(request) {
    const { operation, fingerprint, nonce, trash, actor } = await request.json();
    const outcome = await this.storage.transaction(async tx => {
      const state = await tx.get('gate');
      if (state?.consumed) return null;
      if (operation === 'preview') {
        const ticket = { nonce: crypto.randomUUID(), until: Date.now()+300000, fingerprint, actor };
        await tx.put('gate',ticket);
        return {nonce:ticket.nonce,until:ticket.until};
      }
      if (!state || state.until <= Date.now() || state.fingerprint !== fingerprint ||
        state.actor !== actor || state.nonce !== nonce) return null;
      if (trash && operation === 'approve' && !state.armed) {
        const next = {...state,armed:true,nonce:crypto.randomUUID()};
        await tx.put('gate',next);
        return {second:true,nonce:next.nonce,until:next.until};
      }
      await tx.put('gate',{ consumed:true });
      return {accepted:true};
    });
    if (!outcome) return Response.json({message:'确认已失效，请刷新后核对'}, {status:409});
    await this.storage.setAlarm(Date.now()+91*86400000);
    return Response.json(outcome);
  }

  async alarm() { await this.storage.deleteAll(); }
}
