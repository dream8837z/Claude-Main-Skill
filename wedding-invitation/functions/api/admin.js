// /api/admin - the owner's window for entering account numbers, contacts and the music choice.
//   GET  : full stored document (including rows hidden from guests)
//   PUT  : validate and save
// Both require the owner's key: "Authorization: Bearer <key>".
import {
  KV_KEY,
  isOwner,
  isSameOrigin,
  json,
  loadInfo,
  readJsonBody,
  sanitizeInfo,
} from '../../server/shared.mjs';

const DENIED = { error: '관리용 링크가 올바르지 않습니다.' };

export async function onRequestGet({ request, env }) {
  if (!(await isOwner(request, env))) return json(DENIED, 401);
  return json(await loadInfo(env));
}

export async function onRequestPut({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: '허용되지 않는 요청입니다.' }, 403);
  if (!(await isOwner(request, env))) return json(DENIED, 401);
  if (!env.INVITE_KV) return json({ error: '저장소가 연결되지 않았습니다.' }, 503);

  const body = await readJsonBody(request);
  if (!body.ok) return json({ error: body.error }, body.status);

  const allowedBgm = String(env.BGM_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const result = sanitizeInfo(body.value, allowedBgm.length ? allowedBgm : null);
  if (!result.ok) return json({ error: '입력 내용을 확인해 주세요.', details: result.errors }, 422);

  const saved = { ...result.value, updatedAt: new Date().toISOString() };
  try {
    await env.INVITE_KV.put(KV_KEY, JSON.stringify(saved));
  } catch {
    return json({ error: '저장하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }
  return json(saved);
}

export function onRequest() {
  return json({ error: '허용되지 않는 요청입니다.' }, 405, { Allow: 'GET, PUT' });
}
