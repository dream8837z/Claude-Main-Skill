// GET /api/info - what every guest's page loads: visible accounts, contacts and the chosen music.
import { json, loadInfo, publicView } from '../../server/shared.mjs';

export async function onRequestGet({ env }) {
  return json(publicView(await loadInfo(env)));
}

export function onRequest({ request }) {
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  return json({ error: '허용되지 않는 요청입니다.' }, 405, { Allow: 'GET, HEAD' });
}
