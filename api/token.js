// 合言葉を確認し、Soniox の使い捨て一時キーを発行する。
// 本物の API キーはここ（サーバー側）だけで使い、ブラウザには渡さない。
import { createHash, timingSafeEqual } from 'node:crypto';

const json = (status, body) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const sha = (s) => createHash('sha256').update(s).digest();

export async function POST(request) {
  const apiKey = (process.env.SONIOX_API_KEY || '').trim();
  const passcode = (process.env.APP_PASSCODE || '').trim();
  if (!apiKey || passcode.length < 12) {
    return json(500, { error: 'not_configured' });
  }

  let given = '';
  try {
    given = String((await request.json()).passcode ?? '').trim();
  } catch {
    return json(400, { error: 'bad_request' });
  }
  if (!timingSafeEqual(sha(given), sha(passcode))) {
    await new Promise((r) => setTimeout(r, 1000)); // 総当たりを遅くする
    return json(401, { error: 'wrong_passcode' });
  }

  try {
    const r = await fetch('https://api.soniox.com/v1/auth/temporary-api-key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usage_type: 'transcribe_websocket',
        expires_in_seconds: 60, // 接続開始までの期限。接続後の会話は切れない
        single_use: true,
        max_session_duration_seconds: 7200, // 切り忘れ対策：1接続は最長2時間
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      console.error('soniox temporary key failed', r.status);
      return json(502, { error: 'soniox_error', status: r.status });
    }
    return json(200, { key: (await r.json()).api_key });
  } catch (e) {
    console.error('soniox unreachable', e?.name);
    return json(502, { error: 'soniox_unreachable' });
  }
}
