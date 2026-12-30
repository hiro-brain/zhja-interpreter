// Soniox との接続。WebSocket と同じように使えて、次の2つが加わる。
//   1. 黙って切れたことに気づく … 5秒ごとに ping を送り、返事が遅れたら切れたとみなす
//   2. 途中から再開する … 送った音声を、届いたと分かるまで持っておく。切れたらつなぎ直し、届いていない分から送る。
//      同じ会話の続きになるので、文字は抜けず、話す人の番号も変わらない
// 仕様：https://docs.soniox.com/stt/rt/stream-reconnect.mdx と https://docs.soniox.com/stt/rt/connection-keepalive.mdx
// onstate(true) は、最初の返事が来たとき・再開できたとき。onstate(false) は、切れたとき。
// 再開できないとき（時間切れ・断られた）は onclose を呼ぶ。rest() で、まだ訳されていない音声を受け取り、新しい接続で送る
export const TIMES = { tick: 500, ping: 5000, late: 5000, first: 10000, dial: 8000, again: 1000, resume: 25000 };
const BYTES_PER_MS = 32; // 16kHz・16bit

export class Link {
  readyState = 0; onopen = null; onmessage = null; onclose = null; onstate = null;
  #ws = null; #host; #protocols; #plain; #live = false; #started = false; #over = false; #answered = false;
  #count = 0; #kept = []; #sentMs = 0; #doneMs = 0;      // 送った数（ping と最初の設定は数えない）、まだ捨てられない分、送った長さ、文字になった長さ
  #token = ''; #url = ''; #seq = 0;                      // 再開に使う合い言葉と行き先、受け取った最後の番号
  #ping = null; #pingId = 0; #pingAt = 0; #since = 0; #lostAt = 0; #seen = Date.now(); #timer; #wait = 0;

  // plain … ping も再開も使わない（サーバーが断ったとき）
  constructor(url, protocols, plain = false) {
    this.#host = new URL(url).host; this.#protocols = protocols; this.#plain = plain;
    this.#dial(url);
    this.#timer = setInterval(() => this.#tick(), TIMES.tick);
  }

  send(data) {
    if (!this.#started) { this.#started = true; this.#ws?.send(data); if (this.#plain) this.#heard(); else this.#sendPing(); return; } // 最初の1通は設定。すぐに ping を送り、返事が来たら始まったと分かる
    if (typeof data !== 'string') this.#sentMs += data.byteLength / BYTES_PER_MS;
    if (!this.#plain) this.#kept.push({ n: ++this.#count, data, end: this.#sentMs });
    if (this.#live) this.#ws.send(data);
  }
  close() { this.#finish(); this.#drop(1000); } // 1000 なら、サーバー側もすぐに終わる
  get live() { return this.#live; }
  rest() { return this.#kept.filter((k) => typeof k.data !== 'string' && k.end > this.#doneMs).map((k) => k.data); }

  #dial(url, first) {
    const ws = this.#ws = new WebSocket(url, this.#protocols);
    this.#since = Date.now(); this.#ping = null;
    ws.onopen = () => {
      if (ws !== this.#ws) return;
      if (first) return ws.send(JSON.stringify(first));
      this.#live = true; this.readyState = 1; this.onopen?.();
    };
    ws.onmessage = (ev) => { if (ws === this.#ws) this.#got(ev); };
    ws.onclose = () => { if (ws === this.#ws) this.#lost(); };
  }

  #got(ev) {
    const m = JSON.parse(ev.data);
    if (this.#ping) this.#ping.at = Date.now(); // 何か届いているうちは、切れていない
    if (m.type === 'pong') {
      this.#heard();
      if (this.#ping?.id === m.id) { this.#forget(this.#ping.n); this.#ping = null; }
      return;
    }
    if (m.type === 'reconnect') {
      if (new URL(m.reconnect_url).host === this.#host) { this.#token = m.reconnect_token; this.#url = m.reconnect_url; } // キーを送る相手は、いつものサーバーだけ
      return this.#heard();
    }
    if (m.type === 'reconnected') {
      this.#token = m.reconnect_token; this.#lostAt = 0; this.#live = true;
      for (const k of this.#kept) if (k.n > m.last_request) this.#ws.send(k.data);
      this.#forget(m.last_request);
      this.onstate?.(true);
      return;
    }
    if (this.#lostAt && m.error_code) return this.#end(); // 再開を断られた。新しくつなぐ
    if (!m.error_code) this.#heard();
    if (m.seq) this.#seq = m.seq;
    if (m.total_audio_proc_ms) this.#doneMs = m.total_audio_proc_ms;
    if (m.error_code || m.finished) this.#over = true;
    this.onmessage?.(ev);
  }

  // n 番まで届いた。ただし、届いても文字になる前に切れると失われるので、文字になるまでは持っておく（長くて15秒）
  #forget(n) { this.#kept = this.#kept.filter((k) => k.n > n || (typeof k.data !== 'string' && k.end > Math.max(this.#doneMs, this.#sentMs - 15000))); }
  #heard() { if (!this.#answered) { this.#answered = true; this.onstate?.(true); } }
  #sendPing() {
    this.#pingAt = Date.now();
    this.#ping = { id: ++this.#pingId, at: this.#pingAt, n: this.#count };
    this.#ws?.send(JSON.stringify({ type: 'ping', id: this.#pingId }));
  }

  #tick() {
    const now = Date.now(), slept = now - this.#seen > TIMES.tick + 2000;
    this.#seen = now;
    if (slept) { this.#since = now; if (this.#ping) this.#ping.at = now; } // 画面が休んでいた。返事は届いていて、まだ読んでいないだけかもしれない
    if (!this.#ws) return;
    if (!this.#live) { if (now - this.#since > (this.#lostAt ? TIMES.late : TIMES.dial)) this.#lost(); return; }
    if (this.#plain || !this.#started || this.#over) return;
    if (this.#ping) { if (now - this.#ping.at > (this.#answered ? TIMES.late : TIMES.first)) this.#lost(); return; }
    if (now - this.#pingAt >= TIMES.ping) this.#sendPing();
  }

  // 切れた。再開できるなら、同じ会話の続きにつなぎ直す
  #lost() {
    this.#drop(4000); // 1000 で閉じると、サーバー側で会話が終わってしまう
    if (this.#over || !this.#token) return this.#end();
    const now = Date.now(), first = !this.#lostAt;
    if (first) { this.#lostAt = now; this.onstate?.(false); }
    if (now - this.#lostAt > TIMES.resume) return this.#end();
    this.#wait = setTimeout(() => this.#dial(this.#url, { type: 'reconnect', reconnect_token: this.#token, last_seq: this.#seq }), first ? 0 : TIMES.again);
  }
  #drop(code) {
    const ws = this.#ws;
    this.#ws = null; this.#live = false;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(code); } catch {} }
  }
  #finish() { clearInterval(this.#timer); clearTimeout(this.#wait); this.readyState = 3; }
  #end() { this.#finish(); this.#drop(4000); this.onclose?.(); }
}
