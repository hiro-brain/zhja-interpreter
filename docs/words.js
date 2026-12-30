// 文を単語に分け、読み・級・意味を付ける（学習表示）。
// 辞書は { 単語: [級, 意味, 読み（あれば）] }。辞書にない語は、分かる範囲の読みだけを出す。
// 言語ごとに分け方が違う：
//   中国語 … 端末の分かち書き＋辞書で補正。読みはピンイン（文ごとに求める）
//   日本語 … 辞書の語と、その活用した形を長いもの優先で探す。読みは漢字を含む語にだけ出す
//   英語   … 空白で分け、複数形・過去形などを元の形に戻して辞書を引く
//   韓国語 … 空白で分け、助詞・語尾を外して辞書を引く。読みはローマ字（発音変化は一部だけ反映）
// 返す形：{ text }（そのまま出す文字）か { w, base, py, lv, mean, known, at }（単語）の並び

/* ---------- 級 ---------- */
// mid・high：この級以上を中級・上級の色にする
export const LEVELS = {
  zh: { label: (n) => `HSK${n}`, mid: 4, high: 6 },
  ja: { label: (n) => `N${6 - n}`, mid: 3, high: 5 },
  en: { label: (n) => ['', 'A1', 'A2', 'B1', 'B2', 'C1', 'C2'][n], mid: 3, high: 5 },
  ko: { label: (n) => `TOPIK${n}`, mid: 3, high: 5 },
};
export const levelLabel = (lang, lv) => (lv && LEVELS[lang]?.label(lv)) || '';
export const band = (lang, x) => (!x.known ? 'none' : x.lv >= LEVELS[lang].high ? 'high' : x.lv >= LEVELS[lang].mid ? 'mid' : 'low');

const segmenters = {};
const segments = (lang, text) => [...(segmenters[lang] ||= new Intl.Segmenter(lang, { granularity: 'word' })).segment(text)];
const entry = (dict, key) => (Object.hasOwn(dict, key) ? dict[key] : null);

/* ---------- 中国語 ---------- */
const HAN = /\p{Script=Han}/u;
const HEAD = '我你他她很不也都太最就还更又再没别', TAIL = '的得了着过吗呢吧啊们'; // 前後の語にくっついて切り出されやすい字
const LEAD = ['我', '你', '他', '她', '它', '您', '我们', '你们', '他们', '她们', '咱们', '就', '还', '也', '都', '只', '总', '非'];
const MAX_WORD = 5;

// 辞書にない長いかたまりを、辞書にある語（長いもの優先）とそれ以外に分ける
function carve(text, dict) {
  const out = [];
  let rest = '';
  for (let i = 0; i < text.length;) {
    let n = Math.min(MAX_WORD, text.length - i);
    while (n > 1 && !entry(dict, text.slice(i, i + n))) n--;
    if (n > 1) { if (rest) out.push(rest); rest = ''; out.push(text.slice(i, i + n)); i += n; } else rest += text[i++];
  }
  if (rest) out.push(rest);
  return out.flatMap((w) => (w.length > MAX_WORD ? w.match(/.{1,2}/gu) : [w])); // 長い固まりは折り返せるよう短く切る
}

// [{ w, at }]：at は文の中での位置（UTF-16）
export function split(text, dict) {
  const parts = segments('zh', text).filter((p) => HAN.test(p.segment)).map((p) => ({ w: p.segment, at: p.index }));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    let joined = 0;
    for (let n = 3; n > 1 && !joined; n--) { // 「不」「好」「意思」のように細かく切られた語をつなぐ
      const group = parts.slice(i, i + n), w = group.map((g) => g.w).join('');
      const touching = group.every((g, k) => !k || g.at === group[k - 1].at + group[k - 1].w.length);
      if (group.length === n && touching && w.length <= MAX_WORD && entry(dict, w)) { out.push({ w, at: p.at }); joined = n; }
    }
    if (joined) { i += joined - 1; continue; }
    if (entry(dict, p.w) || p.w.length === 1) { out.push(p); continue; }
    const pieces = p.w.length === 2
      ? (HEAD.includes(p.w[0]) || TAIL.includes(p.w[1]) ? [p.w[0], p.w[1]] : [p.w]) // 「很高」「说了」
      : carve(p.w, dict);
    let at = p.at;
    for (const w of pieces) { out.push({ w, at }); at += w.length; }
  }
  return out;
}

// fāng + àn → fāng'àn（母音で始まる音節の前に区切りを入れる）
const joinPinyin = (list) => list.map((x, i) => (i && /^[aāáǎàoōóǒòeēéěè]/.test(x) ? "'" : '') + x).join('');

function zhWords(text, dict, { pinyin }) {
  const read = pinyin(text, { type: 'array' }); // 1文字ごとの読み。前後を見て読み分けるので、文ごと渡す
  const index = []; // UTF-16 の位置 → 何文字目か
  let n = 0;
  for (const ch of text) { for (let k = 0; k < ch.length; k++) index.push(n); n++; }
  const out = split(text, dict).map(({ w, at }) => {
    const [lv = 0, mean = '', py = ''] = entry(dict, w) || [];
    return { w, at, lv, mean, known: !!entry(dict, w), py: py || joinPinyin(read.slice(index[at], index[at] + [...w].length)) };
  });
  // 1文字の「得」は読み分けを誤りやすい。動詞などの直後なら de、代名詞や文頭の直後で次に語が続くなら děi
  out.forEach((x, i) => {
    if (x.w !== '得') return;
    const prev = out[i - 1], next = out[i + 1];
    const after = prev && prev.at + prev.w.length === x.at, before = next && x.at + 1 === next.at;
    if (after && !LEAD.includes(prev.w)) x.py = 'de'; else if (before) x.py = 'děi';
  });
  return out;
}

/* ---------- 日本語 ---------- */
// 五段活用：辞書形の最後の字 → 未然・連用・仮定・意志の形と、音便の形
const GODAN = { う: 'わいえおっ', く: 'かきけこい', ぐ: 'がぎげごい', す: 'さしせそ', つ: 'たちてとっ', ぬ: 'なにねのん', ぶ: 'ばびべぼん', む: 'まみめもん', る: 'らりれろっ' };
const ICHIDAN = /[いきぎしじちぢにひびぴみりえけげせぜてでねへべぺめれ]る$/;
const KANJI = /[\p{Script=Han}々]/u, KATAKANA = /[\p{Script=Katakana}ー]/u;
const JA_MAX = 8;
const surfaces = new WeakMap(); // 辞書 → Map(文に出る形 → [辞書の見出し, その形の読み])

// かなだけの語は、動詞・形容詞かどうかを形から決められないので、よく出るものだけ活用させる
const KANA_VERBS = new Set(['ある', 'いる', 'なる', 'できる', 'わかる', 'やる', 'くれる', 'あげる', 'もらう', 'いう', 'かかる', 'つく', 'いく', 'くる', 'おく', 'しまう', 'みる', 'つくる', 'かける', 'つける', 'はじめる', 'おわる', 'がんばる', 'つかう', 'おもう', 'いただく', 'くださる', 'おっしゃる', 'いらっしゃる', 'ございます']);
const GODAN_RU = new Set(['帰る', '入る', '走る', '知る', '切る', '要る', '減る', '喋る', '滑る', '蹴る', '参る', '限る', '握る', '混じる', '焦る', '照る', '湿る', 'しゃべる', 'かえる', 'はいる', 'はしる', 'しる']); // 一段に見える五段
const ICHIDAN_KANJI = new Set(['見る', '着る', '寝る', '出る', '居る', '得る', '煮る', '似る', '経る']);
const PARTICLES = 'はがをにへとものかねよでてただなや';

function jaSurfaces(dict) {
  let map = surfaces.get(dict);
  if (map) return map;
  map = new Map();
  const add = (form, key, read) => { if (form && !map.has(form)) map.set(form, [key, read]); };
  const forms = (key, read) => { // 見出し key（読み read）が文の中で取りうる形
    const last = key.at(-1), stem = key.slice(0, -1), rstem = read.slice(0, -1), kana = !KANJI.test(key);
    const put = (tail) => add(stem + tail, key === read ? dictKey : key, rstem + tail);
    if (key.length < 2 || read.at(-1) !== last) return;
    if (key.endsWith('する') && key.length > 2) { for (const t of ['し', 'さ', 'せ']) add(key.slice(0, -2) + t, dictKey, read.slice(0, -2) + t); return; }
    if (key === '来る') { add('来', dictKey, 'き'); return; }
    if (last === 'い' && (KANJI.test(stem.at(-1)) || key.endsWith('しい'))) { for (const t of ['く', 'かっ', 'け', 'さ']) put(t); return; } // 形容詞
    if (kana ? !KANA_VERBS.has(key) : !(KANJI.test(key.at(-2)) || /[\p{Script=Hiragana}]/u.test(key.at(-2)))) return;
    if (kana && !KANA_VERBS.has(key)) return;
    const ichidan = (ICHIDAN.test(key) || ICHIDAN_KANJI.has(key)) && !GODAN_RU.has(key);
    if (ichidan) put(''); // 食べ（る）
    else if (GODAN[last]) for (const t of GODAN[last]) put(t);
    if (key === '行く' || key === 'いく') put('っ');
  };
  let dictKey = '';
  for (const key of Object.keys(dict)) if (key.length > 1 || PARTICLES.includes(key) || KANJI.test(key) || KATAKANA.test(key)) add(key, key, dict[key][2] || ''); // 辞書の形そのものを最優先にする
  for (dictKey of Object.keys(dict)) forms(dictKey, dict[dictKey][2] || '');
  // かなで書かれることも多いので、読みの形でも引けるようにする（3文字以上か、活用する語だけ）
  for (dictKey of Object.keys(dict)) {
    const read = dict[dictKey][2] || '';
    if (!read || read === dictKey || !KANJI.test(dictKey)) continue;
    const verb = KANA_VERBS.has(read) || GODAN_RU.has(read);
    if (read.length >= 3 || verb) add(read, dictKey, read);
    if (verb) forms(read, read);
  }
  surfaces.set(dict, map);
  return map;
}

function jaWords(text, dict) {
  const map = jaSurfaces(dict), out = [];
  for (let i = 0; i < text.length;) {
    let n = Math.min(JA_MAX, text.length - i), hit = null;
    for (; n > 0 && !(hit = map.get(text.slice(i, i + n))); n--);
    if (!hit) { // 辞書にない漢字・カタカナの続きは、1つの語として出す。ひらがな・記号はそのまま
      const kind = KANJI.test(text[i]) ? KANJI : KATAKANA.test(text[i]) ? KATAKANA : null;
      n = 1;
      if (kind) {
        while (i + n < text.length && n < JA_MAX && kind.test(text[i + n]) && !map.has(text.slice(i + n, i + n + 2))) n++;
        out.push({ w: text.slice(i, i + n), at: i, lv: 0, mean: '', known: false, py: '' });
      }
      i += n;
      continue;
    }
    const w = text.slice(i, i + n), [key, read] = hit, [lv = 0, mean = ''] = dict[key];
    out.push({ w, at: i, base: key === w ? '' : key, lv, mean, known: true, py: KANJI.test(w) ? read : '' });
    i += n;
  }
  return out;
}

/* ---------- 英語 ---------- */
const EN_TAILS = [["n't", ''], ["'s", ''], ["'ve", ''], ["'ll", ''], ["'re", ''], ["'d", ''], ["'m", ''], ['ies', 'y'], ['ied', 'y'], ['es', ''], ['s', ''], ['ed', ''], ['d', ''], ['ing', ''], ['ing', 'e'], ['er', ''], ['r', ''], ['est', ''], ['st', ''], ['ly', '']];
function enBase(w, dict) {
  if (entry(dict, w)) return w;
  for (const [tail, put] of EN_TAILS) {
    if (!w.endsWith(tail) || w.length - tail.length < 2) continue;
    const stem = w.slice(0, -tail.length);
    for (const c of [stem + put, /(.)\1$/.test(stem) ? stem.slice(0, -1) : '']) if (c && entry(dict, c)) return c; // stopped → stop
  }
  return '';
}
function enWords(text, dict) {
  return segments('en', text).filter((p) => p.isWordLike && /\p{Script=Latin}/u.test(p.segment)).map((p) => {
    const low = p.segment.toLowerCase().replace(/’/g, "'"), key = enBase(low, dict), [lv = 0, mean = ''] = key ? dict[key] : [];
    return { w: p.segment, at: p.index, base: key && key !== low ? key : '', lv, mean, known: !!key, py: '' };
  });
}

/* ---------- 韓国語 ---------- */
const KO_PARTICLES = ['에서는', '에게서', '으로는', '에서도', '이라고', '에서', '에게', '한테', '으로', '까지', '부터', '처럼', '보다', '하고', '이나', '이랑', '에는', '에도', '라고', '은', '는', '이', '가', '을', '를', '에', '의', '도', '로', '와', '과', '만', '나', '랑', '요'];
const KO_HADA = ['하겠습니다', '했습니다', '하십시오', '합니다', '합니까', '했어요', '하세요', '하는데', '해요', '했다', '하고', '하는', '해서', '하면', '하지', '하기', '하게', '한', '할', '해'];
const KO_ENDINGS = ['겠습니다', '었습니다', '았습니다', '였습니다', '습니다', '습니까', '었어요', '았어요', '였어요', '으세요', '어요', '아요', '여요', '세요', '네요', '군요', '지만', '으면', '는데', '면', '고', '는', '은', '을', '지', '게', '기', '죠', '자', '요', '다'];
const syl = (ch) => { const c = ch.charCodeAt(0) - 0xac00; return c >= 0 && c < 11172 ? [Math.floor(c / 588), Math.floor(c / 28) % 21, c % 28] : null; };
const noFinal = (ch) => { const s = syl(ch); return s ? String.fromCharCode(0xac00 + (s[0] * 21 + s[1]) * 28) : ch; };

function koBase(w, dict) {
  if (entry(dict, w)) return w;
  const verb = (stem) => (stem && entry(dict, `${stem}다`) ? `${stem}다` : '');
  for (const t of KO_HADA) if (w.endsWith(t) && w.length > t.length && entry(dict, `${w.slice(0, -t.length)}하다`)) return `${w.slice(0, -t.length)}하다`;
  for (const p of KO_PARTICLES) if (w.endsWith(p) && w.length > p.length && entry(dict, w.slice(0, -p.length))) return w.slice(0, -p.length);
  for (const t of KO_ENDINGS) if (w.endsWith(t) && w.length > t.length) { const v = verb(w.slice(0, -t.length)); if (v) return v; }
  // 終声に付く語尾：갑니다 → 가다、간・갈 → 가다
  const polite = w.endsWith('니다') || w.endsWith('니까'), cut = polite ? w.slice(0, -2) : w, last = syl(cut.at(-1) || '');
  if (last && (polite ? last[2] === 17 : last[2] === 4 || last[2] === 8)) return verb(cut.slice(0, -1) + noFinal(cut.at(-1)));
  return '';
}

const KO_L = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const KO_V = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const KO_T = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
const KO_LINK = { 1: 'g', 4: 'n', 7: 'd', 8: 'r', 16: 'm', 17: 'b', 19: 's', 20: 'ss', 22: 'j', 23: 'ch', 24: 'k', 25: 't', 26: 'p', 27: '' }; // 次が母音で始まるとき、終声は次の音節の頭に移る
export function romanize(word) {
  const list = [...word].map(syl);
  return list.map((s, i) => {
    if (!s) return word[i];
    const next = list[i + 1], link = next && next[0] === 11 && s[2] in KO_LINK;
    const nasal = next && (next[0] === 2 || next[0] === 6) && { k: 'ng', t: 'n', p: 'm' }[KO_T[s[2]]]; // 합니다 → hamnida
    return KO_L[s[0]] + KO_V[s[1]] + (link ? KO_LINK[s[2]] : nasal || KO_T[s[2]]);
  }).join('');
}
function koWords(text, dict) {
  return segments('ko', text).filter((p) => p.isWordLike && /\p{Script=Hangul}/u.test(p.segment)).map((p) => {
    const key = koBase(p.segment, dict), [lv = 0, mean = ''] = key ? dict[key] : [];
    return { w: p.segment, at: p.index, base: key && key !== p.segment ? key : '', lv, mean, known: !!key, py: romanize(p.segment) };
  });
}

/* ---------- 共通 ---------- */
// 学習用の辞書にない語を、ほかの辞書で引くときの形。文に出た形を先に、元の形の候補を後に並べる
export function candidates(w, lang) {
  const out = [w];
  if (lang === 'en') {
    out[0] = w.toLowerCase().replace(/’/g, "'");
    for (const [tail, put] of EN_TAILS) {
      const stem = out[0].slice(0, -tail.length);
      if (out[0].endsWith(tail) && stem.length > 2) out.push(...(/([^aeiou])\1$/.test(stem) ? [stem.slice(0, -1)] : []), stem + put);
    }
  }
  if (lang === 'ko') {
    const hada = KO_HADA.find((t) => w.endsWith(t) && w.length > t.length), p = KO_PARTICLES.find((t) => w.endsWith(t) && w.length > t.length + 1);
    if (hada) out.push(`${w.slice(0, -hada.length)}하다`, w.slice(0, -hada.length));
    else if (p) out.push(w.slice(0, -p.length));
  }
  return [...new Set(out)];
}

const FIND = { zh: zhWords, ja: jaWords, en: enWords, ko: koWords };
export const supports = (lang) => Object.hasOwn(FIND, lang);

// 文を先頭から順に、単語（w）とそれ以外の文字（text）に分けて返す
export function tokens(text, lang, dict, tools = {}) {
  const out = [];
  let pos = 0;
  for (const x of FIND[lang](text, dict, tools)) {
    if (x.at > pos) out.push({ text: text.slice(pos, x.at) });
    out.push(x);
    pos = x.at + x.w.length;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

// 文の中に出た順に、重複を除いた単語だけを返す
export function lookup(text, lang, dict, tools) {
  const seen = new Set();
  return tokens(text, lang, dict, tools).filter((x) => x.w && !seen.has(x.base || x.w) && seen.add(x.base || x.w));
}
