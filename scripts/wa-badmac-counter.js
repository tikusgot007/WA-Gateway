'use strict';

/**
 * wa-badmac-counter.js -- measurement tool for libsignal decryption failures.
 *
 * Reads ONLY new bytes of the Evolution stderr log since the previous run
 * (byte offset kept in a JSON state file), counts known failure lines, and
 * appends one CSV row per run. Strictly read-only toward the gateway: it never
 * touches Evolution, Postgres, or the other logs, and never prints message
 * content. Zero dependencies (Node built-ins only).
 *
 * Why several counters: one undecryptable message produces several
 * "Bad MAC" lines (libsignal tries every stored session), so
 * decrypt_fail (~ messages that failed completely) is the closer proxy for
 * lost messages. Compare both between experiment days.
 *
 * Usage:
 *   node scripts/wa-badmac-counter.js                       one measurement run (schedule every 5 min)
 *   node scripts/wa-badmac-counter.js --report              totals per day
 *   node scripts/wa-badmac-counter.js --report --by=hour --date=2026-10-16
 *
 * Options (flag or env): --err-log / BADMAC_ERR_LOG, --state / BADMAC_STATE,
 *                        --csv / BADMAC_CSV
 *
 * Exit codes: 0 ok, 1 nothing to report, 2 unreadable err.log / unexpected error.
 */

const fs = require('fs');
const path = require('path');

const LOG_DIR = 'C:\\AuliaPosGateway\\logs';
const DEFAULTS = {
  errLog: process.env.BADMAC_ERR_LOG || path.join(LOG_DIR, 'AuliaPosGatewayEvolution.err.log'),
  state: process.env.BADMAC_STATE || path.join(LOG_DIR, 'badmac-counter-state.json'),
  csv: process.env.BADMAC_CSV || path.join(LOG_DIR, 'badmac-counter.csv'),
  maxBytes: 5 * 1024 * 1024,
};

const METRICS = ['bad_mac', 'decrypt_fail', 'session_closed', 'closed_decrypt', 'other_session_error'];
const CSV_HEADER = ['ts_local', 'ts_utc', 'bytes_read', ...METRICS, 'offset', 'size', 'note'].join(',');

function zeroCounts() {
  return { bad_mac: 0, decrypt_fail: 0, session_closed: 0, closed_decrypt: 0, other_session_error: 0 };
}

// Verified line shapes (aulia7, 2026-10-15). The log has no timestamps and every
// event starts at column 0; stack-trace lines start with spaces and are ignored.
function countLines(text) {
  const c = zeroCounts();
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('Session error:')) {
      if (line.includes('Bad MAC')) c.bad_mac++;
      else c.other_session_error++;
    } else if (line.startsWith('Failed to decrypt message with any known session')) {
      c.decrypt_fail++;
    } else if (line.startsWith('Closing open session in favor of incoming prekey bundle')) {
      c.session_closed++;
    } else if (line.startsWith('Decrypted message with closed session')) {
      c.closed_decrypt++;
    }
  }
  return c;
}

// Reads [offset, size) up to maxBytes and returns only whole lines. A trailing
// partial line stays unread until its newline arrives, so no event is counted
// twice or cut in half. Cutting at 0x0A is safe for UTF-8 (never a continuation byte).
function readNew(file, offset, size, maxBytes) {
  const want = Math.min(size - offset, maxBytes);
  if (want <= 0) return { text: '', consumed: 0, capped: false };
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(file, 'r');
  let got;
  try {
    got = fs.readSync(fd, buf, 0, want, offset);
  } finally {
    fs.closeSync(fd);
  }
  const data = buf.subarray(0, got);
  const capped = offset + got < size;
  const nl = data.lastIndexOf(0x0a);
  let consumed;
  if (nl === -1) consumed = capped ? got : 0;
  else consumed = nl + 1;
  return { text: data.subarray(0, consumed).toString('utf8'), consumed, capped };
}

function loadState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { state: null, invalid: false };
    return { state: null, invalid: true };
  }
  try {
    const s = JSON.parse(raw);
    if (!s || !Number.isFinite(s.offset) || s.offset < 0) return { state: null, invalid: true };
    return { state: s, invalid: false };
  } catch {
    return { state: null, invalid: true };
  }
}

// Atomic write: a crash mid-write must not leave a half-written state file.
function saveState(file, state) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

const pad = (n) => String(n).padStart(2, '0');
function localStamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function runOnce(overrides) {
  const o = { ...DEFAULTS, ...overrides };
  const now = o.now || new Date();
  const size = fs.statSync(o.errLog).size;
  const { state: prev, invalid } = loadState(o.state);

  let offset;
  let counts = zeroCounts();
  let bytesRead = 0;
  let note = '';
  let since;

  if (!prev) {
    // First run (or unusable state): baseline at EOF so history is never counted
    // as "today". Counting starts from this moment.
    offset = size;
    since = now.toISOString();
    note = invalid ? 'state-reset' : 'baseline';
  } else {
    since = prev.since;
    offset = prev.offset;
    if (size < offset) {
      // ponytail: if WinSW ever rolls err.log, the unread tail of the old file
      // (at most one run interval) is lost; upgrade path: also read *.0.err.log.
      offset = 0;
      note = 'reset-truncated';
    }
    const r = readNew(o.errLog, offset, size, o.maxBytes);
    counts = countLines(r.text);
    bytesRead = r.consumed;
    offset += r.consumed;
    if (r.capped) note = note ? `${note}+capped` : 'capped';
  }

  const row = [
    localStamp(now), now.toISOString(), bytesRead,
    ...METRICS.map((m) => counts[m]), offset, size, note,
  ];
  if (!fs.existsSync(o.csv)) fs.writeFileSync(o.csv, CSV_HEADER + '\n');
  fs.appendFileSync(o.csv, row.join(',') + '\n');
  saveState(o.state, { offset, since, lastRunAt: now.toISOString() });
  return { counts, bytesRead, offset, size, note };
}

function buildReport(csvText, by, date) {
  const lines = csvText.split(/\r?\n/).filter(Boolean);
  const buckets = new Map();
  let first = null;
  const notes = new Set();
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const ts = f[0];
    if (date && !ts.startsWith(date)) continue;
    const key = by === 'hour' ? `${ts.slice(0, 13)}:00` : ts.slice(0, 10);
    const b = buckets.get(key) || { runs: 0, ...zeroCounts() };
    b.runs++;
    METRICS.forEach((m, i) => { b[m] += Number(f[3 + i]) || 0; });
    buckets.set(key, b);
    if (!first) first = ts;
    if (f[10]) notes.add(f[10]);
  }
  if (buckets.size === 0) return null;
  const cols = ['runs', ...METRICS];
  const out = [[by === 'hour' ? 'jam' : 'tanggal', ...cols].map((h, i) => (i ? h.padStart(19) : h.padEnd(16))).join(' ')];
  for (const key of [...buckets.keys()].sort()) {
    const b = buckets.get(key);
    out.push([key.padEnd(16), ...cols.map((c) => String(b[c]).padStart(19))].join(' '));
  }
  out.push('');
  out.push(`Mulai dihitung: ${first}`);
  out.push('Catatan: err.log tanpa timestamp; kejadian dicatat pada waktu run (resolusi = interval task).');
  if (notes.size) out.push(`Penanda run: ${[...notes].join(', ')}`);
  return out.join('\n');
}

function parseArgs(argv) {
  const a = {};
  for (const arg of argv) {
    if (arg === '--report') a.report = true;
    else if (arg.startsWith('--')) {
      const [k, v] = arg.slice(2).split('=');
      a[k] = v === undefined ? true : v;
    }
  }
  return a;
}

function main(argv) {
  const a = parseArgs(argv);
  const csv = a.csv || DEFAULTS.csv;
  if (a.report) {
    let text;
    try {
      text = fs.readFileSync(csv, 'utf8');
    } catch {
      console.error(`Belum ada data: ${csv}`);
      return 1;
    }
    const rep = buildReport(text, a.by === 'hour' ? 'hour' : 'day', typeof a.date === 'string' ? a.date : null);
    if (!rep) {
      console.error('Tidak ada baris untuk filter ini.');
      return 1;
    }
    console.log(rep);
    return 0;
  }
  try {
    const r = runOnce({
      errLog: a['err-log'] || DEFAULTS.errLog,
      state: a.state || DEFAULTS.state,
      csv,
    });
    console.log(`bad_mac=${r.counts.bad_mac} decrypt_fail=${r.counts.decrypt_fail} session_closed=${r.counts.session_closed} bytes=${r.bytesRead}${r.note ? ` note=${r.note}` : ''}`);
    return 0;
  } catch (e) {
    console.error(`wa-badmac-counter: ${e.message}`);
    return 2;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { countLines, readNew, runOnce, buildReport, CSV_HEADER };
