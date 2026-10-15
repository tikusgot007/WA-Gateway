'use strict';
/**
 * scripts/wa-badmac-counter.js: alat ukur kegagalan dekripsi libsignal dari
 * Evolution err.log (tanpa timestamp), dipakai untuk membandingkan jumlah
 * harian antar kondisi eksperimen.
 *
 * Diuji (T1-T10):
 *   T1  countLines: bentuk baris asli err.log dihitung benar; baris stack
 *       trace (berindent) dan baris lain diabaikan.
 *   T2  run pertama = baseline: offset di EOF, hitungan 0, riwayat tidak dihitung.
 *   T3  run berikutnya hanya menghitung byte BARU; run ulang tanpa data baru = 0
 *       (tidak ada hitung ganda).
 *   T4  baris parsial di akhir file tidak dihitung sampai newline-nya datang.
 *   T5  file mengecil (truncate) -> offset reset ke 0, ditandai reset-truncated.
 *   T6  batas baca per run (maxBytes): sisa dibaca run berikutnya, total sama.
 *   T7  state rusak / bukan JSON -> diperlakukan baseline (state-reset), tidak crash.
 *   T8  file state ditulis atomik (tidak ada sisa .tmp) dan CSV punya header sekali.
 *   T9  buildReport: total per hari dan per jam dijumlah benar dari CSV.
 *   T10 err.log tidak ada -> runOnce melempar error (main mengembalikan exit 2).
 *
 * Semua data di folder temp; TIDAK menyentuh log produksi.
 * Jalankan: node test/test-badmac-counter.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const counter = require('../scripts/wa-badmac-counter');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'badmac-counter-'));
const p = (n) => path.join(tmp, n);

const STACK = [
  '    at Object.verifyMAC (C:\\x\\libsignal\\src\\crypto.js:87:15)',
  '    at SessionCipher.doDecryptWhisperMessage (C:\\x\\libsignal\\src\\session_cipher.js:250:16)',
].join('\n');
const BAD = `Session error:Error: Bad MAC Error: Bad MAC\n${STACK}\n`;
const FAIL = 'Failed to decrypt message with any known session...\n';
const CLOSING = 'Closing open session in favor of incoming prekey bundle\n';
const CLOSED_DEC = 'Decrypted message with closed session.\n';

function fresh(name) {
  const f = { err: p(name + '.err.log'), state: p(name + '.state.json'), csv: p(name + '.csv') };
  return f;
}
const run = (f, extra) => counter.runOnce({ errLog: f.err, state: f.state, csv: f.csv, ...extra });

// T1
{
  const c = counter.countLines(CLOSING + CLOSED_DEC + FAIL + BAD + BAD + 'Session error:Error: No matching sessions found\n' + 'random line\n');
  assert.deepStrictEqual(c, { bad_mac: 2, decrypt_fail: 1, session_closed: 1, closed_decrypt: 1, other_session_error: 1 }, 'T1');
}

// T2 + T3
{
  const f = fresh('t23');
  fs.writeFileSync(f.err, BAD.repeat(50) + FAIL.repeat(5)); // history that must NOT count
  const r0 = run(f);
  assert.strictEqual(r0.note, 'baseline', 'T2 note');
  assert.strictEqual(r0.counts.bad_mac, 0, 'T2 history not counted');
  assert.strictEqual(r0.offset, fs.statSync(f.err).size, 'T2 offset at EOF');

  fs.appendFileSync(f.err, BAD + BAD + BAD + FAIL);
  const r1 = run(f);
  assert.strictEqual(r1.counts.bad_mac, 3, 'T3 new bad_mac');
  assert.strictEqual(r1.counts.decrypt_fail, 1, 'T3 new decrypt_fail');

  const r2 = run(f); // nothing new
  assert.strictEqual(r2.counts.bad_mac, 0, 'T3 no double count');
  assert.strictEqual(r2.bytesRead, 0, 'T3 bytes 0');
}

// T4
{
  const f = fresh('t4');
  fs.writeFileSync(f.err, '');
  run(f); // baseline at 0
  fs.appendFileSync(f.err, BAD + 'Session error:Error: Bad MAC Err'); // partial last line
  const r1 = run(f);
  assert.strictEqual(r1.counts.bad_mac, 1, 'T4 partial line not counted');
  fs.appendFileSync(f.err, 'or: Bad MAC\n');
  const r2 = run(f);
  assert.strictEqual(r2.counts.bad_mac, 1, 'T4 completed line counted exactly once');
}

// T5
{
  const f = fresh('t5');
  fs.writeFileSync(f.err, BAD.repeat(20));
  run(f);
  fs.writeFileSync(f.err, BAD); // truncated then rewritten smaller
  const r = run(f);
  assert.strictEqual(r.note, 'reset-truncated', 'T5 note');
  assert.strictEqual(r.counts.bad_mac, 1, 'T5 counted from 0');
}

// T6
{
  const f = fresh('t6');
  fs.writeFileSync(f.err, '');
  run(f);
  fs.appendFileSync(f.err, BAD.repeat(40));
  const a = run(f, { maxBytes: 600 });
  assert.ok(a.note.includes('capped'), 'T6 capped flag');
  assert.ok(a.counts.bad_mac > 0 && a.counts.bad_mac < 40, 'T6 partial first');
  let total = a.counts.bad_mac;
  for (let i = 0; i < 200 && total < 40; i++) total += run(f, { maxBytes: 600 }).counts.bad_mac;
  assert.strictEqual(total, 40, 'T6 total equals what was written (no loss, no dup)');
}

// T7
{
  const f = fresh('t7');
  fs.writeFileSync(f.err, BAD);
  fs.writeFileSync(f.state, '{not json');
  const r = run(f);
  assert.strictEqual(r.note, 'state-reset', 'T7 note');
  assert.strictEqual(r.counts.bad_mac, 0, 'T7 baseline, no count');
}

// T8
{
  const f = fresh('t8');
  fs.writeFileSync(f.err, '');
  run(f);
  run(f);
  assert.ok(!fs.existsSync(f.state + '.tmp'), 'T8 no tmp leftover');
  const lines = fs.readFileSync(f.csv, 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines[0], counter.CSV_HEADER, 'T8 header first');
  assert.strictEqual(lines.filter((l) => l === counter.CSV_HEADER).length, 1, 'T8 header once');
  assert.strictEqual(lines.length, 3, 'T8 header + 2 rows');
}

// T9
{
  const csv = [
    counter.CSV_HEADER,
    '2026-10-15 10:05:00,x,10,3,1,0,0,0,10,10,',
    '2026-10-15 10:50:00,x,10,2,0,1,0,0,20,20,',
    '2026-10-15 11:05:00,x,10,4,2,0,0,0,30,30,',
    '2026-10-16 09:00:00,x,10,7,3,0,0,0,40,40,',
  ].join('\n');
  const day = counter.buildReport(csv, 'day', null);
  assert.ok(/2026-10-15\s+3\s+9\s+3\s+1/.test(day), 'T9 day 15: 3 runs, bad_mac 9, decrypt_fail 3, closed 1\n' + day);
  assert.ok(/2026-10-16\s+1\s+7\s+3/.test(day), 'T9 day 16');
  const hour = counter.buildReport(csv, 'hour', '2026-10-15');
  assert.ok(/2026-10-15 10:00\s+2\s+5\s+1/.test(hour), 'T9 hour 10: bad_mac 5\n' + hour);
  assert.ok(/2026-10-15 11:00\s+1\s+4\s+2/.test(hour), 'T9 hour 11');
  assert.ok(!hour.includes('2026-10-16'), 'T9 date filter');
}

// T10
{
  const f = fresh('t10');
  assert.throws(() => run(f), /ENOENT/, 'T10 missing err.log');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-badmac-counter: OK (T1-T10)');
