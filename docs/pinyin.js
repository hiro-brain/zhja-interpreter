// 中国語の文に、1文字ごとの読み（ピンイン）を付ける。
// pinyin-pro は軽声（péngyou の you）と儿化（nǎr）をほとんど付けず、「项目的」の 的 なども読み違えるので、ここで直す。
// 直すのは、辞書で読みが1つに決まるものだけ。どちらでもよい読み（后面・精神など）には触らない
import { pinyin as raw } from './vendor/pinyin-pro.mjs';

// 最後の字を軽声で読む語
const SOFT = new Set(`爱人 巴掌 帮手 包袱 包涵 比方 扁担 玻璃 苍蝇 柴火 窗户 凑合 耷拉 打扮 打发 打听 耽搁 耽误 灯笼 提防 点心 嘟囔 对付 队伍 福气 甘蔗 告诉 功夫 姑娘 故事 寡妇 怪物 关系 官司 罐头 规矩 闺女 和尚 核桃 厚道 糊涂 活泼 火候 伙计 护士 机灵 记号 记性 架势 嫁妆 将就 交情 叫唤 教训 戒指 客气 窟窿 快活 困难 阔气 老实 老爷 篱笆 厉害 利落 利索 连累 粮食 骆驼 麻烦 麻利 马虎 码头 忙活 眉毛 媒人 苗条 名堂 名字 明白 脑袋 念叨 奴才 朋友 脾气 屁股 葡萄 欺负 清楚 热闹 商量 上司 烧饼 牲口 石榴 时候 使唤 事情 收拾 舒服 舒坦 疏忽 爽快 算计 岁数 太太 太阳 特务 挑剔 铁匠 妥当 唾沫 晚上 味道 稳当 稀罕 下巴 先生 乡下 消息 笑话 谢谢 心里 心思 秀才 秀气 学生 衙门 眼睛 秧歌 养活 妖精 夜里 意思 应付 冤枉 月亮 云彩 运气 在乎 早上 张罗 帐篷 招呼 招牌 照顾 芝麻 值得 主意 壮实 自在 忽悠 身上 地上 前边 后边 里边 外边 上边 下边 左边 右边 地方 东西 多少`.split(' '));
// 読みをそのまま決める語。上の語の並びが、別の語の一部になっているときのよけ方も、ここに書く
const FIXED = Object.fromEntries(`谁 shéi|粘贴 zhān tiē|心脏 xīn zàng|油炸 yóu zhá|抽空 chōu kòng|种草 zhòng cǎo|内卷 nèi juǎn|干嘛 gàn má|东西方 dōng xī fāng|东西部 dōng xī bù|东西南北 dōng xī nán běi|东西向 dōng xī xiàng|地方政府 dì fāng zhèng fǔ|地方特色 dì fāng tè sè|地方法 dì fāng fǎ|地方性 dì fāng xìng|地方税 dì fāng shuì|地方台 dì fāng tái|地方菜 dì fāng cài|自由自在 zì yóu zì zài|大学生活 dà xué shēng huó|先生产 xiān shēng chǎn|学生活动 xué sheng huó dòng|学生活 xué shēng huó|大学生 dà xué shēng|中学生 zhōng xué shēng|小学生 xiǎo xué shēng|留学生 liú xué shēng|当地方言 dāng dì fāng yán|舍不得 shě bu de|舍得 shě de|还给 huán gěi|还钱 huán qián|还书 huán shū|还款 huán kuǎn|还债 huán zhài|还我 huán wǒ|还你 huán nǐ|还您 huán nín|还他 huán tā|还她 huán tā`.split('|').map((l) => { const [w, ...r] = l.split(' '); return [w, r]; }));
// 前後の字で決まる読み：[探す形, 読み]。形に合った1文字だけを直す
const RULES = [
  [/(?<=[项题节科账栏书数曲剧面耳盲瞩夺醒注双头品条名纲]目)的/g, 'de'],
  [/(?<=\p{Script=Han})(?<![女男电原分量粒中质离因王太公才君孔孟庄老弟父母亲学游莲瓜松精卵天棋鱼赤逆长次养义独生贵臣浪荀墨朱夫核双光孝])子(?![女弹孙宫弟夜集项系午公])/gu, 'zi'],
  [/(?<=[个名位])子(?=女)/g, 'zǐ'],
  [/(?<=\p{Script=Han})(?<![女婴幼孤胎少育宠健男妻小产患病托弃生])儿(?![子童女歌科媳孙戏化时])/gu, 'r'],
  [/(?<=\1(.)|[兴真力快心静然速意动情极好利单易底全断步样般似续气明楚细格常确由服慌奋泼福貌怪切密度强烈决定愿觉效]|永远|明白|充分|十分)地(?=\p{Script=Han})(?![方上下区面铁点图址位球板毯理带段名瓜震道主基形势质中善])/gu, 'de'], // 慢慢地走
  [/(?<=[我你您他她它们咱谁就还也都总非须])得(?=\p{Script=Han})(?![到了意奖知出分病罪体益逞])/gu, 'děi'], // 我得走了
  [/(?<![一二三四五六七八九十百千万两几这那哪每半整船0-9])只|(?<=[这那])只(?=[是能有会要好想不])/g, 'zhǐ'], // 数える「一只」だけが zhī
  [/(?<![这那哪几各一二两三四五六七八九十百千多每某另此数品物人])种(?=[了着过植树花菜地田草下庄粮果稻满])/g, 'zhòng'], // 种花
  [/长(?=[得成出大高胖满])/g, 'zhǎng'],
  [/(?<![请指求讨赐受领])教(?=[我你您他她它咱书]|大家|孩子|学生|小朋友|中文|日语|汉语|英语|日文|英文)/g, 'jiāo'],
  [/(?<=[有没])空(?![间调气白洞军港姐虚中着])/g, 'kòng'],
  [/(?<=[天周月个])假(?![如设装货冒的])/g, 'jià'],
  [/(?<=(.))不(?=\1)/gu, 'bu'], // 是不是
  [/(?<=[对看瞧差来去忍舍怪说了受用免少巴恨想吃买听拿记做抓管靠忘睡坐走进回找写读学认住])不(?=[起及住得定了着上下到懂见动开完惯清多])(?!了解|起床|开[心会车]|上[班课学]|下[雨雪班课]|见面|多[说久])/g, 'bu'], // 看不懂
  [/(?<=[看听说吃买找做走跑写读学长睡起来过用记懂住玩穿坐站飞唱跳笑哭觉]|[舍怪恨巴了]不)得(?=\p{Script=Han}|$)/gu, 'de'], // 看得见、跑得快、舍不得
];
const MAX = 4, plain = (s) => s.normalize('NFD').replace(/[\u0300\u0301\u0304\u030c]/g, '').normalize('NFC'); // 声調の印だけを外す（ü の点は残す）

function readings(text) {
  const chars = [...text], read = raw(text, { type: 'array' });
  if (read.length !== chars.length) return read; // 数が合わないときは、ずらさないように、何もしない
  const at = []; // 文字列の中の位置 → 何文字目か
  chars.forEach((c, i) => { for (let k = 0; k < c.length; k++) at.push(i); });
  for (const [re, py] of RULES) for (const m of text.matchAll(re)) read[at[m.index]] = py;
  for (let i = 0; i < chars.length; i++) {
    for (let n = Math.min(MAX, chars.length - i); n > 0; n--) { // 長い語を先に
      const w = chars.slice(i, i + n).join(''), fixed = Object.hasOwn(FIXED, w) && FIXED[w];
      if (fixed) fixed.forEach((x, k) => { read[i + k] = x; }); else if (SOFT.has(w)) read[i + n - 1] = plain(read[i + n - 1]); else continue;
      i += n - 1;
      break;
    }
  }
  return read;
}

// type: 'array' なら1文字ごとの並び、なければ空白でつないだ文字列（儿化は前の音に付ける）
export function pinyin(text, { type } = {}) {
  const read = readings(text);
  return type === 'array' ? read : read.join(' ').replace(/(\p{L}) r(?=\s|$)/gu, '$1r');
}
