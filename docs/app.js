import { Transcript } from './transcript.js';

const WS_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const CONFIG = {
  model: 'stt-rt-v6',
  audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1,
  enable_language_identification: true,
  enable_endpoint_detection: true,
  max_endpoint_delay_ms: 1000, // 発言の区切りを早めに確定させる
};
const SILENCE_LIMIT_MS = 10 * 60 * 1000; // 発話が10分なければ自動停止
const SESSION_LIMIT_MS = 2 * 60 * 60 * 1000; // 切り忘れ対策
const MAX_BUFFER = 150;                  // 接続待ちの間にためる音声（約15秒）
const MAX_RETRY = 4;

const $ = (id) => document.getElementById(id);
const log = $('log'), toggle = $('toggle'), gate = $('gate'), settings = $('settings');
const transcript = new Transcript();
const rows = new Map();
let session = null;

/* ---------- 設定 ---------- */
const LANGS = { // 読み上げの言語、フォント用の言語、案内文
  ja: { name: '日本語', voice: 'ja-JP', html: 'ja' },
  zh: { name: '中国語', voice: 'zh-CN', html: 'zh-Hans', hint: '请按左上角的播放键，然后开始说话。' },
  en: { name: '英語', voice: 'en-US', html: 'en', hint: 'Press the play button at the top left and start speaking.' },
  ko: { name: '韓国語', voice: 'ko-KR', html: 'ko', hint: '왼쪽 위의 재생 버튼을 누르고 말씀하세요.' },
};
const prefs = { pair: 'ja-zh', mode: 'both', layout: 'single', size: '23', pinyin: 'off', terms: '' };
try { Object.assign(prefs, JSON.parse(localStorage.getItem('prefs') || '{}')); } catch {}
let pair = ['ja', 'zh'];
let toPinyin = null;
async function applyPrefs() {
  if (!$('pair').value) $('pair').value = prefs.pair = 'ja-zh'; // 保存値が古いとき
  pair = prefs.pair.split('-');
  showPair();
  log.className = `m-${prefs.mode} l-${prefs.layout}`;
  log.style.setProperty('--size', `${prefs.size}px`);
  if (prefs.pinyin === 'on' && !toPinyin) {
    try { toPinyin = (await import('./vendor/pinyin-pro.mjs')).pinyin; } catch (e) { console.error(e); }
  }
  render();
}
for (const k of Object.keys(prefs)) {
  $(k).value = prefs[k];
  $(k).addEventListener('change', () => {
    prefs[k] = $(k).value;
    if (k === 'pair') setTimeout(switchPair);
    try { localStorage.setItem('prefs', JSON.stringify(prefs)); } catch {}
    applyPrefs();
  });
}

/* ---------- 表示 ---------- */
const htmlLang = (l) => LANGS[l]?.html || l || 'ja';
// 訳文の言語。発言が出た時点の組み合わせで決め、あとで言語を変えても変わらない
const target = (s) => { s.pair ??= pair; return s.lang === s.pair[0] ? s.pair[1] : s.pair[0]; };
let follow = true; // 上にスクロールしたら自動スクロールを止める

function setStatus(s) { $('status').textContent = s; }
function setMessage(s) { $('message').textContent = s || ''; $('message').hidden = !s; }

const METER = 16;
$('meter').innerHTML = '<i></i>'.repeat(METER);
function setLevel(v) { // v: 0〜1
  const n = Math.round(Math.min(1, Math.sqrt(v) * 1.3) * METER);
  [...$('meter').children].forEach((el, i) => el.classList.toggle('on', i < n));
}
function setTime(ms) {
  const t = Math.floor(ms / 1000), f = (n) => String(n).padStart(2, '0');
  $('time').textContent = `${f(Math.floor(t / 3600))}:${f(Math.floor(t / 60) % 60)}:${f(t % 60)}`;
}

function makeRow() {
  const el = document.createElement('section');
  const inner = '<span></span><span class="pending"></span><small lang="zh-Latn"></small>';
  el.innerHTML = `<p class="or">${inner}</p><p class="tr">${inner}</p>`;
  return { el, or: el.children[0], tr: el.children[1] };
}
function fill(p, lang, done, pending) {
  p.lang = htmlLang(lang);
  p.children[0].textContent = done.trimStart();
  p.children[1].textContent = pending;
  p.children[2].textContent = lang === 'zh' && prefs.pinyin === 'on' && toPinyin && done ? toPinyin(done.trim()) : '';
}
function scrollDown() { log.scrollTop = log.scrollHeight; }
function render() {
  const live = new Set(transcript.segs.map((s) => s.id));
  for (const [id, r] of rows) if (!live.has(id)) { r.el.remove(); rows.delete(id); }
  transcript.segs.forEach((s, i) => {
    let r = rows.get(s.id);
    if (!r) { r = makeRow(); rows.set(s.id, r); log.append(r.el); }
    const to = target(s);
    const now = i === transcript.segs.length - 1;
    const key = JSON.stringify([s.lang, s.o, s.no, s.t, s.nt, now, prefs.pinyin, !!toPinyin]);
    if (r.key === key) return;
    r.key = key;
    r.el.className = `seg ${s.lang === s.pair[0] ? 'from-a' : 'from-b'}${now ? ' now' : ''}`;
    fill(r.or, s.lang, s.o, s.no);
    fill(r.tr, to, s.t, s.nt);
  });
  $('empty').hidden = transcript.segs.length > 0;
  if (follow) scrollDown();
}
log.addEventListener('scroll', () => {
  follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  $('latest').hidden = follow;
}, { passive: true });
$('latest').addEventListener('click', () => { follow = true; scrollDown(); });

/* ---------- 読み上げ（端末の音声。初期はオフ） ---------- */
const voice = {};
let speaking = 0;
function speak(text, lang) {
  const u = new SpeechSynthesisUtterance(text);
  u.lang = LANGS[lang].voice;
  u.rate = 1.1;
  speaking++;
  let ended = false;
  const done = () => { if (!ended) { ended = true; speaking = Math.max(0, speaking - 1); } };
  u.onend = done; u.onerror = done;
  setTimeout(done, 3000 + text.length * 400); // 終了通知が来ない端末への備え
  speechSynthesis.speak(u);
}
function hush() { if (window.speechSynthesis) speechSynthesis.cancel(); speaking = 0; }
// 訳が一文確定するごとに読む。未確定の訳は読まない
function speakNew() {
  for (const s of transcript.segs) {
    const from = s.spoken || 0, rest = s.t.slice(from);
    const cut = s.closed ? rest.length : [...rest.matchAll(/[。！？!?]|\.(?=\s|$)/g)].at(-1)?.index + 1;
    if (!cut) continue;
    s.spoken = from + cut;
    const text = rest.slice(0, cut).trim(), lang = target(s);
    if (text && voice[lang]) speak(text, lang);
  }
}
const voiceButtons = [$('voice-a'), $('voice-b')];
voiceButtons.forEach((btn, i) => btn.addEventListener('click', () => {
  if (!window.speechSynthesis) return setMessage('この端末では読み上げを使えません。');
  const l = pair[i];
  voice[l] = !voice[l];
  showPair();
  if (voice[l]) {
    speechSynthesis.speak(new SpeechSynthesisUtterance('')); // iPhoneでは操作直後に一度鳴らす必要がある
    setMessage('読み上げ中はマイクの音を送りません。同時に話すときはオフにしてください。');
  } else { hush(); setMessage(''); }
}));

/* ---------- 言語の組み合わせ ---------- */
function showPair() {
  voiceButtons.forEach((btn, i) => {
    btn.textContent = `🔊 ${pair[i]}`;
    btn.setAttribute('aria-label', `${LANGS[pair[i]].name}の訳を読み上げる`);
    btn.setAttribute('aria-pressed', !!voice[pair[i]]);
  });
  $('hint').lang = LANGS[pair[1]].html;
  $('hint').textContent = LANGS[pair[1]].hint;
}
// 聞き取り中なら、マイクは止めずに新しい言語でつなぎ直す
function switchPair() {
  hush();
  const s = session;
  if (!s || s.stopping || !s.node) return;
  clearTimeout(s.timer);
  const old = s.ws;
  s.ws = null; s.ready = false; s.retry = 0;
  old?.close();
  transcript.closeAll(); render();
  setStatus('言語を切り替え中');
  connect(s);
}

/* ---------- APIキー ---------- */
const store = {
  get() { try { return localStorage.getItem('sonioxKey') || ''; } catch { return this.v || ''; } },
  set(v) { this.v = v; try { localStorage.setItem('sonioxKey', v); } catch {} },
};
function askPass(wrong) {
  $('gateError').hidden = !wrong;
  $('pass').value = '';
  if (!gate.open) gate.showModal();
}
gate.addEventListener('close', () => {
  const v = $('pass').value.trim();
  if (v && !/^[\w.~+-]+$/.test(v)) return askPass(true); // 余分な文字が混ざった貼り付け
  if (v) { store.set(v); setMessage('保存しました。再生ボタンを押してください。'); }
});

/* ---------- 接続 ---------- */
function connect(s) {
  const ws = new WebSocket(WS_URL, ['soniox-api-key', store.get()]);
  s.ws = ws;
  ws.onopen = () => {
    if (s.ws !== ws) return;
    const terms = prefs.terms.split('\n').map((t) => t.trim()).filter(Boolean).slice(0, 200);
    ws.send(JSON.stringify({
      ...CONFIG,
      language_hints: pair,
      translation: { type: 'two_way', language_a: pair[0], language_b: pair[1] },
      ...(terms.length && { context: { terms } }),
    }));
    for (const b of s.buffer) ws.send(b);
    s.buffer = [];
    s.ready = true;
    if (!s.stopping) setStatus('聞き取り中');
  };
  ws.onmessage = (ev) => {
    if (s.ws !== ws) return;
    const m = JSON.parse(ev.data);
    if (m.error_code) {
      console.error('soniox', m.error_code, m.error_type, m.error_message);
      s.badKey = m.error_code === 401;
      s.fatal = fatalMessage(m);
      return;
    }
    if (m.tokens?.length) { s.lastHeard = Date.now(); s.retry = 0; transcript.apply(m.tokens); render(); speakNew(); }
    if (m.finished) ws.close();
  };
  ws.onclose = () => {
    if (s.ws !== ws) return;
    s.ready = false; s.ws = null;
    transcript.closeAll(); render();
    if (s.stopping) return s.finish?.();
    if (session !== s) return;
    if (s.badKey) { stop(); return askPass(true); }
    if (s.fatal) return stop(s.fatal);
    retry(s);
  };
}
function fatalMessage(m) {
  if (m.error_code === 413) return '接続時間の上限に達したので停止しました。続ける場合は再生ボタンを押してください。';
  if (m.error_code === 402) return 'Sonioxの残高か支払い設定を確認してください。';
  if ([400, 403].includes(m.error_code)) return `Sonioxに接続を断られました（${m.error_code}: ${m.error_message || m.error_type || ''}）。`;
  return null; // 一時的なエラーは再接続する
}
function retry(s) {
  if (++s.retry > MAX_RETRY) return stop('接続できませんでした。電波を確認して再生ボタンを押してください。');
  setStatus('再接続中');
  s.timer = setTimeout(() => connect(s), 500 * 2 ** (s.retry - 1));
}

/* ---------- 開始・停止 ---------- */
function setButton(on) {
  toggle.classList.toggle('on', on);
  toggle.setAttribute('aria-label', on ? '停止' : '開始');
  $('toggleIcon').setAttribute('d', on ? 'M6 6h12v12H6z' : 'M7 4l13 8-13 8z');
}
async function start() {
  if (!store.get()) return askPass(false);
  const s = { buffer: [], ready: false, retry: 0, lastHeard: Date.now(), began: Date.now() };
  session = s;
  setMessage(''); setStatus('準備中');
  setButton(true); setTime(0); follow = true;
  try {
    // iPhoneではボタンを押した直後に作る必要がある
    s.ctx = new AudioContext();
    s.ctx.resume();
    s.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (session !== s) return release(s);
    await s.ctx.audioWorklet.addModule('./worklet.js');
    if (session !== s) return release(s);
    s.node = new AudioWorkletNode(s.ctx, 'pcm', { numberOfOutputs: 1 });
    s.node.port.onmessage = ({ data }) => {
      if (s.stopping) return;
      const pcm = new Int16Array(data);
      let peak = 0;
      for (const v of pcm) peak = Math.max(peak, Math.abs(v));
      setLevel(peak / 32768);
      if (speaking) pcm.fill(0); // 読み上げた声を訳し直さないよう無音にする
      if (s.ready && s.ws?.readyState === WebSocket.OPEN) s.ws.send(data);
      else { s.buffer.push(data); if (s.buffer.length > MAX_BUFFER) s.buffer.shift(); }
    };
    s.ctx.createMediaStreamSource(s.stream).connect(s.node);
    s.node.connect(s.ctx.destination); // 出力は無音。処理を動かし続けるために必要
    s.stream.getAudioTracks()[0].onended = () => { if (session === s) stop('マイクが切れました。再生ボタンを押すと再開します。'); };
  } catch (e) {
    console.error(e);
    if (session !== s) return release(s);
    return stop(e.name === 'NotAllowedError'
      ? 'マイクが許可されていません。アドレスバーのメニューか、設定アプリのSafari→マイクで許可してください。'
      : `マイクを使えませんでした（${e.name}）。`);
  }
  s.watch = setInterval(() => {
    setTime(Date.now() - s.began);
    if (Date.now() - s.began > SESSION_LIMIT_MS) return stop('2時間たったので停止しました。続ける場合は再生ボタンを押してください。');
    if (Date.now() - s.lastHeard > SILENCE_LIMIT_MS) stop('10分間発話がなかったので停止しました。');
  }, 500);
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
  hush();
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
  setButton(false); setLevel(0);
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
  if (document.hidden && navigator.maxTouchPoints > 0) stop('画面を離れたので停止しました。再生ボタンを押すと再開します。');
  else if (!document.hidden) keepAwake();
});

toggle.addEventListener('click', () => (session ? stop() : start()));
$('changeKey').addEventListener('click', () => { settings.close(); askPass(false); });
$('open').addEventListener('click', () => settings.showModal());
$('clear').addEventListener('click', () => { transcript.clear(); render(); });
$('copy').addEventListener('click', async () => {
  const text = transcript.segs.map((s) => `${(s.o + s.no).trim()}\n${(s.t + s.nt).trim()}`).join('\n\n');
  if (!text) return setMessage('コピーする内容がまだありません。');
  try { await navigator.clipboard.writeText(text); setMessage('原文と訳文をコピーしました。'); }
  catch { setMessage('コピーできませんでした。'); }
});

applyPrefs();
if (!store.get()) askPass(false);
