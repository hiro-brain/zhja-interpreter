// Soniox から届くトークンを、1文ほどの行ごとに原文と訳文へ振り分ける。
// 訳文には「どの原文の訳か」の情報がなく、原文と同じ順で届くことだけが分かっている。
// そのため、文の数と長さを見て次の行へ進め、ずれても数行のうちに戻るようにする。
const MIN = 12, MAX = 60; // 日本語の文字数に換算。短い相づちは次の文とまとめ、長い文は読点で区切る
const WAIT_MS = 3500; // 話し終えてからこれだけ過ぎた行は、次の文の訳を受け取らない
const WIDTH = { ja: 1, zh: 0.65, ko: 1 }; // 同じ内容を書いたときの長さの目安（その他は英語相当）
const units = (text, lang) => text.trim().length / (WIDTH[lang] || 2.2);
const pieces = (text) => text.match(/[^。！？!?、，,]*[。！？!?、，,]|[^。！？!?、，,]+$/g) || [];
// next はその直後に続く文字。3.5 の点や、閉じかっこの前では区切らない
const endsWith = (text, next, comma) => !/^\s*[。！？!?、，,.」』”’）)]/.test(next)
  && ((comma ? /[。！？!?、，]\s*$/ : /[。！？!?]\s*$/).test(text)
    || ((comma ? /[.,]\s*$/ : /\.\s*$/).test(text) && /\s$/.test(text + next.slice(0, 1))));
const sentences = (text) => (text.match(/[。！？!?]+|\.(?=\s|$)/g) || []).length;

export class Transcript {
  constructor() { this.segs = []; this.floor = 1; this.epoch = 0; }

  clear() { this.floor = this.#nextId(); this.segs = []; }

  // 接続が切れたとき：未確定の文字も残し、次の接続と混ざらないよう閉じる
  closeAll() {
    this.epoch++;
    for (const s of this.segs) {
      s.o += s.no; s.t += s.nt; s.no = ''; s.nt = ''; s.closed = s.done = true;
    }
  }

  apply(tokens) {
    // 未確定部分は毎回まるごと置き換わる。未確定の文字だけでできた行もいったん外す
    for (const s of this.segs) { s.no = ''; s.nt = ''; }
    this.segs = this.segs.filter((s) => s.o || s.t);
    this.passed = new Set(); // 未確定の訳が通り過ぎた行
    const who = this.#speakers(tokens);
    for (const final of [true, false]) {
      for (const t of tokens) if (!!t.is_final === final) this.#add(t, final, who.get(t));
    }
  }

  #add(tok, final, run) {
    const text = tok.text || '';
    if (text === '<end>' || text === '<fin>') { if (final) this.#end(); return; }
    for (const p of pieces(text)) {
      if (tok.translation_status === 'translation') this.#translation(p, tok, final);
      else this.#original(p, tok, final, run);
    }
  }

  // 原文の各トークンに、同じ話者がどれだけ続くか（日本語の文字数換算）を付ける
  #speakers(tokens) {
    const map = new Map();
    let run = null;
    const spoken = tokens.filter((t) => t.speaker && t.text && t.translation_status !== 'translation' && !/^<\w+>$/.test(t.text));
    for (const t of [...spoken.filter((x) => x.is_final), ...spoken.filter((x) => !x.is_final)]) {
      if (!run || run.speaker !== t.speaker) run = { speaker: t.speaker, size: 0 };
      run.size += units(t.text, t.language);
      map.set(t, run);
    }
    return map;
  }

  // 話者が替わったか。文の途中での一瞬の揺れは、判定がまだ定まっていないだけなので無視する
  #changed(s, text, run) {
    return !!run && !!s.speaker && run.speaker !== s.speaker && (run.size >= 3 || endsWith(s.o + s.no, text, true));
  }

  // 間が空いた。ひとつ前の区切りより古い行は、訳を待つのをやめる
  #end() {
    const last = this.segs.at(-1);
    const caughtUp = last && endsWith(last.t, ' ');
    for (const s of this.segs) {
      if (s.closed || caughtUp && s.lang === last.lang) s.done = true;
      s.closed = true;
      s.left ??= Date.now();
    }
  }

  #original(text, tok, final, run) {
    let s = this.segs.at(-1);
    if (!s || s.closed || (tok.language && s.lang && tok.language !== s.lang) || this.#changed(s, text, run) || this.#full(s, text)) s = this.#open(tok.language);
    if (!s.lang) s.lang = tok.language || '';
    if (run && !s.speaker) s.speaker = run.speaker;
    if (tok.translation_status === 'none') s.none = true;
    if (final) s.o += text; else s.no += text;
  }

  #full(s, next) {
    const o = s.o + s.no, n = units(o, s.lang);
    return (n >= MIN && endsWith(o, next)) || (n >= MAX && endsWith(o, next, true));
  }

  #translation(text, tok, final) {
    const src = tok.source_language;
    const rows = this.segs.filter((x) => !x.none && (!src || x.lang === src));
    let i = rows.findIndex((x) => !x.done && !this.passed.has(x));
    if (i < 0) i = rows.length - 1;
    while (i < rows.length - 1 && this.#translated(rows[i], text, tok.language, rows.length - 1 - i)) {
      if (final) rows[i].done = true; else this.passed.add(rows[i]);
      i++;
    }
    const s = rows[i] || this.#open(src);
    if (final) s.t += text; else s.nt += text;
  }

  // この行の訳は終わったか。behind は、あとに続く原文の行数
  #translated(s, next, lang, behind) {
    const o = s.o + s.no, t = s.t + s.nt;
    if (Date.now() - s.left > WAIT_MS && (!t || endsWith(t, next))) return true;
    if (!t) return behind > 3; // 訳されなかった行で止まらない
    const need = sentences(o), ratio = units(t, lang) / Math.max(1, units(o, s.lang));
    if (/[、，,]\s*$/.test(o)) return sentences(t) >= need && endsWith(t, next, true) && ratio >= 0.7; // 読点で区切った行
    if (!endsWith(t, next)) return false;
    if (sentences(t) >= need) return ratio >= 0.3 || behind > 1;
    return ratio >= 0.6 && behind > 1; // 複数の文が1文に訳された
  }

  #nextId() { return Math.max(this.floor, (this.segs.at(-1)?.id || 0) + 1); }

  #open(lang) {
    const s = { id: this.#nextId(), lang: lang || '', o: '', t: '', no: '', nt: '', closed: false, done: false, speaker: '', epoch: this.epoch };
    const prev = this.segs.at(-1);
    if (prev) prev.left ??= Date.now();
    this.segs.push(s);
    return s;
  }
}
