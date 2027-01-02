import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import {
  computeBalances, computeBreakdown, splitExpense, settleAuto, settleHub,
} from './settle.js';

const app = document.getElementById('app');
const CURRENCIES = ['JPY', 'USD', 'EUR', 'KRW', 'TWD', 'CNY', 'HKD', 'THB', 'SGD', 'GBP', 'AUD', 'PHP', 'VND'];

const state = {
  gid: null,      // 開いているグループID
  me: null,       // 自分のメンバーID
  db: null,       // Supabaseクライアント
  data: null,     // 読み込んだデータ一式
  tab: 'expenses',
  view: null,     // 開いている入力画面 { type: 'expense', id }
  busy: false,
};

/* ---------- 小さな道具 ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const yen = (n) => `${Math.round(Number(n) || 0).toLocaleString('ja-JP')}円`;
const fmtTime = (s) => new Date(s).toLocaleString('ja-JP', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const today = () => new Date().toLocaleDateString('sv-SE');
const minutesText = (m) => (m >= 1440 ? `${Math.round(m / 1440)}日` : m >= 60 ? `${Math.round(m / 60)}時間` : `${m}分`);

const localDate = (ts) => new Date(ts).toLocaleDateString('sv-SE');

// 最近開いたグループ（この端末だけに保存）
function recentGroups() {
  try { return JSON.parse(lsGet('recent') || '[]'); } catch { return []; }
}
function rememberGroup(id, name, done = false) {
  const list = recentGroups().filter((g) => g.id !== id);
  list.unshift({ id, name, at: Date.now(), done });
  lsSet('recent', JSON.stringify(list.slice(0, 20)));
}
function forgetGroup(id) {
  lsSet('recent', JSON.stringify(recentGroups().filter((g) => g.id !== id)));
}

// 1人あたりの金額。割り切れないときは「3,333〜3,334円」のように幅で出す
function perPerson(total, n) {
  if (!n) return '';
  const t = Math.round(Number(total) || 0);
  const base = Math.floor(t / n);
  if (t % n === 0) return yen(base);
  return `${base.toLocaleString('ja-JP')}〜${yen(base + 1)}`;
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// LINEの中のブラウザでは保存が使えないことがあるので、失敗しても止まらないようにする
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* 無視 */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* 無視 */ } }

let toastTimer;
function toast(msg, action) {
  const el = document.getElementById('toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="toast-btn">${esc(action.label)}</button>` : ''}`;
  el.hidden = false;
  el.onclick = action ? (ev) => {
    if (!ev.target.closest('.toast-btn')) return;
    el.hidden = true;
    action.fn();
  } : null;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 6000 : 3000);
}

// 削除したあとに「元に戻す」付きの通知を出す（ログの記録から戻す）
function offerUndo(deletedId, msg) {
  const l = state.data.logs.find((x) => x.action === 'DELETE' && x.detail?.id === deletedId);
  if (!l) return toast(msg);
  toast(msg, { label: '元に戻す', fn: () => run(() => restoreFromLog(l.id, true)) });
}

// 確認のダイアログ（ブラウザの確認ダイアログは、設定や回数でブロックされることがあるので使わない）
function askConfirm(message, { ok = 'OK', danger = false } = {}) {
  if (window.__testConfirm) return window.__testConfirm(message);
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'confirm-overlay';
    wrap.innerHTML = `
      <div class="confirm-card" role="dialog" aria-modal="true">
        <p class="confirm-msg"></p>
        <div class="confirm-btns">
          <button type="button" class="btn ghost" data-r="0">キャンセル</button>
          <button type="button" class="btn ${danger ? 'danger-fill' : 'primary'}" data-r="1"></button>
        </div>
      </div>`;
    wrap.querySelector('.confirm-msg').textContent = message;
    wrap.querySelector('[data-r="1"]').textContent = ok;
    const done = (v) => { wrap.remove(); resolve(v); };
    wrap.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-r]');
      if (b) done(b.dataset.r === '1');
      else if (ev.target === wrap) done(false);
    });
    document.body.appendChild(wrap);
    wrap.querySelector('[data-r="1"]').focus();
  });
}

// 変更・削除が本当に反映されたかを確かめる。
// データベースの制限で弾かれたときは、エラーにならず「0件」になるため
async function mutate(query) {
  const data = await check(query.select('id'));
  if (!data || data.length === 0) throw new Error('NOT_APPLIED');
  return data;
}

// 入力画面などを開いている間は、後ろの画面を固定する（閉じたら元の位置に戻す）
let lockedY = null;
function syncScrollLock() {
  const open = !!document.querySelector('.sheet, .confirm-overlay');
  const b = document.body;
  if (open && lockedY === null) {
    lockedY = window.scrollY;
    b.style.position = 'fixed';
    b.style.top = `-${lockedY}px`;
    b.style.left = '0';
    b.style.right = '0';
  } else if (!open && lockedY !== null) {
    const y = lockedY;
    lockedY = null;
    b.style.position = '';
    b.style.top = '';
    b.style.left = '';
    b.style.right = '';
    window.scrollTo(0, y);
  }
}
// 画面の中身が入れ替わるたびに確かめる
new MutationObserver(syncScrollLock).observe(document.body, { childList: true, subtree: true });

async function check(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

// ボタン操作をまとめて実行し、エラーは画面に出す
async function run(fn) {
  if (state.busy) return;
  state.busy = true;
  try {
    await fn();
  } catch (err) {
    console.error(err);
    if (err?.message === 'NOT_APPLIED') {
      // 弾かれた理由が「ログインが切れている」かどうかを確かめる
      let who = null;
      try { who = (await state.db.rpc('whoami')).data; } catch { /* 無視 */ }
      if (state.me && !who) {
        logout('ログインが切れていたため、変更できませんでした。もう一度、自分の名前を選んで暗証番号を入れてください。');
        try { await load(); } catch { /* 無視 */ }
        render();
      } else {
        toast('変更できませんでした。ほかの人が先に削除・変更した可能性があるので、最新の状態にしました');
        state.view = null;
        try { await refresh(); } catch { /* 無視 */ }
      }
    } else if (/row-level security|not_logged_in/i.test(err?.message || '')) {
      // 暗証番号のリセットなどで、ログインが切れていた
      logout('ログインが切れていたため、保存できませんでした。もう一度、自分の名前を選んで暗証番号を入れてください。');
      try { await load(); } catch { /* 無視 */ }
      render();
    } else if (/duplicate|unique|foreign key/i.test(err?.message || '')) {
      // ほかの人と同時に同じものを操作した
      toast('ほかの人と同時に操作したため、最新の状態に更新しました。もう一度確認してください');
      state.view = null;
      try { await refresh(); } catch { /* 無視 */ }
    } else {
      toast(err?.message ? `エラー：${err.message}` : 'エラーが発生しました');
    }
  } finally {
    state.busy = false;
  }
}

function makeClient(gid, me, token) {
  const headers = { 'x-group-id': gid };
  if (me) headers['x-member-id'] = me;
  if (token) headers['x-member-token'] = token; // 暗証番号でログインしたときの合い鍵
  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { headers },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

const tokenKey = () => `tok:${state.gid}`;

// ログイン状態を消して、名前を選ぶ画面に戻す
function logout(reason) {
  lsDel(`me:${state.gid}`);
  lsDel(tokenKey());
  state.me = null;
  state.view = null;
  state.pick = null;
  state.db = makeClient(state.gid, null, null);
  state.logoutReason = reason || '';
}

// 共有用のURL。LINEで開いたときにSafariやChromeで開くよう ?openExternalBrowser=1 を付ける
const groupUrl = () => `${location.origin}/?openExternalBrowser=1#/g/${state.gid}`;
const nameOf = (id) => state.data?.members.find((m) => m.id === id)?.name ?? '不明';

function sharesOf(expenseId) {
  const order = state.data.members.map((m) => m.id);
  return state.data.shares
    .filter((s) => s.expense_id === expenseId)
    .map((s) => s.member_id)
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

function shareMap() {
  const map = new Map();
  for (const e of state.data.expenses) map.set(e.id, sharesOf(e.id));
  return map;
}

// その場で払い済みの人（立て替えた本人は除く）
function settledOf(e) {
  return state.data.shares
    .filter((s) => s.expense_id === e.id && s.settled && s.member_id !== e.payer_id)
    .map((s) => s.member_id);
}

function settledMap() {
  const map = new Map();
  for (const e of state.data.expenses) map.set(e.id, new Set(settledOf(e)));
  return map;
}

// 支払いの精算状況：'all'＝全員その場で精算済み、'some'＝一部、null＝なし
function settledStatus(e) {
  const others = sharesOf(e.id).filter((id) => id !== e.payer_id);
  const done = settledOf(e).length;
  if (!others.length || !done) return null;
  return done >= others.length ? 'all' : 'some';
}

const CATEGORIES = ['食事', '交通', '宿', '観光・遊び', 'お土産', 'グッズ', 'その他'];
// 家計簿の色（種類ごと。明るい画面でも暗い画面でも見える中間の色）
const CAT_COLORS = { 食事: '#D85A30', 交通: '#378ADD', 宿: '#7F77DD', '観光・遊び': '#1D9E75', お土産: '#D4537E', グッズ: '#BA7517', 賭け: '#993556', その他: '#888780', 未分類: '#B4B2A9' };
const PAGE_SIZE = 5;      // 支払い一覧で最初に出す件数
const PAGE_STEP = 10;     // 「もっと見る」で増やす件数
const LOG_PAGE = 20;      // ログで最初に出す件数
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
const nowTime = () => new Date().toTimeString().slice(0, 5);

function dayLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${m}/${d}（${WEEK[new Date(y, m - 1, d).getDay()]}）`;
}

// 個別金額（メンバーID → 円）。均等割りの支払いなら null
function fixedOf(e) {
  const rows = state.data.shares.filter((s) => s.expense_id === e.id && s.fixed_amount != null);
  if (!rows.length) return null;
  return new Map(rows.map((s) => [s.member_id, Number(s.fixed_amount)]));
}

function fixedMap() {
  const map = new Map();
  for (const e of state.data.expenses) {
    const f = fixedOf(e);
    if (f) map.set(e.id, f);
  }
  return map;
}

const calcOpts = () => ({ settled: settledMap(), fixed: fixedMap(), bet: betMap() });

// 賭けの勝ち負け（メンバーID → 金額。勝ちはプラス、負けはマイナス）。賭けでなければ null
function betResult(e) {
  if (!isBet(e)) return null;
  const fixed = fixedOf(e);
  const ids = sharesOf(e.id);
  if (fixed && [...fixed.values()].some((v) => v < 0)) {
    return new Map(ids.map((id) => [id, fixed.get(id) || 0]));
  }
  // 勝った人が1人の形（勝った人＝立て替えた人、負けた人＝割る人）
  const total = Math.round(Number(e.jpy_amount));
  const losers = ids.filter((id) => id !== e.payer_id);
  const parts = splitExpense(total, e.payer_id, losers, fixed || undefined, e.id);
  const m = new Map([[e.payer_id, total]]);
  for (const id of losers) m.set(id, -(parts.get(id) || 0));
  return m;
}

function betMap() {
  const map = new Map();
  for (const e of state.data.expenses) {
    const b = betResult(e);
    if (b) map.set(e.id, b);
  }
  return map;
}

// その支払いで、一人ひとりが負担する金額
function shareAmounts(e) {
  return splitExpense(Math.round(Number(e.jpy_amount)), e.payer_id, sharesOf(e.id), fixedOf(e) || undefined, e.id);
}

// 編集を始めた時点の支払いの中身（同時編集に気づくため）
function expenseSnapshot(id) {
  const e = state.data.allExpenses.find((x) => x.id === id);
  if (!e) return null;
  const shares = state.data.shares.filter((s) => s.expense_id === id)
    .map((s) => `${s.member_id}:${s.settled ? 1 : 0}:${s.fixed_amount ?? ''}`).sort().join(',');
  return { row: { ...e }, shares };
}

// 自分の買い物（立て替えた本人だけの支払い）。精算には影響せず、家計簿としてだけ数える
function isPersonal(e) {
  const ids = sharesOf(e.id);
  return ids.length === 1 && ids[0] === e.payer_id;
}

// 賭け・ゲームの勝ち負け。精算には入れるが、使ったお金（合計・家計簿）には入れない
const isBet = (e) => !!e.bet;

// 新しい順（日付 → 時間 → 入力した順）
function sortedExpenses() {
  return [...state.data.expenses].sort((a, b) => b.paid_at.localeCompare(a.paid_at)
    || (b.paid_time || '').localeCompare(a.paid_time || '')
    || b.created_at.localeCompare(a.created_at));
}

/* ---------- データの読み込み ---------- */

async function load() {
  const g = state.gid;
  const db = state.db;
  const [group, members, expenses, shares, payments, notes, items, logs, who] = await Promise.all([
    check(db.from('groups').select('*').eq('id', g).maybeSingle()),
    check(db.from('members').select('id,group_id,name,created_at,pin_set').eq('group_id', g).order('created_at').order('id')),
    check(db.from('expenses').select('*').eq('group_id', g)
      .order('paid_at', { ascending: false }).order('created_at', { ascending: false })),
    check(db.from('expense_shares').select('*').eq('group_id', g)),
    check(db.from('payments').select('*').eq('group_id', g).order('created_at', { ascending: false })),
    check(db.from('notes').select('*').eq('group_id', g).order('created_at', { ascending: false })),
    check(db.from('checklist_items').select('*').eq('group_id', g).order('created_at')),
    check(db.from('logs').select('*').eq('group_id', g).order('created_at', { ascending: false }).limit(100)),
    state.me ? check(db.rpc('whoami')) : Promise.resolve(null),
  ]);
  // 暗証番号がリセットされたなどで、ログインが切れていないか
  if (state.me && who !== state.me) {
    const hadToken = !!lsGet(tokenKey());
    logout(hadToken ? 'ログインが切れました。もう一度、自分の名前を選んで暗証番号を入れてください。' : '');
  }
  // 他の人の「自分の買い物」は、一覧・合計・ログから外す（本人の画面にだけ出す）
  const personalOf = (e) => {
    const ids = shares.filter((s) => s.expense_id === e.id);
    return ids.length === 1 && ids[0].member_id === e.payer_id;
  };
  const hidden = new Set(expenses.filter((e) => personalOf(e) && e.payer_id !== state.me).map((e) => e.id));
  for (const l of logs) {
    const r = l.detail || {};
    if (l.table_name === 'expenses' && l.action === 'DELETE' && r.payer_id !== state.me
      && Array.isArray(r.shares) && r.shares.length === 1 && r.shares[0].member_id === r.payer_id) {
      hidden.add(r.id);
    }
  }
  state.data = {
    group,
    members,
    allExpenses: expenses,
    expenses: expenses.filter((e) => !hidden.has(e.id)),
    shares,
    payments,
    notes,
    items,
    logs: logs.filter((l) => !(l.table_name === 'expenses' && hidden.has(l.detail?.id))),
  };
}

async function refresh() {
  await load();
  if (state.data?.group && state.me) rememberGroup(state.gid, state.data.group.name, mySettlement().done);
  render();
}

/* ---------- 画面の切り替え ---------- */

function route() {
  const m = location.hash.match(/^#\/g\/([0-9a-f-]{36})/i);
  state.view = null;
  if (m) {
    openGroup(m[1].toLowerCase());
  } else {
    state.gid = null;
    state.data = null;
    renderTop();
  }
}

async function openGroup(gid) {
  state.showCount = PAGE_SIZE;
  state.listFilter = 'all';
  state.listSort = 'new';
  state.logCount = LOG_PAGE;
  state.logFilter = 'all';
  formMemory.forms = {};
  formMemory.open = new Set();
  state.gid = gid;
  state.me = lsGet(`me:${gid}`);
  state.pick = null;
  state.logoutReason = '';
  state.db = makeClient(gid, state.me, lsGet(`tok:${gid}`));
  state.tab = 'expenses';
  app.innerHTML = '<p class="loading">読み込み中…</p>';
  try {
    await load();
  } catch (err) {
    console.error(err);
    app.innerHTML = `<div class="card"><p>読み込みに失敗しました。通信環境を確認して、もう一度開いてください。</p>
      <a class="btn" href="#/">トップへ</a></div>`;
    return;
  }
  if (state.data.group) {
    const prev = recentGroups().find((g) => g.id === gid);
    rememberGroup(gid, state.data.group.name, prev?.done ?? false);
  }
  if (state.me && !state.data.members.some((m) => m.id === state.me)) logout();
  if (state.me) restoreDraft();
  render();
}

function render() {
  if (!state.gid) return renderTop();
  if (!state.data?.group) {
    app.innerHTML = `<div class="card"><h2>グループが見つかりません</h2>
      <p>URLが正しいか確認してください。</p><a class="btn" href="#/">トップへ</a></div>`;
    return;
  }
  if (!state.me) return renderPick();
  renderGroup();
}

/* ---------- トップ（グループ作成） ---------- */

const memberInput = () => '<input class="member-name" maxlength="20" placeholder="名前">';

function renderTop() {
  app.innerHTML = `
    <header class="hero">
      <h1>割り勘精算</h1>
      <p>立て替えを入力するだけで、送金回数が少なくなる精算方法を自動で計算します。URLをLINEに貼るだけで、みんなで使えます。</p>
    </header>
    <form id="create-form" class="card">
      <label>グループ名<input name="name" required maxlength="40" placeholder="例：箱根旅行"></label>
      <div class="label">メンバー</div>
      <div id="member-inputs">${memberInput()}${memberInput()}${memberInput()}</div>
      <button type="button" class="btn ghost" data-act="add-member-input">＋ メンバーを追加</button>
      <button class="btn primary wide">グループを作る</button>
    </form>
    <div class="card howto">
      <h3>使い方</h3>
      <ol>
        <li>グループ名とメンバーを入れて作る（メンバーはあとからも追加できます）</li>
        <li>自分の名前を選んで、4桁の暗証番号を決める</li>
        <li>右上の「共有」から、LINEでメンバーに送る</li>
        <li>届いたURLを開いたメンバーが、自分の名前を選んで暗証番号を決める</li>
      </ol>
      <p class="caution">このページのURLを送っても、メンバーはグループに参加できません。グループを作ったあとの「共有」から送ってください。</p>
    </div>
    ${recentGroups().length ? `
      <h3>最近開いたグループ</h3>
      <ul class="list">${recentGroups().map((g) => `
        <li class="item">
          <a class="main grouplink" href="#/g/${esc(g.id)}">${esc(g.name)}${g.done ? ' <span class="badge ok">精算完了</span>' : ''}</a>
          <button class="x" data-act="forget-group" data-id="${esc(g.id)}" aria-label="一覧から外す">×</button>
        </li>`).join('')}</ul>
      <p class="hint">この端末で開いたグループだけが表示されます。×を押しても、グループ自体は消えません。</p>` : ''}`;
}

async function createGroup(form) {
  const name = form.name.value.trim();
  const names = [...new Set(
    [...form.querySelectorAll('.member-name')].map((i) => i.value.trim()).filter(Boolean),
  )];
  if (!name) return toast('グループ名を入れてください');
  if (names.length < 2) return toast('メンバーを2人以上入れてください');
  const gid = uuid();
  const db = makeClient(gid, null);
  await check(db.from('groups').insert({ id: gid, name }));
  await check(db.from('members').insert(names.map((n) => ({ group_id: gid, name: n }))));
  lsSet(`guide:${gid}`, '1'); // 作った直後に、共有のしかたを1回だけ案内する
  location.hash = `#/g/${gid}`;
}

/* ---------- 自分を選ぶ ---------- */

function renderPick() {
  const d = state.data;
  const target = state.pick ? d.members.find((m) => m.id === state.pick) : null;
  if (target) return renderPin(target);
  app.innerHTML = `
    <div class="card">
      <h2>${esc(d.group.name)}</h2>
      ${state.logoutReason ? `<p class="notice">${esc(state.logoutReason)}</p>` : ''}
      <p>あなたはどのメンバーですか？</p>
      <div class="pick">
        ${d.members.map((m) => `<button class="btn" data-act="pick-me" data-id="${m.id}">${esc(m.name)}${m.pin_set ? ' <span class="lock" aria-label="暗証番号あり">🔒</span>' : ''}</button>`).join('')}
      </div>
      <p class="hint">🔒 の人は暗証番号を設定済みです。初めて選ぶときに、自分だけの4桁の暗証番号を決めます。</p>
      <details>
        <summary>リストに名前がない場合</summary>
        <form id="join-form" class="row">
          <input name="name" required maxlength="20" placeholder="名前">
          <button class="btn primary">参加する</button>
        </form>
      </details>
    </div>`;
}

// 暗証番号を決める・入れる画面
function renderPin(m) {
  const first = !m.pin_set;
  app.innerHTML = `
    <div class="card">
      <h2>${esc(m.name)} さん</h2>
      ${first
    ? '<p>はじめてなので、<b>4桁の暗証番号</b>を決めてください。別のスマホやPCで開いたときに使います。ほかの人には教えないでください。</p>'
    : '<p>暗証番号（4桁）を入れてください。</p>'}
      <form id="pin-form" data-id="${m.id}" data-first="${first ? 1 : 0}">
        <label>暗証番号<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required class="pin-input"></label>
        ${first ? '<label>もう一度<input name="pin2" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required class="pin-input"></label>' : ''}
        <p class="pin-error" id="pin-error"></p>
        <button class="btn primary wide">${first ? 'この番号に決める' : '入る'}</button>
      </form>
      ${first ? '' : '<p class="hint">忘れたときは、グループのほかのメンバーに「メンバー」画面からリセットしてもらってください。</p>'}
      <button class="btn ghost wide" data-act="pick-back">名前を選び直す</button>
    </div>`;
  app.querySelector('.pin-input')?.focus();
}

async function submitPin(f) {
  const id = f.dataset.id;
  const pin = f.pin.value.trim();
  const err = document.getElementById('pin-error');
  if (!/^[0-9]{4}$/.test(pin)) { err.textContent = '数字4桁で入れてください'; return; }
  let token;
  if (f.dataset.first === '1') {
    if (pin !== f.pin2.value.trim()) { err.textContent = '2回の番号が一致しません'; return; }
    const { data, error } = await state.db.rpc('set_pin', { p_member: id, p_pin: pin });
    if (error) {
      if (/pin_already_set/.test(error.message)) {
        await load();
        render();
        return toast('ついさっき、この名前の暗証番号が設定されました。暗証番号を入れてください');
      }
      throw error;
    }
    token = data;
  } else {
    const res = await check(state.db.rpc('login', { p_member: id, p_pin: pin }));
    if (res.error === 'wrong_pin') { err.textContent = `暗証番号が違います（あと${res.left}回まちがえると10分間ロックされます）`; f.pin.value = ''; return; }
    if (res.error === 'locked') { err.textContent = `まちがいが続いたため、ロックしています。${minutesText(res.minutes)}ほど待ってください`; return; }
    if (res.error === 'pin_not_set') { await load(); render(); return; }
    if (res.error) throw new Error(res.error);
    token = res.token;
  }
  lsSet(tokenKey(), token);
  state.pick = null;
  state.logoutReason = '';
  state.me = id;
  lsSet(`me:${state.gid}`, id);
  state.db = makeClient(state.gid, id, token);
  await refresh();
  toast(f.dataset.first === '1' ? '暗証番号を設定しました' : 'ログインしました');
}

function setMe(id) {
  // 自分の名前を選んだら、暗証番号を決める・入れる画面へ
  state.pick = id;
  render();
}

async function joinGroup(form) {
  const name = form.name.value.trim();
  if (!name) return;
  if (state.data.members.some((m) => m.name === name)) return toast('同じ名前の人がいます');
  const row = await check(state.db.from('members')
    .insert({ group_id: state.gid, name }).select('id').single());
  await load();
  setMe(row.id);
}

/* ---------- グループのホーム ---------- */

// 下から出る画面の右上に、いつでも押せる「×」（閉じる・キャンセル）を付ける
function addSheetClose() {
  const card = app.querySelector('.sheet > .card');
  if (!card || card.querySelector(':scope > .sheet-x-wrap')) return;
  card.insertAdjacentHTML('afterbegin', '<div class="sheet-x-wrap"><button class="sheet-x" data-act="close" aria-label="閉じる">×</button></div>');
}

function renderGroup() {
  const d = state.data;
  if (app.querySelector('.tabs')) rememberForms();
  if (state.view?.type !== 'expense' || state.skipKeep) delete formMemory.forms['expense-form'];
  const tabs = [['expenses', '支払い'], ['settle', '精算'], ['memo', 'メモ'], ['log', 'ログ']];
  const views = { expenses: viewExpenses, settle: viewSettle, memo: viewMemo, log: viewLog };
  app.innerHTML = `
    <header class="bar">
      <div>
        <h1>${esc(d.group.name)}</h1>
        <button class="link" data-act="change-me">${esc(nameOf(state.me))} として参加中（変更）</button>
      </div>
      <div class="bar-btns">
        <button class="btn small ghost" data-act="open-members">メンバー</button>
        <button class="btn small" data-act="share">共有</button>
      </div>
    </header>
    ${viewSinceLast()}
    ${lsGet(`guide:${state.gid}`) ? `
      <div class="guide">
        <div><b>グループができました</b><br>次は右上の「共有」から、LINEでメンバーに送りましょう。メンバーは届いたURLを開いて、自分の名前を選びます。</div>
        <button class="x" data-act="dismiss-guide" aria-label="閉じる">×</button>
      </div>` : ''}
    <nav class="tabs">
      ${tabs.map(([k, l]) => `<button class="${state.tab === k ? 'on' : ''}" data-act="tab" data-tab="${k}">${l}</button>`).join('')}
    </nav>
    <main>${views[state.tab]()}</main>
    ${viewSheet()}`;
  addSheetClose();
  // 画面を描き直しても（タブを切り替えても）、入力途中の値と開いていた折りたたみを残す
  if (state.pendingDraft) {
    Object.assign(formMemory.forms, state.pendingDraft.forms || {});
    formMemory.open = new Set(state.pendingDraft.open || []);
    if (state.pendingDraft.notify) toast('入力途中の内容を復元しました');
    state.pendingDraft = null;
  }
  applyFormState(formMemory);
  state.skipKeep = false;
  if (state.view?.type === 'expense') updatePreview();
  saveDraft();
}

/* ---------- 前回から変わったこと ---------- */
// 自分がいない間に、ほかの人が自分に関わるお金の記録を変えていたら知らせる

const seenKey = () => `seen:${state.gid}:${state.me}`;

function isNoticeWorthy(l) {
  if (l.member_id === state.me) return false; // 自分でしたことは知らせない
  if (l.action === 'UNCONFIRM') return true;
  if (l.action === 'PIN_RESET' || l.action === 'PIN_LOCKED') return (l.detail || {}).target === state.me;
  if (l.table_name !== 'expenses' && l.table_name !== 'payments') return false;
  if (!isMoneyUpdate(l)) return false; // 種類や名前だけの変更は知らせない
  return logInvolvesMe(l);
}

// 「どこまで見たか」は、スマホの時計ではなく、ログ（データベース）の時刻で覚える。
// スマホの時計がずれていても、お知らせが漏れないようにするため
const latestLogTime = () => state.data.logs[0]?.created_at || '1970-01-01T00:00:00Z';

function sinceLastChanges() {
  const seen = lsGet(seenKey());
  if (!seen) {
    // 初めて開いたときは、ここを基準にする
    lsSet(seenKey(), latestLogTime());
    return [];
  }
  const after = state.data.logs.filter((l) => new Date(l.created_at) > new Date(seen));
  const { batches, rest } = splitImportBatches(after);
  const worthyBatches = batches.filter((b) => b.logs.some(isNoticeWorthy));
  const restLogs = rest.filter(isNoticeWorthy);
  return [...worthyBatches.map((b) => b.summary), ...mergeSameRecord(restLogs, rest)]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

// 一括登録で増えた・変わった支払いのログを、登録1回ごとに1件のお知らせにまとめる
// （あとで普通に直したログは、印が変わらないので、まとめずに普通に出す）
function splitImportBatches(logs) {
  const map = new Map();
  const rest = [];
  for (const l of logs) {
    const b = l.table_name === 'expenses' && l.detail?.import_batch;
    const fromImport = b && (l.action === 'INSERT' || (l.action === 'UPDATE' && l.old_detail?.import_batch !== b));
    if (!fromImport) { rest.push(l); continue; }
    if (!map.has(b)) map.set(b, []);
    map.get(b).push(l);
  }
  const batches = [...map.values()].map((ls) => {
    const added = ls.filter((l) => l.action === 'INSERT');
    const updated = ls.filter((l) => l.action === 'UPDATE');
    const summary = {
      ...ls[0],
      action: 'IMPORT',
      batch: ls[0].detail.import_batch,
      created_at: ls.map((l) => l.created_at).sort().pop(),
      detail: {
        added: added.length,
        updated: updated.length,
        total: added.reduce((a, l) => a + Math.round(Number(l.detail.jpy_amount) || 0), 0),
      },
    };
    return { logs: ls, summary };
  });
  return { batches, rest };
}

// 同じ支払い（送金など）を続けて何回も変えたときは、お知らせでは1件にまとめる。
// 最初の状態 → 最後の状態 の差だけを出す（ログには1回ずつ残る）
function mergeSameRecord(worthy, after) {
  const keyOf = (l) => (l.table_name === 'expenses' || l.table_name === 'payments') && (l.detail || l.old_detail)?.id
    ? `${l.table_name}:${(l.detail || l.old_detail).id}` : null;
  const out = [];
  const done = new Set();
  for (const l of worthy) {
    const k = keyOf(l);
    if (!k) { out.push(l); continue; }
    if (done.has(k)) continue;
    done.add(k);
    // ほかの人がこの記録にしたことを、古い順に並べる（ログは新しい順）
    const all = after.filter((x) => keyOf(x) === k && x.member_id !== state.me).reverse();
    if (all.length === 1) { out.push(l); continue; }
    const first = all[0];
    const last = all[all.length - 1];
    const names = [...new Set(all.map((x) => x.member_id))];
    const merged = { ...last, merged: all.length, merged_members: names };
    if (all.some((x) => x.action === 'DELETE')) {
      // 最後に消された：削除として出す（追加してすぐ消したものも削除として残す）
      merged.action = 'DELETE';
      merged.detail = all.find((x) => x.action === 'DELETE').detail;
    } else if (first.action === 'INSERT') {
      // 追加してから直した：最後の内容で「追加」として出す
      merged.action = 'INSERT';
      merged.detail = last.detail;
    } else {
      merged.action = 'UPDATE';
      merged.old_detail = first.old_detail;
      merged.detail = last.detail;
      // 変えてから元に戻したときも、お知らせは出す（「確認した」を押す前に一度見ていた人がいるかもしれないため）
      const o = merged.old_detail || {};
      if (l.table_name === 'expenses' && o.shares_text && o.shares_text === merged.detail?.shares_text
        && !expenseChanges(o, merged.detail || {}).length) {
        merged.reverted = expenseDiff(first.old_detail || {}, first.detail || {});
      }
    }
    out.push(merged);
  }
  return out;
}

const whoOf = (l) => (l.merged_members || [l.member_id]).map((id) => (id ? nameOf(id) : '不明')).join('・');

function viewSinceLast() {
  const ch = sinceLastChanges();
  if (!ch.length) return '';
  const show = ch.slice(0, 5);
  return `
    <div class="since">
      <b>前回から、あなたに関わる変更が${ch.length}件あります</b>
      <ul>${show.map((l) => `<li>${esc(describeLog(l))}<span class="sub">（${esc(whoOf(l))}・${fmtTime(l.created_at)}${l.merged ? `・${l.merged}回分をまとめて表示` : ''}）</span></li>`).join('')}</ul>
      ${ch.length > show.length ? `<p class="sub">ほか${ch.length - show.length}件</p>` : ''}
      <div class="since-btns">
        <button class="btn small" data-act="since-log">ログで見る</button>
        <button class="btn small primary" data-act="since-ok">確認した</button>
      </div>
    </div>`;
}

/* ---------- 入力途中の内容を守る ---------- */

const DRAFT_FORMS = ['expense-form', 'advance-form', 'loan-form', 'manual-pay-form', 'item-form', 'note-form'];
const DRAFT_MAX_AGE = 6 * 60 * 60 * 1000; // 6時間より前の下書きは使わない

// 折りたたみを見分ける目印（data-key があればそれ、なければ見出しの文字）
const detailsKey = (det) => det.dataset.key || det.querySelector(':scope > summary')?.textContent.trim() || '';

// 今の画面の入力値と、開いている折りたたみを取り出す
function captureFormState() {
  const forms = {};
  for (const id of DRAFT_FORMS) {
    const f = document.getElementById(id);
    if (!f) continue;
    const vals = {};
    for (const el of f.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox' || el.type === 'radio') vals[`${el.name}=${el.value}`] = el.checked;
      else vals[el.name] = el.value;
    }
    if (id === 'expense-form') vals.__more = !!f.querySelector('details.more')?.open;
    forms[id] = vals;
  }
  // 支払いの入力画面の中の折りたたみは、フォームの値と一緒に扱う
  const details = [...app.querySelectorAll('details')]
    .filter((x) => !x.closest('#expense-form'))
    .map((x) => [detailsKey(x), x.open]);
  return { forms, details };
}

// 画面に出ているフォームの値を覚えておく（出ていないタブの分は前の値のまま）
const formMemory = { forms: {}, open: new Set() };
function rememberForms() {
  const st = captureFormState();
  Object.assign(formMemory.forms, st.forms);
  for (const [key, isOpen] of st.details) {
    if (isOpen) formMemory.open.add(key);
    else formMemory.open.delete(key);
  }
}

function applyFormState(st) {
  for (const [id, vals] of Object.entries(st.forms || {})) {
    const f = document.getElementById(id);
    if (!f) continue;
    for (const el of f.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox' || el.type === 'radio') {
        const k = `${el.name}=${el.value}`;
        if (k in vals) el.checked = vals[k];
      } else if (el.name in vals) {
        el.value = vals[el.name];
      }
    }
    if (vals.__more) f.querySelector('details.more')?.setAttribute('open', '');
  }
  const open = new Set(st.open || []);
  for (const det of app.querySelectorAll('details')) {
    if (open.has(detailsKey(det))) det.open = true;
  }
}

// スマホがページを閉じても戻せるよう、端末に下書きとして残す
function saveDraft() {
  if (!state.gid || !state.me || !state.data?.group || !app.querySelector('.tabs')) return;
  rememberForms();
  const view = state.view?.type === 'expense' ? { id: state.view.id, newId: state.view.newId, personal: !!state.view.personal } : null;
  const forms = { ...formMemory.forms };
  if (!view) delete forms['expense-form'];
  lsSet(`draft:${state.gid}`, JSON.stringify({
    at: Date.now(), me: state.me, tab: state.tab, view, forms, open: [...formMemory.open],
  }));
}

let draftTimer;
function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 300);
}

// グループを開いたときに、使える下書きがあれば戻す準備をする
function restoreDraft() {
  let d;
  try { d = JSON.parse(lsGet(`draft:${state.gid}`) || 'null'); } catch { d = null; }
  if (!d || d.me !== state.me || Date.now() - d.at > DRAFT_MAX_AGE) return;
  if (d.tab) state.tab = d.tab;
  let typed = false;
  if (d.view && (!d.view.id || state.data.allExpenses.some((e) => e.id === d.view.id))) {
    state.view = { type: 'expense', id: d.view.id, newId: d.view.newId || uuid(), personal: d.view.personal };
    if (d.view.id) state.view.snapshot = expenseSnapshot(d.view.id);
    typed = true;
  }
  // 支払い以外のフォームに、文字や金額が入っていたか
  const TYPED = ['amount', 'note', 'text', 'body'];
  for (const [id, vals] of Object.entries(d.forms || {})) {
    if (id !== 'expense-form' && TYPED.some((k) => (vals[k] ?? '') !== '')) typed = true;
  }
  if (!typed && !(d.open || []).length) return;
  state.pendingDraft = { ...d, notify: typed };
}

function viewSheet() {
  switch (state.view?.type) {
    case 'expense': return viewExpenseForm();
    case 'person': return viewPerson();
    case 'mine': return viewMine();
    case 'members': return viewMembers();
    case 'import': return viewImport();
    default: return '';
  }
}


/* ---------- まとめて貼り付けて登録 ---------- */

const IMPORT_HEAD = '#割り勘一括登録';
const PROVISIONAL = /[（(]金額未入力・予定価格[）)]/;
const normName = (s) => String(s ?? '').normalize('NFKC').trim();
const importMapKey = () => `importmap:${state.gid}`;

// 貼り付けた文字列を読む。行ごとのまちがいは errors に「何行目」で入れる
function parseImport(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = { event: '', rows: [], errors: [], noTab: false, skipped: [] };
  const data = lines.map((l, i) => ({ l, n: i + 1 })).filter((x) => x.l.trim() && !x.l.trim().startsWith('#'));
  // 区切りはタブ。AIのチャットからコピーするとタブが空白になることがあるので「|」区切りも読む
  // 縦線は、アプリによって見た目の似た別の文字（｜ │ ┃ ¦ ∣ ︱）になることがあるので、どれでも読む
  const BAR = /[|｜│┃¦∣︱]/;
  const split = (line) => (line.includes('\t') ? line.split('\t') : line.split(new RegExp(BAR.source, 'g'))).map((x) => x.trim());
  if (data.length && !data.some((x) => x.l.includes('\t') || BAR.test(x.l))) {
    out.noTab = true;
    return out;
  }
  const seen = new Set();
  for (const { l, n } of lines.map((l, i) => ({ l, n: i + 1 }))) {
    const line = l.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (line.trim().startsWith('#')) {
      const c = split(line.trim());
      if (c[0] === '#イベント' && c[1]) out.event = c[1];
      continue;
    }
    const c = split(line);
    const bad = (msg) => out.errors.push(`${n}行目：${msg}`);
    if (c.length < 5) { bad('列が足りません（払った人・金額・対象者・メモ・IDが必要です）'); continue; }
    const [payer, amt, targetsRaw, memo, id, dateRaw, catRaw] = c;
    if (!payer) { bad('払った人が空です'); continue; }
    const amount = Number(String(amt).normalize('NFKC').replace(/[,円\s]/g, ''));
    if (!Number.isInteger(amount) || amount < 0) { bad(`金額「${amt}」が読めません`); continue; }
    const targets = [...new Set(targetsRaw.split(/[/／]/).map((x) => x.trim()).filter(Boolean))];
    if (!targets.length) { bad('対象者が空です'); continue; }
    if (!id) { bad('IDが空です'); continue; }
    // 自分の買い物は人ごとに別物なので、同じIDでも払った人が違えばよい
    const selfRow = targets.length === 1 && normName(targets[0]) === normName(payer);
    const seenKey = selfRow ? `${id}@${normName(payer)}` : id;
    if (seen.has(seenKey)) { bad(`ID「${id}」が上の行と同じです`); continue; }
    let date = today();
    if (dateRaw) {
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) && !Number.isNaN(new Date(`${dateRaw}T00:00:00`).getTime())
        && new Date(`${dateRaw}T00:00:00`).toLocaleDateString('sv-SE') === dateRaw;
      if (!ok) { bad(`日付「${dateRaw}」が読めません（例：2026-12-30）`); continue; }
      date = dateRaw;
    }
    // 7列目（なくてもよい）：種類
    const category = catRaw ? CATEGORIES.find((x) => x === catRaw.normalize('NFKC').replace('観光･遊び', '観光・遊び')) : '';
    if (catRaw && !category) { bad(`種類「${catRaw}」は使えません（${CATEGORIES.join('・')}）`); continue; }
    seen.add(seenKey);
    // 本当に払ったお金だけを登録する。予定価格や0円の行は登録しない
    if (PROVISIONAL.test(memo) || amount === 0) { out.skipped.push(`${n}行目：${memo || id}（${amount === 0 ? '0円' : '予定価格'}）`); continue; }
    out.rows.push({ line: n, payer, amount, targets, memo, id, date, category });
  }
  if (!out.rows.length && !out.errors.length && !out.skipped.length) out.errors.push('登録できる行が見つかりません');
  return out;
}

// 名前 → メンバーID（同じ名前のメンバー、または前に選んだ対応）。決まらなければ ''
function autoMapName(name) {
  const n = normName(name);
  const exact = state.data.members.find((m) => normName(m.name) === n);
  if (exact) return exact.id;
  let saved = {};
  try { saved = JSON.parse(lsGet(importMapKey()) || '{}'); } catch { saved = {}; }
  const id = saved[n];
  return state.data.members.some((m) => m.id === id) ? id : '';
}

const impTitle = (imp, r) => [imp.event, r.memo].filter(Boolean).join(' ') || 'まとめて登録';
const impResolve = (imp, name) => imp.map[normName(name)] || '';
const impReady = (imp) => imp.names.every((n) => imp.map[n]);
const impMemberName = (imp, v) => (v === 'new' ? null : nameOf(v));

// 行の種類：new（新しい）・changed（内容が変わった）・same（登録済みで同じ）・deleted（前に削除した）
// 自分の買い物（払った人＝対象者1人）は、人ごとに別の買い物として扱う。
// 別の人が同じ指示文で作ると同じIDになることがあるので、保存するIDに払った人を付けて区別する
function impIsSelf(r) {
  return r.targets.length === 1 && normName(r.targets[0]) === normName(r.payer);
}
function impKey(imp, r) {
  const p = impResolve(imp, r.payer);
  return impIsSelf(r) && p && p !== 'new' ? `${r.id}@${p}` : r.id;
}
// すでに登録した支払いを探す（前の形＝人を付けていないIDでも、同じ人の物なら同じと見る）
function impExisting(imp, r) {
  const all = state.data.allExpenses;
  const key = impKey(imp, r);
  const hit = all.find((x) => x.import_id === key);
  if (hit || key === r.id) return hit;
  const p = impResolve(imp, r.payer);
  return all.find((x) => x.import_id === r.id && x.payer_id === p);
}
const impDefaultSel = (c) => c.kind === 'new' || (c.kind === 'changed' && !c.editedInApp && !c.titleChanged);
const impSel = (imp, r, c) => imp.sel[r.line] ?? impDefaultSel(c);

function impClassify(imp, r) {
  const e = impExisting(imp, r);
  if (!e) return { kind: imp.deleted.has(impKey(imp, r)) || (!impIsSelf(r) && imp.deleted.has(r.id)) ? 'deleted' : 'new' };
  const diffs = [];
  const amt = Math.round(Number(e.jpy_amount));
  if (amt !== r.amount) diffs.push(`${yen(amt)} → ${yen(r.amount)}`);
  const titleChanged = e.title !== impTitle(imp, r);
  if (titleChanged) diffs.push('メモ');
  if (e.paid_at !== r.date) diffs.push(`日付 ${dayLabel(e.paid_at)} → ${dayLabel(r.date)}`);
  if (impReady(imp)) {
    const p = impResolve(imp, r.payer);
    const ts = r.targets.map((t) => impResolve(imp, t)).sort().join(',');
    if (p !== e.payer_id) diffs.push('払った人');
    if (ts !== [...sharesOf(e.id)].sort().join(',')) diffs.push('対象者');
  }
  return diffs.length ? { kind: 'changed', e, diffs, editedInApp: !e.import_batch, titleChanged } : { kind: 'same', e };
}

// 確認画面の中身だけを描き直す（スクロール位置を保ち、開くときの動きをくり返さない）
function impRender() {
  const card = document.querySelector('.sheet .card');
  if (!card) return render();
  const y = card.scrollTop;
  const tmp = document.createElement('div');
  tmp.innerHTML = viewImport();
  card.innerHTML = tmp.querySelector('.card').innerHTML;
  addSheetClose();
  card.scrollTop = y;
}

// 自分の買い物のメモを、まとめて登録の形にしてもらうためのAIへの文
function aiPromptText() {
  const me = nameOf(state.me);
  const members = state.data.members.map((m) => m.name);
  const other = members.find((n) => n !== me) || 'ほかの人';
  return `あなたは、私が払ったお金のメモを、割り勘アプリに貼り付ける形式に変換する係です。
一番下の「名前」「メンバー」「メモ」を読んで、次のルールで書き出してください。

【書き出す形式】
・1行目は必ず「#割り勘一括登録 v1」
・2行目は見出し「#払った人 | 金額 | 対象者 | メモ | ID | 日付 | 種類」
・そのあと、買った物1つにつき1行。7つの項目を「 | 」で区切る
  例（自分の分だけ）：${me} | 580 | ${me} | 1日目 電車 京都→大阪 | my-20261227-電車-京都-大阪 | 2026-12-27 | 交通
  例（2人分をまとめて払った）：${me} | 2000 | ${me}/${other} | 2日目 夜 ラーメン 2人分 | my-${me}-20261228-夜-ラーメン | 2026-12-28 | 食事
・全体を1つのコードブロックに入れる（コピーしやすくするため）

【各項目のルール】
1. 払った人：一番下の「名前」をそのまま書く（1文字も変えない）
2. 金額：私が払った合計の金額。円の整数だけ（「円」やカンマは付けない）
3. 対象者：その買い物が誰の分か
   ・自分の分だけなら、自分の名前だけ
   ・ほかの人の分もまとめて払ったときは、その人たちの名前を「/」でつないで書く（自分の分も入っていれば自分も書く）
   ・ほかの人の分だけを立て替えたときは、その人の名前だけ（自分は書かない）
   ・名前は一番下の「メンバー」にある書き方をそのまま使う。メンバーにいない人の名前が出てきたら、書き出す前に私に聞く
   ・対象者が何人でも、金額はアプリが均等に割る。均等でないとき（例：私は1000円分、Aは1500円分）は、人ごとに行を分けて、それぞれの金額と対象者を書く
4. メモ：「◯日目 内容」の形で短く（例：2日目 夜 焼肉）。何人分かわかれば「2人分」なども書く。「|」は使わない
5. ID：買い物の中身から作る。通し番号は使わない
   ・対象者が自分だけの行：「my-日付8桁-内容を表す短い言葉」（例：my-20261227-電車-京都-大阪）
   ・対象者にほかの人が入る行：「my-自分の名前-日付8桁-内容を表す短い言葉」（例：my-${me}-20261228-夜-ラーメン）
   ・同じ買い物には、何回書き出しても必ず同じIDを付ける（前に出したIDは変えない）
   ・同じ日に同じ内容が2回あるとき、または人ごとに行を分けたときは、末尾に -2、-3 を付ける
   ・「|」と空白は使わない
6. 日付：YYYY-MM-DD
   ・メモに日付があればそれを使う
   ・「◯日目」しか書いていないときは、書き出す前に「1日目は何月何日ですか？」と私に聞く
   ・年が書いていないときは、今年として扱う
7. 種類：${CATEGORIES.join('・')} のどれか1つ（これ以外は書かない）

【金額がメモに書いていないとき】
・電車・バスの運賃、入場料など、調べればわかるものはウェブで調べて入れる
  （電車はICカードの大人運賃。特急・新幹線なら指定席かどうかなど、前提がわからなければ私に聞く）
  （何人分か書いてあれば、1人分の金額×人数を金額にする）
・店の料理など、調べても正確な金額がわからないものは、行に入れずに
  コードブロックの下で「金額を教えてください」と私に聞く
・予想や「だいたい」の金額で行を作らない（本当に払った金額だけを書く）

【コードブロックの下に書くこと】
・調べて入れた金額の一覧（何をどう調べたか、どの前提で計算したか、調べたページ）
・金額がわからず行に入れなかったもの
・それ以外の説明はいらない

名前（割り勘アプリでの自分の名前）：${me}
メンバー（割り勘アプリに登録している全員の名前）：${members.join('、')}

メモ（誰かの分も払ったときは「Aと2人分」「Bの分」のように書いてください）：
（ここに書く）
`;
}

// 取り消せる「まとめて登録」（その登録で追加・更新した支払いが、まだそのまま残っているもの）
function undoableBatches() {
  const { batches } = splitImportBatches(state.data.logs);
  return batches
    .filter((b) => state.data.allExpenses.some((e) => e.import_batch === b.summary.batch))
    .sort((a, b) => (a.summary.created_at < b.summary.created_at ? 1 : -1))
    .slice(0, 5);
}

function viewImport() {
  const imp = state.imp || { text: '' };
  if (!imp.parsed) {
    return `
      <div class="sheet">
        <div class="card">
          <h2>まとめて貼り付けて登録</h2>
          <p class="sub">コミケアプリやAIで作った文字列を、そのまま貼り付けてください。登録の前に確認画面が出ます。</p>
          <textarea id="imp-text" rows="8" placeholder="#割り勘一括登録 v1">${esc(imp.text || '')}</textarea>
          <details class="genre imp-ai" data-key="imp-ai">
            <summary><span class="g-name">自分の買い物をAIで文字列にする</span></summary>
            <div class="imp-ai-body">
              <p class="sub">下のボタンでAIへの指示文をコピーして、ClaudeなどのAIに貼り、一番下の「メモ」に買った物を書いて送ってください。AIが運賃などを調べて、ここに貼れる文字列を作ります。</p>
              <button class="btn wide" data-act="imp-copy-ai">AIへの指示文をコピー</button>
              <textarea id="imp-ai-text" rows="4" readonly hidden></textarea>
            </div>
          </details>
          ${imp.noTab ? '<p class="error-text">形式が読めません。区切りが見つかりません（タブか「|」で区切ってください）。LINEなどを通すと形式が崩れるので、コミケアプリやAIの画面から直接コピーしてください。</p>' : ''}
          <div class="row">
            <button class="btn ghost" data-act="close">閉じる</button>
            <button class="btn primary grow" data-act="imp-parse">読み込む</button>
          </div>
          ${(() => {
            const list = undoableBatches();
            if (!list.length) return '';
            return `
            <details class="genre imp-undo" data-key="imp-undo">
              <summary><span class="g-name">まとめて登録を取り消す</span></summary>
              <div class="imp-undo-body">
                <p class="sub">まちがえて登録・上書きしたときに、その回の登録をまるごと元に戻します。</p>
                <ul class="list">${list.map(({ summary: b }) => `
                  <li class="item">
                    <div class="main">
                      <div class="title">${esc(describeLog(b))}</div>
                      <div class="sub">${fmtTime(b.created_at)}・${esc(nameOf(b.member_id))}</div>
                    </div>
                    <button class="btn small danger" data-act="imp-undo" data-batch="${esc(b.batch)}">取り消す</button>
                  </li>`).join('')}</ul>
              </div>
            </details>`;
          })()}
        </div>
      </div>`;
  }
  const rows = imp.rows.map((r) => ({ r, c: impClassify(imp, r) }));
  const by = (k) => rows.filter((x) => x.c.kind === k);
  const news = by('new');
  const changed = by('changed');
  const deleted = by('deleted');
  const same = by('same');
  const ready = impReady(imp);
  const selected = rows.filter((x) => x.c.kind !== 'same' && impSel(imp, x.r, x.c));
  const addN = selected.filter((x) => x.c.kind !== 'changed').length;
  const updN = selected.filter((x) => x.c.kind === 'changed').length;
  const total = selected.reduce((s, x) => s + x.r.amount, 0);
  const memberOpts = (v) => state.data.members.map((m) => `<option value="${m.id}" ${v === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');

  const mapSelect = (n) => `
    <label class="imp-map">「${esc(n)}」はどのメンバー？
      <select data-imp-map="${esc(n)}">
        <option value="">選んでください</option>
        ${memberOpts(imp.map[n])}
        <option value="new" ${imp.map[n] === 'new' ? 'selected' : ''}>＋新しいメンバー「${esc(n)}」として追加</option>
      </select>
    </label>`;
  // まだ決まっていない名前は目立たせ、前に選んだ対応は折りたたんでおく（変えたいときだけ開く）
  const mapping = imp.names.filter((n) => !imp.auto[n] && !imp.remembered[n]).map(mapSelect).join('');
  const remembered = imp.names.filter((n) => !imp.auto[n] && imp.remembered[n]);

  const rowHtml = ({ r, c }) => {
    const who = (name) => {
      const v = impResolve(imp, name);
      return esc(v && v !== 'new' ? nameOf(v) : name);
    };
    return `
      <li class="imp-row">
        <label class="check"><input type="checkbox" data-imp-sel="${r.line}" ${impSel(imp, r, c) ? 'checked' : ''}></label>
        <div class="main">
          <div class="title">${esc(impTitle(imp, r))}</div>
          <div class="sub">${dayLabel(r.date)}・${r.targets.length === 1 && normName(r.targets[0]) === normName(r.payer) ? `${who(r.payer)}の買い物` : `${who(r.payer)}が立て替え → ${r.targets.map(who).join('・')}の分`}${r.category ? ` <span class="tag">${esc(r.category)}</span>` : ''}</div>
          ${c.kind === 'changed' ? `<div class="sub imp-diff">変更：${esc(c.diffs.join('・'))}</div>` : ''}
          ${c.kind === 'changed' && c.titleChanged ? `<div class="sub imp-edited">名前が変わっています（前：${esc(c.e.title)}）。IDが同じ別の買い物かもしれません。同じ買い物のときだけチェックしてください。</div>` : ''}
          ${c.editedInApp ? '<div class="sub imp-edited">割り勘アプリで直した後です。更新すると、アプリで直した内容が上書きされます。</div>' : ''}
        </div>
        <div class="amt">${yen(r.amount)}</div>
      </li>`;
  };
  const section = (title, list, note = '') => (list.length ? `
    <h3>${title}（${list.length}件）</h3>${note}
    <ul class="list imp-list">${list.map(rowHtml).join('')}</ul>` : '');

  return `
    <div class="sheet">
      <div class="card">
        <h2>まとめて登録の確認</h2>
        ${imp.event ? `<p class="sub">イベント：${esc(imp.event)}（メモの頭に付けます）</p>` : ''}
        ${imp.errors.length ? `<div class="imp-errors"><b>読めなかった行があります（この行は登録しません）</b><ul>${imp.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
        ${imp.skipped.length ? `<details class="genre imp-skipped" data-key="imp-skipped"><summary><span class="g-name">予定価格・0円の行は登録しません（${imp.skipped.length}件）</span></summary><ul class="imp-skip-list">${imp.skipped.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
        ${mapping ? `<div class="imp-maps"><b>名前の対応を決めてください</b><p class="sub">選んだ対応はこのスマホに覚えて、次から自動で使います。</p>${mapping}</div>` : ''}
        ${remembered.length ? `<details class="genre imp-remembered" data-key="imp-remembered"><summary><span class="g-name">名前の対応（前に選んだもの）</span><span class="sub">${remembered.map((n) => `${esc(n)}→${esc(imp.map[n] === 'new' ? '新しく追加' : nameOf(imp.map[n]))}`).join('、')}</span></summary><div class="imp-remembered-body">${remembered.map(mapSelect).join('')}</div></details>` : ''}
        <div class="imp-bulk">
          <label>日付をまとめて変える
            <span class="row"><input type="date" id="imp-date" value="${esc(imp.bulkDate || '')}"><button class="btn small" data-act="imp-date">全部この日にする</button></span>
          </label>
          <label>${imp.rows.some((r) => r.category) ? '種類（列で決まっていない分）' : '種類（新しく登録する分）'}
            <select id="imp-cat">${CATEGORIES.map((c) => `<option ${imp.category === c ? 'selected' : ''}>${c}</option>`).join('')}<option value="" ${imp.category === '' ? 'selected' : ''}>なし</option></select>
          </label>
        </div>
        ${section('新しく登録', news)}
        ${section('変更あり', changed, '<p class="hint">前に登録した内容から変わっています。チェックした行だけ、新しい内容に更新します。</p>')}
        ${section('前に削除したもの', deleted, '<p class="hint">一度登録してから削除した行です。もう一度登録したいものだけチェックしてください。</p>')}
        ${same.length ? `<p class="sub">${same.length}件は登録済みのためスキップします。</p>` : ''}
        ${!ready ? '<p class="error-text">名前の対応をすべて決めると登録できます。</p>' : ''}
        <div class="row imp-actions">
          <button class="btn ghost" data-act="imp-back">貼り直す</button>
          <button class="btn primary grow" data-act="imp-save" ${ready && selected.length ? '' : 'aria-disabled="true"'}>
            ${addN || updN ? `登録する（${[addN ? `新規${addN}件` : '', updN ? `更新${updN}件` : ''].filter(Boolean).join('・')}・${yen(total)}）` : '登録するものがありません'}
          </button>
        </div>
      </div>
    </div>`;
}

async function parseImportText() {
  const imp = state.imp;
  const p = parseImport(imp.text);
  if (p.noTab) { imp.noTab = true; impRender(); return; }
  imp.noTab = false;
  const names = [...new Set(p.rows.flatMap((r) => [r.payer, ...r.targets]).map(normName))];
  const map = {};
  const auto = {};
  const remembered = {};
  for (const n of names) {
    map[n] = autoMapName(n);
    auto[n] = !!state.data.members.find((m) => normName(m.name) === n);
    remembered[n] = !auto[n] && !!map[n];
  }
  // 前に削除したIDを調べる（今は残っていないもの）
  // 前に削除したか調べる（人を付けたIDと付けていないIDの両方）
  const missing = [...new Set(p.rows.flatMap((r) => [r.id, ...state.data.members.map((m) => `${r.id}@${m.id}`)]))]
    .filter((id) => !state.data.allExpenses.some((e) => e.import_id === id));
  let deleted = [];
  if (missing.length) deleted = (await check(state.db.rpc('import_deleted_ids', { p_ids: missing }))) || [];
  Object.assign(imp, { parsed: true, ...p, names, map, auto, remembered, deleted: new Set(deleted), category: 'グッズ', bulkDate: '' });
  // チェックは、自分で変えるまでは行の種類から決める（名前の対応を選ぶと種類が変わることがあるため）
  // 名前まで変わった行は、IDが同じ別の買い物の可能性があるので、最初はチェックしない
  imp.sel = {};
  impRender();
  document.querySelector('.sheet .card').scrollTop = 0;
}

async function saveImport() {
  const imp = state.imp;
  if (!impReady(imp)) return toast('名前の対応をすべて決めてください');
  const picked = imp.rows.map((r) => ({ r, c: impClassify(imp, r) })).filter((x) => x.c.kind !== 'same' && impSel(imp, x.r, x.c));
  if (!picked.length) return toast('登録するものがありません');
  const newNames = imp.names.filter((n) => imp.map[n] === 'new');
  const ref = (name) => {
    const v = impResolve(imp, name);
    return v === 'new' ? `new:${normName(name)}` : v;
  };
  const label = (name) => {
    const v = impResolve(imp, name);
    return v === 'new' ? normName(name) : nameOf(v);
  };
  const p_rows = picked.map(({ r, c }) => ({
    op: c.kind === 'changed' ? 'update' : 'insert',
    id: c.e?.id,
    import_id: c.e?.import_id || (impIsSelf(r) && impResolve(imp, r.payer) !== 'new' ? impKey(imp, r) : r.id),
    payer: ref(r.payer),
    targets: [...new Set(r.targets.map(ref))],
    title: impTitle(imp, r),
    amount: r.amount,
    paid_at: r.date,
    category: r.category || imp.category,
    shares_text: [...new Set(r.targets.map(label))].join('・'),
  }));
  const batch = crypto.randomUUID();
  let res;
  try {
    res = await check(state.db.rpc('import_expenses', { p_batch: batch, p_new_members: newNames, p_rows }));
  } catch (err) {
    const m = String(err?.message || err);
    if (/not_logged_in/.test(m)) return logout('ログインの有効期限が切れたか、暗証番号がリセットされました。もう一度ログインしてください。');
    if (/import_id_uniq|import_target_missing/.test(m)) {
      await load();
      return toast('ほかの人が同時に登録・削除したようです。内容を読み直したので、もう一度確認してください（何も登録していません）');
    }
    throw err;
  }
  // 名前の対応をこのスマホに覚える
  let saved = {};
  try { saved = JSON.parse(lsGet(importMapKey()) || '{}'); } catch { saved = {}; }
  for (const n of imp.names) {
    const v = imp.map[n];
    if (imp.auto[n]) continue;
    saved[n] = v === 'new' ? res.new_members?.[n] : v;
  }
  lsSet(importMapKey(), JSON.stringify(saved));
  const skipped = imp.rows.filter((r) => impClassify(imp, r).kind === 'same').length;
  state.imp = null;
  state.view = null;
  await load();
  render();
  toast([res.added ? `${res.added}件登録` : '', res.updated ? `${res.updated}件更新` : '', skipped ? `${skipped}件は登録済みのためスキップ` : ''].filter(Boolean).join('・'));
}

/* 支払いタブ */

function viewExpenses() {
  const d = state.data;
  const all = sortedExpenses();
  // 賭けは、負けた分を使ったお金、勝った分をマイナスとして数える
  const mine = (e) => (isBet(e) ? -(betResult(e).get(state.me) || 0) : shareAmounts(e).get(state.me) || 0);
  const groupList = all.filter((e) => !isPersonal(e) && !isBet(e));
  const total = groupList.reduce((sum, e) => sum + Math.round(Number(e.jpy_amount)), 0);
  const myTotal = all.reduce((sum, e) => sum + mine(e), 0);
  const myPersonal = all.filter((e) => isPersonal(e) && e.payer_id === state.me).reduce((sum, e) => sum + mine(e), 0);
  const avg = d.members.length ? Math.round(total / d.members.length) : 0;

  // 自分の精算の状況（押すと精算タブへ）
  const m = mySettlement();
  const st = mySettleText(m);
  const settleLine = m.empty ? '' : `<div class="settle-line tap ${st.cls}" data-act="tab" data-tab="settle"><span class="sub">精算</span>${esc(st.text)}<span class="chev">›</span></div>`;

  // 明細の金額がまだ決まっていない外貨の支払い（お知らせはチェックリストに入る）
  const pending = all.filter((e) => e.currency !== 'JPY' && !e.jpy_confirmed);

  // 並び替えと絞り込み
  const filter = state.listFilter === 'pending' && !pending.length ? 'all' : (state.listFilter || 'all');
  const sort = state.listSort || 'new';
  let list = all;
  if (filter === 'mine') list = all.filter((e) => e.payer_id === state.me || sharesOf(e.id).includes(state.me));
  if (filter === 'pending') list = pending;
  if (sort === 'amount') list = [...list].sort((a, b) => Number(b.jpy_amount) - Number(a.jpy_amount));
  const tools = all.length ? `
    <div class="list-tools">
      <select id="list-filter" aria-label="絞り込み">
        <option value="all" ${filter === 'all' ? 'selected' : ''}>すべて</option>
        <option value="mine" ${filter === 'mine' ? 'selected' : ''}>自分が関わった支払い</option>
        ${pending.length ? `<option value="pending" ${filter === 'pending' ? 'selected' : ''}>明細の金額がまだ</option>` : ''}
      </select>
      <select id="list-sort" aria-label="並び替え">
        <option value="new" ${sort === 'new' ? 'selected' : ''}>新しい順</option>
        <option value="amount" ${sort === 'amount' ? 'selected' : ''}>金額が大きい順</option>
      </select>
    </div>` : '';

  // 新しいものから決まった件数だけ出し、残りは「もっと見る」で出す
  const limit = state.showCount || PAGE_SIZE;
  const trip = list;
  const visible = trip.slice(0, limit);
  let body;
  if (sort === 'amount') {
    body = `<ul class="list">${visible.map(expenseRow).join('')}</ul>`;
  } else {
    // 日付ごとに区切る。小計は、隠れている分も含めたその日の自分の負担額
    const days = [];
    for (const e of visible) {
      let g = days[days.length - 1];
      if (!g || g.date !== e.paid_at) {
        g = { date: e.paid_at, items: [] };
        days.push(g);
      }
      g.items.push(e);
    }
    body = days.map((g) => {
      const dayMine = trip.filter((e) => e.paid_at === g.date).reduce((sum, e) => sum + mine(e), 0);
      return `
        <div class="day"><b>${dayLabel(g.date)}</b><span class="sub">あなた ${yen(dayMine)}</span></div>
        <ul class="list">${g.items.map(expenseRow).join('')}</ul>`;
    }).join('');
  }
  const rest = trip.length - visible.length;
  const more = rest > 0
    ? `<button class="btn ghost wide more-btn" data-act="show-more">もっと見る（残り${rest}件）</button>`
    : '';
  const emptyMsg = all.length ? '<p class="empty">条件に合う支払いはありません</p>' : '<p class="empty">まだ支払いがありません</p>';

  return `
    <div class="totals">
      <div class="tap" data-act="open-mine"><div class="sub">あなたが使ったお金</div><b>${yen(myTotal)}</b>${myPersonal ? `<div class="sub">うち自分の買い物 ${yen(myPersonal)}</div>` : ''}<div class="more-link">わたしの家計簿 ›</div></div>
      <div><div class="sub">グループ全体（${groupList.length}件）</div><b>${yen(total)}</b><div class="sub">1人平均 ${yen(avg)}</div></div>
    </div>
    ${settleLine}
    <div class="row add-row">
      <button class="btn primary grow" data-act="new-expense">＋ 支払いを追加</button>
      <button class="btn" data-act="new-personal">＋ 自分の買い物</button>
    </div>
    ${tools}
    ${list.length ? body + more : emptyMsg}
    ${all.some((e) => !e.jpy_confirmed) ? '<p class="hint"><span class="badge">仮</span> は自動レートで計算した金額です。カード明細の金額がわかったら、支払いを開いて書き換えてください。</p>' : ''}
    <button class="btn ghost wide small imp-open" data-act="open-import">まとめて貼り付けて登録</button>
    ${viewLoans()}`;
}

function expenseRow(e) {
  const n = sharesOf(e.id).length;
  // 自分が関わる支払いは、左端に色の線を付ける
  // 自分が立て替えた（受け取る側）は緑、ほかの人の立て替えに自分の分が入っている（払う側）は赤
  const betMine = isBet(e) ? betResult(e).get(state.me) : null;
  const mineCls = isBet(e)
    ? (betMine > 0 ? ' involved' : betMine < 0 ? ' involved owe' : '')
    : isPersonal(e) && e.payer_id === state.me ? ' involved personal'
    : e.payer_id === state.me ? ' involved'
      : sharesOf(e.id).includes(state.me) ? ' involved owe' : '';
  const st = settledStatus(e);
  const stBadge = st === 'all' ? ' <span class="badge ok">精算済み</span>'
    : st === 'some' ? ' <span class="badge ok">一部精算済み</span>' : '';
  const foreign = e.currency !== 'JPY'
    ? `<div class="sub">${Number(e.amount).toLocaleString('ja-JP')} ${esc(e.currency)}${e.jpy_confirmed ? '' : ' <span class="badge">仮</span>'}</div>`
    : '';
  const total = Math.round(Number(e.jpy_amount));
  const myShare = shareAmounts(e).get(state.me);
  // 割り切れないときは幅ではなく、自分の負担額をぴったりで出す
  const how = fixedOf(e) ? '個別金額'
    : total % n === 0 ? `1人${yen(total / n)}`
      : myShare != null ? `あなた ${yen(myShare)}` : `1人${perPerson(total, n)}`;
  const time = e.paid_time ? `${e.paid_time.slice(0, 5)}・` : '';
  const cat = (e.category ? ` <span class="tag">${esc(e.category)}</span>` : '')
    + (e.prepaid ? ` <span class="tag">旅行前${e.used_at ? `・${dayLabel(e.used_at)}に使う` : ''}</span>` : '');
  if (isBet(e)) {
    const res = betResult(e);
    const winners = [...res].filter(([, v]) => v > 0).map(([id]) => nameOf(id));
    const losers = [...res].filter(([, v]) => v < 0).length;
    const my = res.get(state.me);
    const myText = my > 0 ? `（あなた +${yen(my)}）` : my < 0 ? `（あなた −${yen(-my)}）` : '';
    return `
    <li class="item${mineCls}" data-act="edit-expense" data-id="${e.id}">
      <div class="main">
        <div class="title">${esc(e.title)}</div>
        <div class="sub">${time}${esc(winners.join('・'))}の勝ち・${losers}人が負け${myText} <span class="tag">賭け</span></div>
      </div>
      <div class="amt">${yen(e.jpy_amount)}${foreign}</div>
    </li>`;
  }
  return `
    <li class="item${mineCls}" data-act="edit-expense" data-id="${e.id}">
      <div class="main">
        <div class="title">${esc(e.title)}${stBadge}</div>
        <div class="sub">${time}${isPersonal(e) ? `${esc(nameOf(e.payer_id))}の買い物 <span class="tag">個人</span>` : `${esc(nameOf(e.payer_id))}が立て替え・${n}人（${how}）`}${cat}</div>
      </div>
      <div class="amt">${yen(e.jpy_amount)}${foreign}</div>
    </li>`;
}

/* 貸し借り（payments の kind='loan' として記録する。貸した人→借りた人へお金が動いた扱い） */

function viewLoans() {
  const d = state.data;
  const loans = d.payments.filter((p) => p.kind === 'loan');
  const advances = d.payments.filter((p) => p.kind === 'advance');
  const memberOptions = (sel) => d.members.map((m) => `<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  const loanRows = loans.map((p) => `
    <li class="item">
      <div class="main">
        <b>${esc(nameOf(p.to_member_id))}</b> が <b>${esc(nameOf(p.from_member_id))}</b> から借りた
        <div class="sub">${p.note ? `${esc(p.note)}・` : ''}${fmtTime(p.created_at)}</div>
      </div>
      <div class="amt">${yen(p.amount)}</div>
      <button class="x" data-act="delete-loan" data-id="${p.id}" aria-label="削除">×</button>
    </li>`).join('');

  // 前払い金は、受け取った人ごとにまとめて見せる
  const byReceiver = new Map();
  for (const p of advances) {
    if (!byReceiver.has(p.to_member_id)) byReceiver.set(p.to_member_id, []);
    byReceiver.get(p.to_member_id).push(p);
  }
  // 受け取った人ごとに、最初は合計だけを見せて閉じておく
  const advanceRows = [...byReceiver.entries()].map(([to, ps]) => `
    <details class="adv-group" data-key="adv:${to}">
      <summary>
        <span class="main"><b>${esc(nameOf(to))}</b> が受け取った前払い金<span class="sub">（${ps.length}件）</span></span>
        <span class="amt">${yen(ps.reduce((a, p) => a + Number(p.amount), 0))}</span>
      </summary>
      <ul class="list">${ps.map((p) => `
        <li class="item adv-row">
          <div class="main">${esc(nameOf(p.from_member_id))} から
            <div class="sub">${p.note ? `${esc(p.note)}・` : ''}${fmtTime(p.created_at)}</div></div>
          <div class="amt">${yen(p.amount)}</div>
          <button class="x" data-act="delete-advance" data-id="${p.id}" aria-label="削除">×</button>
        </li>`).join('')}</ul>
    </details>`).join('');

  const receiver = state.me;
  return `
    <h3>前払い金・貸し借り</h3>
    <details class="card manual advance">
      <summary>＋ 前払い金（集金）を記録</summary>
      <p class="hint">幹事が先に集めたお金を記録します。航空券やホテル代そのものは、ふつうの支払いとして入れてください。精算で差し引きされ、多く集めた分は幹事から返します。</p>
      <form id="advance-form">
        <label>受け取った人（幹事など）<select name="receiver">${memberOptions(receiver)}</select></label>
        <label>1人あたりの金額（円）<input name="amount" type="number" inputmode="numeric" min="1" step="1" required></label>
        <div class="label">払った人</div>
        <div class="checks">
          ${d.members.map((m) => `<label class="check"><input type="checkbox" name="advance_from" value="${m.id}" ${m.id !== receiver ? 'checked' : ''}>${esc(m.name)}</label>`).join('')}
        </div>
        <label>メモ（任意）<input name="note" maxlength="60" placeholder="例：航空券・ホテル代"></label>
        <p class="hint" id="advance-preview"></p>
        <button class="btn primary wide">まとめて記録する</button>
      </form>
    </details>
    ${advances.length ? `<div class="adv-groups">${advanceRows}</div>` : ''}
    <details class="card manual loan">
      <summary>＋ お金を借りた・貸した記録を追加</summary>
      <p class="hint">「現金が足りなくてAさんに5,000円借りた」などを記録すると、最後の精算にまとめて反映されます。</p>
      <form id="loan-form">
        <div class="row">
          <label class="grow">借りた人<select name="borrower">${memberOptions(state.me)}</select></label>
          <label class="grow">貸した人<select name="lender">${memberOptions(null)}</select></label>
        </div>
        <label>金額（円）<input name="amount" type="number" inputmode="numeric" min="1" step="1" required></label>
        <label>メモ（任意）<input name="note" maxlength="60" placeholder="例：タクシー代"></label>
        <button class="btn primary wide">記録する</button>
      </form>
    </details>
    ${loans.length ? `<ul class="list">${loanRows}</ul>` : ''}`;
}

// 記録が済んだ入力欄の折りたたみを閉じる
function closeSection(f) {
  const det = f.closest('details');
  if (!det) return;
  formMemory.open.delete(detailsKey(det));
  det.open = false;
}

// 前払い金のフォームで、何人分・合計いくらになるかを出す
function updateAdvancePreview() {
  const f = document.getElementById('advance-form');
  if (!f) return;
  const from = [...f.querySelectorAll('input[name="advance_from"]:checked')].map((i) => i.value).filter((id) => id !== f.receiver.value);
  const amount = Math.round(Number(f.amount.value));
  document.getElementById('advance-preview').textContent = from.length && amount > 0
    ? `${from.map(nameOf).join('・')} から ${yen(amount)} ずつ（合計 ${yen(amount * from.length)}）` : '';
}

async function saveAdvance(f) {
  const receiver = f.receiver.value;
  const amount = Math.round(Number(f.amount.value));
  const from = [...f.querySelectorAll('input[name="advance_from"]:checked')].map((i) => i.value).filter((id) => id !== receiver);
  if (!(amount > 0)) return toast('金額を入れてください');
  if (!from.length) return toast('払った人を1人以上選んでください（受け取った人以外）');
  await load();
  const dup = state.data.payments.some((p) => p.kind === 'advance' && p.to_member_id === receiver
    && Number(p.amount) === amount && localDate(p.created_at) === today() && from.includes(p.from_member_id));
  if (dup && !await askConfirm(`今日すでに同じ金額（${yen(amount)}）の前払い金が記録されています。二重入力ではありませんか？　このまま記録しますか？`)) return;
  const note = f.note.value.trim() || null;
  await check(state.db.from('payments').insert(from.map((id) => ({
    group_id: state.gid, from_member_id: id, to_member_id: receiver, amount, kind: 'advance', note,
  }))));
  f.reset();
  closeSection(f);
  await refresh();
  toast(`前払い金を${from.length}人分記録しました`);
}

function viewExpenseForm() {
  const d = state.data;
  const e = state.view.id ? d.expenses.find((x) => x.id === state.view.id) : null;
  const cur = e?.currency ?? 'JPY';
  const personal = !e && state.view.personal;
  // 賭けの支払いでは、通常の欄（誰の分・個別金額）は新規と同じ状態にしておく
  const shareIds = e && !e.bet ? sharesOf(e.id) : personal ? [state.me] : d.members.map((m) => m.id);
  const actual = e && e.currency !== 'JPY' && e.jpy_confirmed ? Number(e.jpy_amount) : '';
  const settledIds = e ? settledOf(e) : [];
  const fixed = e && !e.bet ? fixedOf(e) : null;
  const openMore = cur !== 'JPY' || settledIds.length > 0 || !!e?.prepaid || !!e?.bet;
  const bet = !!e?.bet;
  const betRes = e ? betResult(e) : null;
  // 個別入力で、個別の合計がそのまま支払いの合計になっているときは、合計を自動で出す
  let fixedSum = 0;
  if (fixed) for (const v of fixed.values()) fixedSum += v;
  // 以前の「個別の合計＋残りを均等に割る」形で入れた支払いは、合計の欄を残す
  const legacy = !!fixed && fixedSum !== Math.round(Number(e.amount));
  const amountValue = e && !e.bet ? Number(e.amount) : '';
  return `
    <div class="sheet">
      <form id="expense-form" class="card" data-legacy="${legacy ? 1 : 0}">
        <h2>${e ? '支払いを編集' : personal ? '自分の買い物を追加' : '支払いを追加'}</h2>
        <label>何に<input name="title" required maxlength="60" value="${esc(e?.title ?? '')}" placeholder="${personal ? '例：お土産' : '例：夕食'}"></label>
        <label id="amount-box">金額（<span id="cur-label">${esc(cur)}</span>）
          <div class="row amount-row">
            <input name="amount" type="text" inputmode="decimal" autocomplete="off" required value="${amountValue}" placeholder="例：3000　1200+800　5690×4">
            <button type="button" class="btn small" data-act="amount-plus" aria-label="＋を入れる（もう1回押すと×）">＋</button>
          </div>
          <span class="calc" id="calc-result"></span>
        </label>
        <div class="normal-part" ${bet ? 'hidden' : ''}>
        <label>立て替えた人
          <select name="payer">${d.members.map((m) => `<option value="${m.id}" ${m.id === (e?.payer_id ?? state.me) ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
        </label>
        <div class="label-row">
          <span class="label">誰の分？</span>
          <label class="check mini"><input type="checkbox" name="custom_split" ${fixed ? 'checked' : ''}>金額を個別に入力</label>
        </div>
        <div class="checks">
          ${d.members.map((m) => `<label class="check"><input type="checkbox" name="share" value="${m.id}" ${shareIds.includes(m.id) ? 'checked' : ''}>${esc(m.name)}</label>`).join('')}
        </div>
        <div class="custom" ${fixed ? '' : 'hidden'}>
          ${d.members.map((m) => `
            <label class="fixed-row" data-member="${m.id}">${esc(m.name)}
              <input name="fixed_${m.id}" type="number" inputmode="numeric" min="0" step="1" value="${fixed?.has(m.id) && fixed.get(m.id) ? fixed.get(m.id) : ''}" placeholder="0">
            </label>`).join('')}
          <p class="hint" id="custom-preview"></p>
        </div>
        <p class="per-person" id="per-person"></p>
        </div>

        <div class="bet-part" ${bet ? '' : 'hidden'}>
          <div class="label">勝ち負けと金額</div>
          ${d.members.map((m) => {
            const v = betRes?.get(m.id) || 0;
            return `
            <div class="bet-row">
              <span class="bet-name">${esc(m.name)}</span>
              <label class="pill win ${v > 0 ? 'on' : ''}"><input type="checkbox" name="win_${m.id}" ${v > 0 ? 'checked' : ''}>勝ち</label>
              <label class="pill lose ${v < 0 ? 'on' : ''}"><input type="checkbox" name="lose_${m.id}" ${v < 0 ? 'checked' : ''}>負け</label>
              <input name="betamt_${m.id}" type="number" inputmode="numeric" min="0" step="1" value="${v ? Math.abs(v) : ''}" placeholder="円">
            </div>`;
          }).join('')}
          <p class="hint" id="bet-preview"></p>
        </div>

        <details class="more" ${openMore ? 'open' : ''}>
          <summary><span>詳細を入力</span><span class="sub">日時・旅行前・種類・通貨・賭け・その場で精算</span></summary>
          <div class="row">
            <label class="grow">日付<input name="paid_at" type="date" value="${esc(e?.paid_at ?? today())}"></label>
            <label class="grow">時間<input name="paid_time" type="time" value="${esc(e ? (e.paid_time ?? '').slice(0, 5) : nowTime())}"></label>
          </div>
          <label class="check"><input type="checkbox" name="prepaid" ${e?.prepaid ? 'checked' : ''}>旅行前に払った支払い（航空券・ホテルなど）</label>
          <label class="use-date" ${e?.prepaid ? '' : 'hidden'}>使う日（家計簿ではこの日に入ります。空欄なら「旅行前」にまとめます）
            <input name="used_at" type="date" value="${esc(e?.used_at ?? '')}">
          </label>
          <label class="check"><input type="checkbox" name="bet" ${bet ? 'checked' : ''}>賭け・ゲームの勝ち負け（合計・家計簿に入れない）</label>
          <label>種類
            <select name="category">
              <option value="">未分類</option>
              ${CATEGORIES.map((c) => `<option ${c === e?.category ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
          </label>
          <label>通貨<select name="currency">${CURRENCIES.map((c) => `<option ${c === cur ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
          <div class="fx" ${cur === 'JPY' ? 'hidden' : ''}>
            <label>レート（1通貨あたり何円）
              <div class="row">
                <input name="rate" type="number" inputmode="decimal" min="0" step="any" value="${e && e.currency !== 'JPY' ? Number(e.rate) : ''}">
                <button type="button" class="btn small" data-act="fetch-rate">今日のレート</button>
              </div>
            </label>
            <label>カード明細の実際の円額（わかったら入力）
              <input name="jpy_actual" type="number" inputmode="numeric" min="0" step="1" value="${actual}" placeholder="入力すると、この金額で精算します">
            </label>
            <p class="hint" id="jpy-preview"></p>
          </div>

          <div class="settle-part" ${bet ? 'hidden' : ''}>
          <div class="label">その場で精算した人</div>
          <p class="hint">立て替えた人にその場で自分の分を払った人にチェックを入れると、その人の分は最後の精算から外れます。</p>
          <label class="check"><input type="checkbox" id="settle-all">この会計は全員その場で精算済み</label>
          <div class="checks">
            ${d.members.map((m) => `<label class="check"><input type="checkbox" name="settled" value="${m.id}" ${settledIds.includes(m.id) ? 'checked' : ''}>${esc(m.name)}</label>`).join('')}
          </div>
          </div>
        </details>

        <div class="actions">
          ${e ? '<button type="button" class="btn danger" data-act="delete-expense">削除</button>' : ''}
          <span class="grow"></span>
          <button type="button" class="btn ghost" data-act="close">キャンセル</button>
          <button class="btn primary">保存</button>
        </div>
      </form>
    </div>`;
}

// 金額の欄の文字を数にする。「1200+800-100」のような足し算・引き算と、全角数字に対応
function evalAmount(str) {
  const t = String(str ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[＋]/g, '+').replace(/[－ー−]/g, '-').replace(/[．]/g, '.')
    .replace(/[×＊*xXｘＸ]/g, '*')
    .replace(/[,，円\s]/g, '');
  const num = '(?:\\d+(?:\\.\\d*)?|\\.\\d+)';
  if (!new RegExp(`^-?${num}(?:[+*-]${num})*$`).test(t)) return NaN;
  // 掛け算を先に計算してから、足し算・引き算をする
  let sum = 0;
  for (const term of t.match(/^-?[^+-]+|[+-][^+-]+/g)) {
    const sign = term[0] === '-' ? -1 : 1;
    const v = term.replace(/^[+-]/, '').split('*').reduce((a, b) => a * Number(b), 1);
    sum += sign * v;
  }
  return Math.round(sum * 100) / 100;
}

const hasOperator = (str) => /[+\-＋－ー−×＊*xXｘＸ]/.test(String(str).replace(/^[-－ー−]/, ''));

// 入力画面の今の値から、精算に使う円の金額を出す
function formJpy(f) {
  const amount = evalAmount(f.amount.value) || 0;
  if (f.currency.value === 'JPY') return Math.round(amount) || 0;
  if (f.jpy_actual.value !== '') return Math.round(Number(f.jpy_actual.value)) || 0;
  const rate = Number(f.rate.value);
  return amount && rate ? Math.round(amount * rate) : 0;
}

// 入力中の支払いのID（新しい支払いは、画面を開いたときに決めておく）
const formSeed = () => state.view?.id || state.view?.newId || '';

const formShares = (f) => [...f.querySelectorAll('input[name="share"]:checked')].map((i) => i.value);
const formCustom = (f) => !!f.custom_split?.checked;

// 賭けの入力を読む。勝ち（または負け）が1人だけなら、その人の金額は相手側の合計にそろえる
function formBet(f) {
  const win = [];
  const lose = [];
  for (const m of state.data.members) {
    const input = f.elements[`betamt_${m.id}`];
    // 自動で入れていた金額は、自動でなくなったら自分で入れた金額に戻す
    if (input.dataset.auto === '1') {
      input.value = input.dataset.manual || '';
      delete input.dataset.auto;
    }
    input.readOnly = false;
    const amt = Math.max(0, Math.round(Number(input.value)) || 0);
    if (f.elements[`win_${m.id}`].checked) win.push({ id: m.id, amt, input });
    else if (f.elements[`lose_${m.id}`].checked) lose.push({ id: m.id, amt, input });
  }
  f.querySelectorAll('.pill').forEach((el) => el.classList.toggle('on', el.querySelector('input').checked));
  const sum = (xs) => xs.reduce((a, x) => a + x.amt, 0);
  if (win.length === 1 && lose.length) {
    win[0].amt = sum(lose);
    win[0].input.value = win[0].amt || '';
    win[0].input.readOnly = true;
    win[0].input.dataset.auto = '1';
  } else if (lose.length === 1 && win.length > 1) {
    lose[0].amt = sum(win);
    lose[0].input.value = lose[0].amt || '';
    lose[0].input.readOnly = true;
    lose[0].input.dataset.auto = '1';
  }
  const res = new Map([...win.map((x) => [x.id, x.amt]), ...lose.map((x) => [x.id, -x.amt])]);
  const w = sum(win);
  const l = sum(lose);
  let error = '';
  if (!win.length || !lose.length) error = '勝った人と負けた人を選んでください';
  else if ([...win, ...lose].some((x) => !x.amt)) error = '金額を入れてください';
  else if (w !== l) error = `勝ちの合計 ${yen(w)} と負けの合計 ${yen(l)} が合っていません`;
  return { res, win: w, lose: l, winners: win.map((x) => x.id), error };
}

function formFixed(f, shares) {
  const map = new Map();
  for (const id of shares) {
    const v = f.elements[`fixed_${id}`]?.value;
    map.set(id, v ? Math.max(0, Math.round(Number(v)) || 0) : 0);
  }
  return map;
}

function updatePreview() {
  const f = document.getElementById('expense-form');
  if (!f) return;
  const cur = f.currency.value;
  document.getElementById('cur-label').textContent = cur;
  f.querySelector('.fx').hidden = cur === 'JPY';

  // 個別入力・賭けに切り替えると合計の欄が自動になるので、戻したときに元の合計を戻す
  {
    const autoNow = f.bet.checked || (f.custom_split.checked && f.currency.value === 'JPY' && f.dataset.legacy !== '1');
    if (autoNow && f.dataset.prevAmount === undefined) f.dataset.prevAmount = f.amount.value;
    if (!autoNow && f.dataset.prevAmount !== undefined) {
      f.amount.value = f.dataset.prevAmount;
      delete f.dataset.prevAmount;
    }
  }
  const p = document.getElementById('jpy-preview');
  const amount = evalAmount(f.amount.value) || 0;
  const calc = document.getElementById('calc-result');
  const raw = f.amount.value;
  if (raw && hasOperator(raw)) calc.textContent = Number.isNaN(evalAmount(raw)) ? '式が正しくありません' : `＝ ${evalAmount(raw).toLocaleString('ja-JP')}`;
  else if (raw && Number.isNaN(evalAmount(raw))) calc.textContent = '数字で入力してください';
  else if (cur === 'JPY' && raw && !Number.isInteger(evalAmount(raw))) calc.textContent = '円は1円単位で入力してください';
  else calc.textContent = '';
  // ＋を入れた直後は、もう1回押すと×になることがわかるよう、ボタンを×にする
  const plusBtn = f.querySelector('[data-act="amount-plus"]');
  const toTimes = /[+＋]$/.test(raw);
  plusBtn.textContent = toTimes ? '×' : '＋';
  plusBtn.setAttribute('aria-label', toTimes ? '×（掛け算）に変える' : '＋を入れる');
  const rate = Number(f.rate.value);
  if (f.jpy_actual.value !== '') p.textContent = `精算には ${yen(f.jpy_actual.value)} を使います（確定）`;
  else if (amount && rate) p.textContent = `仮の円額：${yen(amount * rate)}（明細の金額がわかったら上に入力）`;
  else p.textContent = '';

  const bet = f.bet.checked;
  f.querySelector('.normal-part').hidden = bet;
  f.querySelector('.bet-part').hidden = !bet;
  f.querySelector('.settle-part').hidden = bet;
  if (bet) {
    document.getElementById('amount-box').hidden = true;
    const b = formBet(f);
    f.amount.value = String(b.win);
    const bp = document.getElementById('bet-preview');
    bp.classList.toggle('error', !!b.error && (b.win > 0 || b.lose > 0));
    bp.textContent = b.error || `勝ち 合計 ${yen(b.win)} ／ 負け 合計 ${yen(b.lose)}`;
    return;
  }
  const shares = formShares(f);
  const custom = formCustom(f);
  f.querySelector('.custom').hidden = !custom;
  f.querySelectorAll('.fixed-row').forEach((row) => { row.hidden = !shares.includes(row.dataset.member); });
  // 個別入力では、合計の欄を消して、個別の合計をそのまま支払いの合計にする
  const auto = custom && cur === 'JPY' && f.dataset.legacy !== '1';
  document.getElementById('amount-box').hidden = auto;
  if (auto) {
    let s = 0;
    for (const v of formFixed(f, shares).values()) s += v;
    f.amount.value = String(s);
    calc.textContent = '';
  }

  const pp = document.getElementById('per-person');
  const cp = document.getElementById('custom-preview');
  const jpy = formJpy(f);
  cp.classList.remove('error');
  cp.classList.toggle('total', auto);
  if (!(jpy > 0) || !shares.length) {
    pp.textContent = '';
    cp.textContent = auto ? '合計 0円' : '';
    return;
  }
  if (!custom) {
    if (shares.length === 1 && shares[0] === f.payer.value) {
      pp.textContent = '自分だけの買い物（精算には影響しません）';
    } else if (jpy % shares.length === 0) {
      pp.textContent = `${shares.length}人で割ると 1人あたり ${yen(jpy / shares.length)}`;
    } else {
      // 割り切れないときは、誰が1円多いかがわかるよう名前つきで出す
      const parts = splitExpense(jpy, f.payer.value, shares, undefined, formSeed());
      pp.textContent = `${shares.length}人で割ると　${shares.map((id) => `${nameOf(id)} ${yen(parts.get(id))}`).join('　')}`;
    }
    cp.textContent = '';
    return;
  }
  const fixed = formFixed(f, shares);
  let sum = 0;
  for (const v of fixed.values()) sum += v;
  if (sum > jpy) {
    pp.textContent = '';
    cp.textContent = `個別の合計 ${yen(sum)} が、支払いの合計 ${yen(jpy)} を超えています`;
    cp.classList.add('error');
    return;
  }
  cp.textContent = sum === jpy ? `合計 ${yen(jpy)}`
    : `個別の合計 ${yen(sum)}・残り ${yen(jpy - sum)} を${shares.length}人で均等に割ります`;
  // 残りを割るときだけ、1人ずつの負担額を出す
  const parts = splitExpense(jpy, f.payer.value, shares, fixed, formSeed());
  pp.textContent = sum === jpy ? '' : shares.map((id) => `${nameOf(id)} ${yen(parts.get(id))}`).join('　');
}

async function fetchRate(cur) {
  const urls = [
    `https://api.frankfurter.dev/v1/latest?base=${cur}&symbols=JPY`,
    `https://api.frankfurter.app/latest?from=${cur}&to=JPY`,
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u);
      if (!r.ok) continue;
      const j = await r.json();
      if (j.rates?.JPY) return j.rates.JPY;
    } catch { /* 次を試す */ }
  }
  throw new Error(`${cur}のレートを取得できませんでした。手で入力してください`);
}

async function fillRate() {
  const f = document.getElementById('expense-form');
  if (!f || f.currency.value === 'JPY') return;
  const cur = f.currency.value;
  const rate = await fetchRate(cur);
  if (f.currency.value === cur) {
    f.rate.value = rate;
    updatePreview();
  }
}

async function saveExpense(f) {
  const bet = f.bet.checked;
  const b = bet ? formBet(f) : null;
  if (b?.error) return toast(b.error);
  const shares = bet ? [...b.res.keys()] : formShares(f);
  if (!shares.length) return toast('誰の分かを1人以上選んでください');
  const title = f.title.value.trim();
  const amount = bet ? b.win : evalAmount(f.amount.value);
  const currency = bet ? 'JPY' : f.currency.value;
  if (!title) return toast('「何に」を入れてください');
  if (Number.isNaN(amount) || amount < 0) return toast('金額を正しく入力してください');
  if (!amount && formCustom(f)) return toast('1人ずつの金額を入れてください');
  if (currency === 'JPY' && !Number.isInteger(amount)) return toast('円は1円単位で入力してください');

  let rate = 1;
  let jpy = Math.round(amount);
  let confirmed = true;
  if (currency !== 'JPY') {
    rate = Number(f.rate.value);
    if (f.jpy_actual.value !== '') {
      jpy = Math.round(Number(f.jpy_actual.value));
      if (!rate) rate = amount ? jpy / amount : 1;
    } else {
      if (!rate) return toast('レートを入れるか、実際の円額を入れてください');
      jpy = Math.round(amount * rate);
      confirmed = false;
    }
  }

  // 賭けは、一人ひとりの勝ち負けを符号つきの個別金額として残す
  const custom = bet || formCustom(f);
  const fixed = bet ? b.res : custom ? formFixed(f, shares) : new Map();
  let fixedSum = 0;
  for (const v of fixed.values()) fixedSum += v;
  if (!bet && fixedSum > jpy) return toast('個別の金額の合計が、支払いの合計を超えています');

  const settledIds = bet ? [] : [...f.querySelectorAll('input[name="settled"]:checked')].map((i) => i.value);
  const row = {
    shares_text: sharesText(shares, custom ? fixed : null, bet, settledIds.filter((m) => m !== (bet ? b.winners[0] : f.payer.value))),
    group_id: state.gid,
    payer_id: bet ? b.winners[0] : f.payer.value,
    title,
    amount,
    currency,
    rate: Math.round(rate * 1e6) / 1e6,
    jpy_amount: jpy,
    jpy_confirmed: confirmed,
    paid_at: f.paid_at.value || today(),
    paid_time: f.paid_time.value || null,
    category: f.category.value || null,
    prepaid: f.prepaid.checked,
    used_at: f.prepaid.checked && f.used_at.value ? f.used_at.value : null,
    bet,
  };

  // 時間差で他の人が入力・削除していることがあるので、保存の直前に最新を読み直す
  await load();
  if (state.view.id && !state.data.allExpenses.some((x) => x.id === state.view.id)) {
    state.view = null;
    render();
    return toast('この支払いは、ほかの人が削除しました');
  }
  // 編集中にほかの人が同じ支払いを変えていたら、上書きしてよいか確かめる
  if (state.view.id && state.view.snapshot) {
    const before = state.view.snapshot;
    const latest = expenseSnapshot(state.view.id);
    const keys = ['title', 'amount', 'currency', 'rate', 'jpy_amount', 'jpy_confirmed', 'payer_id', 'paid_at', 'paid_time', 'category', 'prepaid', 'used_at', 'bet'];
    const rowChanged = keys.some((k) => String(before.row[k] ?? '') !== String(latest.row[k] ?? ''));
    if (rowChanged || before.shares !== latest.shares) {
      const what = rowChanged ? expenseDiff(before.row, latest.row) : '割る人などを変更';
      if (!await askConfirm(`あなたが編集している間に、ほかの人がこの支払いを変更しました。\n（${what}）\n\nあなたの内容で上書きしますか？\n「キャンセル」を押すと、最新の内容を表示します。`, { ok: '上書きする' })) {
        state.view = { type: 'expense', id: state.view.id, snapshot: latest };
        state.skipKeep = true;
        render();
        return;
      }
    }
  }
  const orig = state.view.id ? state.data.expenses.find((x) => x.id === state.view.id) : null;
  const unchanged = orig && orig.paid_at === row.paid_at && Math.round(Number(orig.jpy_amount)) === jpy;
  if (!unchanged && !await okToSaveDespiteDuplicates(row.paid_at, jpy, state.view.id)) return;

  // まとめて登録した支払いをアプリの中で直したら、印を外す（貼り直したときに上書きしないため）
  if (orig?.import_id && orig.import_batch) {
    const same = orig.title === row.title && Math.round(Number(orig.jpy_amount)) === jpy && orig.paid_at === row.paid_at
      && orig.payer_id === row.payer_id && [...sharesOf(orig.id)].sort().join(',') === [...shares].sort().join(',');
    if (!same) row.import_batch = null;
  }

  const db = state.db;
  let id = state.view.id;
  if (id) {
    await mutate(db.from('expenses').update(row).eq('id', id));
    await check(db.from('expense_shares').delete().eq('expense_id', id));
  } else {
    id = (await check(db.from('expenses').insert({ ...row, id: formSeed() }).select('id').single())).id;
  }
  const settled = [...f.querySelectorAll('input[name="settled"]:checked')].map((i) => i.value);
  await check(db.from('expense_shares').insert(shares.map((m) => ({
    expense_id: id,
    member_id: m,
    group_id: state.gid,
    settled: !bet && settled.includes(m) && m !== row.payer_id,
    fixed_amount: custom ? fixed.get(m) : null,
  }))));
  state.view = null;
  await refresh();
  await syncPendingItem(id);
  toast('保存しました');
}

/* 自分の精算の状況（支払いタブと精算タブの上に出す） */

function mySettlement() {
  const { plan } = currentPlan();
  const pay = plan.filter((t) => t.from === state.me);
  const get = plan.filter((t) => t.to === state.me);
  const hasGroupExpenses = state.data.expenses.some((e) => !isPersonal(e)) || state.data.payments.length > 0;
  return { pay, get, plan, done: hasGroupExpenses && plan.length === 0, empty: !hasGroupExpenses };
}

function mySettleText(m) {
  const sum = (xs) => xs.reduce((a, t) => a + t.amount, 0);
  if (m.done) return { cls: 'st-done', text: '精算はすべて完了しました' };
  if (m.pay.length === 1) return { cls: 'st-pay', text: `あなたは ${nameOf(m.pay[0].to)} に ${yen(m.pay[0].amount)} 払う` };
  if (m.pay.length > 1) return { cls: 'st-pay', text: `あなたは ${m.pay.length}人に 合計 ${yen(sum(m.pay))} 払う` };
  if (m.get.length === 1) return { cls: 'st-get', text: `あなたは ${nameOf(m.get[0].from)} から ${yen(m.get[0].amount)} 受け取る` };
  if (m.get.length > 1) return { cls: 'st-get', text: `あなたは ${m.get.length}人から 合計 ${yen(sum(m.get))} 受け取る` };
  return { cls: 'st-done', text: 'あなたの精算はありません' };
}

// 精算タブの上：自分が送る・受け取るお金を大きく出す
function viewMySettleBox() {
  const m = mySettlement();
  if (m.empty) return '';
  if (m.done) return '<div class="my-settle st-done"><b>精算はすべて完了しました</b><div class="sub">追加の支払いが入ると、また計算されます</div></div>';
  const lines = [
    ...m.pay.map((t) => `<div class="ms-row"><span>${esc(nameOf(t.to))} に</span><b class="minus">${yen(t.amount)}</b><span>払う</span></div>`),
    ...m.get.map((t) => `<div class="ms-row"><span>${esc(nameOf(t.from))} から</span><b class="plus">${yen(t.amount)}</b><span>受け取る</span></div>`),
  ];
  return `<div class="my-settle"><div class="sub">あなたの精算</div>${lines.length ? lines.join('') : '<b>あなたの精算はありません</b>'}</div>`;
}

/* 外貨の支払いで、明細の金額がまだのものをチェックリストに入れる。
   明細の金額を入れたら自動でチェックが付き、支払いを消すと項目も消える */
async function syncPendingItem(expenseId) {
  const e = state.data.allExpenses.find((x) => x.id === expenseId);
  if (!e || isPersonal(e)) return; // 自分の買い物は他の人に見せない
  const item = state.data.items.find((it) => it.expense_id === expenseId);
  const pending = e.currency !== 'JPY' && !e.jpy_confirmed;
  const text = `「${e.title}」（${Number(e.amount).toLocaleString('ja-JP')} ${e.currency}）の明細の金額を入力する（${nameOf(e.payer_id)}）`;
  if (pending && !item) {
    await check(state.db.from('checklist_items').insert({ group_id: state.gid, text, expense_id: e.id }));
  } else if (pending && item && (item.text !== text || item.done)) {
    await check(state.db.from('checklist_items').update({ text, done: false, done_by: null }).eq('id', item.id));
  } else if (!pending && item && !item.done) {
    await check(state.db.from('checklist_items').update({ done: true, done_by: state.me }).eq('id', item.id));
  } else {
    return;
  }
  await refresh();
}

/* 精算タブ */

function currentPlan() {
  const d = state.data;
  const ids = d.members.map((m) => m.id);
  const bal = computeBalances(ids, d.expenses, shareMap(), d.payments, calcOpts());
  const hub = ids.includes(d.group.hub_member_id) ? d.group.hub_member_id : null;
  const mode = d.group.settle_mode === 'hub' && hub ? 'hub' : 'auto';
  const plan = mode === 'hub' ? settleHub(bal, hub) : settleAuto(bal);
  return { bal, hub, mode, plan };
}

function viewSettle() {
  const d = state.data;
  const { bal, hub, mode, plan } = currentPlan();

  const rows = plan.map((t, i) => `
    <li class="item ${t.from === state.me || t.to === state.me ? 'mine' : ''}">
      <div class="main"><b>${esc(nameOf(t.from))}</b> → <b>${esc(nameOf(t.to))}</b></div>
      <div class="amt">${yen(t.amount)}</div>
      <button class="btn small primary" data-act="paid" data-i="${i}">払った</button>
    </li>`).join('');

  const balRows = d.members.map((m) => {
    const v = bal.get(m.id) || 0;
    const label = v > 0 ? `<span class="plus">${yen(v)} 受け取る</span>`
      : v < 0 ? `<span class="minus">${yen(-v)} 払う</span>` : '<span class="sub">精算済み</span>';
    return `<li class="item" data-act="open-person" data-id="${m.id}"><div class="main">${esc(m.name)}</div><div class="amt">${label}</div><span class="chev">›</span></li>`;
  }).join('');

  const paid = d.payments.filter((p) => p.kind === 'payment' || !p.kind);
  const history = paid.map((p) => `
    <li class="item">
      <div class="main">${esc(nameOf(p.from_member_id))} → ${esc(nameOf(p.to_member_id))}<div class="sub">${fmtTime(p.created_at)}</div></div>
      <div class="amt">${yen(p.amount)}</div>
      <button class="btn small ghost" data-act="undo-paid" data-id="${p.id}">取り消し</button>
    </li>`).join('');

  return `
    ${viewMySettleBox()}
    <div class="seg">
      <button class="${mode === 'auto' ? 'on' : ''}" data-act="mode" data-mode="auto">自動（回数を最小に）</button>
      <button class="${mode === 'hub' ? 'on' : ''}" data-act="mode" data-mode="hub">幹事にまとめる</button>
    </div>
    ${mode === 'hub' ? `<label class="inline">幹事
      <select id="hub-select">${d.members.map((m) => `<option value="${m.id}" ${m.id === hub ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
    </label>` : ''}
    ${viewConfirmBox()}
    <h3>送金リスト</h3>
    ${plan.length ? `<ul class="list">${rows}</ul>
      <div class="row share-row">
        <a class="btn small line grow" href="https://line.me/R/share?text=${encodeURIComponent(settleText(plan))}" target="_blank" rel="noopener">送金リストをLINEで送る</a>
        <button class="btn small" data-act="copy-settle">コピー</button>
      </div>` : '<p class="empty">精算はすべて完了しています</p>'}
    <h3>一人ひとりの差し引き</h3>
    <p class="hint">名前を押すと、計算の内訳が見られます。</p>
    <ul class="list">${balRows}</ul>
    <details class="card manual">
      <summary>リスト以外で送金した分を記録する</summary>
      <p class="hint">「Bさんだけ先にAさんへ払った」など、リストと違う形で払った分を記録すると、残りの精算が計算し直されます。</p>
      <form id="manual-pay-form">
        <div class="row">
          <label class="grow">払った人<select name="from">${d.members.map((m) => `<option value="${m.id}" ${m.id === state.me ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
          <label class="grow">受け取った人<select name="to">${d.members.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select></label>
        </div>
        <label>金額（円）<input name="amount" type="number" inputmode="numeric" min="1" step="1" required></label>
        <button class="btn primary wide">記録する</button>
      </form>
    </details>
    ${paid.length ? `<h3>送金済み</h3><ul class="list">${history}</ul>` : ''}`;
}

async function setMode(mode) {
  const patch = { settle_mode: mode };
  if (mode === 'hub' && !state.data.group.hub_member_id) patch.hub_member_id = state.me;
  await mutate(state.db.from('groups').update(patch).eq('id', state.gid));
  await refresh();
}

async function markPaid(i) {
  const t = currentPlan().plan[i];
  if (!t) return;
  if (!await askConfirm(`${nameOf(t.from)} → ${nameOf(t.to)} ${yen(t.amount)} を送金済みにしますか？`, { ok: '送金済みにする' })) return;
  // 同じ送金をほかの人が先に記録していないか、最新の状態で確かめる
  await load();
  const still = currentPlan().plan.some((x) => x.from === t.from && x.to === t.to && x.amount === t.amount);
  if (!still) {
    render();
    return toast('ほかの人が先に記録したか、支払いが変わったため、送金リストを更新しました');
  }
  await check(state.db.from('payments').insert({
    group_id: state.gid, from_member_id: t.from, to_member_id: t.to, amount: t.amount,
  }));
  await refresh();
}

function settleText(plan) {
  const lines = plan.map((t) => `${nameOf(t.from)} → ${nameOf(t.to)}　${yen(t.amount)}`);
  return `【${state.data.group.name}】精算\n${lines.join('\n')}\n\n詳しくはこちら\n${groupUrl()}`;
}

/* 精算の確定と、確定後の変更の警告 */

// 確定後に気をつけるべき変更：支払いと貸し借り（送金済みの記録は除く）
function changesAfterConfirm() {
  const at = state.data.group.confirmed_at;
  if (!at) return [];
  return state.data.logs.filter((l) => new Date(l.created_at) > new Date(at)
    && ((l.table_name === 'expenses' && isMoneyUpdate(l)) || (l.table_name === 'payments' && (l.detail?.kind === 'loan' || l.detail?.kind === 'advance'))));
}

function viewConfirmBox() {
  const g = state.data.group;
  if (!g.confirmed_at) {
    return `<div class="confirm-box">
      <p class="hint">支払いが出そろったら確定しておくと、そのあとに誰かが支払いを変えたときにここで警告が出ます。</p>
      <button class="btn small" data-act="confirm-settle">精算を確定する</button>
    </div>`;
  }
  const changes = changesAfterConfirm();
  const who = g.confirmed_by ? nameOf(g.confirmed_by) : '';
  if (!changes.length) {
    return `<div class="confirm-box ok">
      <b>確定済み</b>（${fmtTime(g.confirmed_at)}${who ? `・${esc(who)}` : ''}）。確定後の変更はありません。
      <div><button class="btn small" data-act="unconfirm">確定を取り消す</button></div>
    </div>`;
  }
  return `<div class="confirm-box warn">
    <b>確定後に ${changes.length} 件の変更があります</b>
    <ul>${changes.map((l) => `<li>${esc(describeLog(l))}<span class="sub">（${fmtTime(l.created_at)}・${esc(l.member_id ? nameOf(l.member_id) : '不明')}）</span></li>`).join('')}</ul>
    <p class="hint">内容に問題がなければ、確定し直すと警告が消えます。</p>
    <button class="btn small" data-act="confirm-settle">この内容で確定し直す</button>
  </div>`;
}

async function confirmSettle(on) {
  const patch = on ? { confirmed_at: new Date().toISOString(), confirmed_by: state.me }
    : { confirmed_at: null, confirmed_by: null };
  await mutate(state.db.from('groups').update(patch).eq('id', state.gid));
  await refresh();
}

/* わたしの家計簿（自分の負担分だけを集計） */

function refreshKbCats() {
  const box = document.getElementById('kb-cat-body');
  if (!box) return render();
  const tmp = document.createElement('div');
  tmp.innerHTML = viewMine();
  box.innerHTML = tmp.querySelector('#kb-cat-body').innerHTML;
  for (const id of ['kb-from', 'kb-to']) document.getElementById(id).value = tmp.querySelector(`#${id}`).value;
}

function viewMine() {
  // マイナス（賭けで勝った分など）は「−」を付けて出す
  const yenS = (v) => (v < 0 ? `−${yen(-v)}` : yen(v));
  const me = state.me;
  const items = sortedExpenses()
    .map((e) => ({ e, v: isBet(e) ? -(betResult(e).get(me) || 0) : shareAmounts(e).get(me) || 0 }))
    .filter((x) => (isBet(x.e) ? x.v !== 0 : x.v > 0));
  const total = items.reduce((sum, x) => sum + x.v, 0);
  const personal = items.filter((x) => isPersonal(x.e)).reduce((sum, x) => sum + x.v, 0);
  const betNet = items.filter((x) => isBet(x.e)).reduce((sum, x) => sum + x.v, 0);
  const catOf = (e) => (isBet(e) ? '賭け' : e.category || '未分類');
  const CAT_ORDER = [...CATEGORIES, '賭け', '未分類'];
  const sum = (xs) => xs.reduce((a, x) => a + x.v, 0);

  // 種類ごとの合計（多い順）
  const byCat = (xs) => CAT_ORDER.map((c) => [c, sum(xs.filter((x) => catOf(x.e) === c)), xs.some((x) => catOf(x.e) === c)])
    .filter(([, v, has]) => v > 0 || (has && v !== 0)).map(([c, v]) => [c, v]).sort((a, b) => b[1] - a[1]);
  // 種類の割合を色分けした横棒
  const stack = (xs) => {
    // 横棒は使った分だけで描く（賭けで勝った分のマイナスは描かない）
    const pos = byCat(xs).filter(([, v]) => v > 0);
    const t = pos.reduce((a, [, v]) => a + v, 0) || 1;
    return `<span class="stack">${pos.map(([c, v]) => `<span style="width:${(v / t) * 100}%;background:${CAT_COLORS[c]}"></span>`).join('')}</span>`;
  };
  const dot = (c) => `<span class="dot" style="background:${CAT_COLORS[c]}"></span>`;

  // 旅行前の支払いは「使う日」に入れる。使う日がなければ「旅行前」にまとめる
  const dayOf = (e) => (e.prepaid ? e.used_at || 'prepaid' : e.paid_at);
  const dates = [...new Set(items.map((x) => dayOf(x.e)).filter((k) => k !== 'prepaid'))].sort();
  const dayKeys = [...(items.some((x) => dayOf(x.e) === 'prepaid') ? ['prepaid'] : []), ...dates.reverse()];

  // 日ごと：開くと、種類の見出しごとに明細が並ぶ
  const dayGroups = dayKeys.map((d) => {
    const its = items.filter((x) => dayOf(x.e) === d);
    const body = byCat(its).map(([c, v]) => `
      <div class="kb-cat"><span>${dot(c)}${esc(c)}</span><b>${yenS(v)}</b></div>
      <ul class="list">${its.filter((x) => catOf(x.e) === c).map(mineRow).join('')}</ul>`).join('');
    return `
      <details class="kb-day" data-key="day:${esc(d)}">
        <summary>
          <span class="kb-head"><span class="g-name">${d === 'prepaid' ? '旅行前' : dayLabel(d)}<span class="sub">（${its.length}件）</span></span><b>${yenS(sum(its))}</b></span>
          ${stack(its)}
        </summary>
        <div class="kb-body">${body}</div>
      </details>`;
  }).join('');

  // 種類別（折りたたみ）。期間を選べる。種類を開くと明細
  // 期間は、使った日（旅行前の支払いは使う日、なければ払った日）で絞る
  const rangeSet = state.kbRange || { from: '', to: '' };
  const useDay = (e) => (e.prepaid ? e.used_at || e.paid_at : e.paid_at);
  const allDays = items.map((x) => useDay(x.e)).sort();
  const minDay = allDays[0] || '';
  const maxDay = allDays[allDays.length - 1] || '';
  const range = { from: rangeSet.from || minDay, to: rangeSet.to || maxDay };
  const inRange = (x) => (!range.from || useDay(x.e) >= range.from) && (!range.to || useDay(x.e) <= range.to);
  const ranged = items.filter(inRange);
  const isAll = range.from <= minDay && range.to >= maxDay;
  const rangeLabel = !isAll
    ? `${range.from ? dayLabel(range.from) : '最初'} 〜 ${range.to ? dayLabel(range.to) : '最後'}`
    : '全期間';
  const catGroups = byCat(ranged).map(([c, v]) => {
    const its = ranged.filter((x) => catOf(x.e) === c);
    return `
      <details class="genre" data-key="genre:${esc(c)}">
        <summary>
          <span class="g-name">${dot(c)}${esc(c)}<span class="sub">（${its.length}件）</span></span>
          <span class="g-val">${yenS(v)}</span>
        </summary>
        <ul class="list">${its.map(mineRow).join('')}</ul>
      </details>`;
  }).join('');

  function mineRow({ e, v }) {
    return `
    <li class="item" data-act="edit-expense" data-id="${e.id}">
      <div class="main">
        <div class="title">${esc(e.title)}${isPersonal(e) ? ' <span class="tag">個人</span>' : ''}</div>
        <div class="sub">${e.paid_time && !e.prepaid ? `${e.paid_time.slice(0, 5)}・` : ''}${isBet(e) ? (v < 0 ? '賭けで勝った分' : '賭けで負けた分') : isPersonal(e) ? '自分の買い物' : `${yenS(e.jpy_amount)}のうち`}</div>
      </div>
      <div class="amt">${yenS(v)}</div>
    </li>`;
  }

  return `
    <div class="sheet">
      <div class="card">
        <h2>わたしの家計簿</h2>
        <p class="sub">「${esc(state.data.group.name)}」で${esc(nameOf(me))}が使ったお金（自分の負担分）</p>
        <div class="mine-total"><b>${yenS(total)}</b>
          <span class="sub">割り勘 ${yenS(total - personal - betNet)} ／ 自分の買い物 ${yenS(personal)}${betNet ? ` ／ 賭け ${yenS(betNet)}` : ''}</span></div>
        ${items.length ? `
          ${stack(items)}
          <details class="genre kb-cats" data-key="kb-cats">
            <summary><span class="g-name">種類別の合計</span><span class="kb-legend">${byCat(items).slice(0, 3).map(([c]) => `${dot(c)}${esc(c)}`).join(' ')}</span></summary>
            <div class="kb-range">
              <input type="date" id="kb-from" value="${esc(range.from)}" min="${allDays[0] || ''}" max="${allDays[allDays.length - 1] || ''}" aria-label="いつから">
              <span>〜</span>
              <input type="date" id="kb-to" value="${esc(range.to)}" min="${allDays[0] || ''}" max="${allDays[allDays.length - 1] || ''}" aria-label="いつまで">
              <button class="btn ghost small" data-act="kb-range-clear">全期間</button>
            </div>
            <div id="kb-cat-body">
              <div class="kb-range-total"><span>${esc(rangeLabel)}</span><b>${yenS(sum(ranged))}</b></div>
              <div class="genres">${catGroups || '<p class="empty">この期間はありません</p>'}</div>
            </div>
          </details>
          <h3>日別</h3>
          <div class="genres">${dayGroups}</div>
          <p class="hint">日を押すと、種類ごとの明細が開きます。種類は、支払いを開いて「詳細を入力」から付けたり変えたりできます。</p>` : '<p class="empty">まだありません</p>'}
        <button class="btn ghost wide" data-act="close">閉じる</button>
      </div>
    </div>`;
}

/* 個人ごとの内訳 */

function viewPerson() {
  const d = state.data;
  const id = state.view.id;
  const ids = d.members.map((m) => m.id);
  const b = computeBreakdown(ids, d.expenses, shareMap(), d.payments, calcOpts()).get(id);
  const line = (label, v, sign) => (v ? `<tr><td>${label}</td><td class="num">${sign}${yen(v)}</td></tr>` : '');
  const net = b.net > 0 ? `<span class="plus">${yen(b.net)} 受け取る</span>`
    : b.net < 0 ? `<span class="minus">${yen(-b.net)} 払う</span>` : '精算済み';

  const related = sortedExpenses().filter((e) => e.payer_id === id || sharesOf(e.id).includes(id)).map((e) => {
    const ids2 = sharesOf(e.id);
    const total = Math.round(Number(e.jpy_amount));
    if (isBet(e)) {
      const v = betResult(e).get(id) || 0;
      return `<li class="item"><div class="main">${esc(e.title)} <span class="tag">賭け</span><div class="sub">${dayLabel(e.paid_at)}</div></div><div class="amt small">${v > 0 ? `勝ち +${yen(v)}` : `負け −${yen(-v)}`}</div></li>`;
    }
    const n = ids2.length;
    const mine = ids2.includes(id) ? shareAmounts(e).get(id) : 0;
    const parts = [];
    if (e.payer_id === id) parts.push(`立て替え ${yen(total)}`);
    if (mine) parts.push(`負担 ${yen(mine)}`);
    if (settledOf(e).includes(id)) parts.push('その場で精算済み');
    return `<li class="item"><div class="main">${esc(e.title)}<div class="sub">${dayLabel(e.paid_at)}${e.paid_time ? ` ${e.paid_time.slice(0, 5)}` : ''}・${n}人${fixedOf(e) ? '（個別金額）' : 'で割り勘'}</div></div><div class="amt small">${parts.join('<br>')}</div></li>`;
  }).join('');

  return `
    <div class="sheet">
      <div class="card">
        <h2>${esc(nameOf(id))} の内訳</h2>
        <table class="calc">
          ${line('立て替えた合計', b.paid, '+')}
          ${line('自分の負担分', b.owed, '−')}
          ${line('その場で払った分', b.spotGave, '+')}
          ${line('その場で受け取った分', b.spotGot, '−')}
          ${line('渡したお金（送金・前払い・貸した）', b.sent, '+')}
          ${line('受け取ったお金（送金・前払い・借りた）', b.received, '−')}
          ${b.bet ? line('賭けの勝ち負け', Math.abs(b.bet), b.bet > 0 ? '+' : '−') : ''}
          <tr class="total"><td>差し引き</td><td class="num">${net}</td></tr>
        </table>
        <h3>関わった支払い</h3>
        ${related ? `<ul class="list">${related}</ul>` : '<p class="empty">まだありません</p>'}
        <button class="btn ghost wide" data-act="close">閉じる</button>
      </div>
    </div>`;
}

/* メンバーの管理 */

// 支払いや送金に関わっている人は、消すとデータが壊れるので削除できない
function memberInUse(id) {
  const d = state.data;
  return d.allExpenses.some((e) => e.payer_id === id)
    || d.shares.some((s) => s.member_id === id)
    || d.payments.some((p) => p.from_member_id === id || p.to_member_id === id);
}

function viewMembers() {
  const d = state.data;
  return `
    <div class="sheet">
      <div class="card">
        <h2>メンバー</h2>
        <ul class="members">${d.members.map((m) => `
          <li>
            <form class="row member-form" data-id="${m.id}">
              <input name="name" required maxlength="20" value="${esc(m.name)}">
              <button class="btn small">名前を変更</button>
              <button type="button" class="btn small danger" data-act="delete-member" data-id="${m.id}">削除</button>
            </form>
            <div class="pin-row sub">暗証番号：${m.pin_set ? '設定済み' : '未設定'}
              ${m.pin_set ? `<button type="button" class="link" data-act="reset-pin" data-id="${m.id}">リセット</button>` : ''}</div>
          </li>`).join('')}</ul>
        <p class="hint">支払いや送金に関わっている人は削除できません。暗証番号を忘れた人がいたらリセットしてください。その人は次に開いたときに新しい番号を決めます（リセットした人はログに残ります）。</p>
        <h3>メンバーを追加</h3>
        <form id="add-member-form" class="row">
          <input name="name" required maxlength="20" placeholder="名前">
          <button class="btn primary">追加</button>
        </form>
        <button class="btn ghost wide" data-act="close">閉じる</button>
      </div>
    </div>`;
}

async function resetPin(id) {
  const self = id === state.me;
  const msg = self ? '自分の暗証番号をリセットしますか？ このあと新しい番号を決め直します。'
    : `${nameOf(id)} さんの暗証番号をリセットしますか？ リセットしたことはログに残ります。`;
  if (!await askConfirm(msg, { ok: 'リセットする', danger: true })) return;
  await check(state.db.rpc('reset_pin', { p_member: id }));
  if (self) {
    logout();
    await load();
    state.pick = id;
    render();
    return;
  }
  await refresh();
  toast('暗証番号をリセットしました');
}

async function renameMember(id, name) {
  name = name.trim();
  if (!name) return;
  if (state.data.members.some((m) => m.name === name && m.id !== id)) return toast('同じ名前の人がいます');
  await mutate(state.db.from('members').update({ name }).eq('id', id));
  await refresh();
  toast('名前を変更しました');
}

async function deleteMember(id) {
  if (id === state.me) return toast('自分は削除できません');
  if (memberInUse(id)) return toast('支払いや送金に関わっているため削除できません');
  if (!await askConfirm(`${nameOf(id)} をメンバーから削除しますか？`, { ok: '削除する', danger: true })) return;
  await mutate(state.db.from('members').delete().eq('id', id));
  await refresh();
}

async function addMember(name) {
  name = name.trim();
  if (!name) return;
  if (state.data.members.some((m) => m.name === name)) return toast('同じ名前の人がいます');
  await check(state.db.from('members').insert({ group_id: state.gid, name }));
  await refresh();
  toast('追加しました');
}

/* 二重入力の警告（支払いと貸し借りの両方を見る） */

function findDuplicates(date, amount, excludeId) {
  const d = state.data;
  const hits = [];
  for (const e of d.expenses) {
    if (e.id !== excludeId && e.paid_at === date && Math.round(Number(e.jpy_amount)) === amount) {
      hits.push(`支払い「${e.title}」（${nameOf(e.payer_id)}が立て替え）`);
    }
  }
  for (const p of d.payments) {
    if (p.kind === 'loan' && p.id !== excludeId && localDate(p.created_at) === date && Number(p.amount) === amount) {
      hits.push(`貸し借り「${nameOf(p.to_member_id)}が${nameOf(p.from_member_id)}から借りた」`);
    }
    if (p.kind === 'advance' && localDate(p.created_at) === date && Number(p.amount) === amount) {
      hits.push(`前払い金「${nameOf(p.from_member_id)}から${nameOf(p.to_member_id)}へ」`);
    }
  }
  return hits;
}

async function okToSaveDespiteDuplicates(date, amount, excludeId) {
  const hits = findDuplicates(date, amount, excludeId);
  if (!hits.length) return true;
  return askConfirm(`同じ日付・同じ金額（${yen(amount)}）の記録がすでにあります。\n\n${hits.map((h) => `・${h}`).join('\n')}\n\n二重入力ではありませんか？　このまま保存しますか？`, { ok: '保存する' });
}

/* 削除した支払い・貸し借りの復元 */

async function restoreFromLog(logId, quiet = false) {
  const d = state.data;
  const l = d.logs.find((x) => x.id === logId);
  if (!l || l.action !== 'DELETE') return;
  const r = l.detail || {};
  if (l.table_name === 'expenses') {
    if (d.allExpenses.some((e) => e.id === r.id)) return toast('すでに元に戻っています');
    if (!d.members.some((m) => m.id === r.payer_id)) return toast('立て替えた人がもういないため戻せません');
    if (!quiet && !await askConfirm(`支払い「${r.title}」（${yen(r.jpy_amount)}）を元に戻しますか？`, { ok: '元に戻す' })) return;
    const row = {};
    for (const k of ['id', 'group_id', 'payer_id', 'title', 'amount', 'currency', 'rate', 'jpy_amount', 'jpy_confirmed', 'receipt_path', 'paid_at', 'paid_time', 'category', 'prepaid', 'used_at', 'bet', 'shares_text', 'created_at']) {
      if (k in r) row[k] = r[k];
    }
    await check(state.db.from('expenses').insert(row));
    const memberIds = d.members.map((m) => m.id);
    let shares = (r.shares || []).filter((s) => memberIds.includes(s.member_id));
    if (!shares.length) {
      shares = memberIds.map((id) => ({ member_id: id, settled: false }));
      toast('割る人は全員に戻しました。必要なら直してください');
    }
    await check(state.db.from('expense_shares').insert(shares.map((s) => ({
      expense_id: r.id, member_id: s.member_id, group_id: state.gid, settled: !!s.settled,
      fixed_amount: s.fixed_amount ?? null,
    }))));
  } else if (l.table_name === 'payments') {
    if (d.payments.some((p) => p.id === r.id)) return toast('すでに元に戻っています');
    if (!quiet && !await askConfirm('この記録を元に戻しますか？', { ok: '元に戻す' })) return;
    const row = {};
    for (const k of ['id', 'group_id', 'from_member_id', 'to_member_id', 'amount', 'kind', 'note', 'created_at']) row[k] = r[k];
    await check(state.db.from('payments').insert(row));
  } else {
    return;
  }
  await refresh();
  if (l.table_name === 'expenses') await syncPendingItem(r.id);
  toast('元に戻しました');
}

/* メモタブ */

function viewMemo() {
  const d = state.data;
  const items = d.items.map((it) => `
    <li class="item">
      <label class="check grow">
        <input type="checkbox" data-act="toggle-item" data-id="${it.id}" ${it.done ? 'checked' : ''}>
        <span class="${it.done ? 'done' : ''}">${esc(it.text)}</span>
      </label>
      ${it.done && it.done_by ? `<span class="sub">${esc(nameOf(it.done_by))}</span>` : ''}
      <button class="x" data-act="delete-item" data-id="${it.id}" aria-label="削除">×</button>
    </li>`).join('');
  const notes = d.notes.map((n) => `
    <li class="note">
      <div class="body">${esc(n.body)}</div>
      <div class="meta"><span class="sub">${fmtTime(n.created_at)}</span>
        <button class="x" data-act="delete-note" data-id="${n.id}" aria-label="削除">×</button></div>
    </li>`).join('');
  return `
    <h3>チェックリスト</h3>
    <form id="item-form" class="row">
      <input name="text" required maxlength="80" placeholder="例：レンタカーを予約">
      <button class="btn primary">追加</button>
    </form>
    ${d.items.length ? `<ul class="list">${items}</ul>` : '<p class="empty">項目はまだありません</p>'}
    <h3>メモ</h3>
    <form id="note-form">
      <textarea name="body" required maxlength="1000" rows="3" placeholder="集合場所、予約番号など"></textarea>
      <button class="btn primary">メモを追加</button>
    </form>
    ${d.notes.length ? `<ul class="notes">${notes}</ul>` : ''}`;
}

/* ログタブ */

// 支払いの変更前→変更後を文章にする
// 支払いの変更点を { 項目, 前, 後 } の一覧にする
function expenseChanges(o, n) {
  const out = [];
  const add = (label, a, b) => out.push({ label, from: a, to: b });
  if (o.title !== n.title) add('名前', o.title, n.title);
  if (Math.round(Number(o.jpy_amount)) !== Math.round(Number(n.jpy_amount))) add('金額', yen(o.jpy_amount), yen(n.jpy_amount));
  if ((o.currency !== n.currency || Number(o.amount) !== Number(n.amount)) && (o.currency !== 'JPY' || n.currency !== 'JPY')) {
    add('元の金額', `${Number(o.amount).toLocaleString('ja-JP')} ${o.currency}`, `${Number(n.amount).toLocaleString('ja-JP')} ${n.currency}`);
  }
  if (o.payer_id !== n.payer_id) add('立て替えた人', nameOf(o.payer_id), nameOf(n.payer_id));
  if (o.paid_at !== n.paid_at) add('日付', o.paid_at, n.paid_at);
  if ((o.paid_time || '') !== (n.paid_time || '')) add('時間', (o.paid_time || 'なし').slice(0, 5), (n.paid_time || 'なし').slice(0, 5));
  if ((o.category || '') !== (n.category || '')) add('種類', o.category || '未分類', n.category || '未分類');
  if (!!o.prepaid !== !!n.prepaid) add('旅行前', o.prepaid ? 'はい' : 'いいえ', n.prepaid ? 'はい' : 'いいえ');
  if ((o.used_at || '') !== (n.used_at || '') && ('used_at' in n)) add('使う日', o.used_at || 'なし', n.used_at || 'なし');
  if (!!o.bet !== !!n.bet) add('賭け', o.bet ? 'はい' : 'いいえ', n.bet ? 'はい' : 'いいえ');
  // 割る人の記録がない古い支払いは、比べられないので出さない
  if (o.shares_text && n.shares_text && o.shares_text !== n.shares_text) add('割る人', o.shares_text, n.shares_text);
  return out;
}

// 誰の分・個別の金額・勝ち負けを、ログ用の短い文章にする
function sharesText(ids, fixed, bet, settled) {
  const order = state.data.members.map((m) => m.id).filter((id) => ids.includes(id));
  const parts = order.map((id) => {
    const v = fixed?.get(id);
    if (bet) return `${nameOf(id)} ${v > 0 ? '勝ち' : '負け'}${yen(Math.abs(v))}`;
    return v != null ? `${nameOf(id)} ${yen(v)}` : nameOf(id);
  });
  const spot = settled.length ? `（その場で精算：${settled.map(nameOf).join('・')}）` : '';
  return parts.join('・') + spot;
}

function expenseDiff(o, n) {
  const ch = expenseChanges(o, n);
  return ch.length ? ch.map((c) => `${c.label} ${c.from} → ${c.to}`).join('、') : '割る人などを変更';
}

function describeLog(l) {
  const r = l.detail || {};
  const A = { INSERT: '追加', UPDATE: '変更', DELETE: '削除' }[l.action] ?? l.action;
  switch (l.table_name) {
    case 'members':
      if (l.action === 'PIN_SET') return `${r.name} さんが暗証番号を設定した`;
      if (l.action === 'LOGIN') return `${r.name} さんが暗証番号でログインした`;
      if (l.action === 'PIN_RESET') return `${r.name} さんの暗証番号をリセットした`;
      if (l.action === 'PIN_LOCKED') return `${r.name} さんの暗証番号のまちがいが続いたため、${minutesText(r.minutes)}ロックした`;
      if (l.action === 'UPDATE' && l.old_detail && l.old_detail.name !== r.name) {
        return `メンバーの名前を変更：${l.old_detail.name} → ${r.name}`;
      }
      return `メンバーを${A}：${r.name}`;
    case 'expenses':
      if (l.action === 'IMPORT') {
        return `一括登録で${[r.added ? `${r.added}件追加（合計 ${yen(r.total)}）` : '', r.updated ? `${r.updated}件更新` : ''].filter(Boolean).join('・')}`;
      }
      if (l.reverted) return `支払い「${r.title}」を一度変更して、元に戻した（途中：${l.reverted}）`;
      if (l.action === 'UPDATE' && l.old_detail) return `支払い「${r.title}」を変更：${expenseDiff(l.old_detail, r)}`;
      return `支払いを${A}：${r.title}（${yen(r.jpy_amount)}）`;
    case 'payments': {
      if (r.kind === 'advance') {
        const adv = `${nameOf(r.from_member_id)} → ${nameOf(r.to_member_id)} ${yen(r.amount)}${r.note ? `（${r.note}）` : ''}`;
        return l.action === 'DELETE' ? `前払い金を削除：${adv}` : `前払い金を${A}：${adv}`;
      }
      if (r.kind === 'loan') {
        const loan = `${nameOf(r.to_member_id)}が${nameOf(r.from_member_id)}から${yen(r.amount)}借りた${r.note ? `（${r.note}）` : ''}`;
        return l.action === 'DELETE' ? `貸し借りを削除：${loan}` : `貸し借りを${A}：${loan}`;
      }
      const what = `${nameOf(r.from_member_id)} → ${nameOf(r.to_member_id)} ${yen(r.amount)}`;
      if (l.action === 'INSERT') return `送金済みにした：${what}`;
      if (l.action === 'DELETE') return `送金済みを取り消した：${what}`;
      return `送金を変更：${what}`;
    }
    case 'notes':
      return `メモを${A}：${String(r.body ?? '').slice(0, 30)}`;
    case 'groups':
      if (l.action === 'CONFIRM') return '精算を確定した';
      if (l.action === 'UNCONFIRM') return '精算の確定を取り消した';
      if (l.action === 'SETTLE_MODE') {
        return r.settle_mode === 'hub' ? `精算方法を「幹事にまとめる」（幹事：${nameOf(r.hub_member_id)}）にした` : '精算方法を「自動」にした';
      }
      return '精算の設定を変更';
    case 'checklist_items':
      if (l.action === 'UPDATE') return `「${r.text}」の${r.done ? 'チェックを付けた' : 'チェックを外した'}`;
      return `チェック項目を${A}：${r.text}`;
    default:
      return `${l.table_name} を${A}`;
  }
}

function canRestore(l) {
  if (l.action !== 'DELETE') return false;
  const id = l.detail?.id;
  if (l.table_name === 'expenses') return !state.data.allExpenses.some((e) => e.id === id);
  if (l.table_name === 'payments') return !state.data.payments.some((p) => p.id === id);
  return false;
}

// 「お金の変更・削除」に入れるもの。
// お金をこっそり動かしていないかを確かめるための欄なので、お金に関わる変更・削除と、
// その前ぶれになりうる「確定の取り消し」「暗証番号のリセット」だけを入れる
// 支払いの変更が、お金に関わるものか。
// 種類・名前・日付・時間だけの変更は入れない。見える項目に変化がない変更は「割る人」などの変更なので入れる
const MONEY_FIELDS = ['金額', '元の金額', '立て替えた人', '割る人', '賭け'];
function isMoneyUpdate(l) {
  if (l.table_name !== 'expenses' || l.action !== 'UPDATE' || !l.old_detail) return true;
  const ch = expenseChanges(l.old_detail, l.detail || {});
  return ch.length === 0 || ch.some((c) => MONEY_FIELDS.includes(c.label));
}

// 種類・旅行前の印だけを変えたもの（お金も中身も変わらない）
function isLabelOnlyUpdate(l) {
  if (l.table_name !== 'expenses' || l.action !== 'UPDATE' || !l.old_detail) return false;
  const ch = expenseChanges(l.old_detail, l.detail || {});
  return ch.length > 0 && ch.every((c) => ['種類', '旅行前', '使う日'].includes(c.label));
}

function isMoneyChange(l) {
  if (l.table_name === 'expenses' && l.action === 'UPDATE') return isMoneyUpdate(l);
  if ((l.table_name === 'expenses' || l.table_name === 'payments') && (l.action === 'UPDATE' || l.action === 'DELETE')) return true;
  return l.action === 'UNCONFIRM' || l.action === 'PIN_RESET';
}

// 自分に関係するログか（自分がした操作、または自分が関わる支払い・送金・メンバー）
function logInvolvesMe(l) {
  const me = state.me;
  const r = l.detail || {};
  if (l.member_id === me) return true;
  switch (l.table_name) {
    case 'expenses': {
      if (r.payer_id === me) return true;
      if (Array.isArray(r.shares)) return r.shares.some((x) => x.member_id === me);
      return sharesOf(r.id).includes(me);
    }
    case 'payments': return r.from_member_id === me || r.to_member_id === me;
    case 'members': return r.id === me || r.target === me;
    case 'checklist_items': return r.done_by === me;
    default: return false;
  }
}

function viewLog() {
  const all = state.data.logs;
  if (!all.length) return '<p class="empty">まだ記録がありません</p>';
  const filter = state.logFilter || 'all';
  const FILTERS = {
    all: () => true,
    mine: (l) => logInvolvesMe(l) && !isLabelOnlyUpdate(l),
    changes: isMoneyChange,
  };
  const logs = all.filter(FILTERS[filter] || FILTERS.all);
  const count = state.logCount || LOG_PAGE;
  const LABEL = {
    INSERT: ['追加', 'add'], UPDATE: ['変更', 'upd'], DELETE: ['削除', 'del'],
    CONFIRM: ['確定', 'cfm'], UNCONFIRM: ['確定取消', 'unc'], SETTLE_MODE: ['精算方法', 'upd'],
    PIN_SET: ['暗証番号', 'info'], LOGIN: ['ログイン', 'info'], PIN_RESET: ['リセット', 'del'], PIN_LOCKED: ['ロック', 'del'],
  };

  const row = (l) => {
    const [label, cls] = LABEL[l.action] || [l.action, 'info'];
    // 支払いの変更は、項目ごとに「前 → 後」を並べて見せる
    let body = esc(describeLog(l));
    if (l.table_name === 'expenses' && l.action === 'UPDATE' && l.old_detail) {
      const ch = expenseChanges(l.old_detail, l.detail || {});
      body = `支払い「${esc(l.detail?.title)}」${ch.length ? `<div class="diffs">${ch.map((c) => `
        <div class="diff"><span class="d-label">${esc(c.label)}</span><s>${esc(c.from)}</s> → <b>${esc(c.to)}</b></div>`).join('')}</div>` : '<div class="sub">割る人などを変更</div>'}`;
    }
    return `
      <li class="item log ${l.action === 'DELETE' ? 'deleted' : ''}">
        <span class="act ${cls}">${label}</span>
        <div class="main">${body}<div class="sub">${fmtTime(l.created_at)}・${esc(l.member_id ? nameOf(l.member_id) : '不明')}</div></div>
        ${canRestore(l) ? `<button class="btn small" data-act="restore" data-id="${l.id}">元に戻す</button>` : ''}
      </li>`;
  };

  const n = (k) => all.filter(FILTERS[k]).length;
  const tab = (k, label) => `<button class="${filter === k ? 'on' : ''}" data-act="log-filter" data-filter="${k}">${label}<span class="cnt">${n(k)}</span></button>`;
  const empty = { all: 'まだ記録がありません', mine: 'あなたに関係する記録はまだありません', changes: 'お金に関わる変更や削除はまだありません' };
  return `
    <div class="seg log-seg">${tab('all', 'すべて')}${tab('mine', '自分関連')}${tab('changes', 'お金の変更・削除')}</div>
    ${logs.length ? `<ul class="list">${logs.slice(0, count).map(row).join('')}</ul>` : `<p class="empty">${empty[filter]}</p>`}
    ${logs.length > count ? `<button class="btn ghost wide more-btn" data-act="log-more">もっと見る（残り${logs.length - count}件）</button>` : ''}`;
}

/* ---------- 共有 ---------- */

async function share() {
  const url = groupUrl();
  const text = `「${state.data.group.name}」の精算はこちら\n${url}`;
  const lineUrl = `https://line.me/R/share?text=${encodeURIComponent(text)}`;
  app.insertAdjacentHTML('beforeend', `
    <div class="sheet" id="share-sheet">
      <div class="card">
        <h2>メンバーに共有</h2>
        <p class="sub">このURLを知っている人は、誰でも見たり編集したりできます。</p>
        <input readonly value="${esc(url)}" onclick="this.select()">
        <a class="btn primary wide line" href="${lineUrl}" target="_blank" rel="noopener">LINEで送る</a>
        <button class="btn wide" data-act="copy-url">URLをコピー</button>
        <div class="tips">
          <p><b>見失わないコツ：</b>LINEで送ったメッセージを長押しして「アナウンス」に登録すると、トークの上に固定されます。</p>
          <p><b>ホーム画面に追加：</b>iPhoneはSafariの共有ボタン →「ホーム画面に追加」、Androidはメニュー →「ホーム画面に追加」で、アプリのように開けます。</p>
        </div>
        <button class="btn ghost wide" data-act="close-share">閉じる</button>
      </div>
    </div>`);
}

async function copyUrl() {
  try {
    await navigator.clipboard.writeText(groupUrl());
    toast('コピーしました');
  } catch {
    prompt('このURLをコピーしてください', groupUrl());
  }
}

/* ---------- 操作の受け付け ---------- */

/* 折りたたみ（詳細など）を、なめらかにスライドして開閉する */
const reduceMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function slideDetails(det) {
  if (det._anim) {
    det._anim.cancel();
    det._anim = null;
  }
  const opening = !det.open;
  const start = det.offsetHeight;
  det.open = true;                 // 開いた状態の高さを測るため、いったん開く
  const full = det.offsetHeight;
  det.open = opening;
  const end = opening ? full : det.offsetHeight;
  det.open = true;                 // 閉じるときも、動いている間は中身を見せておく
  det.style.overflow = 'hidden';
  det._anim = det.animate(
    [{ height: `${start}px` }, { height: `${end}px` }],
    { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
  );
  det._anim.onfinish = () => {
    det.open = opening;
    det.style.overflow = '';
    det._anim = null;
  };
}

app.addEventListener('click', (ev) => {
  const summary = ev.target.closest('summary');
  if (!summary || reduceMotion()) return;
  const det = summary.parentElement;
  if (det?.tagName !== 'DETAILS') return;
  ev.preventDefault();
  slideDetails(det);
});

app.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-act]');
  if (!t) return;
  const id = t.dataset.id;
  switch (t.dataset.act) {
    case 'add-member-input':
      document.getElementById('member-inputs').insertAdjacentHTML('beforeend', memberInput());
      break;
    case 'pick-me': setMe(id); break;
    case 'change-me':
      logout();
      render();
      break;
    case 'pick-back': state.pick = null; render(); break;
    case 'reset-pin': run(() => resetPin(id)); break;
    case 'tab': state.tab = t.dataset.tab; render(); break;
    case 'list-filter':
      state.listFilter = t.dataset.filter;
      state.showCount = PAGE_SIZE;
      render();
      break;
    case 'show-more': state.showCount = (state.showCount || PAGE_SIZE) + PAGE_STEP; render(); break;
    case 'log-filter': state.logFilter = t.dataset.filter; state.logCount = LOG_PAGE; render(); break;
    case 'log-more': state.logCount = (state.logCount || LOG_PAGE) + LOG_PAGE; render(); break;
    case 'share':
      lsDel(`guide:${state.gid}`);
      app.querySelector('.guide')?.remove();
      share();
      break;
    case 'since-ok': lsSet(seenKey(), latestLogTime()); render(); break;
    case 'since-log':
      lsSet(seenKey(), latestLogTime());
      state.tab = 'log';
      state.logFilter = 'mine';
      render();
      break;
    case 'dismiss-guide': lsDel(`guide:${state.gid}`); render(); break;
    case 'copy-url': copyUrl(); break;
    case 'close-share': document.getElementById('share-sheet')?.remove(); break;
    case 'new-expense': state.view = { type: 'expense', id: null, newId: uuid() }; render(); break;
    case 'open-mine': state.view = { type: 'mine' }; render(); break;
    case 'kb-range-clear': {
      state.kbRange = { from: '', to: '' };
      refreshKbCats();
      break;
    }
    case 'open-import': state.imp = { text: '' }; state.view = { type: 'import' }; render(); break;
    case 'imp-parse': {
      state.imp.text = document.getElementById('imp-text').value;
      if (!state.imp.text.trim()) { toast('文字列を貼り付けてください'); break; }
      run(parseImportText);
      break;
    }
    case 'imp-back': state.imp = { text: state.imp.text }; impRender(); break;
    case 'imp-date': {
      const v = document.getElementById('imp-date').value;
      if (!v) { toast('日付を選んでください'); break; }
      state.imp.bulkDate = v;
      for (const r of state.imp.rows) r.date = v;
      impRender();
      break;
    }
    case 'imp-save': run(saveImport); break;
    case 'imp-copy-ai': {
      const text = aiPromptText();
      const ta = document.getElementById('imp-ai-text');
      const done = () => toast('コピーしました。AIに貼り付けて、一番下の「メモ」を書いてください');
      const fallback = () => {
        // コピーできないときは、文を出して自分で選んでもらう
        ta.hidden = false;
        ta.value = text;
        ta.focus();
        ta.select();
        toast('文を選択しました。「コピー」を押してください');
      };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
      break;
    }
    case 'imp-undo': {
      const batch = t.dataset.batch;
      run(async () => {
        const ok = await askConfirm('この回のまとめて登録を取り消しますか？追加した支払いは削除し、上書きした支払いは前の内容に戻します。', { ok: '取り消す', danger: true });
        if (!ok) return;
        let res;
        try {
          res = await check(state.db.rpc('import_undo', { p_batch: batch }));
        } catch (err) {
          if (/not_logged_in/.test(String(err?.message || err))) return logout('ログインの有効期限が切れたか、暗証番号がリセットされました。もう一度ログインしてください。');
          throw err;
        }
        await load();
        state.imp = { text: state.imp?.text || '' };
        render();
        toast([res.removed ? `${res.removed}件を削除` : '', res.restored ? `${res.restored}件を元に戻しました` : '',
          res.skipped ? `${res.skipped}件はあとから変更されていたため、そのままです` : ''].filter(Boolean).join('・') || '取り消すものがありませんでした');
      });
      break;
    }
    case 'new-personal': state.view = { type: 'expense', id: null, newId: uuid(), personal: true }; render(); break;
    case 'edit-expense': state.view = { type: 'expense', id, snapshot: expenseSnapshot(id) }; render(); break;
    case 'close': state.view = null; render(); break;
    case 'fetch-rate': run(fillRate); break;
    case 'amount-plus': {
      const input = document.querySelector('#expense-form input[name="amount"]');
      // 1回押すと＋、続けて押すと×、もう1回で＋に戻る
      if (/[+＋]$/.test(input.value)) input.value = input.value.slice(0, -1) + '×';
      else if (/[×*]$/.test(input.value)) input.value = input.value.slice(0, -1) + '+';
      else if (input.value) input.value += '+';
      input.focus();
      updatePreview();
      break;
    }
    case 'delete-expense':
      run(async () => {
        if (!await askConfirm('この支払いを削除しますか？', { ok: '削除する', danger: true })) return;
        {
          const delId = state.view.id;
          await mutate(state.db.from('expenses').delete().eq('id', delId));
          state.view = null;
          await refresh();
          offerUndo(delId, '支払いを削除しました');
        }
      });
      break;
    case 'mode': run(() => setMode(t.dataset.mode)); break;
    case 'paid': run(() => markPaid(Number(t.dataset.i))); break;
    case 'undo-paid':
      run(async () => {
        if (!await askConfirm('この送金済みを取り消しますか？', { ok: '取り消す', danger: true })) return;
        {
          await mutate(state.db.from('payments').delete().eq('id', id));
          await refresh();
          offerUndo(id, '送金済みを取り消しました');
        }
      });
      break;
    case 'toggle-item':
      run(async () => {
        await mutate(state.db.from('checklist_items')
          .update({ done: t.checked, done_by: t.checked ? state.me : null }).eq('id', id));
        await refresh();
      });
      break;
    case 'forget-group': forgetGroup(id); renderTop(); break;
    case 'open-members': state.view = { type: 'members' }; render(); break;
    case 'open-person': state.view = { type: 'person', id }; render(); break;
    case 'delete-member': run(() => deleteMember(id)); break;
    case 'restore': run(() => restoreFromLog(id)); break;
    case 'confirm-settle': run(() => confirmSettle(true)); break;
    case 'unconfirm':
      run(async () => {
        if (await askConfirm('確定を取り消しますか？', { ok: '取り消す', danger: true })) await confirmSettle(false);
      });
      break;
    case 'copy-settle': {
      const text = settleText(currentPlan().plan);
      navigator.clipboard.writeText(text).then(() => toast('コピーしました'), () => prompt('コピーしてください', text));
      break;
    }
    case 'delete-advance':
      run(async () => {
        if (!await askConfirm('この前払い金の記録を削除しますか？', { ok: '削除する', danger: true })) return;
        {
          await mutate(state.db.from('payments').delete().eq('id', id));
          await refresh();
          offerUndo(id, '前払い金を削除しました');
        }
      });
      break;
    case 'delete-loan':
      run(async () => {
        if (!await askConfirm('この貸し借りの記録を削除しますか？', { ok: '削除する', danger: true })) return;
        {
          await mutate(state.db.from('payments').delete().eq('id', id));
          await refresh();
          offerUndo(id, '貸し借りを削除しました');
        }
      });
      break;
    case 'delete-item': {
      const it = state.data.items.find((x) => x.id === id);
      run(async () => {
        if (!await askConfirm(`「${it?.text ?? ''}」を削除しますか？`, { ok: '削除する', danger: true })) return;
        await mutate(state.db.from('checklist_items').delete().eq('id', id));
        await refresh();
      });
      break;
    }
    case 'delete-note':
      run(async () => {
        if (!await askConfirm('このメモを削除しますか？', { ok: '削除する', danger: true })) return;
        await mutate(state.db.from('notes').delete().eq('id', id));
        await refresh();
      });
      break;
    default:
      break;
  }
});

app.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  if (f.classList.contains('member-form')) {
    run(() => renameMember(f.dataset.id, f.name.value));
    return;
  }
  switch (f.id) {
    case 'pin-form': run(() => submitPin(f)); break;
    case 'add-member-form': run(() => addMember(f.name.value)); break;
    case 'create-form': run(() => createGroup(f)); break;
    case 'join-form': run(() => joinGroup(f)); break;
    case 'expense-form': run(() => saveExpense(f)); break;
    case 'item-form':
      run(async () => {
        await check(state.db.from('checklist_items').insert({ group_id: state.gid, text: f.text.value.trim() }));
        f.reset();
        await refresh();
      });
      break;
    case 'manual-pay-form':
      run(async () => {
        const from = f.from.value;
        const to = f.to.value;
        const amount = Math.round(Number(f.amount.value));
        if (from === to) return toast('払った人と受け取った人が同じです');
        if (!(amount > 0)) return toast('金額を入れてください');
        await check(state.db.from('payments').insert({
          group_id: state.gid, from_member_id: from, to_member_id: to, amount,
        }));
        f.reset();
        closeSection(f);
        await refresh();
        toast('記録しました');
      });
      break;
    case 'advance-form': run(() => saveAdvance(f)); break;
    case 'loan-form':
      run(async () => {
        const borrower = f.borrower.value;
        const lender = f.lender.value;
        const amount = Math.round(Number(f.amount.value));
        if (borrower === lender) return toast('借りた人と貸した人が同じです');
        if (!(amount > 0)) return toast('金額を入れてください');
        if (!await okToSaveDespiteDuplicates(today(), amount, null)) return;
        // 貸した人 → 借りた人 へお金が動いたので、貸した人が受け取る側になる
        await check(state.db.from('payments').insert({
          group_id: state.gid,
          from_member_id: lender,
          to_member_id: borrower,
          amount,
          kind: 'loan',
          note: f.note.value.trim() || null,
        }));
        f.reset();
        closeSection(f);
        await refresh();
        toast('記録しました');
      });
      break;
    case 'note-form':
      run(async () => {
        await check(state.db.from('notes').insert({ group_id: state.gid, body: f.body.value.trim() }));
        f.reset();
        await refresh();
      });
      break;
    default:
      break;
  }
});

app.addEventListener('change', (ev) => {
  const t = ev.target;
  if (t.id === 'kb-from' || t.id === 'kb-to') {
    let from = document.getElementById('kb-from').value;
    let to = document.getElementById('kb-to').value;
    // 逆に選んだときは入れ替える
    if (from && to && from > to) {
      [from, to] = [to, from];
      document.getElementById('kb-from').value = from;
      document.getElementById('kb-to').value = to;
    }
    state.kbRange = { from, to };
    refreshKbCats();
    return;
  }
  if (state.imp && t.dataset.impMap !== undefined) { state.imp.map[t.dataset.impMap] = t.value; impRender(); return; }
  if (state.imp && t.dataset.impSel !== undefined) { state.imp.sel[t.dataset.impSel] = t.checked; impRender(); return; }
  if (state.imp && t.id === 'imp-cat') { state.imp.category = t.value; return; }
  if (t.name === 'prepaid' && t.closest('#expense-form')) t.form.querySelector('.use-date').hidden = !t.checked;
  // 勝ちと負けは、どちらか一方だけ
  if (t.checked && /^(win|lose)_/.test(t.name)) {
    const other = t.form.elements[t.name.replace(/^(win|lose)_/, (x) => (x === 'win_' ? 'lose_' : 'win_'))];
    if (other) other.checked = false;
  }
  if (t.closest('#expense-form')) updatePreview();
  if (t.closest('#advance-form')) updateAdvancePreview();
  if (t.name === 'currency' && t.value !== 'JPY') run(fillRate);
  if (t.id === 'list-filter' || t.id === 'list-sort') {
    if (t.id === 'list-filter') state.listFilter = t.value;
    else state.listSort = t.value;
    state.showCount = PAGE_SIZE;
    t.blur();
    render();
    return;
  }
  if (t.id === 'settle-all') {
    const f = t.closest('form');
    const shares = [...f.querySelectorAll('input[name="share"]:checked')].map((i) => i.value);
    f.querySelectorAll('input[name="settled"]').forEach((i) => {
      i.checked = t.checked && shares.includes(i.value) && i.value !== f.payer.value;
    });
  }
  if (t.id === 'hub-select') {
    run(async () => {
      await mutate(state.db.from('groups').update({ hub_member_id: t.value }).eq('id', state.gid));
      await refresh();
    });
  }
});

['input', 'change'].forEach((type) => app.addEventListener(type, (ev) => {
  if (ev.target.closest('form')) saveDraftSoon();
}));

// 金額の欄から離れたら、足し算の式を計算結果に置き換える
app.addEventListener('focusout', (ev) => {
  const t = ev.target;
  if (t.name === 'amount' && t.closest('#expense-form') && hasOperator(t.value)) {
    const v = evalAmount(t.value);
    if (!Number.isNaN(v)) {
      t.value = String(v);
      updatePreview();
      saveDraftSoon();
    }
  }
});

// ページを離れる直前にも下書きを残す
window.addEventListener('pagehide', saveDraft);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveDraft(); });

app.addEventListener('input', (ev) => {
  if (ev.target.id === 'imp-text' && state.imp) state.imp.text = ev.target.value;
  if (/^betamt_/.test(ev.target.name || '')) ev.target.dataset.manual = ev.target.value;
  if (ev.target.closest('#advance-form')) updateAdvancePreview();
  if (ev.target.closest('#expense-form')) updatePreview();
});

/* ---------- 自動で最新にする ---------- */

// 10秒ごとに最新を読み込む。入力途中の文字を消さないように、何か書きかけのときは更新しない
function hasDraft() {
  if (state.view || document.getElementById('share-sheet')) return true;
  // 入力欄にカーソルがある間は更新しない（描き直すとカーソルが外れるため）。
  // それ以外は描き直しても入力値は残るので、更新してよい
  const a = document.activeElement;
  if (a && app.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return true;
  return false;
}

// しばらく操作がなければ自動更新を止める（開きっぱなしのスマホがアクセスし続けないように）
const IDLE_MS = () => window.__idleMs || 5 * 60 * 1000; // 5分
let lastActivity = Date.now();

function setIdle(on) {
  state.idle = on;
  document.getElementById('idle-bar')?.remove();
  if (on) {
    const bar = document.createElement('button');
    bar.id = 'idle-bar';
    bar.type = 'button';
    bar.textContent = 'しばらく操作がないため、自動更新を止めています。タップで最新にします';
    document.body.appendChild(bar);
  }
}

function markActive() {
  lastActivity = Date.now();
  if (state.idle) {
    setIdle(false);
    if (state.gid && state.me && !state.busy && !hasDraft()) load().then(render).catch(() => {});
  }
}
['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach((t) => window.addEventListener(t, markActive, { passive: true }));

function autoRefresh() {
  if (!state.gid || !state.me || !state.data?.group || document.hidden) return;
  if (Date.now() - lastActivity > IDLE_MS()) {
    if (!state.idle) setIdle(true);
    return;
  }
  if (state.busy || hasDraft()) return;
  load().then(render).catch(() => { /* 次回また試す */ });
}

setInterval(autoRefresh, 10000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) lastActivity = Date.now(); // 画面に戻ってきたら操作したとみなす
  if (state.idle && !document.hidden) setIdle(false);
  autoRefresh();
});
window.addEventListener('hashchange', route);
route();
