'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {createInterface} = require('node:readline/promises');
const {setTimeout: delay} = require('node:timers/promises');
const {prepare} = require('./collect-dataset-v6.cjs');

const root = path.resolve(__dirname, '..');
const live = path.join(root, '.local-backups', 'ui-live');
const pilots = path.join(root, '.local-backups', 'dataset-pilots');
const marker = path.join(pilots, 'active.json');
const lock = path.join(live, 'session.lock');

function readOptional(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function archiveStaleDashboardLock(file) {
  const session = readOptional(file);
  if (!session) return null;
  if (!Number.isSafeInteger(session.pid) || session.pid < 1 || session.pid > 2147483647 ||
      typeof session.sessionId !== 'string' || !/^\d{1,20}$/.test(session.sessionId))
    throw Error('Khóa dashboard không hợp lệ. Kiểm tra thủ công: ' + file);
  try {
    process.kill(session.pid, 0);
  } catch (error) {
    if (error.code !== 'ESRCH') throw Error('Không xác minh được PID dashboard. Giữ nguyên khóa: ' + file);
    const current = readOptional(file);
    if (!current) return null;
    if (current.pid !== session.pid || current.sessionId !== session.sessionId)
      throw Error('Khóa dashboard vừa thay đổi. Hãy chạy start lại.');
    const archive = path.join(path.dirname(file), `session-${session.sessionId}-${randomUUID()}.stale.lock`);
    fs.renameSync(file, archive);
    return archive;
  }
  throw Error(`Dashboard đang chạy (PID ${session.pid}). Hãy đóng phiên đó trước khi chạy pilot.`);
}

function selectRequests(input, requests) {
  const parts = input.trim().split(/[\s,]+/);
  if (!parts.every(part => /^[1-9]\d*$/.test(part) && Number(part) <= requests.length))
    throw Error('Nhập số thứ tự request, ngăn cách bằng dấu phẩy hoặc khoảng trắng.');
  return [...new Set(parts.map(Number))].map(index => requests[index - 1]);
}

function pilotRequests(events, manifest) {
  return events.filter(e => e.event === 'gateway_request' && e.schema_version === 2 &&
    e.method !== 'OPTIONS' && !['/health', '/gateway/health'].includes(e.route) &&
    Date.parse(e.started_at) >= Date.parse(manifest.started_at) &&
    Date.parse(e.started_at) < Date.parse(manifest.ended_at))
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
}

async function start(teamDb) {
  let fd = fs.openSync(marker, 'wx');
  let child;
  try {
    const archived = archiveStaleDashboardLock(lock);
    if (archived) console.log('Đã lưu khóa phiên cũ tại: ' + archived);
    child = spawn(process.execPath, [path.join(__dirname, 'dashboard-live.cjs'), '--test-db',
      ...(teamDb ? ['--team-db'] : [])], {cwd: root, stdio: 'inherit'});
    const closed = once(child, 'close');
    fs.writeFileSync(fd, JSON.stringify({pid: child.pid}));
    fs.closeSync(fd);
    fd = undefined;
    console.log('Chờ dashboard mở, thao tác 30–60 giây, rồi chạy pilot-dataset.js finish ở PowerShell thứ hai.');
    const [code] = await closed;
    process.exitCode = code ?? 1;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(marker);
    }
    const saved = readOptional(marker);
    if (saved && !saved.sessionId && saved.pid === child?.pid) fs.unlinkSync(marker);
  }
}

async function finish() {
  const pilot = readOptional(marker);
  if (!pilot) throw Error('Chưa có pilot. Chạy lệnh start trước.');
  const current = readOptional(lock);
  const sessionId = pilot.sessionId ?? current?.sessionId;
  if (!/^\d{1,20}$/.test(sessionId ?? '') ||
      (!pilot.sessionId && current?.pid !== pilot.pid))
    throw Error('Phiên dashboard chưa sẵn sàng hoặc không thuộc pilot này.');
  const session = path.join(live, sessionId);
  const resultFile = path.join(session, 'result.json');
  const result = readOptional(resultFile);
  if (result?.database !== 'dacn2_test' || result.sessionId !== sessionId)
    throw Error('Chờ dashboard pilot mở xong trên dacn2_test rồi chạy finish lại.');
  fs.writeFileSync(marker, JSON.stringify({...pilot, sessionId}));
  if (!result.stoppedAt) {
    if (current?.pid !== pilot.pid || current.sessionId !== sessionId)
      throw Error('Không tìm thấy phiên pilot đang chạy.');
    fs.writeFileSync(path.join(session, 'stop.request'), 'stop');
    console.log('Đang chờ dashboard đóng capture...');
  }
  let final = result;
  for (let i = 0; i < 60 && !final.stoppedAt; i++) {
    await delay(500);
    try { final = readOptional(resultFile) ?? final; }
    catch (error) {
      // The dashboard rewrites result.json during shutdown.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!final.stoppedAt || !final.cleanup || final.collectorError)
    throw Error('Chưa xác nhận cleanup/capture. Xem ' + resultFile);
  const capture = path.join(session, 'dataset');
  const manifest = readOptional(path.join(capture, 'manifest.json'));
  if (manifest?.state !== 'closed' || manifest.schema_version !== 'traffic-window.v2')
    throw Error('Cần capture Gateway v2 đã đóng.');
  const eventsFile = path.join(capture, 'events.jsonl');
  if (fs.statSync(eventsFile).size > 64 * 1024 * 1024) throw Error('Capture vượt giới hạn pilot.');
  const requests = pilotRequests(fs.readFileSync(eventsFile, 'utf8').split(/\r?\n/)
    .filter(Boolean).map(line => JSON.parse(line)), manifest);
  if (requests.length < 2) throw Error('Pilot cần ít nhất hai request. Xem capture tại ' + capture);
  console.table(requests.map((r, i) => ({so: i + 1, time: r.started_at, method: r.method, route: r.route})));
  const rl = createInterface({input: process.stdin, output: process.stdout});
  let selected;
  try {
    selected = selectRequests(await rl.question('Nhập số thứ tự các request do bạn thực hiện: '), requests);
  } finally { rl.close(); }
  if (selected.length < 2) throw Error('Chọn ít nhất hai request đã xác nhận để tính chuỗi truy cập.');
  const run = fs.mkdtempSync(path.join(pilots, sessionId + '-'));
  const truthName = 'truth.jsonl';
  fs.writeFileSync(path.join(run, truthName), selected.map(r => JSON.stringify({
    request_id: r.request_id, client_id: 'participant-01', ground_truth: 'legitimate', source: 'human_observed',
  })).join('\n') + '\n');
  const catalogue = path.join(run, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({schema: 'dacn2-dataset.v6', sessions: [{
    capture: path.relative(run, capture), truth: truthName, partition: 'train', mode: 'baseline',
    gateway_group: manifest.source_gateway_session_id ?? manifest.split_group_id ?? sessionId,
    device_group: 'pilot-device-01', network_group: 'pilot-network-01',
  }]}, null, 2) + '\n');
  const output = path.join(run, 'dataset');
  const report = await prepare(catalogue, output);
  fs.unlinkSync(marker);
  console.log('CSV: ' + path.join(output, 'dataset.csv'));
  console.log('Báo cáo: ' + path.join(output, 'quality-report.json'));
  console.log('Cửa sổ đủ điều kiện: ' + report.coverage.train.eligible + '/' + report.coverage.train.considered);
  console.log('Pilot kiểm tra capture. Trạng thái sẵn sàng train: ' + report.ready);
  if (!report.coverage.train.eligible) process.exitCode = 1;
}

async function main([command, flag, ...extra]) {
  fs.mkdirSync(pilots, {recursive: true});
  if (command === 'start' && (!flag || flag === '--team-db') && !extra.length) return start(flag === '--team-db');
  if (command === 'finish' && !flag) return finish();
  throw Error('Cách dùng: node scripts/pilot-dataset.js start [--team-db] | finish');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = {pilotRequests, selectRequests, archiveStaleDashboardLock};
