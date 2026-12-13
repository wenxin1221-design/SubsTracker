import { timingSafeEqual } from 'node:crypto';
import { agentRequest } from './handlers/agent.js';

const denied = status => Response.json({ message: status === 401 ? '凭据无效' : '操作未授权' },
  { status, headers: { 'Cache-Control': 'no-store' } });

// Single Worker secret, independent of the settings store and its backup.
async function authenticate(header, credential) {
  const match = /^Bearer (st_agent_[a-f0-9]{64})$/i.exec(header);
  if (!match || !credential) return null;
  try {
    const { sha256, expiresAt, scope } = JSON.parse(credential);
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
        !['read', 'propose'].includes(scope)) return null;
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1]));
    const expected = Uint8Array.from(sha256.match(/../g), hex => parseInt(hex, 16));
    return timingSafeEqual(new Uint8Array(hash), expected) ? scope : null;
  } catch {
    return null;
  }
}

export async function handleAgentBearer(request, env, path) {
  const scope = await authenticate(request.headers.get('Authorization'), env.AGENT_CREDENTIAL);
  if (!scope) return denied(401);
  if (request.method === 'GET' && path === '/agent/v1/subscriptions') {
    return agentRequest(request, env, '/subscriptions');
  }
  if (scope === 'propose' && request.method === 'POST' && path === '/agent/v1/proposals') {
    return agentRequest(request, env, '/proposals');
  }
  return denied(403);
}
