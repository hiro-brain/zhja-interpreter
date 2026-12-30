// 学習用の辞書（dict-*.js）に意味がない単語を調べる。
//   1. 端末に配る公開辞書（open/）… 意味は、英語の単語なら日本語、中国語・日本語の単語なら英語
//   2. ネットの辞書（Wiktionary）… 押した単語だけを送る。会話の文は送らない
import { candidates } from './words.js?v=20261231c';

const OPEN = { zh: 'CC-CEDICT', en: 'EJDict', ja: 'JMdict' };
const OPEN_LANG = { zh: 'en', en: 'ja', ja: 'en' };
export const shardOf = (w) => (w.charCodeAt(0) * 31 + (w.charCodeAt(1) || 0)) % 64; // tools/build_open_dict.py と同じ

// 見つかれば { mean, from, lang }。なければ null
export async function openLookup(w, lang) {
  if (!OPEN[lang]) return null;
  for (const c of candidates(w, lang)) {
    const { default: part } = await import(`./open/${lang}/${shardOf(c)}.js?v=20261231c`);
    if (Object.hasOwn(part, c)) return { mean: named(c, w, part[c]), from: OPEN[lang], lang: OPEN_LANG[lang] };
  }
  return null;
}
const named = (c, w, mean) => (c === w.toLowerCase() ? mean : `${c}: ${mean}`); // 元の形で見つけたときは、その形を添える

/* ---------- Wiktionary ---------- */
// 日本語の単語は中国語版で、ほかは日本語版で引く
const site = (lang) => (lang === 'ja' ? 'zh' : 'ja');
const SECTION = { zh: /^(中国語|中國語|官話|普通話)$/, en: /^英語$/, ko: /^(朝鮮語|韓国語|韓國語)$/, ja: /^(日語|日语)$/ };
const PART = /^(固有名詞|代名詞|名詞|自動詞|他動詞|助動詞|動詞|形容動詞|形容詞|副詞|助詞|介詞|前置詞|接続詞|連詞|感動詞|間投詞|嘆詞|数詞|量詞|助数詞|冠詞|接頭辞|接尾辞|成句|熟語|慣用句|連語|名词|动词|形容词|副词|助词|专有名词|片語|短語)/;

// 記事の本文（見出しは「== 中国語 ==」の形）から、その言語の意味を3つまで取り出す
export function parseEntry(text, lang) {
  const out = [];
  let here = false, part = false, paras = 0, fresh = true;
  for (const raw of text.split('\n')) {
    const line = raw.trim(), head = line.match(/^(=+)\s*(.*?)\s*\1$/);
    if (head) {
      const title = head[2].replace(/\s*[:：].*$/, '');
      if (head[1].length <= 2) { here = SECTION[lang].test(title); part = false; } else part = here && PART.test(title);
      paras = 0; fresh = true;
      continue;
    }
    if (!line) { fresh = true; continue; }
    const first = fresh;
    if (fresh) { paras++; fresh = false; }
    if (!part || paras < 2) continue; // 最初の段落は見出し語と読み
    if (lang === 'ja' && (!first || /[\u3041-\u30fa]/.test(line))) continue; // 中国語版は用例が混ざる。意味は中国語なので、かなのある行は用例
    if (/^[<＜*]|^(類義語|対義語|関連語|同義詞|反義詞|用例|参照)/.test(line)) continue;
    const mean = line.replace(/^[（(][^）)]*[）)]\s*(?=\S)/, '').replace(/[。.]$/, '').trim();
    if (mean && !out.includes(mean)) out.push(mean.length > 60 ? `${mean.slice(0, 59)}…` : mean);
    if (out.length === 3) break;
  }
  return out.join('・');
}

const seen = new Map(); // 同じ単語を何度も問い合わせない
// 見つかれば { mean, from, lang }、載っていなければ null。つながらなければ例外
export async function netLookup(w, lang) {
  const id = `${lang}:${w}`;
  if (seen.has(id)) return seen.get(id);
  let hit = null;
  for (const c of candidates(w, lang).slice(0, 3)) {
    const q = new URLSearchParams({ action: 'query', prop: 'extracts', explaintext: 1, redirects: 1, format: 'json', formatversion: 2, origin: '*', titles: c });
    const r = await fetch(`https://${site(lang)}.wiktionary.org/w/api.php?${q}`, { signal: AbortSignal.timeout(6000), credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!r.ok) throw new Error(`wiktionary ${r.status}`);
    const mean = parseEntry((await r.json()).query?.pages?.[0]?.extract || '', lang);
    if (mean) { hit = { mean: named(c, w, mean), from: 'Wiktionary', lang: lang === 'ja' ? 'zh-Hans' : 'ja' }; break; }
  }
  seen.set(id, hit);
  return hit;
}
