import { Transcript } from './transcript.js';

const WS_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const CONFIG = {
  model: 'stt-rt-v6',
  audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1,
  language_hints: ['ja', 'zh'],
  enable_language_identification: true,
  enable_endpoint_detection: true,
  translation: { type: 'two_way', language_a: 'ja', language_b: 'zh' },
};
const SILENCE_LIMIT_MS = 10 * 60 * 1000; // 発話が10分なければ自動停止
const MAX_BUFFER = 150;                  // 接続待ちの間にためる音声（約15秒）
const MAX_RETRY = 4;

const $ = (id) => document.getElementById(id);
const log = $('log'), toggle = $('toggle'), gate = $('gate');
const transcript = new Transcript();
const rows = new Map();
let session = null;

/* ---------- 表示 ---------- */
const LABEL = { ja: '日本語 → 中国語', zh: '中国語 → 日本語' };
const htmlLang = (l) => (l === 'zh' ? 'zh-Hans' : l || 'ja');
const other = (l) => (l === 'zh' ? 'ja' : 'zh');

function setStatus(s) { $('status').textContent = s; }
function setMessage(s) { $('message').textContent = s || ''; $('message').hidden = !s; }

function makeRow() {
  const el = document.createElement('section');
  el.innerHTML = '<p class="dir"></p><p class="tr"><span></span><span class="pending"></span></p><p class="or"><span></span><span class="pending"></span></p>';
  const [dir, tr, or] = el.children;
  return { el, dir, tr, or };
}
function render() {
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const live = new Set(transcript.segs.map((s) => s.id));
  for (const [id, r] of rows) if (!live.has(id)) { r.el.remove(); rows.delete(id); }
  for (const s of transcript.segs) {
    let r = rows.get(s.id);
    if (!r) { r = makeRow(); rows.set(s.id, r); log.append(r.el); }
    const key = JSON.stringify([s.lang, s.o, s.no, s.t, s.nt]);
    if (r.key === key) continue;
    r.key = key;
    r.el.className = `seg ${s.lang}`;
    r.dir.textContent = LABEL[s.lang] || '翻訳なし';
    r.tr.lang = htmlLang(other(s.lang));
    r.or.lang = htmlLang(s.lang);
    r.tr.children[0].textContent = s.t.trimStart();
    r.tr.children[1].textContent = s.nt;
    r.or.children[0].textContent = s.o.trimStart();
    r.or.children[1].textContent = s.no;
  }
  $('empty').hidden = transcript.segs.length > 0;
  if (stick) log.scrollTop = log.scrollHeight;
}

/* ---------- 合言葉 ---------- */
const store = {
  get() { try { return localStorage.getItem('pass') || ''; } catch { return this.v || ''; } },
  set(v) { this.v = v; try { localStorage.setItem('pass', v); } catch {} },
};
function askPass(wrong) {
  $('gateError').hidden = !wrong;
  $('pass').value = '';
  if (!gate.open) gate.showModal();
}
gate.addEventListener('close', () => {
  const v = $('pass').value.trim();
  if (v) { store.set(v); setMessage('保存しました。「開始」を押してください。'); }
});

/* ---------- 接続 ---------- */
class Stop extends Error { constructor(msg, pass) { super(msg); this.pass = pass; } }

async function getKey() {
  const r = await fetch('/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: store.get() }),
  });
  if (r.ok) return (await r.json()).key;
  const e = await r.json().catch(() => ({}));
  if (e.error === 'wrong_passcode') throw new Stop('', true);
  if (e.error === 'not_configured') throw new Stop('サーバーの設定が未完了です。Vercelの環境変数 SONIOX_API_KEY と APP_PASSCODE（12文字以上）を確認し、再デプロイしてください。');
  if (e.error === 'soniox_error' && e.status < 500) throw new Stop(`Sonioxがキーの発行を断りました（${e.status}）。APIキーの権限と支払い設定を確認してください。`);
  throw new Error('token');
}

async function connect(s) {
  try {
    const key = await getKey();
    if (session !== s || s.stopping) return;
    const ws = new WebSocket(WS_URL, ['soniox-api-key', key]);
    s.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify(CONFIG));
      for (const b of s.buffer) ws.send(b);
      s.buffer = [];
      s.ready = true;
      if (!s.stopping) setStatus('聞き取り中');
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.error_code) {
        console.error('soniox', m.error_code, m.error_type, m.error_message);
        s.fatal = fatalMessage(m);
        return;
      }
      if (m.tokens?.length) { s.lastHeard = Date.now(); s.retry = 0; transcript.apply(m.tokens); render(); }
      if (m.finished) ws.close();
    };
    ws.onclose = () => {
      if (s.ws !== ws) return;
      s.ready = false; s.ws = null;
      transcript.closeAll(); render();
      if (s.stopping) return s.finish?.();
      if (session !== s) return;
      if (s.fatal) return stop(s.fatal);
      retry(s);
    };
  } catch (e) {
    if (session !== s || s.stopping) return;
    if (e instanceof Stop) { stop(e.message); if (e.pass) askPass(true); return; }
    retry(s);
  }
}
function fatalMessage(m) {
  if (m.error_type === 'temp_api_key_session_expired' || m.error_code === 413) return '2時間たったので停止しました。続ける場合は「開始」を押してください。';
  if (m.error_code === 402) return 'Sonioxの残高か支払い設定を確認してください。';
  if ([400, 401, 403].includes(m.error_code)) return `Sonioxに接続を断られました（${m.error_code}: ${m.error_message || m.error_type || ''}）。`;
  return null; // 一時的なエラーは再接続する
}
function retry(s) {
  if (++s.retry > MAX_RETRY) return stop('接続できませんでした。電波を確認して「開始」を押してください。');
  setStatus('再接続中');
  s.timer = setTimeout(() => connect(s), 500 * 2 ** (s.retry - 1));
}

/* ---------- 開始・停止 ---------- */
async function start() {
  if (!store.get()) return askPass(false);
  const s = { buffer: [], ready: false, retry: 0, lastHeard: Date.now() };
  session = s;
  setMessage(''); setStatus('準備中');
  toggle.textContent = '停止'; toggle.classList.add('on');
  try {
    // iPhoneではボタンを押した直後に作る必要がある
    s.ctx = new AudioContext();
    s.ctx.resume();
    s.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (session !== s) return release(s);
    await s.ctx.audioWorklet.addModule('/worklet.js');
    if (session !== s) return release(s);
    s.node = new AudioWorkletNode(s.ctx, 'pcm', { numberOfOutputs: 1 });
    s.node.port.onmessage = ({ data }) => {
      if (s.stopping) return;
      if (s.ready && s.ws?.readyState === WebSocket.OPEN) s.ws.send(data);
      else { s.buffer.push(data); if (s.buffer.length > MAX_BUFFER) s.buffer.shift(); }
    };
    s.ctx.createMediaStreamSource(s.stream).connect(s.node);
    s.node.connect(s.ctx.destination); // 出力は無音。処理を動かし続けるために必要
    s.stream.getAudioTracks()[0].onended = () => { if (session === s) stop('マイクが切れました。「開始」を押すと再開します。'); };
  } catch (e) {
    console.error(e);
    if (session !== s) return release(s);
    return stop(e.name === 'NotAllowedError'
      ? 'マイクが許可されていません。アドレスバーのメニューか、設定アプリのSafari→マイクで許可してください。'
      : `マイクを使えませんでした（${e.name}）。`);
  }
  s.watch = setInterval(() => {
    if (Date.now() - s.lastHeard > SILENCE_LIMIT_MS) stop('10分間発話がなかったので停止しました。');
  }, 5000);
  keepAwake();
  connect(s);
}

function release(s) {
  clearInterval(s.watch); clearTimeout(s.timer);
  s.stream?.getTracks().forEach((t) => t.stop());
  if (s.ctx && s.ctx.state !== 'closed') s.ctx.close().catch(() => {});
  s.lock?.release().catch(() => {});
}

async function stop(message = '') {
  const s = session;
  if (!s || s.stopping) return;
  s.stopping = true;
  release(s);
  if (message) setMessage(message);
  if (s.ready && s.ws?.readyState === WebSocket.OPEN) {
    // 最後の発言の訳が届くまで少し待つ
    setStatus('最後の訳を待っています');
    toggle.disabled = true;
    await new Promise((done) => { s.finish = done; s.ws.send(''); setTimeout(done, 3000); });
  }
  const ws = s.ws; s.ws = null; ws?.close();
  transcript.closeAll(); render();
  session = null;
  toggle.disabled = false;
  toggle.textContent = '開始'; toggle.classList.remove('on');
  setStatus('停止中');
}

async function keepAwake() {
  const s = session;
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (session === s && s && !s.stopping) s.lock = lock; else lock?.release();
  } catch {}
}

document.addEventListener('visibilitychange', () => {
  if (!session) return;
  // iPhoneは裏に回るとマイクが止まる。課金だけ続かないように切る
  if (document.hidden && navigator.maxTouchPoints > 0) stop('画面を離れたので停止しました。「開始」を押すと再開します。');
  else if (!document.hidden) keepAwake();
});

toggle.addEventListener('click', () => (session ? stop() : start()));
$('clear').addEventListener('click', () => { transcript.clear(); render(); });
$('copy').addEventListener('click', async () => {
  const text = transcript.segs.map((s) => `${(s.o + s.no).trim()}\n${(s.t + s.nt).trim()}`).join('\n\n');
  if (!text) return setMessage('コピーする内容がまだありません。');
  try { await navigator.clipboard.writeText(text); setMessage('原文と訳文をコピーしました。'); }
  catch { setMessage('コピーできませんでした。'); }
});

if (!store.get()) askPass(false);
