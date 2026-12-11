// ============================================================
// app.js — タイムラインアプリロジック
// ============================================================

// ============================================================
// 定数
// ============================================================
const TIME_SLOTS = (() => {
  const slots = [];
  for (let h = 5; h <= 21; h++) {
    slots.push(String(h).padStart(2, '0') + ':00');
    slots.push(String(h).padStart(2, '0') + ':20');
    slots.push(String(h).padStart(2, '0') + ':40');
  }
  return slots; // 51スロット: 05:00, 05:20, 05:40 ... 21:00, 21:20, 21:40
})();


// ============================================================
// 状態
// ============================================================
let _presetDrag   = null; // プリセット項目ドラッグ状態 { routineId, fromIdx }
let _settingDrag  = null; // ルーティン設定並び替えドラッグ状態 { fromId }

const State = {
  routines:          [],
  today:             '',   // 表示中の左列の日付
  tomorrow:          '',   // 表示中の右列の日付
  actualToday:       '',   // 実際の今日（変わらない基準値）
  dateOffset:        0,    // 0=今日/明日, -1=昨日/今日, ...
  todayTimeline:     [],  // [{itemType, itemId, timeSlot, title, score}]
  tomorrowTimeline:  [],
  todayCalEvents:    [],
  tomorrowCalEvents: [],
  dragging:          null,
  editRoutineId:     null,
  panelTab:          'routine',  // 'routine' | 'onetime'
  routineSelections: {},         // { [routineId]: selectedIndex }
  // 認証エラーで保存できなかったデータを保持（再認証後に自動フラッシュ）
  _pendingSaves: { timelines: {}, routines: false },
};

// 通信開始時の表示日を固定する。往復して同じ日付に戻った場合も古い応答は使わない。
let _viewVersion = 0;
let _loadVersion = 0;
let _calendarVersion = 0;

function captureView() {
  const version = _viewVersion;
  const today = State.today;
  const tomorrow = State.tomorrow;
  return {
    today, tomorrow,
    isCurrent: () => version === _viewVersion && today === State.today && tomorrow === State.tomorrow,
  };
}

// 取得中の採点・感想・追加・削除・並び替えを、件数だけでなく内容で検知する。
function recordsSnapshot() {
  return JSON.stringify([State.routines, State.todayTimeline, State.tomorrowTimeline]);
}

async function refreshCalendarForView(view = captureView()) {
  if (!view.isCurrent()) return false;
  const request = ++_calendarVersion;
  const [todayCal, tomorrowCal] = await Promise.all([
    Calendar.getEvents(view.today),
    Calendar.getEvents(view.tomorrow),
  ]);
  if (!view.isCurrent() || request !== _calendarVersion) return false;
  State.todayCalEvents = todayCal;
  State.tomorrowCalEvents = tomorrowCal;
  const c1 = reconcileCalEvents(State.todayTimeline, todayCal);
  const c2 = reconcileCalEvents(State.tomorrowTimeline, tomorrowCal);
  if (c1) scheduleSave(view.today);
  if (c2) scheduleSave(view.tomorrow);
  renderAll();
  return true;
}

// ============================================================
// ユーティリティ
// ============================================================
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// dateStr から n 日後（負なら過去）の日付文字列を返す
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// 左列ラベル：今日基準なら「今日」、前後なら日付
function colLabel(dateStr, actualToday) {
  const diff = Math.round((new Date(dateStr + 'T00:00:00') - new Date(actualToday + 'T00:00:00')) / 86400000);
  if (diff === 0) return '今日 ' + formatDateJP(dateStr);
  if (diff === 1) return '明日 ' + formatDateJP(dateStr);
  if (diff === -1) return '昨日 ' + formatDateJP(dateStr);
  return (diff < 0 ? `${Math.abs(diff)}日前 ` : `${diff}日後 `) + formatDateJP(dateStr);
}

function formatDateJP(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  return `${d.getMonth() + 1}/${d.getDate()}（${days[d.getDay()]}）`;
}

function showToast(msg, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'toast ' + type;
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  const duration = type === 'error' ? 8000 : 3000;
  showToast._timer = setTimeout(() => toast.classList.add('hidden'), duration);
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
  document.getElementById(id).classList.add('active');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
  document.getElementById(id).classList.remove('active');
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// HTML特殊文字をエスケープ（名前やコメントに < & " などが入っても崩れない）
function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 正規表現の特殊文字をエスケープ（ルーティン名を正規表現に使う際の安全策）
function escapeRegExp(s) {
  return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// プリセットはルーティンオブジェクト（r.presets）に直接保存するため
// loadPresets/savePresets はレガシー互換のため残すが内部では使わない
function loadPresets() { return {}; }
function savePresets(_) {}

function getRoutineIcon() {
  return '';
}

// カレンダーの時刻を 20 分単位スロットに丸める
function roundToSlot(timeStr) {
  if (!timeStr || timeStr === '終日') return null;
  const [h, m] = timeStr.split(':').map(Number);
  if (isNaN(h) || h < 5 || h > 21) return null;
  let rH = h;
  let rM = Math.round(m / 20) * 20;
  if (rM === 60) { rH++; rM = 0; }
  if (rH > 21) return null;
  const slot = String(rH).padStart(2, '0') + ':' + String(rM).padStart(2, '0');
  return TIME_SLOTS.includes(slot) ? slot : null;
}

// ============================================================
// 週カレンダーウィジェット
// ============================================================
async function loadWeekCalWidget() {
  const widget = document.getElementById('weekCalWidget');
  const list   = document.getElementById('weekCalList');
  try {
    const weekEvents = await Calendar.getWeekEvents(State.actualToday);
    list.innerHTML = '';
    for (let i = 0; i < 14; i++) {
      const date   = addDays(State.actualToday, i);
      const events = weekEvents[date] || [];
      const dayEl  = document.createElement('div');
      dayEl.className = 'week-cal-day';

      const labelEl = document.createElement('div');
      labelEl.className = 'week-cal-day-label';
      labelEl.textContent = formatDateJP(date);
      dayEl.appendChild(labelEl);

      if (events.length > 0) {
        events.forEach(ev => {
          const evEl = document.createElement('div');
          evEl.className = 'week-cal-event';
          evEl.textContent = `${ev.allDay ? '終日' : ev.time} ${ev.title}`;
          evEl.title = evEl.textContent;
          dayEl.appendChild(evEl);
        });
      } else {
        const noEl = document.createElement('div');
        noEl.className = 'week-cal-no-event';
        noEl.textContent = '予定なし';
        dayEl.appendChild(noEl);
      }
      list.appendChild(dayEl);
    }
    widget.classList.remove('hidden');
  } catch (e) {
    console.warn('週カレンダー取得失敗:', e);
    // 認証切れでも widget は表示し、🔄 を促すメッセージを出す
    list.innerHTML = '<div class="week-cal-no-auth">🔐 🔄 で同期すると表示されます</div>';
    widget.classList.remove('hidden');
  }
}

// ============================================================
// 採点履歴レンダリング
// ============================================================
async function renderScoreHistory() {
  const panel = document.getElementById('scoreHistoryPanel');
  const list  = document.getElementById('scoreHistoryList');
  panel.classList.remove('hidden');
  list.innerHTML = '<div class="empty-state">読み込み中…</div>';
  try {
    const history = await Sheets.getScoreHistory(30);
    if (history.length === 0) {
      list.innerHTML = '<div class="empty-state">採点データがまだありません</div>';
      return;
    }
    list.innerHTML = history.map(h => `
      <div class="score-history-item">
        <span class="score-history-date">${formatDateJP(h.date)}</span>
        <span class="score-history-score">${h.score}点</span>
      </div>`).join('');
  } catch (e) {
    list.innerHTML = '<div class="empty-state">取得失敗</div>';
    console.warn('採点履歴取得失敗:', e);
  }
}

// ============================================================
// Google Identity Services のロード待ち
// ============================================================
function waitForGoogle(callback, _start) {
  const start = _start || Date.now();
  if (typeof google !== 'undefined' && google.accounts) {
    callback();
  } else if (Date.now() - start > 15000) {
    // 15秒たってもGoogleスクリプトが読み込まれなかった場合
    showToast('Googleの読み込みに失敗しました。ページを再読み込みしてください。', 'error');
  } else {
    setTimeout(() => waitForGoogle(callback, start), 100);
  }
}

// ============================================================
// セットアップ画面
// ============================================================
function initSetup() {
  document.getElementById('showClientIdHelp').addEventListener('click', e => {
    e.preventDefault();
    document.getElementById('clientIdHelp').classList.toggle('hidden');
  });

  // Step 1 → Step 2
  document.getElementById('btnStep1Next').addEventListener('click', () => {
    const clientId = document.getElementById('inputClientId').value.trim();
    if (!clientId) { showToast('Client IDを入力してください', 'error'); return; }
    Store.set(CONFIG.LS.CLIENT_ID, clientId);
    waitForGoogle(() => {
      Auth.init();
      showStep('step2');
    });
  });

  // Step 2: Google サインイン
  document.getElementById('btnGoogleSignIn').addEventListener('click', () => {
    Auth.signIn(
      async (res) => {
        try {
          const info = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { 'Authorization': 'Bearer ' + res.access_token },
          }).then(r => r.json());
          Store.set(CONFIG.LS.USER_NAME,  info.name  || '');
          Store.set(CONFIG.LS.USER_EMAIL, info.email || '');
        } catch {}
        document.getElementById('authStatus').classList.remove('hidden');
        document.getElementById('btnStep2Next').classList.remove('hidden');
      },
      (err) => showToast('認証エラー: ' + err, 'error'),
    );
  });

  document.getElementById('btnStep2Next').addEventListener('click', () => showStep('step3'));

  // Step 3: スプレッドシート作成 or 入力
  document.getElementById('btnCreateSheet').addEventListener('click', async () => {
    const btn = document.getElementById('btnCreateSheet');
    btn.textContent = '作成中...';
    btn.disabled = true;
    try {
      const sheetId = await Sheets.createNewSheet('Daily Tracker データ');
      Store.set(CONFIG.LS.SHEET_ID, sheetId);
      const status = document.getElementById('sheetStatus');
      status.textContent = '✅ 作成完了！ID: ' + sheetId;
      status.className = 'sheet-status success';
      status.classList.remove('hidden');
      document.getElementById('btnStep3Next').classList.remove('hidden');
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      btn.textContent = '📊 新規スプレッドシートを自動作成';
      btn.disabled = false;
    }
  });

  document.getElementById('inputSheetId').addEventListener('input', () => {
    const val = document.getElementById('inputSheetId').value.trim();
    document.getElementById('btnStep3Next').classList.toggle('hidden', !val);
  });

  // Step 3 完了 → アプリ起動
  document.getElementById('btnStep3Next').addEventListener('click', async () => {
    const inputId = document.getElementById('inputSheetId').value.trim();
    if (inputId) Store.set(CONFIG.LS.SHEET_ID, inputId);
    const sheetId = Store.get(CONFIG.LS.SHEET_ID);
    if (!sheetId) { showToast('スプレッドシートIDが未設定です', 'error'); return; }
    Sheets.init(sheetId);
    try {
      await Sheets.setupSheets();
    } catch (e) {
      showToast(e.message, 'error'); return;
    }
    Store.set(CONFIG.LS.SETUP_DONE, '1');
    launchApp();
  });
}

function showStep(stepId) {
  document.querySelectorAll('.setup-step').forEach(el => {
    el.classList.add('hidden');
    el.classList.remove('active');
  });
  const target = document.getElementById(stepId);
  target.classList.remove('hidden');
  target.classList.add('active');
}

// ============================================================
// 再認証バナー
// ============================================================
function showAuthBanner(msg) {
  if (msg) {
    const el = document.getElementById('authBannerMsg');
    if (el) el.textContent = msg;
  }
  document.getElementById('authBanner').classList.remove('hidden');
}
function hideAuthBanner() {
  // バナーを閉じたらメッセージをデフォルトに戻す
  const el = document.getElementById('authBannerMsg');
  if (el) el.textContent = 'Googleとの接続が切れました。再度サインインしてください。';
  document.getElementById('authBanner').classList.add('hidden');
}

// 保存エラーの共通ハンドラ
// 認証エラー → バナー表示＋保留登録、それ以外 → トースト
function handleSaveError(e, type, date) {
  if (e && (e.isAuthError || e.message === 'AUTH_REQUIRED')) {
    if (type === 'routines') {
      State._pendingSaves.routines = true;
    } else if (type === 'timeline' && date) {
      State._pendingSaves.timelines[date] =
        date === State.today ? [...State.todayTimeline] : [...State.tomorrowTimeline];
    }
    showAuthBanner();
  } else {
    showToast('保存に失敗しました' + (e?.message ? '（' + e.message + '）' : ''), 'error');
  }
}

// 再認証後に保留中の保存を一括送信
async function flushPendingSaves() {
  const { timelines, routines } = State._pendingSaves;
  State._pendingSaves = { timelines: {}, routines: false };

  const jobs = [];
  if (Object.keys(timelines).length > 0) {
    // 複数日まとめて1回で保存（並列保存だと後勝ちで巻き戻るため）
    jobs.push(Sheets.saveTimelines(timelines).catch(e => console.warn('flush timeline error:', e)));
  }
  if (routines) {
    jobs.push(Sheets.saveAllRoutines(State.routines).catch(e => console.warn('flush routines error:', e)));
  }
  if (jobs.length > 0) {
    await Promise.all(jobs);
    showToast('保留中の保存を完了しました ✅');
  }
}

// ============================================================
// アプリ起動
// ============================================================
async function launchApp() {
  ++_viewVersion;
  document.getElementById('setupModal').classList.add('hidden');
  document.getElementById('setupModal').classList.remove('active');
  document.getElementById('app').classList.remove('hidden');
  document.getElementById('app').classList.add('active');

  const name = Store.get(CONFIG.LS.USER_NAME) || 'ユーザー';
  document.getElementById('userName').textContent   = name;
  document.getElementById('userAvatar').textContent = name[0] || 'U';

  State.actualToday = todayStr();
  State.dateOffset  = 0;
  State.today    = State.actualToday;
  State.tomorrow = yesterdayStr();

  loadMemo();
  renderAll();

  Sheets.init(Store.get(CONFIG.LS.SHEET_ID));

  // ローカルデータがあれば即時起動（認証不要・バナーなし）
  if (loadFromLocal()) {
    // 感想メモ欄つきルーティンのマイグレーション（loadAllを通らない通常起動でも適用）
    if (!Store.get(CONFIG.LS.MIGRATED_V8)) {
      addNoteRoutine('動画');
      Store.set(CONFIG.LS.MIGRATED_V8, '1');
    }
    if (!Store.get(CONFIG.LS.MIGRATED_V9)) {
      addNoteRoutine('読書');
      Store.set(CONFIG.LS.MIGRATED_V9, '1');
    }
    renderAll();
    renderRoutinesPanel();
    renderRoutineSettings();
    // ウィジェットは必ず起動（認証がなければ「🔄で表示」メッセージを出す）
    loadWeekCalWidget();
    // バックグラウンドで Calendar のみ取得（Sheetsはfetchしない＝localを上書きしない）
    Auth.silentSignIn()
      .then(() => {
        Sheets.ensureTimelineSheet().catch(() => {});
        // ローカルデータをSheetsへアップロード（ダウンロードは行わない）
        saveRoutines();
        scheduleSave(State.today);
        scheduleSave(State.tomorrow);
        // カレンダーの応答が遅れても、移動後の日付には適用しない。
        refreshCalendarForView().then(applied => {
          if (applied) loadWeekCalWidget();
        }).catch(() => {});
      })
      .catch(() => {});
    return;
  }

  // ローカルデータなし（初回 / 新デバイス）→ Sheets 認証が必要
  if (Auth.isExpired()) {
    try {
      await Auth.silentSignIn();
    } catch (_) {
      showAuthBanner('初回読み込みにはGoogleサインインが必要です');
      return;
    }
  }

  try {
    await Sheets.ensureTimelineSheet();
    await loadAll();
  } catch (e) {
    console.error('launchApp error:', e);
    showToast('読み込みエラー: ' + (e.message || e), 'error');
  }
}

// ============================================================
// デフォルトルーティン初期化（初回のみ）
// ============================================================
async function initDefaultRoutines() {
  // 新規ユーザー向けの一般的な初期値。個人の予定はコードに埋め込まない。
  const names = [
    '1 やることリスト',
    '2 企画',
    '3 健康管理',
    '4 調べもの',
    '5 振り返り',
    '6 書類整理',
    '7 学習',
    '8 片付け',
    '9 作業',
    '10 予定確認',
    '11 情報整理',
    '12 メモ',
  ];
  names.forEach((name, i) => {
    const id = genId();
    State.routines.push({ id, name, category: 'default', duration: '', active: true, order: i, onetime: false, presets: [], noteMode: false });
  });
  Store.set(CONFIG.LS.ROUTINES, JSON.stringify(State.routines)); // localStorage にも保存
  await Sheets.saveAllRoutines(State.routines);
}

// ============================================================
// 感想メモ欄つきルーティンを追加（既にあれば何もしない）
// 「動画」「読書」などスケジュールから直接コメントを書くルーティン用
// ============================================================
function addNoteRoutine(baseName) {
  const exists = State.routines.some(
    r => !r.onetime && r.name.replace(/^\d+\s+/, '') === baseName,
  );
  if (exists) return false;
  const nonOnetime = State.routines.filter(r => !r.onetime);
  const nextOrder  = nonOnetime.length;
  State.routines.push({
    id: genId(), name: `${nextOrder + 1} ${baseName}`, category: 'default',
    duration: '', active: true, order: nextOrder, onetime: false, presets: [], noteMode: true,
  });
  renumberRoutines(State.routines.filter(r => !r.onetime));
  saveRoutines();
  return true;
}

// ============================================================
// データ読み込み
// ============================================================
// silent: true のとき、スピナーを出さず認証エラーもバナーを出さない（バックグラウンド同期用）
async function loadAll({ silent = false } = {}) {
  const view = captureView();
  const request = ++_loadVersion;
  const beforeSync = recordsSnapshot();
  const unchanged = () => view.isCurrent() && request === _loadVersion && beforeSync === recordsSnapshot();
  const syncBtn = document.getElementById('btnSync');
  if (!silent && syncBtn) { syncBtn.textContent = '⏳'; syncBtn.disabled = true; }

  const done = () => { if (!silent && syncBtn && request === _loadVersion) { syncBtn.textContent = '🔄'; syncBtn.disabled = false; } };

  // トークンが期限切れの場合の処理
  if (Auth.isExpired()) {
    done();
    if (!silent) showAuthBanner();
    return;
  }

  // 🔄 同期の場合：Sheetsへアップロードしてから取得（ローカルが常に優先）
  // タイムラインは2日分まとめて1回で保存（並列保存だと後勝ちで点数が巻き戻る）
  // 【重要】空のローカルでシートを上書きしない（万一ローカルが壊れていても
  //   シート側にデータが残っていれば取得で復旧できるようにする）
  if (!silent) {
    const upJobs = [];
    if (State.routines.length > 0) upJobs.push(Sheets.saveAllRoutines(State.routines));
    const upMap = {};
    if (State.todayTimeline.length    > 0) upMap[State.today]    = State.todayTimeline;
    if (State.tomorrowTimeline.length > 0) upMap[State.tomorrow] = State.tomorrowTimeline;
    if (Object.keys(upMap).length > 0) upJobs.push(Sheets.saveTimelines(upMap));
    if (upJobs.length > 0) {
      try {
        await Promise.all(upJobs);
      } catch (_) {
        // 送信できていない手元の記録を、古いシートの取得結果で戻さない。
        done();
        if (view.isCurrent() && request === _loadVersion) {
          showToast('同期できませんでした。手元の記録は保持しています。後でもう一度同期してください。', 'error');
        }
        return;
      }
    }
  }

  if (!unchanged()) { done(); return; }

  // ローカルの現在値スナップショット（取得失敗時にデータを守るため）
  const localRoutines = Array.isArray(State.routines)        ? [...State.routines]        : [];
  const localToday    = Array.isArray(State.todayTimeline)   ? [...State.todayTimeline]   : [];
  const localTomorrow = Array.isArray(State.tomorrowTimeline)? [...State.tomorrowTimeline]: [];

  try {
    const [routines, todayTl, tomorrowTl] = await Promise.all([
      Sheets.getRoutines(),
      Sheets.getTimeline(view.today),
      Sheets.getTimeline(view.tomorrow),
    ]);

    // 取得中に編集・日付移動・新しい同期があったら、応答は適用しない。
    if (!unchanged()) { done(); return; }

    // ルーティン：取得がローカルより少ない＝取得失敗とみなしローカルを保持
    // （直前にローカルをアップロード済みなので、減るのは異常。全消失を防ぐ）
    if (routines.length >= localRoutines.length && routines.length > 0) {
      State.routines = routines;
      Store.set(CONFIG.LS.ROUTINES, JSON.stringify(State.routines));
    } else if (localRoutines.length > 0) {
      console.warn('getRoutines がローカルより不足。ローカルを保持しシートを修復します');
      State.routines = localRoutines;
      Sheets.saveAllRoutines(localRoutines).catch(() => {});
    } else {
      State.routines = routines; // 両方空（新規ユーザー）
      Store.set(CONFIG.LS.ROUTINES, JSON.stringify(State.routines));
    }

    // 読み込み後に番号を振り直す（表示順と名前の番号がズレていたら修正して保存）
    {
      const nonOnetime = State.routines.filter(r => !r.onetime);
      const before = nonOnetime.map(r => r.name).join('|');
      renumberRoutines(nonOnetime);
      const after = nonOnetime.map(r => r.name).join('|');
      if (before !== after) {
        Sheets.saveAllRoutines(State.routines).catch(() => {});
      }
    }

    // 重複排除（シートに同一行が複数ある場合に自動クリーンアップ）
    // 重複時は点数のある行を優先して残す（点数が消えないように）
    const dedupTl = (tl) => {
      const map = new Map();
      const hasScore = i => i.score !== null && i.score !== undefined && i.score !== '';
      for (const i of tl) {
        const key = `${i.itemType}|${i.itemId}|${i.timeSlot}|${i.title}`;
        const existing = map.get(key);
        if (!existing) { map.set(key, i); continue; }
        // 既存に点数が無く、新しい方に点数があれば差し替え
        if (!hasScore(existing) && hasScore(i)) map.set(key, i);
      }
      return [...map.values()];
    };
    let cleanToday    = dedupTl(todayTl);
    let cleanTomorrow = dedupTl(tomorrowTl);
    // 取得結果がローカルより項目が少ない＝取得/アップロード失敗とみなしローカルを守る
    // （直前にローカルをアップロード済みなので、減るのは異常。今日のタスク消失を防ぐ）
    let recovered = false;
    if (cleanToday.length    < localToday.length)    { cleanToday    = localToday;    recovered = true; }
    if (cleanTomorrow.length < localTomorrow.length) { cleanTomorrow = localTomorrow; recovered = true; }
    if (recovered || cleanToday.length < todayTl.length || cleanTomorrow.length < tomorrowTl.length) {
      Sheets.saveTimelines({
        [State.today]:    cleanToday,
        [State.tomorrow]: cleanTomorrow,
      }).catch(() => {});
    }
    State.todayTimeline    = cleanToday;
    State.tomorrowTimeline = cleanTomorrow;
    // 🔄 同期時のみ localStorage を更新（バックグラウンドでは上書きしない）
    if (!silent) {
      Store.set(CONFIG.LS.TL_PREFIX + State.today,    JSON.stringify(cleanToday));
      Store.set(CONFIG.LS.TL_PREFIX + State.tomorrow, JSON.stringify(cleanTomorrow));
    }

    // ------------------------------------------------------------
    // 初回セットアップ（旧 v3 / v4 マイグレーション）
    // 【重要】以前はここで「既定ルーティンが名前で見つからない」場合に、
    //   ルーティンと今日・昨日のタスクを消して作り直していた。
    //   しかしルーティンを並び替えると名前の先頭番号が変わって判定が外れるため、
    //   localStorage が消えた端末で誤発動し、実データを全消しする危険があった。
    //   そこで削除処理は完全に廃止し、「ルーティンもタスクも1件も無い＝本当の新規」
    //   のときだけ既定ルーティンを“追加”する。ここでは何も削除しない。
    // ------------------------------------------------------------
    if (!Store.get('dt_migrated_v3') || !Store.get(CONFIG.LS.MIGRATED_V4)) {
      const hasAnyRoutine  = State.routines.some(r => !r.onetime);
      const hasAnyTimeline = State.todayTimeline.length > 0 || State.tomorrowTimeline.length > 0;
      if (!hasAnyRoutine && !hasAnyTimeline) {
        await initDefaultRoutines();
        if (!view.isCurrent() || request !== _loadVersion) { done(); return; }
      }
      Store.set('dt_migrated_v3', '1');
      Store.set(CONFIG.LS.MIGRATED_V4, '1');
    }

    // 旧v7の初期補填は廃止。保存済みの候補には触れず、完了印だけを残す。
    if (!Store.get(CONFIG.LS.MIGRATED_V7)) {
      Store.set(CONFIG.LS.MIGRATED_V7, '1');
    }

    // v8マイグレーション：「動画」ルーティンを追加（noteMode: true）
    if (!Store.get(CONFIG.LS.MIGRATED_V8)) {
      addNoteRoutine('動画');
      Store.set(CONFIG.LS.MIGRATED_V8, '1');
    }

    // v9マイグレーション：「読書」ルーティンを追加（noteMode: true）
    if (!Store.get(CONFIG.LS.MIGRATED_V9)) {
      addNoteRoutine('読書');
      Store.set(CONFIG.LS.MIGRATED_V9, '1');
    }

    // 【重要】以前ここで「存在しないルーティンIDのタイムライン項目を削除」していたが、
    // ルーティン取得が一時的に欠けると今日のタスクごと消える事故の原因になったため廃止した。
    // ローカルファーストの原則として、取得結果でローカルのタスクを削除しない。
    // 孤立した項目はタイトル表示にフォールバックするだけで無害。

    // カレンダーを自動取得（失敗しても続行）
    try {
      await refreshCalendarForView(view);
    } catch (calErr) {
      console.warn('カレンダー取得エラー:', calErr);
      if (view.isCurrent()) showToast('カレンダー取得失敗: ' + calErr.message, 'error');
    }

    if (!view.isCurrent() || request !== _loadVersion) { done(); return; }
    renderAll();
    done();
    showToast('読み込み完了 ✅');
    loadWeekCalWidget().catch(e => console.warn('週カレンダー:', e));
    renderScoreHistory().catch(e => console.warn('採点履歴:', e));
  } catch (e) {
    done();
    try { renderAll(); } catch (re) { console.error('renderAll error in loadAll catch:', re); }
    // 401/認証エラー → 再認証バナーを表示（エラートーストではなく）
    if (!silent) {
      if (e.isAuthError || e.message === 'AUTH_REQUIRED') {
        showAuthBanner();
      } else {
        showToast('読み込みエラー: ' + (e.message || e) + ' — 同期ボタン🔄で再試行', 'error');
      }
    }
  }
}

// ============================================================
// 日付ナビゲーション（← → ボタン）
// ============================================================
async function navigateDates(delta) {
  // 切り替え前の日の保留分を、切り替え前の内容で保存キューへ入れる。
  if (_sheetsSaveTimer) flushActiveTimelines();
  ++_viewVersion;
  State.dateOffset  += delta;
  State.today    = addDays(State.actualToday, State.dateOffset);
  State.tomorrow = addDays(State.actualToday, State.dateOffset - 1);

  const view = captureView();

  // ① localStorage から即時読み込み（認証不要）
  const tdRaw = Store.get(CONFIG.LS.TL_PREFIX + State.today);
  const tmRaw = Store.get(CONFIG.LS.TL_PREFIX + State.tomorrow);
  State.todayTimeline    = tdRaw ? JSON.parse(tdRaw) : [];
  State.tomorrowTimeline = tmRaw ? JSON.parse(tmRaw) : [];
  renderAll();

  if (!Auth.isExpired() && Auth.accessToken) {
    // ② localStorage にデータがない日付だけ Sheets から取得
    //   （localStorage がある日付は上書きしない＝ローカルデータを守る）
    const needsToday    = !tdRaw;
    const needsTomorrow = !tmRaw;

    try {
      if (needsToday || needsTomorrow) {
        const fetches = await Promise.all([
          needsToday    ? Sheets.getTimeline(view.today)    : Promise.resolve(null),
          needsTomorrow ? Sheets.getTimeline(view.tomorrow) : Promise.resolve(null),
        ]);
        if (!view.isCurrent()) return;
        // 取得待ちの間にその日を編集していたら、保存済みの手元を優先する。
        if (fetches[0] && Store.get(CONFIG.LS.TL_PREFIX + view.today) === null) {
          State.todayTimeline = fetches[0];
          Store.set(CONFIG.LS.TL_PREFIX + view.today, JSON.stringify(fetches[0]));
        }
        if (fetches[1] && Store.get(CONFIG.LS.TL_PREFIX + view.tomorrow) === null) {
          State.tomorrowTimeline = fetches[1];
          Store.set(CONFIG.LS.TL_PREFIX + view.tomorrow, JSON.stringify(fetches[1]));
        }
      }

      // ③ カレンダーイベントを取得して反映
      await refreshCalendarForView(view);
    } catch (_) {
      // 認証エラーでもバナーは出さない（既にlocal表示済み）
    }
  }
}

// 開きっぱなしで日付をまたいだら「今日」を更新して表示し直す
function maybeRolloverDate() {
  if (!State.actualToday) return;          // 未起動
  const real = todayStr();
  if (real === State.actualToday) return;  // 日付は変わっていない

  // 旧日付の未保存分を確定してから切り替え
  flushActiveTimelines();

  ++_viewVersion;
  State.actualToday = real;
  State.dateOffset  = 0;
  State.today    = real;
  State.tomorrow = addDays(real, -1);      // 左列＝昨日

  const td = Store.get(CONFIG.LS.TL_PREFIX + State.today);
  const tm = Store.get(CONFIG.LS.TL_PREFIX + State.tomorrow);
  try { State.todayTimeline    = td ? JSON.parse(td) : []; } catch { State.todayTimeline    = []; }
  try { State.tomorrowTimeline = tm ? JSON.parse(tm) : []; } catch { State.tomorrowTimeline = []; }
  renderAll();

  // 認証があればカレンダーも更新
  if (!Auth.isExpired() && Auth.accessToken) {
    loadWeekCalWidget();
    refreshCalendarForView().catch(() => {});
  }
}

// カレンダーイベントをタイムラインへ反映する。
// ・Googleカレンダーから消えた予定（幽霊予定）を削除（点数を付けたものは残す）
// ・新しい予定を未配置スロットへ追加
// 変更があれば true を返す（呼び出し側で保存するため）。
// ※必ず「取得成功時」にのみ呼ぶこと（失敗時に呼ぶと正しい予定まで消える）
function reconcileCalEvents(timeline, calEvents) {
  const validIds = new Set(calEvents.map(e => e.id));
  const hasScore = i => i.score !== null && i.score !== undefined;
  let changed = false;

  // ① 幽霊予定の削除（カレンダーに存在せず・点数なしのカレンダー項目）
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i];
    if (item.itemType === 'calendar' && !validIds.has(item.itemId) && !hasScore(item)) {
      timeline.splice(i, 1);
      changed = true;
    }
  }

  // ② 新しい予定を追加（未配置のものだけ）
  //    ジナンが手で消した回（CAL_HIDDEN の印）は足し直さない。
  const existingIds = new Set(
    timeline.filter(item => item.itemType === 'calendar').map(item => item.itemId),
  );
  const hidden = getHiddenCalEvents();
  for (const event of calEvents) {
    if (existingIds.has(event.id)) continue;
    if (hidden[event.id]) continue;
    const slot = roundToSlot(event.time);
    if (!slot) continue;
    timeline.push({ itemType: 'calendar', itemId: event.id, timeSlot: slot, title: event.title });
    changed = true;
  }

  return changed;
}

// ============================================================
// レンダリング
// ============================================================
function renderAll() {
  renderRoutinesPanel();
  renderTimeline('todayTimeline',    State.todayTimeline,    State.today);
  renderTimeline('tomorrowTimeline', State.tomorrowTimeline, State.tomorrow);
  renderRoutineSettings();
}

// ============================================================
// 左パネル レンダリング
// ============================================================
function renderRoutinesPanel() {
  document.querySelectorAll('.panel-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === State.panelTab);
  });
  document.getElementById('btnAddRoutinePanel').classList.toggle('hidden', State.panelTab !== 'routine');
  document.getElementById('btnAddOnetimePanel').classList.toggle('hidden', State.panelTab !== 'onetime');

  const container = document.getElementById('routinesPanel');

  // 単発タブ: 従来通り
  if (State.panelTab === 'onetime') {
    const items = State.routines.filter(r => r.onetime);
    if (items.length === 0) {
      container.innerHTML = '<div class="empty-state">単発タスクを追加してください</div>';
      return;
    }
    container.innerHTML = items.map(r => {
      const safeTitle = escapeHtml(r.name);
      return `
        <div class="routine-card onetime-card" draggable="true"
             data-type="onetime" data-id="${r.id}"
             data-slot="unplaced" data-date="unplaced"
             data-title="${safeTitle}">
          <span class="routine-card-icon">⚡</span>
          <span class="routine-card-name">${safeTitle}</span>
        </div>`;
    }).join('');
    container.querySelectorAll('.routine-card').forEach(el => {
      el.addEventListener('dragstart', onItemDragStart);
      el.addEventListener('dragend',   onItemDragEnd);
      el.addEventListener('dragover',  onPanelCardDragOver);
      el.addEventListener('dragleave', onPanelCardDragLeave);
      el.addEventListener('drop',      onPanelCardDrop);
    });
    return;
  }

  // ルーティンタブ
  const routines = State.routines.filter(r => r.active && !r.onetime);
  if (routines.length === 0) {
    container.innerHTML = '<div class="empty-state">ルーティン設定からルーティンを追加してください</div>';
    return;
  }

  container.innerHTML = routines.map(r => {
    const items = Array.isArray(r.presets) ? r.presets : [];
    const hasPresets = items.length > 0;

    if (hasPresets) {
      // プルダウン付きカード（「1 やることリスト」など）
      const currentIdx = State.routineSelections[r.id] ?? 0;
      const options = items.length > 0
        ? items.map((item, idx) => `<option value="${escapeHtml(item)}" ${idx === currentIdx ? 'selected' : ''}>${escapeHtml(item)}</option>`).join('')
        : '<option value="">（項目なし）</option>';
      return `
        <div class="routine-card routine-card-v2" draggable="true"
             data-type="routine" data-id="${r.id}"
             data-slot="unplaced" data-date="unplaced">
          <div class="routine-card-top">
            <span class="routine-card-name">${escapeHtml(r.name)}</span>
          </div>
          <select class="routine-card-select">${options}</select>
        </div>`;
    } else {
      // シンプルカード（プルダウンなし）
      const safeTitle = escapeHtml(r.name);
      return `
        <div class="routine-card" draggable="true"
             data-type="routine" data-id="${r.id}"
             data-slot="unplaced" data-date="unplaced"
             data-title="${safeTitle}">
          <span class="routine-card-name">${safeTitle}</span>
        </div>`;
    }
  }).join('');

  // プルダウン付きカードのイベント
  container.querySelectorAll('.routine-card-v2').forEach(el => {
    el.addEventListener('dragstart', onRoutineV2DragStart);
    el.addEventListener('dragend',   onItemDragEnd);
    el.addEventListener('dragover',  onPanelCardDragOver);
    el.addEventListener('dragleave', onPanelCardDragLeave);
    el.addEventListener('drop',      onPanelCardDrop);
    el.querySelector('.routine-card-select').addEventListener('mousedown', e => e.stopPropagation());
  });

  // シンプルカードのイベント（.routine-card-v2 以外）
  container.querySelectorAll('.routine-card:not(.routine-card-v2)').forEach(el => {
    el.addEventListener('dragstart', onItemDragStart);
    el.addEventListener('dragend',   onItemDragEnd);
    el.addEventListener('dragover',  onPanelCardDragOver);
    el.addEventListener('dragleave', onPanelCardDragLeave);
    el.addEventListener('drop',      onPanelCardDrop);
  });
}

function onRoutineV2DragStart(e) {
  const el     = e.currentTarget;
  const select = el.querySelector('.routine-card-select');
  const title  = select ? select.value.trim() : '';
  if (!title) {
    e.preventDefault();
    showToast('プルダウンで項目を選んでからドラッグしてください', 'error');
    return;
  }
  State.dragging = {
    itemType: 'routine',
    itemId:   el.dataset.id,
    title,
    fromSlot: 'unplaced',
    fromDate: 'unplaced',
  };
  e.dataTransfer.effectAllowed = 'move';
  // Safari はこの setData がないとドロップを受け付けない
  e.dataTransfer.setData('text/plain', el.dataset.id);
  setTimeout(() => el.classList.add('dragging'), 0);
}

// 日別合計点を計算
function calcDayScore(timeline) {
  return timeline.reduce((sum, item) => {
    return sum + (item.score !== null && item.score !== undefined ? item.score : 0);
  }, 0);
}

function renderTimeline(containerId, timeline, date) {
  const container = document.getElementById(containerId);

  // ヘッダーラベルと合計点を更新
  const labelId = containerId === 'todayTimeline' ? 'todayLabel' : 'tomorrowLabel';
  const totalScore = calcDayScore(timeline);
  const scoredItems = timeline.filter(i => i.score !== null && i.score !== undefined);
  const scoreText = scoredItems.length > 0 ? `　${totalScore}点` : '';
  document.getElementById(labelId).innerHTML =
    `${colLabel(date, State.actualToday)}<span class="header-score">${scoreText}</span>`;

  // ナビバーの日付範囲テキストを更新（今日列のときだけ）
  if (containerId === 'todayTimeline') {
    document.getElementById('dateNavRange').textContent =
      `${formatDateJP(State.tomorrow)} 〜 ${formatDateJP(State.today)}`;
  }

  // 過去の日付は読み取り専用（actualToday より前）
  // 昨日（右列）は編集可能にするため、一昨日以前のみ読み取り専用
  const isPast = date < addDays(State.actualToday, -1);
  const colBody = container.parentElement;
  colBody.classList.toggle('tl-readonly', isPast);

  // 入力中に再描画が走ってもカーソルが飛ばないよう、フォーカス位置を覚えておく
  const _ae = document.activeElement;
  const _focus = (_ae && _ae.classList?.contains('tl-note-input') && container.contains(_ae))
    ? { id: _ae.dataset.id, slot: _ae.dataset.slot, date: _ae.dataset.date, pos: _ae.selectionStart }
    : null;

  container.innerHTML = TIME_SLOTS.map(slot => {
    const isHour = slot.endsWith(':00');
    const items  = timeline.filter(item => item.timeSlot === slot);
    const itemsHtml = items.map(item => renderTlItem(item, date)).join('');

    // 空きスロットのときだけ＋ボタンを全幅にする（アイテムがある枠では
    // ＋が小さくなり、採点や入力のクリックを奪わない）
    const zoneCls = items.length === 0 ? 'tl-zone tl-zone-empty' : 'tl-zone';

    return `
      <div class="tl-slot ${isHour ? 'tl-hour' : ''}">
        <div class="tl-time">${slot}</div>
        <div class="${zoneCls}" data-time="${slot}" data-date="${date}">
          ${itemsHtml}
          <button class="tl-add-btn" data-slot="${slot}" data-date="${date}" title="手動タスクを追加">＋</button>
        </div>
      </div>`;
  }).join('');

  if (!isPast) {
    container.querySelectorAll('.tl-zone').forEach(zone => {
      zone.addEventListener('dragover',  onSlotDragOver);
      zone.addEventListener('dragleave', onSlotDragLeave);
      zone.addEventListener('drop',      onSlotDrop);
    });
  }

  container.querySelectorAll('.tl-item').forEach(el => {
    if (!isPast) {
      el.addEventListener('dragstart', onItemDragStart);
      el.addEventListener('dragend',   onItemDragEnd);
    } else {
      el.setAttribute('draggable', 'false');
    }
    el.addEventListener('click', e => {
      if (isPast) return;
      if (e.target.closest('.tl-item-remove')) return;
      if (e.target.closest('.tl-item-select')) return;
      e.stopPropagation();
      openScorePicker(el.dataset.id, el.dataset.slot, el.dataset.date, el);
    });
  });

  if (!isPast) {
    container.querySelectorAll('.tl-item-select').forEach(sel => {
      // プルダウンも親のドラッグに邪魔されないよう、操作中は draggable を外す
      const selHost = sel.closest('.tl-item');
      sel.addEventListener('pointerdown', () => { if (selHost) selHost.draggable = false; });
      sel.addEventListener('blur',        () => { if (selHost) selHost.draggable = true; });
      sel.addEventListener('mousedown', e => {
        if (selHost) selHost.draggable = false;
        e.stopPropagation();
      });
      sel.addEventListener('click',     e => e.stopPropagation());
      sel.addEventListener('change', e => {
        e.stopPropagation();
        const tl = sel.dataset.date === State.today ? State.todayTimeline : State.tomorrowTimeline;
        const item = tl.find(i => i.itemId === sel.dataset.id && i.timeSlot === sel.dataset.slot);
        if (item) {
          item.title = sel.value;
          sel.closest('.tl-item').dataset.title = sel.value;
          scheduleSave(sel.dataset.date);
        }
      });
    });

    container.querySelectorAll('.tl-note-input').forEach(inp => {
      const host = inp.closest('.tl-item');
      // 入力中は親カードのドラッグを止める。draggable="true" の中にある input は
      // クリックがドラッグ開始として扱われ、カーソルを置けない／文字を選べないため。
      const unlockDrag = () => { if (host) host.draggable = false; };
      const relockDrag = () => { if (host) host.draggable = true; };
      inp.addEventListener('pointerdown', unlockDrag);
      inp.addEventListener('mousedown', e => { unlockDrag(); e.stopPropagation(); });
      inp.addEventListener('touchstart', unlockDrag, { passive: true });
      inp.addEventListener('focus',      unlockDrag);
      inp.addEventListener('blur',       relockDrag);
      inp.addEventListener('click',      e => e.stopPropagation());
      // Enter は改行（確定しない）。入力を終えたいときは欄の外をクリック or Esc。
      inp.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape') inp.blur();
      });
      autoGrowNote(inp); // 既存の複数行コメントを最初から全部表示する
      inp.addEventListener('input', e => {
        e.stopPropagation();
        autoGrowNote(inp);
        const tl = inp.dataset.date === State.today ? State.todayTimeline : State.tomorrowTimeline;
        const item = tl.find(i => i.itemId === inp.dataset.id && i.timeSlot === inp.dataset.slot);
        if (item) {
          item.title = inp.value;
          inp.closest('.tl-item').dataset.title = inp.value;
          scheduleSave(inp.dataset.date);
        }
      });
    });

    // 「読書：」などのラベルをクリックしたら入力欄にフォーカスを移す
    container.querySelectorAll('.tl-note-label').forEach(lbl => {
      lbl.addEventListener('mousedown', e => e.stopPropagation());
      lbl.addEventListener('click', e => {
        e.stopPropagation();
        const inp = lbl.parentElement?.querySelector('.tl-note-input');
        if (inp) inp.focus();
      });
    });

    container.querySelectorAll('.tl-item-remove').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        removeTimelineItem(btn.dataset.id, btn.dataset.slot, btn.dataset.date);
      });
    });

    container.querySelectorAll('.tl-add-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openManualTaskModal(btn.dataset.slot, btn.dataset.date);
      });
    });
  }

  // 再描画前に入力していた欄へフォーカスとカーソル位置を戻す
  if (_focus) {
    const esc = window.CSS?.escape ? s => CSS.escape(s) : s => s;
    const back = container.querySelector(
      `.tl-note-input[data-id="${esc(_focus.id)}"][data-slot="${esc(_focus.slot)}"][data-date="${esc(_focus.date)}"]`,
    );
    if (back) {
      back.focus();
      try { back.setSelectionRange(_focus.pos, _focus.pos); } catch (_) {}
    }
  }
}

// 感想メモ欄の高さを中身に合わせて自動調整（改行しても全部見えるように）
function autoGrowNote(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 200) + 'px';
}

function renderTlItem(item, date) {
  let icon, cls;
  if (item.itemType === 'calendar') {
    icon = '📅'; cls = 'tl-calendar';
  } else if (item.itemType === 'manual') {
    icon = '✏️'; cls = 'tl-manual';
  } else if (item.itemType === 'onetime') {
    icon = '⚡'; cls = 'tl-onetime';
  } else {
    icon = getRoutineIcon(item.itemId); cls = 'tl-routine';
  }
  const safe = escapeHtml(item.title);
  const scoreLabel = item.score !== null && item.score !== undefined
    ? `<span class="tl-score-badge">${item.score}点</span>`
    : `<span class="tl-score-badge empty">採点</span>`;

  let titleHtml;
  if (item.itemType === 'routine') {
    const _r = State.routines.find(rt => rt.id === item.itemId);
    const routineItems = Array.isArray(_r?.presets) ? _r.presets : [];
    if (_r?.noteMode) {
      // 感想メモ入力欄（「動画：」「読書：」などのラベル付き）
      const noteLabel = _r.name.replace(/^\d+\s+/, '');
      // 既存データにルーティン名が混入している場合は除去（編集時に綺麗な値で保存される）
      const noteVal = escapeHtml((item.title || '')
        .replace(new RegExp(`\\d+\\s*${escapeRegExp(noteLabel)}`), '') // 「25 動画」などを除去
        .replace(/^[：:\s]+|[：:\s]+$/g, ''));                          // 端の「：」や空白を除去
      // textarea にすることで Enter が「確定」ではなく「改行」になり、続きを書ける
      titleHtml = `<span class="tl-note-label">${escapeHtml(noteLabel)}：</span><textarea class="tl-note-input" rows="1"
        data-id="${item.itemId}" data-slot="${item.timeSlot}" data-date="${date}"
        placeholder="コメントを入力…">${noteVal}</textarea>`;
    } else if (routineItems.length > 0) {
      const opts = routineItems.map(i =>
        `<option value="${escapeHtml(i)}" ${i === item.title ? 'selected' : ''}>${escapeHtml(i)}</option>`
      ).join('');
      titleHtml = `<select class="tl-item-select" data-id="${item.itemId}" data-slot="${item.timeSlot}" data-date="${date}">${opts}</select>`;
    } else {
      titleHtml = `<span class="tl-item-name">${safe}</span>`;
    }
  } else {
    titleHtml = `<span class="tl-item-name">${safe}</span>`;
  }

  // 改行を含むコメントでも属性経由で失われないようにエンコードする
  const safeAttr = safe.replace(/\n/g, '&#10;');

  return `
    <div class="tl-item ${cls}" draggable="true"
         data-type="${item.itemType}" data-id="${item.itemId}"
         data-slot="${item.timeSlot}" data-date="${date}"
         data-title="${safeAttr}">
      <span class="tl-item-icon">${icon}</span>
      ${titleHtml}
      ${scoreLabel}
      <button class="tl-item-remove"
              data-id="${item.itemId}" data-slot="${item.timeSlot}" data-date="${date}">✕</button>
    </div>`;
}

// ============================================================
// タイムラインアイテム削除（パネルへ戻す）
// ============================================================
function removeTimelineItem(itemId, slot, date) {
  const tl  = date === State.today ? State.todayTimeline : State.tomorrowTimeline;
  const idx = tl.findIndex(item => item.itemId === itemId && item.timeSlot === slot);
  const removed = idx !== -1 ? tl.splice(idx, 1)[0] : null;
  renderAll();
  scheduleSave(date);
  if (removed && removed.itemType === 'calendar') hideCalEventAfterRemove(removed, date);
}

// ============================================================
// 手で消したカレンダー予定を、次の取得で足し直さない（回ごと）
// ・印は localStorage だけに置く。シートには書かない（本体データに触れない）
// ・印が無くなっても「予定がまた出てくる」だけで、何も消えない
// ・消した直後の数秒間は「元に戻す」で点数ごと元の位置へ戻せる
// ============================================================
function getHiddenCalEvents() {
  try {
    const obj = JSON.parse(Store.get(CONFIG.LS.CAL_HIDDEN) || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (_) {
    return {};
  }
}

function setHiddenCalEvents(obj) {
  Store.set(CONFIG.LS.CAL_HIDDEN, JSON.stringify(obj));
}

function hideCalEventAfterRemove(removed, date) {
  const hidden = getHiddenCalEvents();
  hidden[removed.itemId] = { date, title: removed.title || '', hiddenAt: new Date().toISOString() };
  setHiddenCalEvents(hidden);

  showUndoToast(`「${removed.title || '予定'}」を外しました（カレンダーから戻しません）`, () => {
    const h = getHiddenCalEvents();
    delete h[removed.itemId];
    setHiddenCalEvents(h);
    // 表示中の日なら、点数・時間もそのままに元へ戻す（同じ予定がすでにあれば足さない）
    if (date === State.today || date === State.tomorrow) {
      const tl = date === State.today ? State.todayTimeline : State.tomorrowTimeline;
      if (!tl.some(i => i.itemType === 'calendar' && i.itemId === removed.itemId)) {
        tl.push({ ...removed });
        renderAll();
        scheduleSave(date);
      }
    }
    showToast('元に戻しました');
  });
}

// 「元に戻す」ボタン付きのお知らせ（6秒で消える）
function showUndoToast(msg, onUndo) {
  const toast = document.getElementById('toast');
  toast.textContent = '';
  const text = document.createElement('span');
  text.textContent = msg;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'toast-undo';
  btn.textContent = '元に戻す';
  btn.addEventListener('click', () => {
    clearTimeout(showToast._timer);
    toast.classList.add('hidden');
    onUndo();
  }, { once: true });
  toast.append(text, btn);
  toast.className = 'toast success';
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add('hidden'), 6000);
}

// ============================================================
// ドラッグ & ドロップ
// ============================================================
function onItemDragStart(e) {
  const el = e.currentTarget;
  State.dragging = {
    itemType: el.dataset.type,
    itemId:   el.dataset.id,
    title:    el.dataset.title,
    fromSlot: el.dataset.slot,
    fromDate: el.dataset.date,
  };
  e.dataTransfer.effectAllowed = 'move';
  // Safari はこの setData がないとドロップを受け付けない
  e.dataTransfer.setData('text/plain', el.dataset.id);
  setTimeout(() => el.classList.add('dragging'), 0);
}

function onItemDragEnd(e) {
  e.currentTarget.classList.remove('dragging');
}

function onSlotDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  e.currentTarget.classList.add('drag-over');
}

function onSlotDragLeave(e) {
  e.currentTarget.classList.remove('drag-over');
}

function onSlotDrop(e) {
  e.preventDefault();
  e.currentTarget.classList.remove('drag-over');
  if (!State.dragging) return;

  const toSlot = e.currentTarget.dataset.time;
  const toDate = e.currentTarget.dataset.date;
  const { itemType, itemId, title, fromSlot, fromDate } = State.dragging;

  // 元の位置から削除（移動元の内容を引き継ぐため中身を控えておく）
  let moved = null;
  if (fromDate !== 'unplaced') {
    const tl  = fromDate === State.today ? State.todayTimeline : State.tomorrowTimeline;
    const idx = tl.findIndex(item => item.itemId === itemId && item.timeSlot === fromSlot);
    if (idx !== -1) moved = tl.splice(idx, 1)[0];
  }

  // 新しい位置に追加
  const targetTl = toDate === State.today ? State.todayTimeline : State.tomorrowTimeline;
  // パネルから新規に置く感想メモ欄つきルーティンだけ、入力欄を空にする。
  // 既にある項目の移動では、書いたコメントと点数をそのまま引き継ぐ。
  let placedTitle = moved ? moved.title : title;
  if (!moved && itemType === 'routine') {
    const dr = State.routines.find(rt => rt.id === itemId);
    if (dr?.noteMode) placedTitle = '';
  }
  targetTl.push({
    itemType, itemId, timeSlot: toSlot,
    title: placedTitle,
    score: moved ? (moved.score ?? null) : null,
  });

  // ルーティンパネルからのドロップなら選択を次の項目へ進める
  if (fromDate === 'unplaced' && itemType === 'routine') {
    const r = State.routines.find(rt => rt.id === itemId);
    const items = Array.isArray(r?.presets) ? r.presets : [];
    if (items.length > 0) {
      const currentIdx = State.routineSelections[itemId] ?? 0;
      State.routineSelections[itemId] = (currentIdx + 1) % items.length;
    }
  }

  // 単発タスクはパネルから削除
  if (fromDate === 'unplaced' && itemType === 'onetime') {
    State.routines = State.routines.filter(r => r.id !== itemId);
    saveRoutines();
  }

  State.dragging = null;
  renderAll();
  scheduleSave(toDate);
  if (fromDate !== 'unplaced' && fromDate !== toDate) scheduleSave(fromDate);
}

// ルーティンパネルへのドロップ（タイムラインから削除）
function onPanelDrop(e) {
  e.preventDefault();
  document.getElementById('routinesPanelWrap').classList.remove('drag-over');
  if (!State.dragging) return;

  const { itemId, fromSlot, fromDate } = State.dragging;
  if (fromDate !== 'unplaced') {
    const tl  = fromDate === State.today ? State.todayTimeline : State.tomorrowTimeline;
    const idx = tl.findIndex(item => item.itemId === itemId && item.timeSlot === fromSlot);
    const removed = idx !== -1 ? tl.splice(idx, 1)[0] : null;
    renderAll();
    scheduleSave(fromDate);
    if (removed && removed.itemType === 'calendar') hideCalEventAfterRemove(removed, fromDate);
  }
  State.dragging = null;
}

// ============================================================
// パネルカード内ドラッグ並び替え
// ============================================================
function onPanelCardDragOver(e) {
  // パネルアイテム同士の並び替えのみ処理
  if (!State.dragging || State.dragging.fromDate !== 'unplaced') return;
  e.preventDefault();
  e.stopPropagation(); // パネルコンテナへの伝播を防ぐ
  e.currentTarget.classList.add('drag-reorder');
}

function onPanelCardDragLeave(e) {
  e.currentTarget.classList.remove('drag-reorder');
}

function onPanelCardDrop(e) {
  e.currentTarget.classList.remove('drag-reorder');
  if (!State.dragging || State.dragging.fromDate !== 'unplaced') return;
  e.preventDefault();
  e.stopPropagation();

  const dragId   = State.dragging.itemId;
  const targetId = e.currentTarget.dataset.id;
  if (!dragId || !targetId || dragId === targetId) return;

  const dragIdx   = State.routines.findIndex(r => r.id === dragId);
  const targetIdx = State.routines.findIndex(r => r.id === targetId);
  if (dragIdx === -1 || targetIdx === -1) return;

  const [moved] = State.routines.splice(dragIdx, 1);
  State.routines.splice(targetIdx, 0, moved);
  State.routines.forEach((r, i) => { r.order = i; });

  State.dragging = null;
  renderAll();
  saveRoutines();
}

// ============================================================
// ローカルストレージ ヘルパー
// ============================================================

// localStorage からルーティン・タイムラインを読み込む（認証不要）
function loadFromLocal() {
  const raw = Store.get(CONFIG.LS.ROUTINES);
  if (!raw) return false;
  try {
    State.routines = JSON.parse(raw);
    const td = Store.get(CONFIG.LS.TL_PREFIX + State.today);
    State.todayTimeline    = td ? JSON.parse(td) : [];
    const tm = Store.get(CONFIG.LS.TL_PREFIX + State.tomorrow);
    State.tomorrowTimeline = tm ? JSON.parse(tm) : [];
    return true;
  } catch { return false; }
}

// ルーティンを localStorage に即時保存し、Sheets にはこっそり試みる
// Sheets保存はデバウンス（連打しても1回にまとめ、並列の読み書き競合を防ぐ）
let _routinesSaveTimer = null;
function saveRoutines() {
  Store.set(CONFIG.LS.ROUTINES, JSON.stringify(State.routines));
  if (_routinesSaveTimer) clearTimeout(_routinesSaveTimer);
  // 空のルーティンでシートを上書きしない（壊れたローカルでシートを消さない）
  if (State.routines.length > 0 && !Auth.isExpired() && Auth.accessToken) {
    _routinesSaveTimer = setTimeout(() => {
      _routinesSaveTimer = null;
      if (State.routines.length > 0) Sheets.saveAllRoutines(State.routines).catch(() => {});
    }, 600);
  }
}

// ============================================================
// 保存（デバウンス）
// ============================================================
let _sheetsSaveTimer = null;

// 表示中の2日分（今日・昨日）をまとめて1回でSheetsへ保存する。
// 日付ごとに別々の保存を走らせると、後勝ちで点数などが巻き戻るため
// 必ずまとめて書く（saveTimelines がシート全体を1回で読み書きする）。
function _saveBothToSheets({ keepalive = false } = {}) {
  if (Auth.isExpired() || !Auth.accessToken) return;
  // 空の日はシートに送らない（＝シートの行を消さない）。
  // 壊れた/空のローカルでシートを上書きして消す事故を防ぐ。
  // ※項目の削除は、その日に1件でも残っていれば通常どおり同期される。
  const map = {};
  if (State.todayTimeline.length    > 0) map[State.today]    = State.todayTimeline;
  if (State.tomorrowTimeline.length > 0) map[State.tomorrow] = State.tomorrowTimeline;
  if (Object.keys(map).length === 0) return;
  Sheets.saveTimelines(map, { keepalive }).catch(() => {});
}

// ============================================================
// バックグラウンド移行時の即時保存フラッシュ
// iOSでホームボタン／電源オフ直前に保留中の保存をすべて送信する
// keepalive:true でページが閉じられても送信を完了させる
// ============================================================
function flushActiveTimelines({ keepalive = false } = {}) {
  if (_sheetsSaveTimer) { clearTimeout(_sheetsSaveTimer); _sheetsSaveTimer = null; }
  // localStorage は scheduleSave で既に保存済み
  _saveBothToSheets({ keepalive });
}

function scheduleSave(date) {
  // ① localStorage に即時保存（認証不要）
  const tl = date === State.today ? State.todayTimeline : State.tomorrowTimeline;
  Store.set(CONFIG.LS.TL_PREFIX + date, JSON.stringify(tl));

  // ② Sheets には2日分まとめてこっそり非同期保存（失敗しても無視）
  if (_sheetsSaveTimer) clearTimeout(_sheetsSaveTimer);
  if (!Auth.isExpired() && Auth.accessToken) {
    _sheetsSaveTimer = setTimeout(() => {
      _sheetsSaveTimer = null;
      _saveBothToSheets();
    }, 800);
  }
}

// ============================================================
// スコアピッカー
// ============================================================
function openScorePicker(itemId, slot, date, anchorEl) {
  // 既存のピッカーを閉じる
  closeScorePicker();

  const tl  = date === State.today ? State.todayTimeline : State.tomorrowTimeline;
  const item = tl.find(i => i.itemId === itemId && i.timeSlot === slot);
  if (!item) return;

  const picker = document.createElement('div');
  picker.id = 'scorePicker';
  picker.className = 'score-picker';
  const hasScore = item.score !== null && item.score !== undefined;
  picker.innerHTML = `
    <div class="score-picker-label">点数を選択（0〜5点）</div>
    <div class="score-picker-btns">
      ${[0,1,2,3,4,5].map(n => `
        <button class="score-btn ${item.score === n ? 'selected' : ''}" data-score="${n}">${n}</button>
      `).join('')}
    </div>
    ${hasScore ? '<button class="score-clear-btn">点数を消す</button>' : ''}
  `;

  picker.querySelectorAll('.score-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const score = parseInt(btn.dataset.score, 10);
      item.score = score;
      renderAll();
      scheduleSave(date);
      closeScorePicker();
    });
  });

  const clearBtn = picker.querySelector('.score-clear-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', e => {
      e.stopPropagation();
      item.score = null;
      renderAll();
      scheduleSave(date);
      closeScorePicker();
    });
  }

  // アンカー要素の直下に配置
  const rect = anchorEl.getBoundingClientRect();
  picker.style.position = 'fixed';
  picker.style.top  = (rect.bottom + 4) + 'px';
  picker.style.left = rect.left + 'px';
  document.body.appendChild(picker);

  // 画面外にはみ出す場合は上に出す
  const pr = picker.getBoundingClientRect();
  if (pr.bottom > window.innerHeight - 8) {
    picker.style.top = (rect.top - pr.height - 4) + 'px';
  }

  // 外クリックで閉じる
  setTimeout(() => document.addEventListener('click', closeScorePicker, { once: true }), 0);
}

function closeScorePicker() {
  const el = document.getElementById('scorePicker');
  if (el) el.remove();
}

// ============================================================
// 手動タスクモーダル
// ============================================================
function openManualTaskModal(slot, date) {
  document.getElementById('manualTaskSlot').value  = slot;
  document.getElementById('manualTaskDate').value  = date;
  const titleInput = document.getElementById('manualTaskTitle');
  titleInput.value = '';
  const label = `${colLabel(date, State.actualToday)} ${slot}`;
  document.getElementById('manualTaskSlotLabel').textContent = label;
  openModal('manualTaskModal');
  titleInput.focus();
}

function addManualTask() {
  const title = document.getElementById('manualTaskTitle').value.trim();
  const slot  = document.getElementById('manualTaskSlot').value;
  const date  = document.getElementById('manualTaskDate').value;
  if (!title) { showToast('タスク名を入力してください', 'error'); return; }

  const id = 'manual_' + genId();
  const tl = date === State.today ? State.todayTimeline : State.tomorrowTimeline;
  tl.push({ itemType: 'manual', itemId: id, timeSlot: slot, title, score: null });

  closeModal('manualTaskModal');
  renderAll();
  scheduleSave(date);
}

// ============================================================
// ルーティン並び替え・自動採番
// ============================================================
function renumberRoutines(routines) {
  // 非onetimeルーティンの順序に従い "N 名前" 形式で採番
  let num = 1;
  routines.forEach(r => {
    if (r.onetime) return;
    const baseName = r.name.replace(/^\d+\s+/, ''); // 先頭の "数字 " を除去
    r.name = `${num} ${baseName}`;
    num++;
  });
}

async function reorderRoutineSettings(fromId, toId) {
  if (fromId === toId) return;
  const nonOnetime = State.routines.filter(r => !r.onetime);
  const fromIdx = nonOnetime.findIndex(r => r.id === fromId);
  const toIdx   = nonOnetime.findIndex(r => r.id === toId);
  if (fromIdx === -1 || toIdx === -1) return;

  // 並び替え
  const [moved] = nonOnetime.splice(fromIdx, 1);
  nonOnetime.splice(toIdx, 0, moved);

  // 採番しなおして State に反映
  renumberRoutines(nonOnetime);
  nonOnetime.forEach((r, i) => { r.order = i; });

  // onetimeはそのまま末尾に
  State.routines = [...nonOnetime, ...State.routines.filter(r => r.onetime)];

  renderRoutineSettings();
  renderRoutinesPanel();
  saveRoutines();
  showToast('並び順を保存しました ✅');
}

// ============================================================
// ルーティン設定ビュー（プリセット管理込み）
// ============================================================
function renderRoutineSettings() {
  const container = document.getElementById('routineSettings');
  const routines  = State.routines.filter(r => !r.onetime);
  if (routines.length === 0) {
    container.innerHTML = '<div class="empty-state">まだルーティンがありません。上の「追加」ボタンから始めましょう！</div>';
    return;
  }

  container.innerHTML = routines.map(r => {
    const items = Array.isArray(r.presets) ? r.presets : [];
    const tagsHtml = items.map((item, idx) => `
      <span class="preset-tag" draggable="true" data-routine-id="${r.id}" data-idx="${idx}">
        <span class="preset-tag-handle">⠿</span>
        ${escapeHtml(item)}
        <button class="preset-tag-del" data-id="${r.id}" data-idx="${idx}">✕</button>
      </span>`).join('');
    return `
      <div class="routine-setting-item ${r.active ? '' : 'inactive'}" draggable="true" data-id="${r.id}">
        <div class="routine-setting-header">
          <span class="routine-drag-handle" title="ドラッグで並び替え">⠿</span>
          <span class="routine-setting-name">${escapeHtml(r.name)}</span>
          <div class="routine-setting-actions">
            <label class="note-mode-label" title="感想メモ欄をタイムラインに表示する">
              <input type="checkbox" ${r.noteMode ? 'checked' : ''} data-id="${r.id}" class="note-mode-toggle">
              <span class="note-mode-text">📝感想</span>
            </label>
            <label class="toggle-switch">
              <input type="checkbox" ${r.active ? 'checked' : ''} data-id="${r.id}" class="routine-toggle">
              <span class="toggle-slider"></span>
            </label>
            <button class="btn-edit"   data-id="${r.id}">編集</button>
            <button class="btn-delete" data-id="${r.id}">削除</button>
          </div>
        </div>
        <div class="preset-items">
          ${tagsHtml || '<span class="preset-empty">項目なし</span>'}
        </div>
        <div class="preset-add-row">
          <input type="text" class="form-input preset-add-input"
                 placeholder="項目を追加…" data-id="${r.id}">
          <button class="btn-secondary preset-add-btn" data-id="${r.id}">＋ 追加</button>
        </div>
      </div>`;
  }).join('');

  // ルーティン並び替えドラッグ&ドロップ
  container.querySelectorAll('.routine-setting-item').forEach(el => {
    el.addEventListener('dragstart', e => {
      _settingDrag = { fromId: el.dataset.id };
      e.dataTransfer.effectAllowed = 'move';
      // Safari はこの setData がないとドロップを受け付けない
      e.dataTransfer.setData('text/plain', el.dataset.id);
      el.classList.add('setting-dragging');
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('setting-dragging');
      container.querySelectorAll('.routine-setting-item').forEach(x => x.classList.remove('setting-drag-over'));
      _settingDrag = null;
    });
    el.addEventListener('dragover', e => {
      if (!_settingDrag || _settingDrag.fromId === el.dataset.id) return;
      e.preventDefault();
      e.stopPropagation();
      container.querySelectorAll('.routine-setting-item').forEach(x => x.classList.remove('setting-drag-over'));
      el.classList.add('setting-drag-over');
    });
    el.addEventListener('dragleave', e => {
      // 子要素への移動は無視（チラつき防止）
      if (el.contains(e.relatedTarget)) return;
      el.classList.remove('setting-drag-over');
    });
    el.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('setting-drag-over');
      if (!_settingDrag) return;
      reorderRoutineSettings(_settingDrag.fromId, el.dataset.id);
      _settingDrag = null;
    });
    // ボタン・入力欄のクリックがドラッグを誤発火させないように
    el.querySelectorAll('button, input, label, select').forEach(b =>
      b.addEventListener('mousedown', ev => ev.stopPropagation())
    );
  });

  container.querySelectorAll('.note-mode-toggle').forEach(el => {
    el.addEventListener('change', () => {
      const r = State.routines.find(rt => rt.id === el.dataset.id);
      if (!r) return;
      r.noteMode = el.checked;
      renderAll();
      saveRoutines();
    });
  });
  container.querySelectorAll('.routine-toggle').forEach(el => {
    el.addEventListener('change', () => toggleRoutineActive(el.dataset.id, el.checked));
  });
  container.querySelectorAll('.btn-edit').forEach(el => {
    el.addEventListener('click', () => openEditRoutine(el.dataset.id));
  });
  container.querySelectorAll('.btn-delete').forEach(el => {
    el.addEventListener('click', () => deleteRoutine(el.dataset.id));
  });
  container.querySelectorAll('.preset-tag-del').forEach(btn => {
    btn.addEventListener('click', () =>
      deletePresetItem(btn.dataset.id, parseInt(btn.dataset.idx, 10)));
  });
  container.querySelectorAll('.preset-add-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = container.querySelector(`.preset-add-input[data-id="${btn.dataset.id}"]`);
      if (input) addPresetItemById(btn.dataset.id, input.value.trim(), input);
    });
  });
  container.querySelectorAll('.preset-add-input').forEach(input => {
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) {
        // 1回目のEnter → 追加ボタンにフォーカスを移す（2回目のEnterで確定）
        const btn = container.querySelector(`.preset-add-btn[data-id="${input.dataset.id}"]`);
        if (btn) btn.focus();
        e.preventDefault();
      }
    });
  });

  // プリセットタグのドラッグ&ドロップ並び替え
  container.querySelectorAll('.preset-tag[draggable]').forEach(tag => {
    tag.addEventListener('dragstart', e => {
      e.stopPropagation();
      _presetDrag = { routineId: tag.dataset.routineId, fromIdx: parseInt(tag.dataset.idx, 10) };
      e.dataTransfer.effectAllowed = 'move';
      // Safari はこの setData がないとドロップを受け付けない
      e.dataTransfer.setData('text/plain', tag.dataset.routineId + ':' + tag.dataset.idx);
      setTimeout(() => tag.classList.add('preset-tag-dragging'), 0);
    });
    tag.addEventListener('dragend', () => {
      tag.classList.remove('preset-tag-dragging');
      _presetDrag = null;
    });
    tag.addEventListener('dragover', e => {
      if (!_presetDrag || _presetDrag.routineId !== tag.dataset.routineId) return;
      e.preventDefault();
      e.stopPropagation();
      tag.classList.add('preset-tag-over');
    });
    tag.addEventListener('dragleave', () => tag.classList.remove('preset-tag-over'));
    tag.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      tag.classList.remove('preset-tag-over');
      if (!_presetDrag) return;
      const toIdx = parseInt(tag.dataset.idx, 10);
      if (_presetDrag.fromIdx === toIdx) { _presetDrag = null; return; }
      const r = State.routines.find(rt => rt.id === _presetDrag.routineId);
      if (!r || !Array.isArray(r.presets)) { _presetDrag = null; return; }
      const [moved] = r.presets.splice(_presetDrag.fromIdx, 1);
      r.presets.splice(toIdx, 0, moved);
      _presetDrag = null;
      renderRoutineSettings();
      renderRoutinesPanel();
      saveRoutines();
    });
    // ✕ボタンがドラッグを誤発火させないように
    tag.querySelector('.preset-tag-del').addEventListener('mousedown', e => e.stopPropagation());
  });
}

function deletePresetItem(routineId, idx) {
  const r = State.routines.find(rt => rt.id === routineId);
  if (!r || !Array.isArray(r.presets)) return;
  r.presets.splice(idx, 1);
  renderRoutineSettings();
  renderRoutinesPanel();
  saveRoutines();
}

function addPresetItemById(routineId, value, inputEl) {
  if (!value) return;
  const r = State.routines.find(rt => rt.id === routineId);
  if (!r) return;
  if (!Array.isArray(r.presets)) r.presets = [];
  r.presets.push(value);
  if (inputEl) inputEl.value = '';
  renderRoutineSettings();
  renderRoutinesPanel();
  saveRoutines();
  showToast('項目を追加しました ✅');
}

function toggleRoutineActive(routineId, active) {
  const r = State.routines.find(r => r.id === routineId);
  if (!r) return;
  r.active = active;
  renderAll();
  saveRoutines();
}

function openAddRoutine(isOnetime = false) {
  State.editRoutineId = null;
  document.getElementById('routineModalTitle').textContent = isOnetime ? '単発タスクを追加' : 'ルーティンを追加';
  document.getElementById('routineOnetimeFlag').value = isOnetime ? '1' : '0';
  document.getElementById('routineName').value = '';
  openModal('routineModal');
  setTimeout(() => document.getElementById('routineName').focus(), 50);
}

function openEditRoutine(routineId) {
  const r = State.routines.find(r => r.id === routineId);
  if (!r) return;
  State.editRoutineId = routineId;
  document.getElementById('routineModalTitle').textContent = 'ルーティンを編集';
  document.getElementById('routineOnetimeFlag').value = r.onetime ? '1' : '0';
  document.getElementById('routineName').value        = r.name;
  openModal('routineModal');
  setTimeout(() => document.getElementById('routineName').focus(), 50);
}

async function saveRoutine() {
  const name      = document.getElementById('routineName').value.trim();
  const isOnetime = document.getElementById('routineOnetimeFlag').value === '1';
  const category  = 'default';
  if (!name) { showToast('名前を入力してください', 'error'); return; }

  if (State.editRoutineId) {
    const r = State.routines.find(r => r.id === State.editRoutineId);
    if (r) { r.name = name; r.category = category; }
  } else {
    State.routines.push({ id: genId(), name, category, duration: '', active: true, order: State.routines.length, onetime: isOnetime, presets: [], noteMode: false });
  }

  closeModal('routineModal');
  renderAll();
  saveRoutines();
  showToast('保存しました ✅');
}

function deleteRoutine(routineId) {
  if (!confirm('このルーティンを削除しますか？')) return;
  State.routines = State.routines.filter(r => r.id !== routineId);
  renderAll();
  saveRoutines();
  showToast('削除しました');
}

// ============================================================
// メモ
// ============================================================
function loadMemo() {
  const text = Store.get(CONFIG.LS.MEMO) || '';
  document.getElementById('memoTextarea').value = text;
  renderMemoDisplay(text);
}

function saveMemo() {
  const text = document.getElementById('memoTextarea').value;
  Store.set(CONFIG.LS.MEMO, text);
  renderMemoDisplay(text);
  setMemoEditMode(false);
}

function renderMemoDisplay(text) {
  const display = document.getElementById('memoDisplay');
  if (!text.trim()) {
    display.innerHTML = '<p class="memo-empty">メモはまだありません。「編集」ボタンで追加しましょう。</p>';
    return;
  }
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const linked = escaped.replace(
    /(https?:\/\/[^\s]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  display.innerHTML = linked.replace(/\n/g, '<br>');
}

function setMemoEditMode(editing) {
  document.getElementById('memoDisplay').classList.toggle('hidden', editing);
  document.getElementById('memoTextarea').classList.toggle('hidden', !editing);
  document.getElementById('btnMemoEdit').textContent = editing ? '保存' : '編集';
  if (editing) setTimeout(() => document.getElementById('memoTextarea').focus(), 50);
}

// ============================================================
// 設定モーダル
// ============================================================
function openSettings() {
  document.getElementById('settingsSheetId').value  = Store.get(CONFIG.LS.SHEET_ID)  || '';
  document.getElementById('settingsClientId').value = Store.get(CONFIG.LS.CLIENT_ID) || '';
  openModal('settingsModal');
}

function saveSettings() {
  const sheetId  = document.getElementById('settingsSheetId').value.trim();
  const clientId = document.getElementById('settingsClientId').value.trim();
  if (sheetId)  { Store.set(CONFIG.LS.SHEET_ID,  sheetId);  Sheets.init(sheetId); }
  if (clientId) { Store.set(CONFIG.LS.CLIENT_ID, clientId); Auth.init(); }
  closeModal('settingsModal');
  showToast('設定を保存しました ✅');
}

// ============================================================
// DOMContentLoaded
// ============================================================
document.addEventListener('DOMContentLoaded', () => {

  // バックグラウンド移行・電源オフ直前に保留中の保存をフラッシュ
  // iOS Safari はホームボタンで visibilitychange が発火する
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushActiveTimelines({ keepalive: true });
    } else if (document.visibilityState === 'visible') {
      // 開きっぱなしで日付をまたいだ場合、「今日」を更新して表示し直す
      maybeRolloverDate();
    }
  });
  // 念のため pagehide でも（一部ブラウザで visibilitychange が発火しない場合）
  window.addEventListener('pagehide', () => {
    flushActiveTimelines({ keepalive: true });
  });

  // セットアップ済みかチェック
  if (Store.get(CONFIG.LS.SETUP_DONE)) {
    waitForGoogle(() => {
      Auth.init();
      launchApp();
    });
  } else {
    initSetup();
  }

  // ナビゲーション
  document.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
      document.querySelectorAll('.view').forEach(v => {
        v.classList.add('hidden');
        v.classList.remove('active');
      });
      el.classList.add('active');
      const view = document.getElementById(el.dataset.view + 'View');
      if (view) { view.classList.remove('hidden'); view.classList.add('active'); }
    });
  });

  // ルーティンパネルのドロップゾーン
  const panelWrap = document.getElementById('routinesPanelWrap');
  panelWrap.addEventListener('dragover',  e => { e.preventDefault(); panelWrap.classList.add('drag-over'); });
  panelWrap.addEventListener('dragleave', () => panelWrap.classList.remove('drag-over'));
  panelWrap.addEventListener('drop', onPanelDrop);

  // パネルタブ切り替え
  document.querySelectorAll('.panel-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      State.panelTab = btn.dataset.tab;
      renderRoutinesPanel();
    });
  });

  // ルーティン追加ボタン
  document.getElementById('btnAddRoutinePanel').addEventListener('click', () => openAddRoutine(false));
  document.getElementById('btnAddOnetimePanel').addEventListener('click', () => openAddRoutine(true));
  document.getElementById('btnAddRoutine').addEventListener('click', () => openAddRoutine(false));
  document.getElementById('btnCancelRoutine').addEventListener('click', () => closeModal('routineModal'));
  document.getElementById('btnSaveRoutine').addEventListener('click', saveRoutine);

  // 手動タスクモーダル
  const manualTaskModal = document.getElementById('manualTaskModal');
  const manualTaskForm = document.getElementById('manualTaskForm');
  const manualTaskTitle = document.getElementById('manualTaskTitle');
  let composingTitle = false;
  let confirmingTitle = false;
  const isEnterKey = e => e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';

  document.getElementById('btnCancelManualTask').addEventListener('click', () => closeModal('manualTaskModal'));
  manualTaskForm.addEventListener('submit', e => {
    e.preventDefault();
    if (!composingTitle && !confirmingTitle && !manualTaskModal.classList.contains('hidden')) {
      addManualTask();
    }
  });

  manualTaskTitle.addEventListener('compositionstart', () => { composingTitle = true; });
  manualTaskTitle.addEventListener('compositionend', () => { composingTitle = false; });
  manualTaskTitle.addEventListener('blur', () => {
    composingTitle = false;
    confirmingTitle = false;
  });
  manualTaskTitle.addEventListener('keydown', e => {
    if (e.repeat) return;
    // Safari では変換確定の keydown が compositionend の後に届くことがある。
    confirmingTitle = isEnterKey(e) && (composingTitle || e.isComposing || e.keyCode === 229);
  });
  manualTaskTitle.addEventListener('keyup', e => {
    if (!isEnterKey(e) || !confirmingTitle) return;
    confirmingTitle = false;
    // 変換が終わった場合だけ、確定した文字で同じ Enter を送信に使う。
    if (!composingTitle) manualTaskForm.requestSubmit();
  });

  // 設定
  document.getElementById('btnSettings').addEventListener('click', openSettings);
  document.getElementById('btnCancelSettings').addEventListener('click', () => closeModal('settingsModal'));
  document.getElementById('btnSaveSettings').addEventListener('click', saveSettings);
  document.getElementById('btnResetApp').addEventListener('click', () => {
    if (confirm('すべての設定をリセットしますか？')) { Store.clear(); location.reload(); }
  });

  // メモ
  document.getElementById('btnMemoEdit').addEventListener('click', () => {
    const isEditing = !document.getElementById('memoTextarea').classList.contains('hidden');
    if (isEditing) saveMemo();
    else setMemoEditMode(true);
  });

  // 同期
  document.getElementById('btnSync').addEventListener('click', async () => {
    // 認証切れなら先にサインインしてから同期
    if (Auth.isExpired()) {
      await new Promise((resolve, reject) => {
        Auth.signIn(resolve, reject, { forceSelect: true });
      }).catch(() => {
        showToast('サインインが必要です', 'error');
        return;
      });
    }
    loadAll();
  });

  // 再認証バナーのサインインボタン
  document.getElementById('btnReAuth').addEventListener('click', () => {
    const btn = document.getElementById('btnReAuth');
    const originalHTML = btn.innerHTML;
    btn.textContent = 'サインイン中...';
    btn.disabled = true;

    let done = false; // 二重コールバック防止フラグ

    const onSuccess = async () => {
      if (done) return;
      done = true;
      btn.innerHTML = originalHTML;
      btn.disabled = false;
      hideAuthBanner();
      Sheets.init(Store.get(CONFIG.LS.SHEET_ID));
      try {
        await Sheets.ensureTimelineSheet();
        flushActiveTimelines();
        await flushPendingSaves();
        await loadAll();
      } catch (e) {
        console.error('reAuth loadAll error:', e);
        showToast('読み込みエラー: ' + (e.message || e), 'error');
      }
    };

    const onError = (err) => {
      if (done) return;
      done = true;
      btn.innerHTML = originalHTML;
      btn.disabled = false;
      showToast('サインインエラー: ' + err, 'error');
    };

    // ① まずサイレント認証を試みる（Googleセッションが有効なら選択不要で即完了）
    Auth.signIn(onSuccess, onError, { forceSelect: false });

    // ② 3秒以内に完了しない場合はアカウント選択画面に切り替え
    // （Safariでサイレント認証が詰まった場合のフォールバック）
    setTimeout(() => {
      if (!done) {
        Auth.signIn(onSuccess, onError, { forceSelect: true });
      }
    }, 3000);
  });

  // 日付ナビゲーション（ボタン）
  document.getElementById('btnNavPrev').addEventListener('click', () => navigateDates(-1));
  document.getElementById('btnNavNext').addEventListener('click', () => navigateDates(+1));

  // 日付ナビゲーション（スワイプ）
  const swipeTarget = document.getElementById('timelineLayout');
  let swipeStartX = null;
  swipeTarget.addEventListener('touchstart', e => {
    swipeStartX = e.touches[0].clientX;
  }, { passive: true });
  swipeTarget.addEventListener('touchend', e => {
    if (swipeStartX === null) return;
    const dx = e.changedTouches[0].clientX - swipeStartX;
    swipeStartX = null;
    if (Math.abs(dx) < 50) return; // 50px未満は誤操作として無視
    navigateDates(dx < 0 ? 1 : -1); // 左スワイプ→次の日、右スワイプ→前の日
  }, { passive: true });

  // モーダルオーバーレイクリックで閉じる
  ['routineModal', 'settingsModal'].forEach(id => {
    document.getElementById(id).addEventListener('click', e => {
      if (e.target.id === id) closeModal(id);
    });
  });
});
