// 仅使用临时桥接与虚构数据。输出实际观测，不把当前的错误行为写成通过条件。
import { bridgeHarness } from './audit-bridge-harness.mjs';

const key = 'qq:group:456';
const files = { 'roles/blue.md': 'sample role', 'state/current-role.json': { role: 'blue', mode: 'active' } };
const scheduling = {
  trigger: { events: { atMention: true, keywords: [], backlog: true, probability: 0 } },
  batch: { directMs: 0, quietMs: 1000, maxWaitMs: 1000 },
};

for (const mode of ['rejected', 'unspecified', 'accepted', 'wrong-receipt']) {
  const calls = [];
  const agentOverrides = mode !== 'wrong-receipt' ? {} : {
    requestSystem: () => true,
    async prompt(sid, request) {
      calls.push(request);
      return { ok:true, accepted:true, systemReceipt:{ requestId:'other' } };
    },
  };
  const h = await bridgeHarness({ files, scheduling, agentOverrides });
  try {
    h.setMode('reserved2');
    const state = h.getSocialV2State(key);
    state.bootstrapSent = true;
    const sid = await h.ensureSession(key);
    h.roleCatalog.approve(h.roleCatalog.resolve(key));
    h.api.sessions.prompt = async body => {
      calls.push(body);
      const value = mode === 'unspecified' ? {} : { accepted: mode === 'accepted' && calls.length === 1 };
      return { result: { ok:true, value } };
    };
    const answer = await h.deliverPrompt(key, '', { wakeReason: 'atMention' });
    const first = {
      mode, submitted:calls.length, ok:answer?.ok, acceptedEvents:(await h.logRows('turn.accepted')).length,
      needsRefresh:h.roleRefresh.needsRefresh(key, sid, h.currentRoleFingerprintV2(key)),
      system:!!calls[0]?.system, history:!!h.foldLedger.get(key),
    };
    if (mode === 'accepted' || mode === 'wrong-receipt') {
      await h.handleIncoming('group', '456', {
        self_id:999, user_id:123, group_id:456, message_id:7602,
        message:[{type:'text',data:{text:'fixture'}}], raw_message:'fixture',
        sender:{nickname:'sample', card:'sample'},
      }, h.cfg);
      first.append = {
        reply:mode === 'accepted' ? 'rejected' : 'wrong-receipt',
        ok:await h.injectMidTurnV2(key, 'continuity', state),
        sent:calls.length - 1, hasSystem:!!calls[1]?.system, hasRequestId:!!calls[1]?.requestId,
        seen:state.modelSeenSeqs.size, events:(await h.logRows('turn.append')).length,
      };
    }
    console.log(JSON.stringify(first));
  } finally { await h.close(); }
}
