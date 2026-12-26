/*
 * マイスターの塔 電工修行（第二種電気工事士の勉強ゲーム）用の受け口：週間リーグ
 *
 *  POST /api/dk/join  {id, sec, w:[前,中,後], icon, g?}  名前・アイコン・なかまコード（g：英数字4〜8文字、''で抜ける）
 *  POST /api/dk/day   {id, sec}                          勉強した日の印。日付はサーバーの時計で決める（1日1回、週5日まで点になる）
 *  POST /api/dk/start {id, sec}                          今週の10問（全員同じ）。何度呼んでも同じ問題
 *  POST /api/dk/send  {id, sec, wk, a:[10個の番号]}      採点はサーバーがする。1週に1回だけ
 *  POST /api/dk/board {id?, sec?, scope:'all'|'g'}       上位5人・自分・1つ上との差・みんなの電球・先週の自分
 *  運営：POST /api/admin {key, dk:'rank'} / {key, dk:'hide', id, hidden} / {key, dk:'reset', id}（今週の記録だけ消す）
 *
 *  得点＝テスト 正解×10（最大100）＋勉強した日×10（最大50）＋伸び（最大50）　合計 最大200
 *  伸び＝前回受けた週より増えた正解数×10。前回8問以上で下がらなければ20。はじめての週は0
 *  同じ点は同じ順位（早さは競わない）。週は毎週月曜15:00（日本時間）に切りかわる
 *
 *  ・識別IDと合言葉はマイスターの塔・塔2と共通。先に登録のあるIDは、その合言葉と同じでないと使えない
 *  ・塔の表（u）と塔2の表（mt2u）は読むだけで、書きこまない
 */
import { DKQ } from './denko_q.js';
const ID_RE = /^[0-9a-f]{24}$/;
const SEC_RE = /^[0-9a-f]{32}$/;
const G_RE = /^[A-Z0-9]{4,8}$/;
const CATS = ['sym', 'mat', 'dev', 'work', 'law', 'fig', 'theo'];
const TOP = 5;
const ANS = new Map(DKQ.map((q) => [q[0], q[2]]));
const int = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(+v || 0)));
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const dkDay = (now = Date.now()) => Math.floor((now + (9 - 15) * 3600e3) / 86400e3);
export const dkWeek = (now = Date.now()) => Math.floor((dkDay(now) + 3) / 7);
export const dkNext = (now = Date.now()) => ((dkWeek(now) + 1) * 7 - 3) * 86400e3 - (9 - 15) * 3600e3;
/* 週の10問：7分野から1問ずつ＋3問。週が変わると順に送るので、続けて同じ問題は出ない */
export function dkPick(wk) {
  const by = CATS.map((c) => DKQ.filter((q) => q[1] === c).map((q) => q[0]));
  const out = by.map((l) => l[wk % l.length]);
  for (let j = 0; j < 3; j++) { const l = by[(wk * 3 + j) % 7]; out.push(l[(wk + Math.floor(l.length / 2)) % l.length]); }
  return out;
}
export const dkGrow = (now, prev) => (prev == null || prev < 0 ? 0 : prev >= 8 && now >= prev ? 20 : Math.min(50, Math.max(0, now - prev) * 10));
const bits = (n) => { let c = 0; for (; n; n &= n - 1) c++; return c; };
const COL = '((CASE WHEN r.sc < 0 THEN 0 ELSE r.sc * 10 END) + MIN(r.dn, 5) * 10 + r.gr)';

export const DenkoMixin = {
  dkInit() {
    if (this.dkReady) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS dku (id TEXT PRIMARY KEY, sec TEXT NOT NULL, w TEXT NOT NULL DEFAULT '[]', icon TEXT NOT NULL DEFAULT '',
      g TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0, made INTEGER NOT NULL DEFAULT 0, upd INTEGER NOT NULL DEFAULT 0)`);
    /* sc＝正解数（-1は未受験） days＝勉強した日のビット dn＝その数 gr＝伸びの点 */
    this.sql.exec(`CREATE TABLE IF NOT EXISTS dkr (wk INTEGER NOT NULL, id TEXT NOT NULL, sc INTEGER NOT NULL DEFAULT -1, days INTEGER NOT NULL DEFAULT 0,
      dn INTEGER NOT NULL DEFAULT 0, gr INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (wk, id))`);
    this.dkReady = true;
  },

  async dkAuth(b) {
    if (!ID_RE.test(b.id || '') || !SEC_RE.test(b.sec || '')) return { err: 'bad id' };
    const h = await sha('mt:' + b.sec); /* 塔・塔2と同じ形 */
    this.mt2Init();
    for (const t of ['dku', 'u', 'mt2u']) {
      const r = this.sql.exec(`SELECT sec FROM ${t} WHERE id=?`, b.id).toArray()[0];
      if (r && r.sec !== h) return { err: 'auth' };
    }
    return { h, r: this.sql.exec('SELECT * FROM dku WHERE id=?', b.id).toArray()[0] || null };
  },

  dkRow(wk, id) { return this.sql.exec('SELECT sc, days, dn, gr FROM dkr WHERE wk=? AND id=?', wk, id).toArray()[0] || null; },

  async dkRoute(path, request, json) {
    this.dkInit();
    if (request.method !== 'POST') return json({ err: 'method' }, 405);
    const b = await request.json().catch(() => ({})), now = Date.now(), wk = dkWeek(now), op = path.slice('/api/dk/'.length);
    const anon = op === 'board' && !b.id;
    const a = anon ? { r: null } : await this.dkAuth(b);
    if (a.err) return json({ err: a.err }, 403);

    if (op === 'join') {
      const w = (Array.isArray(b.w) ? b.w : []).slice(0, 3).map((n) => int(n, 0, 999));
      if (w.length !== 3) return json({ err: 'name' }, 400);
      const icon = String(b.icon || '').replace(/[^a-z0-9]/g, '').slice(0, 16);
      let g = a.r ? a.r.g : '';
      if (b.g != null) { g = String(b.g).toUpperCase(); if (g && !G_RE.test(g)) return json({ err: 'code' }, 400); }
      if (a.r) this.sql.exec('UPDATE dku SET w=?, icon=?, g=?, upd=? WHERE id=?', JSON.stringify(w), icon, g, now, b.id);
      else this.sql.exec('INSERT INTO dku (id, sec, w, icon, g, made, upd) VALUES (?,?,?,?,?,?,?)', b.id, a.h, JSON.stringify(w), icon, g, now, now);
      return json({ ok: true, g });
    }
    if (op === 'board') return json(this.dkBoard(wk, now, a.r, b.scope === 'g'));
    if (!a.r) return json({ err: 'join' }, 404);

    if (op === 'day') {
      const bit = 1 << (((dkDay(now) + 3) % 7) + 0), r = this.dkRow(wk, b.id), days = (r ? r.days : 0) | bit;
      if (!r) this.sql.exec('INSERT INTO dkr (wk, id, days, dn, t) VALUES (?,?,?,?,?)', wk, b.id, days, bits(days), now);
      else if (days !== r.days) this.sql.exec('UPDATE dkr SET days=?, dn=? WHERE wk=? AND id=?', days, bits(days), wk, b.id);
      return json({ ok: true, dn: bits(days) });
    }
    if (op === 'start') {
      const r = this.dkRow(wk, b.id);
      return json({ wk, q: dkPick(wk), end: dkNext(now), done: !!(r && r.sc >= 0) });
    }
    if (op === 'send') {
      if (int(b.wk, 0, 1e6) !== wk) return json({ err: 'week' }, 409);
      const r = this.dkRow(wk, b.id);
      if (r && r.sc >= 0) return json({ err: 'done', sc: r.sc }, 409);
      if (!Array.isArray(b.a) || b.a.length !== 10) return json({ err: 'answers' }, 400);
      const ok = dkPick(wk).map((id, i) => Number.isInteger(b.a[i]) && b.a[i] === ANS.get(id)), sc = ok.filter(Boolean).length;
      const p = this.sql.exec('SELECT sc FROM dkr WHERE id=? AND wk<? AND sc>=0 ORDER BY wk DESC LIMIT 1', b.id, wk).toArray()[0];
      const gr = dkGrow(sc, p ? p.sc : null);
      this.sql.exec('INSERT INTO dkr (wk, id, sc, gr, t) VALUES (?,?,?,?,?) ON CONFLICT(wk, id) DO UPDATE SET sc=excluded.sc, gr=excluded.gr, t=excluded.t', wk, b.id, sc, gr, now);
      this.sql.exec('DELETE FROM dkr WHERE wk < ?', wk - 60); /* 1年より前の記録は残さない */
      return json({ ok: true, sc, gr, marks: ok });
    }
    return json({ err: 'not found' }, 404);
  },

  dkBoard(wk, now, u, useG) {
    const g = useG && u && u.g ? u.g : '', cond = 'r.wk = ? AND u.hidden = 0' + (g ? ' AND u.g = ?' : ''), arg = (k) => (g ? [k, g] : [k]);
    const from = `FROM dkr r JOIN dku u ON u.id = r.id WHERE ${cond}`;
    const rankOf = (k, pt) => this.sql.exec(`SELECT COUNT(*) AS c ${from} AND ${COL} > ?`, ...arg(k), pt).toArray()[0].c + 1;
    const rows = this.sql.exec(`SELECT r.id AS id, u.w AS w, u.icon AS icon, ${COL} AS pt ${from} ORDER BY pt DESC, r.id LIMIT ?`, ...arg(wk), TOP).toArray();
    const list = rows.map((r) => ({ n: 1 + rows.filter((x) => x.pt > r.pt).length, w: JSON.parse(r.w || '[]'), icon: r.icon, tag: r.id.slice(-4), pt: r.pt, me: (u && r.id === u.id) || undefined }));
    const s = this.sql.exec(`SELECT COUNT(*) AS c, COALESCE(SUM(MIN(r.dn, 5)), 0) AS d ${from}`, ...arg(wk)).toArray()[0];
    const goal = Math.max(7, s.c * 3); /* 1人あたり週3日で、7つの電球がぜんぶつく */
    const out = { wk, end: dkNext(now), scope: g ? 'g' : 'all', g: u ? u.g : '', joined: !!u, list, total: s.c, all: { days: s.d, goal, lamps: Math.min(7, Math.floor((s.d * 7) / goal)) }, me: null, last: null };
    if (u) {
      const r = this.dkRow(wk, u.id), pts = (x) => (x.sc < 0 ? 0 : x.sc * 10) + Math.min(x.dn, 5) * 10 + x.gr;
      if (r) {
        const pt = pts(r), up = this.sql.exec(`SELECT MIN(${COL}) AS p ${from} AND ${COL} > ?`, ...arg(wk), pt).toArray()[0].p;
        out.me = { n: u.hidden ? 0 : rankOf(wk, pt), pt, sc: r.sc, dn: r.dn, gr: r.gr, up: up == null ? 0 : up - pt };
      }
      const l = this.dkRow(wk - 1, u.id);
      if (l) out.last = { n: u.hidden ? 0 : rankOf(wk - 1, pts(l)), pt: pts(l), sc: l.sc };
    }
    return out;
  },

  dkAdmin(b, json) {
    this.dkInit();
    const wk = dkWeek(), id = ID_RE.test(b.id || '') ? b.id : '';
    if (b.dk === 'rank') {
      const list = this.sql.exec(`SELECT u.id AS id, u.w AS w, u.icon AS icon, u.g AS g, u.hidden AS hidden, COALESCE(r.sc, -1) AS sc, COALESCE(r.dn, 0) AS dn, COALESCE(r.gr, 0) AS gr
        FROM dku u LEFT JOIN dkr r ON r.id = u.id AND r.wk = ? ORDER BY (MAX(COALESCE(r.sc, 0), 0) * 10 + MIN(COALESCE(r.dn, 0), 5) * 10 + COALESCE(r.gr, 0)) DESC, u.upd DESC LIMIT 200`, wk).toArray();
      return json({ wk, end: dkNext(), list });
    }
    if (!id) return json({ err: 'id' }, 400);
    if (b.dk === 'hide') return json({ ok: true, n: this.sql.exec('UPDATE dku SET hidden=? WHERE id=?', b.hidden === false ? 0 : 1, id).rowsWritten });
    if (b.dk === 'reset') return json({ ok: true, n: this.sql.exec('DELETE FROM dkr WHERE wk=? AND id=?', wk, id).rowsWritten });
    return json({ err: 'op' }, 400);
  },
};
