/**
 * GO Workout AI 코치 중계 (Google Apps Script 웹 앱)
 *
 * 운동 앱 ⇄ 이 스크립트 ⇄ 구글 시트 ⇄ 매일 아침 Claude 예약 작업
 *  - 앱이 기록 요약(summary)과 다음 날 컨디션(condition)을 보낸다  → 시트 'inbox'
 *  - 예약 작업이 'inbox'를 읽고 오늘 플랜을 'plans'에 한 줄 추가한다
 *  - 앱이 오늘 날짜의 플랜을 읽어 간다                               ← 시트 'plans'
 *
 * 비밀 토큰은 코드에 적지 않는다. setup()을 한 번 실행하면 무작위 토큰이
 * 스크립트 속성에 저장되고 실행 로그에 표시된다. 그 값을 앱 설정에 입력한다.
 */

const INBOX_SHEET = 'inbox';
const PLANS_SHEET = 'plans';
const MAX_CELL_CHARS = 45000; // 구글 시트 셀 한도(50,000자) 아래로 유지

/** 처음 한 번 실행: 시트 탭 만들기 + 비밀 토큰 생성 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let inbox = ss.getSheetByName(INBOX_SHEET);
  if (!inbox) inbox = ss.insertSheet(INBOX_SHEET);
  if (inbox.getLastRow() === 0) {
    inbox.getRange(1, 1, 4, 2).setValues([
      ['key', 'value'],
      ['summary', ''],
      ['summaryAt', ''],
      ['condition', ''],
    ]);
  }
  let plans = ss.getSheetByName(PLANS_SHEET);
  if (!plans) plans = ss.insertSheet(PLANS_SHEET);
  if (plans.getLastRow() === 0) {
    plans.getRange(1, 1, 1, 5).setValues([['date', 'day', 'planJson', 'createdAt', 'note']]);
  }
  // 셀 값이 날짜로 자동 변환되지 않게 텍스트 서식 고정
  inbox.getRange('A:B').setNumberFormat('@');
  plans.getRange('A:E').setNumberFormat('@');

  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('TOKEN', token);
  }
  Logger.log('스프레드시트 ID: ' + ss.getId());
  Logger.log('앱 설정에 입력할 토큰: ' + token);
}

/** 토큰을 새로 바꾸고 싶을 때 실행 (앱 설정도 새 값으로 바꿔야 함) */
function rotateToken() {
  PropertiesService.getScriptProperties().deleteProperty('TOKEN');
  setup();
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function checkToken_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('TOKEN');
  return !!expected && typeof token === 'string' && token === expected;
}

function setInbox_(key, value) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INBOX_SHEET);
  const keys = sheet.getRange(1, 1, Math.max(1, sheet.getLastRow()), 1).getValues().map(r => String(r[0]));
  const row = keys.indexOf(key);
  if (row >= 0) sheet.getRange(row + 1, 2).setValue(value);
  else sheet.appendRow([key, value]);
}

function isDateKey_(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

/** 앱 → 쓰기 (text/plain 본문의 JSON: {token, action, ...}) */
function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  if (!checkToken_(body.token)) return json_({ ok: false, error: 'unauthorized' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return json_({ ok: false, error: 'busy' });
  try {
    if (body.action === 'pushSummary') {
      const text = JSON.stringify(body.summary || null);
      if (text.length > MAX_CELL_CHARS) return json_({ ok: false, error: 'summary_too_large', size: text.length });
      setInbox_('summary', text);
      setInbox_('summaryAt', new Date().toISOString());
      return json_({ ok: true });
    }
    if (body.action === 'setCondition') {
      const c = body.condition || {};
      if (!isDateKey_(c.forDate)) return json_({ ok: false, error: 'bad_date' });
      const clean = {
        forDate: c.forDate,
        condition: ['good', 'normal', 'tired'].indexOf(c.condition) >= 0 ? c.condition : 'normal',
        minutes: [30, 45, 60, 90].indexOf(Number(c.minutes)) >= 0 ? Number(c.minutes) : null,
        pain: Array.isArray(c.pain) ? c.pain.filter(p => ['shoulder', 'back', 'knee', 'wrist'].indexOf(p) >= 0) : [],
        memo: String(c.memo || '').slice(0, 100),
        savedAt: new Date().toISOString(),
      };
      setInbox_('condition', JSON.stringify(clean));
      return json_({ ok: true, condition: clean });
    }
    return json_({ ok: false, error: 'unknown_action' });
  } finally {
    lock.releaseLock();
  }
}

/** 앱 ← 읽기: ?action=getPlan&date=YYYY-MM-DD&token=...  /  ?action=ping&token=... */
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (!checkToken_(p.token)) return json_({ ok: false, error: 'unauthorized' });

  if (p.action === 'ping') {
    const inbox = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INBOX_SHEET);
    return json_({ ok: true, sheets: !!inbox });
  }

  if (p.action === 'getPlan') {
    if (!isDateKey_(p.date)) return json_({ ok: false, error: 'bad_date' });
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PLANS_SHEET);
    const last = sheet.getLastRow();
    if (last < 2) return json_({ ok: true, plan: null });
    const rows = sheet.getRange(2, 1, last - 1, 4).getValues();
    // 같은 날짜가 여러 줄이면 마지막 줄을 쓴다
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]) !== p.date) continue;
      try {
        return json_({ ok: true, plan: JSON.parse(String(rows[i][2])), createdAt: String(rows[i][3]) });
      } catch (err) {
        return json_({ ok: false, error: 'bad_plan_json' });
      }
    }
    return json_({ ok: true, plan: null });
  }

  return json_({ ok: false, error: 'unknown_action' });
}
