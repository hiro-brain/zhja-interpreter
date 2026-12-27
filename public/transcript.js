// Soniox から届くトークンを「発言」ごとに原文と訳文へ振り分ける。
export class Transcript {
  constructor() { this.segs = []; this.nextId = 1; }

  clear() { this.segs = []; }

  // 接続が切れたとき：未確定の文字も残し、次の接続と混ざらないよう閉じる
  closeAll() {
    for (const s of this.segs) {
      s.o += s.no; s.t += s.nt; s.no = ''; s.nt = ''; s.closed = true;
    }
  }

  apply(tokens) {
    // 未確定部分は毎回まるごと置き換わる
    for (const s of this.segs) { s.no = ''; s.nt = ''; }
    for (const t of tokens) if (t.is_final) this.#add(t, true);
    for (const t of tokens) if (!t.is_final) this.#add(t, false);
    this.segs = this.segs.filter((s) => s.o || s.t || s.no || s.nt);
  }

  #add(tok, final) {
    const text = tok.text || '';
    if (text === '<end>' || text === '<fin>') {
      if (final) for (const s of this.segs) s.closed = true;
      return;
    }
    if (!text) return;
    if (tok.translation_status === 'translation') {
      const src = tok.source_language;
      const s = this.segs.findLast((x) => !src || x.lang === src) || this.#open(src);
      if (final) s.t += text; else s.nt += text;
      return;
    }
    let s = this.segs.at(-1);
    if (!s || s.closed || (tok.language && s.lang && tok.language !== s.lang)) {
      s = this.#open(tok.language);
    }
    if (!s.lang) s.lang = tok.language || '';
    if (final) s.o += text; else s.no += text;
  }

  #open(lang) {
    const s = { id: this.nextId++, lang: lang || '', o: '', t: '', no: '', nt: '', closed: false };
    this.segs.push(s);
    return s;
  }
}
