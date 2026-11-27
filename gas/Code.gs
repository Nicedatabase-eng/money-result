/*******************************************************************************
 * Money Result — Google Apps Script Backend
 * ---------------------------------------------------------------------------
 * ทำหน้าที่เป็น REST-ish API ระหว่าง Frontend (GitHub Pages) กับ Google Sheets
 *
 * วิธีใช้ครั้งแรก:
 *   1) เปิด Google Sheet ใหม่ > Extensions > Apps Script
 *   2) วางไฟล์นี้ทับ Code.gs เดิมทั้งหมด
 *   3) กด Run เลือกฟังก์ชัน `setup` หนึ่งครั้ง (อนุญาตสิทธิ์ตามที่ขึ้น)
 *   4) Deploy > New deployment > Web app
 *        - Execute as        : Me
 *        - Who has access    : Anyone
 *   5) คัดลอก Web app URL (.../exec) ไปใส่ใน js/config.js หรือกดปุ่ม ⚙️ ในเว็บ
 ******************************************************************************/

var CONFIG = {
  // เว้นว่างไว้ = ใช้ Spreadsheet ที่ผูกกับสคริปต์นี้ (แนะนำ — Sheet ID จะได้ไม่ต้องอยู่ในโค้ด)
  // ถ้าจะแยกไฟล์ ให้ใส่ ID ของ Spreadsheet ที่ต้องการ
  SPREADSHEET_ID: '',

  // กันคนที่บังเอิญเจอ URL มายิง API — ต้องตรงกับ API_TOKEN ใน js/config.js
  // เว้นว่าง ('') = ปิดการตรวจสอบ (ใครมี URL ก็เรียกได้)
  // อยากเปลี่ยน token: แก้ทั้งที่นี่และใน js/config.js ให้ตรงกัน แล้ว deploy ใหม่
  API_TOKEN: 'L7PrOxo9f-KiHC81yykGRQ',

  TIMEZONE: 'Asia/Bangkok',
  SHEETS: {
    PLAYERS: 'Players',
    RECORDS: 'Records',
    // ชีตสรุปให้คนทั่วไปเปิดดู — สร้างใหม่ทั้งชีตอัตโนมัติจาก Records (อย่าแก้ในชีตนี้)
    SUMMARY: 'สรุปรายวัน'
  }
};

var HEADERS = {
  PLAYERS: ['ID', 'Name', 'Active', 'CreatedAt'],
  RECORDS: ['SessionID', 'Date', 'Player', 'BuyIn', 'Rebuy', 'TotalBuyIn',
            'CashOut', 'Adjust', 'Net', 'CreatedAt']
};

var CACHE_SECONDS = 21600;   // 6 ชม. — สูงสุดที่ CacheService รับได้ (ล้างเองทุกครั้งที่มีการเขียน)
var CACHE_CHUNK = 30000;     // ตัวอักษรต่อก้อน — อักษรไทย 1 ตัว = 3 ไบต์ ต้องไม่เกิน 100KB ต่อ key

/* ============================================================================
 * SETUP — รันครั้งเดียวตอนติดตั้ง
 * ========================================================================== */

function setup() {
  var players = getSheet_(CONFIG.SHEETS.PLAYERS, HEADERS.PLAYERS);
  var records = getSheet_(CONFIG.SHEETS.RECORDS, HEADERS.RECORDS);

  // บังคับให้คอลัมน์ Date เป็น text เพื่อกันปัญหา timezone ของ Google Sheets
  records.getRange('B2:B').setNumberFormat('@');
  players.setColumnWidth(2, 180);
  records.setColumnWidth(3, 160);

  rebuildSummary_();

  SpreadsheetApp.getActiveSpreadsheet().toast(
    'สร้างชีต Players, Records และ ' + CONFIG.SHEETS.SUMMARY + ' เรียบร้อย', 'Money Result', 5);
  return 'OK';
}

/** เมนูในไฟล์ Sheet — ไว้กดสร้างชีตสรุปใหม่หลังแก้/ลบแถวในชีต Records ด้วยมือ */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('💰 Money Result')
    .addItem('อัปเดตชีต ' + CONFIG.SHEETS.SUMMARY, 'menuRebuildSummary')
    .addToUi();
}

function menuRebuildSummary() {
  markDataChanged_(true);   // อาจมีการลบแถวด้วยมือ — ให้เว็บโหลดทั้งหมดใหม่ด้วย
  rebuildSummary_();
  SpreadsheetApp.getActiveSpreadsheet().toast(
    'อัปเดตชีต ' + CONFIG.SHEETS.SUMMARY + ' เรียบร้อย', 'Money Result', 4);
}

/* ============================================================================
 * ROUTER
 * ========================================================================== */

function doGet(e) {
  return route_(mergeParams_({}, e));
}

function doPost(e) {
  var body = {};
  if (e && e.postData && e.postData.contents) {
    try { body = JSON.parse(e.postData.contents) || {}; } catch (err) { body = {}; }
  }
  return route_(mergeParams_(body, e));
}

function mergeParams_(body, e) {
  var p = body || {};
  if (e && e.parameter) {
    for (var k in e.parameter) {
      if (!Object.prototype.hasOwnProperty.call(p, k)) p[k] = e.parameter[k];
    }
  }
  return p;
}

function route_(p) {
  var callback = p.callback ? String(p.callback) : '';
  var out;
  try {
    checkToken_(p);
    out = { ok: true, data: dispatch_(p) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return reply_(out, callback);
}

/** ตรวจ token ทุก request (ยกเว้นตั้ง API_TOKEN เป็นค่าว่าง = ปิดการตรวจ) */
function checkToken_(p) {
  if (!CONFIG.API_TOKEN) return;
  if (String((p && p.token) || '') !== CONFIG.API_TOKEN) {
    throw new Error('ไม่ได้รับอนุญาต — token ไม่ถูกต้องหรือไม่ได้ส่งมา');
  }
}

function reply_(obj, callback) {
  var json = JSON.stringify(obj);
  if (callback) {
    // JSONP — ใช้เป็นทางสำรองเวลา fetch ติดปัญหา CORS
    return ContentService
      .createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function dispatch_(p) {
  var action = String(p.action || '').trim();
  switch (action) {
    case 'ping':          return { pong: true, time: nowIso_(), tz: CONFIG.TIMEZONE };

    // ---- เว็บเวอร์ชันปัจจุบันใช้ 2 คำสั่งนี้ (อ่านผ่าน cache) ----
    case 'ledgerInit':    return ledgerInit_(p);
    case 'sync':          return sync_(p);

    // ---- คงไว้ให้เว็บเวอร์ชันเก่าที่ค้างอยู่ในเครื่องใครยังใช้ได้ ----
    case 'bootstrap':     return { players: snapshot_(false).players, records: listRecords_(p) };
    case 'getPlayers':    return snapshot_(false).players;

    case 'addPlayer':     return addPlayer_(p);

    case 'getRecords':    return listRecords_(p);
    case 'getSession':    return getSession_(p);
    case 'saveSession':   return saveSession_(p);

    // ---- คำสั่งที่ถูกถอดออกโดยตั้งใจ (Records และรายชื่อผู้เล่นเป็นแบบเขียนเพิ่มอย่างเดียว) ----
    // ตอบให้ชัดว่าปิดถาวร ไม่ใช่พิมพ์ผิด เผื่อมีเว็บเวอร์ชันเก่าค้างอยู่ในเครื่องใคร
    case 'deleteSession':
    case 'renamePlayer':
    case 'deletePlayer':
      throw new Error('คำสั่งนี้ถูกปิดใช้งานถาวร — ข้อมูลที่บันทึกแล้วแก้หรือลบผ่านแอปไม่ได้');

    default:
      throw new Error('ไม่รู้จักคำสั่ง (action): "' + action + '"');
  }
}

/* ============================================================================
 * PLAYERS
 * ========================================================================== */

/** อ่านรายชื่อจากชีตตรง ๆ — ปกติเรียกผ่าน snapshot_() ที่มี cache */
function readPlayers_() {
  var rows = readObjects_(getSheet_(CONFIG.SHEETS.PLAYERS, HEADERS.PLAYERS));
  return rows
    .filter(function (r) { return String(r.Name || '').trim() !== ''; })
    .filter(function (r) { return r.Active !== false && String(r.Active).toUpperCase() !== 'FALSE'; })
    .map(function (r) {
      return {
        id: String(r.ID || ''),
        name: String(r.Name).trim(),
        createdAt: r.CreatedAt ? toIso_(r.CreatedAt) : ''
      };
    })
    .sort(function (a, b) { return a.name.localeCompare(b.name, 'th'); });
}

function addPlayer_(p) {
  var name = String(p.name || '').trim();
  if (!name) throw new Error('กรุณากรอกชื่อผู้เล่น');
  if (name.length > 40) throw new Error('ชื่อยาวเกินไป (สูงสุด 40 ตัวอักษร)');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet_(CONFIG.SHEETS.PLAYERS, HEADERS.PLAYERS);
    var existing = readObjects_(sheet);

    for (var i = 0; i < existing.length; i++) {
      if (String(existing[i].Name || '').trim().toLowerCase() === name.toLowerCase()) {
        // ถ้าเคยลบไปแล้ว (Active = FALSE) ให้กู้คืนแทนการสร้างซ้ำ
        if (existing[i].Active === false || String(existing[i].Active).toUpperCase() === 'FALSE') {
          sheet.getRange(existing[i]._row, 3).setValue(true);
          markDataChanged_();
          return { id: String(existing[i].ID), name: name, restored: true };
        }
        throw new Error('มีชื่อ "' + name + '" อยู่แล้ว');
      }
    }

    var id = 'P' + stamp_();
    sheet.appendRow([id, name, true, new Date()]);
    markDataChanged_();
    return { id: id, name: name, restored: false };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * RECORDS / SESSIONS
 * ========================================================================== */

/**
 * อ่าน Records จากชีตตรง ๆ เรียงตามลำดับแถว (เก่า → ใหม่)
 * แต่ละรายการมีเลขแถว `row` ติดไปด้วย ใช้เป็นจุดต่อของการดึงเฉพาะแถวใหม่ (sync)
 * ปกติเรียกผ่าน snapshot_() ที่มี cache
 */
function readRecords_() {
  return readObjects_(getSheet_(CONFIG.SHEETS.RECORDS, HEADERS.RECORDS))
    .filter(function (r) { return String(r.Player || '').trim() !== ''; })
    .map(function (r) {
      return {
        row: r._row,
        sessionId: String(r.SessionID || ''),
        date: normalizeDate_(r.Date),
        player: String(r.Player).trim(),
        buyIn: toNumber_(r.BuyIn),
        rebuy: toNumber_(r.Rebuy),
        totalBuyIn: toNumber_(r.TotalBuyIn),
        cashOut: toNumber_(r.CashOut),
        adjust: toNumber_(r.Adjust),
        net: toNumber_(r.Net)
      };
    })
    .filter(function (r) { return !!r.date; });
}

/** สำหรับคำสั่งเก่า (bootstrap / getRecords) — กรองช่วงวันที่ เรียงใหม่ → เก่า */
function listRecords_(p) {
  var from = normalizeDate_(p && p.from);
  var to   = normalizeDate_(p && p.to);
  return snapshot_(false).records
    .filter(function (r) {
      if (from && r.date < from) return false;
      if (to && r.date > to) return false;
      return true;
    })
    .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
}

/* ============================================================================
 * SNAPSHOT + CACHE — อ่านชีตครั้งเดียว แล้วตอบจาก cache จนกว่าจะมีการเขียน
 * ========================================================================== */

/**
 * ข้อมูลทั้งหมด { players, records } — อ่านจาก cache ก่อน ถ้าไม่มีค่อยอ่านชีต
 * @param {boolean} fresh true = ข้าม cache อ่านชีตใหม่ (ปุ่ม ↻ — เผื่อมีคนแก้ในชีตด้วยมือ)
 *
 * cache ผูกกับ "เวอร์ชันข้อมูล" ที่เปลี่ยนทุกครั้งที่มีการเขียน (markDataChanged_)
 * ถ้ามีคนอ่านชีตค้างอยู่ระหว่างที่อีกคนบันทึก ผลอ่านเก่าจะถูกเก็บไว้ใต้เวอร์ชันเก่า
 * ซึ่งไม่มีใครเรียกใช้อีก — cache จึงไม่มีทางย้อนไปเป็นข้อมูลเก่า
 */
function snapshot_(fresh) {
  var key = 'snap:' + dataVersion_();
  if (!fresh) {
    var hit = cacheGetJson_(key);
    if (hit) return hit;
  }
  var snap = { players: readPlayers_(), records: readRecords_() };
  cachePutJson_(key, snap);
  return snap;
}

function dataVersion_() {
  return PropertiesService.getScriptProperties().getProperty('dataVersion') || '0';
}

/** เปลี่ยนเฉพาะตอนมีคนแก้ชีตด้วยมือ — เว็บเห็นค่านี้เปลี่ยนแล้วจะโหลดทั้งหมดใหม่ */
function editVersion_() {
  return PropertiesService.getScriptProperties().getProperty('editVersion') || '0';
}

/**
 * เรียกหลังเขียนชีตทุกครั้ง — ทำให้ cache ของเวอร์ชันเดิมใช้ไม่ได้ทันที
 * @param {boolean} manual true = แก้ด้วยมือในชีต (แถวเก่าอาจเปลี่ยน ไม่ใช่แค่เพิ่มแถวใหม่)
 */
function markDataChanged_(manual) {
  SpreadsheetApp.flush();
  var v = String(Date.now()) + Math.floor(Math.random() * 1000);
  var props = { dataVersion: v };
  if (manual) props.editVersion = v;
  PropertiesService.getScriptProperties().setProperties(props);
}

/**
 * Simple trigger — ทำงานเองเมื่อมีคนแก้ค่าในชีตด้วยมือ ให้ cache ถูกล้าง
 * และให้หน้าสรุปผลของทุกคนโหลดทั้งหมดใหม่ในครั้งถัดไป
 * (การลบทั้งแถวไม่ปลุก onEdit — กรณีนั้นให้กด ↻ ที่หน้าสรุปผล หรือเมนู 💰 Money Result ในชีต)
 *
 * ถ้าแก้ในชีต Records → สร้างชีตสรุปรายวันใหม่ให้ตรงกันด้วย
 */
function onEdit(e) {
  try { markDataChanged_(true); } catch (err) { /* ไม่มีสิทธิ์ใน simple trigger ก็ข้ามไป */ }
  try {
    if (e && e.range && e.range.getSheet().getName() === CONFIG.SHEETS.RECORDS) rebuildSummary_();
  } catch (err) { /* ข้ามไป — กดเมนูอัปเดตเองได้ */ }
}

function cacheGetJson_(key) {
  try {
    var cache = CacheService.getScriptCache();
    var n = parseInt(cache.get(key + ':n'), 10);
    if (!n) return null;
    var keys = [];
    for (var i = 0; i < n; i++) keys.push(key + ':' + i);
    var got = cache.getAll(keys);
    var s = '';
    for (var j = 0; j < n; j++) {
      if (got[keys[j]] == null) return null;   // มีบางก้อนหลุด — ถือว่าไม่มี cache
      s += got[keys[j]];
    }
    return JSON.parse(s);
  } catch (err) {
    return null;
  }
}

/** ข้อมูลใหญ่เกิน 100KB ต่อ key จึงหั่นเป็นหลายก้อน */
function cachePutJson_(key, value) {
  try {
    var s = JSON.stringify(value);
    var map = {};
    var n = 0;
    for (var i = 0; i < s.length; i += CACHE_CHUNK) map[key + ':' + (n++)] = s.substr(i, CACHE_CHUNK);
    map[key + ':n'] = String(n);
    CacheService.getScriptCache().putAll(map, CACHE_SECONDS);
  } catch (err) {
    // cache เต็มหรือใหญ่เกิน — ไม่เป็นไร ครั้งหน้าอ่านจากชีตแทน
  }
}

/* ============================================================================
 * คำสั่งที่เว็บใช้
 * ========================================================================== */

/** เปิดหน้าบันทึกยอด: รายชื่อ + ข้อมูลของวันที่เลือก ในการเรียกครั้งเดียว */
function ledgerInit_(p) {
  var snap = snapshot_(false);
  return { players: snap.players, session: sessionFrom_(snap.records, normalizeDate_(p && p.date)) };
}

function recordKey_(r) {
  return r.row + '|' + r.sessionId + '|' + r.date + '|' + r.player;
}

/**
 * หน้าสรุปผล: ส่งเฉพาะแถวที่เพิ่มหลัง sinceRow (ชีต Records เขียนเพิ่มอย่างเดียว)
 *
 * เว็บส่ง sinceRow + anchor (คีย์ของแถวสุดท้ายที่มีอยู่) มา
 * ถ้าแถวนั้นยังอยู่ที่เดิมและค่าตรงกัน → ส่งเฉพาะแถวใหม่ (reset: false)
 * ถ้าไม่ตรง (มีคนลบ/แทรกแถวในชีตด้วยมือ) → ส่งทั้งหมด (reset: true) ให้เว็บเริ่มใหม่
 * และถ้ามีการแก้ชีตด้วยมือหลังจากที่เว็บโหลดทั้งหมดครั้งล่าสุด (editVersion ไม่ตรง) ก็ส่งทั้งหมดเช่นกัน
 */
function sync_(p) {
  var fresh = String(p.fresh || '') === '1';
  var snap = snapshot_(fresh);
  // ปุ่ม ↻ มักกดหลังแก้/ลบแถวในชีตด้วยมือ — ถือโอกาสสร้างชีตสรุปใหม่ให้ตรงกันด้วย
  if (fresh) safeRebuildSummary_(snap.records, true);
  var recs = snap.records;
  var last = recs.length ? recs[recs.length - 1] : null;
  var editVersion = editVersion_();
  var out = {
    players: snap.players,
    lastRow: last ? last.row : 0,
    anchor: last ? recordKey_(last) : '',
    editVersion: editVersion
  };

  var since = parseInt(p.sinceRow, 10) || 0;
  if (since > 0 && String(p.editVersion || '') === editVersion) {
    for (var i = recs.length - 1; i >= 0; i--) {
      if (recs[i].row < since) break;
      if (recs[i].row === since) {
        if (recordKey_(recs[i]) === String(p.anchor || '')) {
          out.reset = false;
          out.records = recs.slice(i + 1);
          return out;
        }
        break;
      }
    }
  }

  out.reset = true;
  out.records = recs;
  return out;
}

function getSession_(p) {
  var date = normalizeDate_(p && p.date);
  if (!date) throw new Error('ต้องระบุวันที่ (date) รูปแบบ YYYY-MM-DD');
  return sessionFrom_(snapshot_(false).records, date);
}

function sessionFrom_(records, date) {
  if (!date) return null;
  var rows = records.filter(function (r) { return r.date === date; });
  if (!rows.length) return null;

  return {
    sessionId: rows[0].sessionId,
    date: date,
    // Buy In เริ่มต้นทุกคนเท่ากัน จึงอ่านจากแถวแรกได้
    buyIn: rows[0].buyIn,
    rows: rows.map(function (r) {
      return {
        player: r.player,
        buyIn: r.buyIn,
        rebuy: r.rebuy,
        cashOut: r.cashOut,
        adjust: r.adjust,
        net: r.net
      };
    })
  };
}

function saveSession_(p) {
  var date = normalizeDate_(p && p.date);
  if (!date) throw new Error('ต้องระบุวันที่ (date) รูปแบบ YYYY-MM-DD');

  var rows = p.rows;
  if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch (e) { rows = null; } }
  if (!rows || !rows.length) throw new Error('ไม่มีข้อมูลผู้เล่นที่จะบันทึก');
  if (rows.length < 2) throw new Error('ต้องมีผู้เล่นอย่างน้อย 2 คน');

  // ---- ตรวจ zero-sum ที่ฝั่ง server ด้วย (กันข้อมูลเพี้ยนเข้า Sheet) ----
  var total = 0;
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var name = String(rows[i].player || '').trim();
    if (!name) throw new Error('มีแถวที่ไม่มีชื่อผู้เล่น');
    var key = name.toLowerCase();
    if (seen[key]) throw new Error('ชื่อผู้เล่นซ้ำ: ' + name);
    seen[key] = true;
    total += toNumber_(rows[i].net);
  }
  total = round2_(total);
  if (Math.abs(total) > 0.009) {
    throw new Error('ยอดสุทธิรวมต้องเท่ากับ 0 (ตอนนี้เท่ากับ ' + total + ')');
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet_(CONFIG.SHEETS.RECORDS, HEADERS.RECORDS);

    // ---- กันเขียนทับ: วันไหนบันทึกไปแล้ว บันทึกซ้ำไม่ได้ ----
    // ตรวจในล็อก เพื่อกันกรณีสองเครื่องกดบันทึกวันเดียวกันพร้อมกัน
    // อ่านจากชีตตรง ๆ (ไม่ใช้ cache) แต่อ่านแค่คอลัมน์ Date คอลัมน์เดียว — เร็วกว่าอ่านทั้งชีตมาก
    // ใช้ normalizeDate_ จึงนับถูกแม้เซลล์จะถูกแก้ด้วยมือจนกลายเป็นชนิดวันที่
    var existing = 0;
    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var dates = sheet.getRange(2, 2, lastRow - 1, 1).getValues();
      for (var d = 0; d < dates.length; d++) {
        if (normalizeDate_(dates[d][0]) === date) existing++;
      }
    }
    if (existing) {
      throw new Error('วันที่ ' + date + ' มีข้อมูลบันทึกไว้แล้ว (' + existing +
                      ' แถว) — ข้อมูลที่บันทึกแล้วเขียนทับไม่ได้');
    }

    var sessionId = String(p.sessionId || '').trim() || ('S' + date.replace(/-/g, '') + '-' + stamp_());
    var now = new Date();

    var values = rows.map(function (r) {
      var buyIn   = toNumber_(r.buyIn);
      var rebuy   = toNumber_(r.rebuy);
      var cashOut = toNumber_(r.cashOut);
      var adjust  = toNumber_(r.adjust);
      return [
        sessionId,
        date,
        String(r.player).trim(),
        buyIn,
        rebuy,
        round2_(buyIn + rebuy),
        cashOut,
        adjust,
        round2_(toNumber_(r.net)),
        now
      ];
    });

    var startRow = lastRow + 1;
    // ตั้งรูปแบบ text ก่อนเขียน — กัน Sheets แปลงวันที่เป็นชนิด Date เอง
    sheet.getRange(startRow, 2, values.length, 1).setNumberFormat('@');
    sheet.getRange(startRow, 1, values.length, HEADERS.RECORDS.length).setValues(values);
    markDataChanged_();

    // ทำในล็อก กันสองเครื่องเขียนชีตสรุปทับกันกลางทาง
    // อ่านผ่าน snapshot_ → ได้ cache ของเวอร์ชันใหม่ไปด้วย (หน้าสรุปผลที่เปิดถัดไปจะเร็วขึ้น)
    // พังก็ไม่เป็นไร ข้อมูลหลักบันทึกลง Records ไปแล้ว
    safeRebuildSummary_(snapshot_(false).records, false);

    return { sessionId: sessionId, date: date, saved: values.length };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * ชีตสรุปรายวัน — ให้คนทั่วไปเปิดดูได้ง่าย ๆ (เห็นแค่ยอดสุทธิ ไม่มี Buy In)
 *
 *   แถว = วัน (ใหม่ → เก่า), คอลัมน์ = ผู้เล่น (เรียงตามยอดสะสมมาก → น้อย)
 *   บวก = พื้นฟ้า, ลบ = พื้นแดง (คู่สีเดียวกับในแอป — คนตาบอดสีแยกได้),
 *   ช่องเทา = วันนั้นไม่ได้เล่น
 *
 * สร้างใหม่ทั้งชีตทุกครั้ง: หลังบันทึก, หลังแก้ชีต Records ด้วยมือ (onEdit),
 * ตอนกด ↻ ในหน้าสรุปผล และจากเมนู 💰 Money Result ในไฟล์ Sheet
 * ========================================================================== */

var SUMMARY_TOP = 3;   // แถวหัวตาราง (แถว 1 = ชื่อ, แถว 2 = คำอธิบาย)

var SUMMARY_COLORS = {
  headBg: '#2b2b29', headInk: '#ffffff',
  totalLabelBg: '#fff4d6', totalLabelInk: '#5c3d00',
  posBg: '#dceafb', posInk: '#1c5cab',
  negBg: '#fbe1e1', negInk: '#b3261e',
  posStrongBg: '#b5d2f5', posStrongInk: '#0f3d75',
  negStrongBg: '#f5b8b8', negStrongInk: '#8c1d18',
  zeroBg: '#ffffff', zeroInk: '#52514e',
  emptyBg: '#f1f1ef',
  dateBg: '#ffffff', dateInk: '#0b0b0b',
  grid: '#d6d5cf', month: '#7a7973',
  note: '#6b6a65'
};

var TH_MONTHS_ = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
                  'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
var TH_DAYS_ = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];

/** "2026-11-27" → "27 พ.ย. 69 (ศ.)" — รูปแบบเดียวกับในแอป + วันในสัปดาห์ */
function thaiDateLabel_(iso) {
  var y = parseInt(iso.slice(0, 4), 10);
  var m = parseInt(iso.slice(5, 7), 10);
  var d = parseInt(iso.slice(8, 10), 10);
  var wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return d + ' ' + TH_MONTHS_[m - 1] + ' ' + String((y + 543) % 100).padStart(2, '0') +
         ' (' + TH_DAYS_[wd] + ')';
}

/**
 * แปลง Records เป็นตาราง (ไม่แตะชีต — แยกไว้ให้ทดสอบได้)
 * @returns {{players: string[], totals: number[], days: {date: string, count: number, nets: (number|null)[]}[]}}
 */
function summaryModel_(records) {
  var byDate = {};
  var totals = {};
  records.forEach(function (r) {
    if (!byDate[r.date]) byDate[r.date] = {};
    // วันเดียวกันควรมีคนละแถว แต่ถ้ามีคนแก้ชีตจนซ้ำ ก็รวมให้
    byDate[r.date][r.player] = round2_((byDate[r.date][r.player] || 0) + toNumber_(r.net));
    totals[r.player] = round2_((totals[r.player] || 0) + toNumber_(r.net));
  });

  var players = Object.keys(totals).sort(function (a, b) {
    return totals[b] - totals[a] || a.localeCompare(b, 'th');
  });

  var days = Object.keys(byDate).sort().reverse().map(function (date) {
    var row = byDate[date];
    return {
      date: date,
      count: Object.keys(row).length,
      nets: players.map(function (p) {
        return Object.prototype.hasOwnProperty.call(row, p) ? row[p] : null;
      })
    };
  });

  return { players: players, totals: players.map(function (p) { return totals[p]; }), days: days };
}

/**
 * ห่อไว้ไม่ให้ชีตสรุปพังแล้วลากการบันทึก/โหลดข้อมูลพังตามไปด้วย
 * @param {boolean} needLock true = ยังไม่ได้ถือล็อก (saveSession_ ถือล็อกอยู่แล้วจึงส่ง false)
 */
function safeRebuildSummary_(records, needLock) {
  var lock = null;
  try {
    if (needLock) {
      lock = LockService.getScriptLock();
      if (!lock.tryLock(5000)) return;   // มีคนกำลังบันทึกอยู่ — เดี๋ยวเขาสร้างชีตสรุปให้เอง
    }
    rebuildSummary_(records);
  } catch (err) {
    console.warn('rebuildSummary_: ' + err);
  } finally {
    if (lock) lock.releaseLock();
  }
}

function rebuildSummary_(records) {
  var C = SUMMARY_COLORS;
  var model = summaryModel_(records || readRecords_());
  var nCols = 2 + model.players.length;
  var nRows = SUMMARY_TOP + 1 + model.days.length;   // หัวตาราง + แถวรวม + รายวัน
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(CONFIG.SHEETS.SUMMARY);
  if (!sheet) {
    // ไว้เป็นแท็บแรก — คนเปิดไฟล์มาจะเจอชีตนี้ก่อน
    sheet = ss.insertSheet(CONFIG.SHEETS.SUMMARY, 0);
    // คนที่มีสิทธิ์แก้ไฟล์จะเห็นคำเตือนก่อนแก้ชีตนี้ (สคริปต์ยังเขียนได้ตามปกติ)
    sheet.protect().setDescription('สร้างอัตโนมัติจาก Records').setWarningOnly(true);
  }
  var lastCols = Math.max(nCols, 6);   // แถวคำอธิบายสีใช้ถึงคอลัมน์ F


  // ล้างของเก่าทั้งหมด (ค่า + สี + เส้น) แล้วขยายชีตให้พอ
  sheet.clear();
  if (sheet.getMaxColumns() < lastCols) sheet.insertColumnsAfter(sheet.getMaxColumns(), lastCols - sheet.getMaxColumns());
  if (sheet.getMaxRows() < nRows + 1) sheet.insertRowsAfter(sheet.getMaxRows(), nRows + 1 - sheet.getMaxRows());

  // ---- แถว 1–2: ชื่อ + คำอธิบายสี ----
  // ข้อความยาววางไว้ฝั่งคอลัมน์ C เป็นต้นไป เพราะข้อความในคอลัมน์ที่ตรึงไว้ล้นข้ามเส้นตรึงไม่ได้
  sheet.getRange(1, 1).setValue('💰 สรุปยอดรายวัน')
       .setFontSize(14).setFontWeight('bold');
  sheet.getRange(1, 3).setValue('อัปเดตล่าสุด ' +
       Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'd/M/yyyy HH:mm') +
       '  ·  ชีตนี้สร้างอัตโนมัติจากชีต Records — แก้ในชีตนี้แล้วจะถูกเขียนทับ')
       .setFontColor(C.note).setFontSize(9);
  sheet.getRange(2, 1, 1, 6)
       .setValues([['ยอดสุทธิของแต่ละวัน', '', '+ ได้', '− เสีย', 'ไม่ได้เล่น', '']])
       .setBackgrounds([['#ffffff', '#ffffff', C.posBg, C.negBg, C.emptyBg, '#ffffff']])
       .setFontColors([[C.note, C.note, C.posInk, C.negInk, C.zeroInk, C.note]])
       .setHorizontalAlignments([['left', 'left', 'center', 'center', 'center', 'left']])
       .setFontSize(9);

  if (!model.days.length) {
    sheet.getRange(SUMMARY_TOP, 1).setValue('ยังไม่มีข้อมูล').setFontColor(C.note);
    return;
  }

  // ---- ตาราง: หัว + แถวรวม + รายวัน — เขียนทีเดียวทั้งก้อน (เร็วกว่าทีละช่องมาก) ----
  var values = [], bg = [], ink = [], weight = [], align = [], fmt = [];
  var NUM = '+#,##0;-#,##0;0';

  function push(v, b, k, w, a, f) { values.push(v); bg.push(b); ink.push(k); weight.push(w); align.push(a); fmt.push(f); }
  function fill(n, x) { var a = []; for (var i = 0; i < n; i++) a.push(x); return a; }

  push(['วันที่', 'คน'].concat(model.players),
       fill(nCols, C.headBg), fill(nCols, C.headInk), fill(nCols, 'bold'),
       ['left', 'center'].concat(fill(model.players.length, 'center')), fill(nCols, '@'));

  push(['รวมทั้งหมด', model.days.length + ' วัน'].concat(model.totals),
       [C.totalLabelBg, C.totalLabelBg].concat(model.totals.map(function (n) {
         return n > 0 ? C.posStrongBg : n < 0 ? C.negStrongBg : C.zeroBg; })),
       [C.totalLabelInk, C.totalLabelInk].concat(model.totals.map(function (n) {
         return n > 0 ? C.posStrongInk : n < 0 ? C.negStrongInk : C.zeroInk; })),
       fill(nCols, 'bold'),
       ['left', 'center'].concat(fill(model.players.length, 'right')),
       ['@', '@'].concat(fill(model.players.length, NUM)));

  model.days.forEach(function (d) {
    push([thaiDateLabel_(d.date), d.count].concat(d.nets.map(function (n) { return n === null ? '' : n; })),
         [C.dateBg, C.dateBg].concat(d.nets.map(function (n) {
           return n === null ? C.emptyBg : n > 0 ? C.posBg : n < 0 ? C.negBg : C.zeroBg; })),
         [C.dateInk, C.zeroInk].concat(d.nets.map(function (n) {
           return n === null ? C.zeroInk : n > 0 ? C.posInk : n < 0 ? C.negInk : C.zeroInk; })),
         ['normal', 'normal'].concat(d.nets.map(function (n) { return n ? 'bold' : 'normal'; })),
         ['left', 'center'].concat(fill(model.players.length, 'right')),
         ['@', '0'].concat(fill(model.players.length, NUM)));
  });

  var table = sheet.getRange(SUMMARY_TOP, 1, values.length, nCols);
  // ตั้งรูปแบบก่อนใส่ค่า — กัน Sheets แปลงข้อความวันที่/ชื่อเป็นชนิดอื่นเอง
  table.setNumberFormats(fmt);
  table.setValues(values);
  table.setBackgrounds(bg);
  table.setFontColors(ink);
  table.setFontWeights(weight);
  table.setHorizontalAlignments(align);
  table.setVerticalAlignment('middle');
  table.setBorder(true, true, true, true, true, true, C.grid, SpreadsheetApp.BorderStyle.SOLID);

  // เส้นหนาใต้แถวรวม และคั่นระหว่างเดือน ให้กวาดตาง่าย
  sheet.getRange(SUMMARY_TOP + 1, 1, 1, nCols)
       .setBorder(null, null, true, null, null, null, C.month, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  for (var i = 1; i < model.days.length; i++) {
    if (model.days[i].date.slice(0, 7) !== model.days[i - 1].date.slice(0, 7)) {
      sheet.getRange(SUMMARY_TOP + 2 + i, 1, 1, nCols)
           .setBorder(true, null, null, null, null, null, C.month, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
    }
  }

  sheet.setRowHeights(SUMMARY_TOP, values.length, 28);
  sheet.setColumnWidth(1, 130);
  sheet.setColumnWidth(2, 56);
  if (model.players.length) sheet.setColumnWidths(3, model.players.length, 92);

  // ตรึงหัวตาราง + แถวรวม + คอลัมน์วันที่ ให้เห็นตลอดเวลาเลื่อน (สำคัญบนมือถือ)
  sheet.setFrozenRows(SUMMARY_TOP + 1);
  sheet.setFrozenColumns(2);
}

/* ============================================================================
 * HELPERS
 * ========================================================================== */

function getSpreadsheet_() {
  if (CONFIG.SPREADSHEET_ID) return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('ไม่พบ Spreadsheet — ตั้งค่า CONFIG.SPREADSHEET_ID ก่อน');
  return ss;
}

function getSheet_(name, headers) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
         .setFontWeight('bold').setBackground('#efefec');
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** อ่านทั้งชีตเป็น array ของ object โดยใช้แถวแรกเป็น key (แนบ _row ไว้ด้วย) */
function readObjects_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var values = sheet.getRange(1, 1, last, sheet.getLastColumn()).getValues();
  var header = values[0];
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var obj = { _row: i + 1 };
    for (var j = 0; j < header.length; j++) {
      var key = String(header[j]).trim();
      if (key) obj[key] = values[i][j];
    }
    out.push(obj);
  }
  return out;
}

/* หมายเหตุ: ไม่มีฟังก์ชันลบแถวในไฟล์นี้โดยตั้งใจ
   ชีต Records เป็นแบบ append-only — เพิ่มได้อย่างเดียว
   ถ้าจำเป็นต้องแก้/ลบจริง ๆ ต้องเข้าไปทำใน Google Sheet ด้วยมือ */

function normalizeDate_(value) {
  if (!value && value !== 0) return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return Utilities.formatDate(value, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  }
  var m = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : '';
}

function toNumber_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  var n = parseFloat(String(v == null ? '' : v).replace(/,/g, ''));
  return isFinite(n) ? n : 0;
}

function round2_(n) { return Math.round((toNumber_(n) + Number.EPSILON) * 100) / 100; }

function toIso_(d) {
  if (Object.prototype.toString.call(d) === '[object Date]') {
    return Utilities.formatDate(d, CONFIG.TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss");
  }
  return String(d);
}

function nowIso_() { return toIso_(new Date()); }

function stamp_() {
  return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyyMMddHHmmss') +
         Math.floor(Math.random() * 900 + 100);
}
