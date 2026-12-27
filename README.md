# 中日通訳

日本語と中国語を自動で聞き分け、訳を表示し続ける個人用サイト。
公開先は Vercel、音声認識と翻訳は Soniox（stt-rt-v6）。

## 公開手順（コードがGitHubにある状態から。スマホだけで可能）

1. **Soniox**：https://console.soniox.com で登録し、支払い方法を設定する。
   「API keys」→「Create API key」で、次の2つの権限だけを付けて発行し、控える（表示は一度だけ）。
   - Temporary API keys
   - Speech-to-text, real-time
2. **Vercel**：https://vercel.com/new にGitHubアカウントでログインし、`zhja-interpreter` を Import する。
3. 同じ画面の **Environment Variables** に2つ入れて Deploy を押す。

   | 名前 | 値 |
   |---|---|
   | `SONIOX_API_KEY` | 手順1のキー |
   | `APP_PASSCODE` | 自分で決める合言葉（12文字以上。短いと動かない） |

4. 発行されたURL（Production の `….vercel.app`）をiPhoneのSafariで開き、合言葉を入れて再生ボタン（▶）を押す。
5. 共有ボタン →「ホーム画面に追加」。ホーム画面版では合言葉をもう一度聞かれることがある。

環境変数をあとから変えたときは、Vercelの Deployments から Redeploy が必要。

## 自動で止まる条件

- 画面をロックした、別のアプリに移った（iPhone）
- 10分間発話がない
- 1回の接続が2時間に達した

## データの扱い

- 音声はブラウザからSonioxへ直接送られる。Vercelは通らない。
- 会話の文字はどこにも保存しない。ページを閉じると消える。残すときは「設定」→「全文をコピー」を使う。
- 合言葉、表示設定、登録した用語は、その端末のブラウザに保存する。用語は開始時にSonioxへ送る。
- APIキーはサーバー側だけにある。ブラウザには60秒・1回限りの一時キーを渡す。

## 構成

- `api/token.js`：合言葉の確認と一時キーの発行
- `public/app.js`：録音、接続、表示
- `public/transcript.js`：原文と訳文の振り分け
- `public/vendor/pinyin-pro.mjs`：ピンイン変換（pinyin-pro 3.29.5、MIT）
- `public/worklet.js`：音声の変換（16kHz PCM）
