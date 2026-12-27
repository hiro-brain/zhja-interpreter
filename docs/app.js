import { Transcript } from './transcript.js?v=20261227h';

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
const AWAY_LIMIT_MS = 30 * 60 * 1000;    // 画面を離れたまま続ける上限
const MAX_BUFFER = 150;                  // 接続待ちの間にためる音声（約15秒）
const MAX_RETRY = 4;

const $ = (id) => document.getElementById(id);
const toggle = $('toggle'), gate = $('gate'), settings = $('settings');
const transcript = new Transcript();
let session = null;

/* ---------- 設定 ---------- */
const LANGS = { // own: その言語での呼び名（相手に見せて選んでもらえる）
  ja: { name: '日本語', own: '日本語', voice: 'ja-JP', html: 'ja' },
  zh: { name: '中国語', own: '中文', voice: 'zh-CN', html: 'zh-Hans', hint: '请按下面的圆形按钮，然后开始说话。' },
  en: { name: '英語', own: 'English', voice: 'en-US', html: 'en', hint: 'Press the round button below and start speaking.' },
  ko: { name: '韓国語', own: '한국어', voice: 'ko-KR', html: 'ko', hint: '아래의 둥근 버튼을 누르고 말씀하세요.' },
};
const ANY = 'any'; // 何語でも自分の言語に訳す（一方向）
const SIZES = [13, 15, 17, 20, 24, 29, 35, 42];
const prefs = { me: 'ja', partner: 'zh', view: 'list', who: 'auto', away: 'off', source: 'on', pinyin: 'off', speak: 'partner', size: 24, terms: '' };
try {
  const old = JSON.parse(localStorage.getItem('prefs') || '{}');
  if (old.pair && !old.partner) old.partner = old.pair.split('-')[1]; // 以前の版の保存値
  for (const k of Object.keys(prefs)) if (old[k] != null) prefs[k] = old[k];
} catch {}
if (!LANGS[prefs.me]) prefs.me = 'ja';
if (prefs.partner !== ANY && (!LANGS[prefs.partner] || prefs.partner === prefs.me)) prefs.partner = prefs.me === 'zh' ? 'ja' : 'zh';
if (prefs.speak === 'ja') prefs.speak = 'me'; // 以前の版の保存値
if (!['off', 'auto', '2', '3', '4', '5', '6'].includes(prefs.who)) prefs.who = 'auto'; // 以前の版の保存値
if (!SIZES.includes(prefs.size)) prefs.size = SIZES.find((n) => n >= Number(prefs.size)) || 24;
if (!['list', 'split', 'cards', 'face'].includes(prefs.view) || prefs.partner === ANY && prefs.view === 'face') prefs.view = 'list';

let toPinyin = null;
function set(k, v) {
  prefs[k] = v;
  try { localStorage.setItem('prefs', JSON.stringify(prefs)); } catch {}
  applyPrefs();
}
async function applyPrefs() {
  const { me, partner } = prefs, face = prefs.view === 'face';
  document.body.classList.toggle('face', face);
  document.body.classList.toggle('split', prefs.view === 'split');
  document.body.classList.toggle('no-source', prefs.source === 'off');
  document.body.style.setProperty('--size', `${prefs.size}px`);
  $('langLabel').textContent = partner === ANY ? `何語でも → ${LANGS[me].name}` : `${LANGS[me].name} ⇄ ${LANGS[partner].name}`;
  $('hint').textContent = LANGS[partner]?.hint || '';
  $('hint').lang = htmlLang(partner);
  $('paneTop').hidden = $('paneBottom').hidden = !face;
  $('cards').hidden = prefs.view !== 'cards';
  $('log').hidden = face || prefs.view === 'cards';
  paintCards();
  for (const b of $('views').querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', b.dataset.view === prefs.view);
  $('smaller').disabled = prefs.size === SIZES[0];
  $('larger').disabled = prefs.size === SIZES.at(-1);
  $('terms').value = prefs.terms;
  for (const r of settings.querySelectorAll('input[type=radio]')) r.checked = prefs[r.name] === r.value;
  render();
  if (prefs.pinyin === 'on' && !toPinyin) {
    try { toPinyin = (await import('./vendor/pinyin-pro.mjs')).pinyin; render(); } catch (e) { console.error(e); }
  }
}
settings.addEventListener('change', (e) => {
  if (e.target.type === 'radio') {
    const split = prefs.who !== 'off';
    set(e.target.name, e.target.value);
    if (split !== (prefs.who !== 'off')) reconnect(); // 人数だけの変更なら、つなぎ直さない
    showFound();
  }
  if (e.target.id === 'terms') set('terms', e.target.value);
});
for (const [id, d] of [['smaller', -1], ['larger', 1]]) {
  $(id).addEventListener('click', () => set('size', SIZES[SIZES.indexOf(prefs.size) + d] || prefs.size));
}

/* ---------- 表示 ---------- */
const htmlLang = (l) => LANGS[l]?.html || (l === ANY || !l ? 'ja' : l);
// 訳文の言語。発言が出た時点の設定で決め、あとで言語を変えても変わらない
function target(s) {
  s.me ??= prefs.me; s.partner ??= prefs.partner;
  return s.lang === s.me ? (s.partner === ANY ? '' : s.partner) : s.me;
}

function setStatus(s) { $('status').textContent = s; }
function setMessage(text, action) {
  const [span, btn] = $('message').children;
  span.textContent = text || '';
  $('message').hidden = !text;
  btn.hidden = !action;
  btn.textContent = action?.label || '';
  btn.onclick = action?.run || null;
}
function setLevel(v) { toggle.style.setProperty('--level', Math.min(1, Math.sqrt(v) * 1.3).toFixed(2)); }
function setTime(ms) {
  const t = Math.floor(ms / 1000), f = (n) => String(n).padStart(2, '0');
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60;
  $('time').textContent = h ? `${h}:${f(m)}:${f(t % 60)}` : `${m}:${f(t % 60)}`;
}

function fill(p, lang, done, pending) {
  p.lang = htmlLang(lang);
  p.children[0].textContent = done.trimStart();
  p.children[1].textContent = pending;
  p.children[2].textContent = lang === 'zh' && prefs.pinyin === 'on' && toPinyin && done ? toPinyin(done.trim()) : '';
}
/* ---------- 話す人 ---------- */
// Sonioxは声ごとに番号を付けるだけで、人数は指定できない。人数を決めたときは、
// 先に話した人から順に席（A・B・C…）を割り当て、あふれた声は「？」にして手で選べるようにする
const seats = new Map();  // 声 → 席の番号
const merged = new Map(); // 声 → まとめた先の声
const voiceOf = (s) => (s.speaker ? `${s.epoch}:${s.speaker}` : '');
const limit = () => Number(prefs.who) || 15;
const letter = (seat) => (seat < limit() ? String.fromCharCode(65 + seat) : '？');
function personOf(s) {
  const v = voiceOf(s);
  return merged.get(v) ?? v;
}
function freeSeat(epoch) {
  const used = new Set([...seats].filter(([v]) => v.startsWith(`${epoch}:`)).map(([, n]) => n));
  let n = 0;
  while (used.has(n)) n++;
  return n;
}
function seatOf(s) {
  const p = personOf(s);
  if (!p) return -1;
  if (seats.has(p)) return seats.get(p);
  const n = freeSeat(s.epoch);
  if (s.o && n < limit()) seats.set(p, n); // 文字が確定するまでは仮の席
  return n;
}
function peopleIn(epoch) {
  return [...seats].filter(([v, n]) => v.startsWith(`${epoch}:`) && n < limit()).sort((a, b) => a[1] - b[1]);
}
function paintMark(el, seat) {
  el.className = `who-mark${seat < limit() ? '' : ' unknown'}`;
  el.textContent = letter(seat);
  el.style.setProperty('--hue', HUES[seat % HUES.length]);
}
function showFound() {
  const n = peopleIn(transcript.epoch).length;
  $('found').textContent = prefs.who === 'off' ? '' : prefs.who === 'auto'
    ? `${n ? `いまの会話：${n}人。` : ''}人数も自動で判別します。`
    : `${prefs.who}人を超えた声は「？」になります。印を押すと、だれの声か選べます。`;
}
function openPerson(s) {
  const me = personOf(s), seat = seatOf(s), known = seat < limit(), mine = [...merged].filter(([, to]) => to === me);
  const others = peopleIn(s.epoch).filter(([v]) => v !== me);
  const choice = (n, text, run) => {
    const b = document.createElement('button');
    b.type = 'button';
    if (n != null) { const m = document.createElement('span'); paintMark(m, n); b.append(m); }
    b.append(text);
    b.onclick = () => { run(); $('person').close(); render(); };
    return b;
  };
  $('personTitle').textContent = known ? `${letter(seat)}の声` : 'この声はだれ？';
  $('personNote').textContent = others.length ? 'ほかの人と同じ声なら選んでください。これまでの分も、これからの分もまとまります。' : 'ほかの人の声は、まだありません。';
  $('personList').replaceChildren(
    ...others.map(([v, n]) => choice(n, `${letter(n)}と同じ人`, () => {
      for (const [from] of mine) merged.set(from, v);
      merged.set(me, v); seats.delete(me);
    })),
    ...(!known ? [choice(null, '別の人（人数を1人増やす）', () => set('who', limit() < 6 ? String(limit() + 1) : 'auto'))] : []),
    ...(mine.length ? [choice(null, 'まとめた声を元に戻す', () => { for (const [from] of mine) merged.delete(from); })] : []),
  );
  $('person').showModal();
}

const HUES = [150, 60, 300, 200, 25, 105]; // 話者の印の色
const LINE = '<span></span><span class="pending"></span><small lang="zh-Latn"></small>';

// 1つの欄。reader があれば「その人が読む言葉」だけを出す（対面用）。pick があれば、選ばれた発言だけを出す（言語別用）
class Pane {
  constructor(el, { reader, pick, latest } = {}) {
    this.el = el; this.reader = reader; this.pick = pick; this.rows = new Map(); this.follow = true;
    if (latest) latest.onclick = () => this.toEnd();
    el.addEventListener('scroll', () => {
      this.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 60; // 上に戻って読んでいる間は追わない
      if (latest) latest.hidden = this.follow;
    }, { passive: true });
  }
  toEnd() { this.follow = true; this.el.scrollTop = this.el.scrollHeight; }
  get hidden() { return !!this.el.closest('[hidden]'); }
  render() {
    if (this.hidden) return;
    transcript.segs.forEach(seatOf); // 席は、欄に関係なく話した順に決める
    const segs = this.pick ? transcript.segs.filter(this.pick) : transcript.segs, seat = segs.map(seatOf), live = new Set(segs.map((s) => s.id)), reader = this.reader?.();
    for (const [id, r] of this.rows) if (!live.has(id)) { r.remove(); this.rows.delete(id); }
    segs.forEach((s, i) => {
      let r = this.rows.get(s.id);
      if (!r) {
        r = document.createElement('section');
        r.innerHTML = '<button type="button" class="who-mark" hidden></button>' + (reader ? `<p class="tr">${LINE}</p>` : `<p class="or">${LINE}</p><p class="tr">${LINE}</p>`);
        r.children[0].onclick = () => openPerson(r.seg);
        this.rows.set(s.id, r); this.el.append(r);
      }
      r.seg = s;
      const to = target(s), now = i >= segs.length - 2; // 直前の文は訳が届いている途中のことがある
      const prev = segs[i - 1];
      const restart = !!s.speaker && !!prev && prev.epoch !== s.epoch; // つなぎ直すと、同じ人でも別の文字になりうる
      const who = s.speaker && (restart || !prev?.speaker || seat[i] !== seat[i - 1] || personOf(s) !== personOf(prev)) ? letter(seat[i]) : '';
      const key = JSON.stringify([who, seat[i], restart, s.lang, s.o, s.no, s.t, s.nt, s.closed, s.done, now, reader, prefs.pinyin, !!toPinyin]);
      if (r.key === key) return;
      r.key = key;
      const own = reader && s.lang === reader;
      const plain = !s.t && !s.nt && (!to || s.none || s.done); // 訳のない発言は原文を大きく出す
      r.className = `seg ${to === s.me || !to ? 'to-me' : 'to-partner'}${now ? ' now' : ''}${own ? ' own' : ''}${plain ? ' plain' : ''}${s.lang === s.me ? ' from-me' : ''}${restart ? ' restart' : ''}`;
      const mark = r.children[0];
      mark.hidden = !who;
      if (who) { paintMark(mark, seat[i]); mark.setAttribute('aria-label', `話している人：${who}。変更する`); }
      if (reader) {
        if (own || plain) fill(r.children[1], s.lang, s.o, s.no); else fill(r.children[1], to, s.t, s.nt);
      } else {
        fill(r.children[1], s.lang, s.o, s.no);
        fill(r.children[2], to, s.t, s.nt);
      }
    });
    if (this.follow) this.toEnd();
  }
}
const isMine = (s) => { target(s); return s.lang === s.me; };
const cards = [...document.querySelectorAll('.card')].map((el) => ({ el, mine: el.dataset.side === 'me', pick: (s) => isMine(s) === (el.dataset.side === 'me') }));
const panes = [
  new Pane($('log'), { latest: $('latest') }),
  new Pane($('paneTop'), { reader: () => prefs.partner }), new Pane($('paneBottom'), { reader: () => prefs.me }),
  ...cards.map(({ el, pick }) => new Pane(el.querySelector('.pane'), { pick, latest: el.querySelector('.to-latest') })),
];
function render() {
  $('empty').hidden = transcript.segs.length > 0;
  for (const { el, pick } of cards) el.querySelector('.wait').hidden = transcript.segs.some(pick);
  for (const p of panes) p.render();
}
$('viewOpen').addEventListener('click', () => $('views').showModal());
$('views').addEventListener('click', (e) => {
  const view = e.target.closest('[data-view]')?.dataset.view;
  if (!view) return;
  $('views').close();
  if (view === 'face' && prefs.partner === ANY) return setMessage('対面表示は、相手の言語を選ぶと使えます。', { label: '選ぶ', run: openLangs });
  set('view', view);
  for (const p of panes) if (!p.hidden) p.toEnd();
});
// 端末の向きを変えても、最新を見ていたなら最新のままにする
window.addEventListener('resize', () => { for (const p of panes) if (!p.hidden && p.follow) p.toEnd(); });

/* ---------- 言語別の枠 ---------- */
// 枠のスピーカーは「その枠の訳を読むか」。下の読み上げボタン・設定の「読む訳」と同じものを切り替える
const says = (mine) => voiceOn && (prefs.speak === 'both' || (prefs.speak === 'partner') === mine);
function paintCards() {
  const any = prefs.partner === ANY, me = LANGS[prefs.me], partner = LANGS[prefs.partner];
  for (const { el, mine } of cards) {
    const from = mine ? me.name : any ? '何語でも' : partner.name, to = mine ? (any ? '訳なし' : partner.name) : me.name;
    const [a, , b] = el.querySelector('.dir').children, say = el.querySelector('.say'), [w1, w2] = el.querySelector('.wait').children;
    a.textContent = from; b.textContent = to;
    el.querySelector('.dir').setAttribute('aria-label', `${from}から${to}。言語を変更する`);
    say.hidden = mine && any;
    say.setAttribute('aria-label', `${to}の訳を読み上げる`);
    say.setAttribute('aria-pressed', says(mine));
    el.querySelector('.cp').setAttribute('aria-label', `${from}の発言と訳をコピー`);
    w1.textContent = mine && any ? `${from}の発言が、ここに出ます。` : any ? `ほかの言語の発言と、${to}の訳が、ここに出ます。` : `${from}で話すと、ここに${to}の訳が出ます。`;
    w2.textContent = mine ? '' : partner?.hint || ''; w2.lang = htmlLang(prefs.partner);
  }
}
for (const { el, mine, pick } of cards) {
  el.querySelector('.dir').onclick = openLangs;
  el.querySelector('.cp').onclick = () => copyText(transcript.segs.filter(pick));
  el.querySelector('.say').onclick = () => {
    const other = says(!mine), on = !says(mine);
    if (on || other) set('speak', on && other ? 'both' : (on ? mine : !mine) ? 'partner' : 'me');
    setVoice(on || other);
  };
}

/* ---------- 読み上げ（端末の音声。開くたびにオフから始まる） ---------- */
let voiceOn = false, speaking = 0;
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
    const wanted = prefs.speak === 'both' || (prefs.speak === 'me') === (lang === s.me);
    if (text && lang && voiceOn && wanted) speak(text, lang);
  }
}
function setVoice(on) {
  if (!window.speechSynthesis) return setMessage('この端末では読み上げを使えません。');
  voiceOn = on;
  $('voice').setAttribute('aria-pressed', voiceOn);
  hush(); paintCards();
  if (!voiceOn) return setMessage('');
  speechSynthesis.speak(new SpeechSynthesisUtterance('')); // iPhoneでは操作直後に一度鳴らす必要がある
  const what = { partner: prefs.partner === ANY ? '' : `${LANGS[prefs.partner]?.name}の訳`, me: `${LANGS[prefs.me].name}の訳`, both: '両方の訳' }[prefs.speak];
  setMessage(what ? `${what}を読み上げます。読み上げ中は聞き取りを休みます。` : '相手の言語が決まっていないため、設定で「自分の言語」を選ぶと読み上げます。');
}
$('voice').addEventListener('click', () => setVoice(!voiceOn));

/* ---------- 言語の選択 ---------- */
let draft = null; // 選んでいる途中の組み合わせ。閉じたときに一度だけ反映する
function openLangs() {
  draft = { me: prefs.me, partner: prefs.partner };
  paintLangs();
  $('langs').showModal();
}
function choose(side, l) {
  const opposite = side === 'me' ? 'partner' : 'me';
  if (draft[opposite] === l) draft[opposite] = draft[side]; // 同じ言語を選んだら入れ替える
  draft[side] = l;
  if (draft.me === ANY) draft.me = l === 'ja' ? 'zh' : 'ja';
  paintLangs();
}
function paintLangs() {
  for (const side of ['me', 'partner']) {
    $(`${side}List`).replaceChildren(...[...Object.keys(LANGS), ...(side === 'partner' ? [ANY] : [])].map((l) => {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.lang = l;
      b.setAttribute('aria-pressed', draft[side] === l);
      const main = document.createElement('strong'), sub = document.createElement('span');
      main.textContent = l === ANY ? '何語でも' : LANGS[l].name;
      sub.textContent = l === ANY ? '自分向けの訳だけ' : LANGS[l].own;
      sub.lang = htmlLang(l);
      b.append(main, sub);
      b.onclick = () => choose(side, l);
      return b;
    }));
  }
  $('swap').disabled = draft.partner === ANY;
}
$('swap').addEventListener('click', () => { [draft.me, draft.partner] = [draft.partner, draft.me]; paintLangs(); });
$('langs').addEventListener('close', () => {
  if (draft.me !== prefs.me || draft.partner !== prefs.partner) switchLangs(draft);
});
$('langOpen').addEventListener('click', openLangs);
// 聞き取り中なら、マイクは止めずに新しい言語でつなぎ直す
function switchLangs({ me, partner }) {
  hush();
  transcript.closeAll(); render(); // それまでの発言は元の言語のまま残す
  if (partner === ANY && prefs.view === 'face') prefs.view = 'list';
  prefs.me = me;
  set('partner', partner);
  setMessage('');
  reconnect();
}
function reconnect() {
  const s = session;
  if (!s || s.stopping || !s.node) return;
  transcript.closeAll(); render();
  if (s.paused) return; // 再開するときに新しい設定でつながる
  clearTimeout(s.timer);
  const old = s.ws;
  s.ws = null; s.ready = false; s.retry = 0;
  old?.close();
  setStatus('切り替え中');
  connect(s);
}

/* ---------- 使った時間（この端末の中だけに記録） ---------- */
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function readUsage() { try { return JSON.parse(localStorage.getItem('usage')) || {}; } catch { return {}; } }
function duration(sec) {
  const m = Math.floor(sec / 60);
  return m < 1 ? '1分未満' : m < 60 ? `${m}分` : `${Math.floor(m / 60)}時間${m % 60}分`;
}
function countUsage(s) { // 送った音声の長さで数える。マイクが止まっていた間は入らない
  const sec = s.used / 32000;
  s.used = 0;
  if (!sec) return;
  const all = readUsage(), k = dayKey(new Date());
  all[k] = (all[k] || 0) + sec;
  const kept = Object.fromEntries(Object.entries(all).sort().slice(-31));
  try { localStorage.setItem('usage', JSON.stringify(kept)); } catch {}
  showUsage();
}
function showUsage() {
  const all = readUsage(), today = all[dayKey(new Date())];
  $('today').hidden = !today;
  $('today').textContent = today ? `今日 ${duration(today)}` : '';
  const rows = [...Array(7).keys()].flatMap((i) => {
    const d = new Date(); d.setDate(d.getDate() - i);
    const sec = all[dayKey(d)];
    if (!sec) return [];
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}）`;
    dd.textContent = duration(sec);
    return [dt, dd];
  });
  $('usage').hidden = !rows.length;
  $('usage').querySelector('dl').replaceChildren(...rows);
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
  if (v) { store.set(v); setMessage('保存しました。丸いボタンを押してください。'); }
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
      enable_speaker_diarization: prefs.who !== 'off',
      ...(prefs.partner === ANY
        ? { language_hints: Object.keys(LANGS), translation: { type: 'one_way', target_language: prefs.me } }
        : { language_hints: [prefs.me, prefs.partner], translation: { type: 'two_way', language_a: prefs.me, language_b: prefs.partner } }),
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
      if (m.error_code === 402) s.action = { label: '開く', run: () => window.open(`https://console.soniox.com/org/${m.error_type?.includes('budget') ? 'limits' : 'billing/overview'}/`, '_blank', 'noopener') };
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
    if (s.fatal) return stop(s.fatal, s.action);
    retry(s);
  };
}
function fatalMessage(m) {
  if (m.error_code === 413) return '接続時間の上限に達したので停止しました。続ける場合は丸いボタンを押してください。';
  if (m.error_code === 402) return m.error_type?.includes('budget') ? 'Sonioxで決めた月の上限に達しました。' : 'Sonioxの残高がありません。入金すると使えます。';
  if ([400, 403].includes(m.error_code)) return `Sonioxに接続を断られました（${m.error_code}: ${m.error_message || m.error_type || ''}）。`;
  return null; // 一時的なエラーは再接続する
}
function retry(s) {
  if (++s.retry > MAX_RETRY) return stop('接続できませんでした。電波を確認して丸いボタンを押してください。');
  setStatus('再接続中');
  s.timer = setTimeout(() => connect(s), 500 * 2 ** (s.retry - 1));
}

/* ---------- 開始・停止 ---------- */
function setButton(on) {
  toggle.classList.toggle('on', on);
  toggle.setAttribute('aria-label', on ? '停止' : '開始');
  if (on) $('time').hidden = false;
}
async function start() {
  if (!store.get()) return askPass(false);
  const s = { buffer: [], ready: false, retry: 0, bytes: 0, used: 0, lastHeard: Date.now(), began: Date.now() };
  session = s;
  setMessage(''); setStatus('準備中');
  setButton(true); setTime(0);
  for (const p of panes) p.follow = true;
  try {
    // iPhoneではボタンを押した直後に作る必要がある
    s.ctx = new AudioContext();
    s.ctx.resume();
    s.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (session !== s) return release(s);
    await s.ctx.audioWorklet.addModule('./worklet.js?v=20261227h');
    if (session !== s) return release(s);
    s.node = new AudioWorkletNode(s.ctx, 'pcm', { numberOfOutputs: 1 });
    s.node.port.onmessage = ({ data }) => {
      s.bytes += data.byteLength;
      if (s.stopping || s.paused) return;
      s.used += data.byteLength;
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
    s.track = s.stream.getAudioTracks()[0];
    s.track.onmute = s.track.onunmute = s.ctx.onstatechange = () => checkMic(s);
    s.track.onended = () => { if (session === s) stop('マイクが切れました。丸いボタンを押すと再開します。'); };
  } catch (e) {
    console.error(e);
    if (session !== s) return release(s);
    return stop(e.name === 'NotAllowedError'
      ? 'マイクが許可されていません。アドレスバーのメニューか、設定アプリのSafari→マイクで許可してください。'
      : `マイクを使えませんでした（${e.name}）。`);
  }
  s.watch = setInterval(() => {
    setTime(Date.now() - s.began);
    countUsage(s);
    if (Date.now() - s.began > SESSION_LIMIT_MS) return stop('2時間たったので停止しました。続ける場合は丸いボタンを押してください。');
    if (document.hidden && s.away && Date.now() - s.away.at > AWAY_LIMIT_MS) return stop('画面を離れて30分たったので停止しました。');
    if (Date.now() - s.lastHeard > SILENCE_LIMIT_MS) stop('10分間発話がなかったので停止しました。');
  }, 500);
  keepAwake();
  connect(s);
}

// 端末がマイクを止めている間（通話など）は送信も休み、戻ったら同じ会話の続きから再開する
function checkMic(s) {
  if (session !== s || s.stopping) return;
  const ok = !s.track.muted && s.ctx.state === 'running';
  if (!ok && !s.paused) {
    s.paused = true;
    if (s.away) s.away.cut = true;
    clearTimeout(s.timer);
    const old = s.ws;
    s.ws = null; s.ready = false; s.buffer = [];
    old?.close();
    transcript.closeAll(); render(); setLevel(0);
    setStatus('マイク休止中');
  } else if (ok && s.paused) {
    s.paused = false; s.retry = 0; s.lastHeard = Date.now();
    setStatus('再開中');
    connect(s);
  }
}
function leave(s) { s.away = { at: Date.now(), bytes: s.bytes, cut: !!s.paused }; }
async function comeBack(s) {
  const { away } = s;
  if (!away) return;
  const ms = Date.now() - away.at, before = s.bytes;
  s.ctx?.resume().catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  if (session !== s || s.stopping || s.away !== away || document.hidden) return;
  s.away = null;
  if (s.node && s.bytes === before || s.paused) return stop('離れている間に、端末がマイクを止めました。丸いボタンを押すと再開します。');
  const heard = (before - away.bytes) / 32000 * 1000; // 16kHz・16bit
  if (away.cut || ms - heard > Math.max(3000, ms * .1)) return setMessage('離れている間、端末がマイクを止めていました。その間の会話は入っていません。今は再開しています。');
  if (ms > 5000) setMessage(`離れていた${ms < 60000 ? `${Math.round(ms / 1000)}秒` : `約${Math.round(ms / 60000)}分`}の間も聞き取りを続けました。`);
}

function release(s) {
  clearInterval(s.watch); clearTimeout(s.timer);
  s.stream?.getTracks().forEach((t) => t.stop());
  if (s.ctx && s.ctx.state !== 'closed') s.ctx.close().catch(() => {});
  s.lock?.release().catch(() => {});
}

async function stop(message = '', action) {
  const s = session;
  if (!s || s.stopping) return;
  s.stopping = true;
  countUsage(s);
  hush();
  release(s);
  if (message) setMessage(message, action);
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
  if (!document.hidden) showUsage(); // 日付が変わっていれば表示を直す
  if (!session) return;
  if (!document.hidden) { keepAwake(); comeBack(session); return; }
  if (navigator.maxTouchPoints === 0) return; // パソコンでは止めない
  if (prefs.away === 'on') return leave(session);
  stop('画面を離れたので停止しました。丸いボタンを押すと再開します。', { label: '次から続ける', run: () => { set('away', 'on'); setMessage('次からは、画面を離れても聞き取りを続けます。設定で戻せます。'); } });
});

toggle.addEventListener('click', () => (session ? stop() : start()));
$('changeKey').addEventListener('click', () => { settings.close(); askPass(false); });
$('open').addEventListener('click', () => { showUsage(); showFound(); settings.showModal(); });
$('clear').addEventListener('click', () => {
  settings.close();
  const old = transcript.segs;
  if (!old.length) return;
  transcript.clear(); render();
  setMessage('画面を消去しました。', { label: '元に戻す', run: () => { transcript.segs = [...old, ...transcript.segs]; for (const p of panes) { p.rows.forEach((r) => r.remove()); p.rows.clear(); } setMessage(''); render(); } });
});
$('copy').addEventListener('click', () => { settings.close(); copyText(transcript.segs); });
async function copyText(segs) {
  const text = segs.map((s) => `${s.speaker ? `${letter(seatOf(s))}: ` : ''}${(s.o + s.no).trim()}\n${(s.t + s.nt).trim()}`).join('\n\n');
  if (!text) return setMessage('コピーする内容がまだありません。');
  try { await navigator.clipboard.writeText(text); setMessage('原文と訳文をコピーしました。'); }
  catch { setMessage('コピーできませんでした。'); }
}

for (const d of [settings, $('langs'), $('person'), $('views')]) d.addEventListener('click', (e) => { if (e.target === d) d.close(); });

applyPrefs();
showUsage();
if (!store.get()) askPass(false);
