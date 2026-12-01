const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {pilotRequests, selectRequests, archiveStaleDashboardLock} = require('../pilot-dataset.js');

test('archives only a confirmed dead dashboard lock and preserves its content', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dacn2-pilot-lock-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const lock = path.join(dir, 'session.lock');
  assert.equal(archiveStaleDashboardLock(lock), null);
  fs.writeFileSync(lock, JSON.stringify({pid:process.pid, sessionId:'123'}));
  assert.throws(() => archiveStaleDashboardLock(lock), /đang chạy/);
  assert.ok(fs.existsSync(lock));
  fs.writeFileSync(lock, JSON.stringify({pid:-1, sessionId:'123'}));
  assert.throws(() => archiveStaleDashboardLock(lock), /không hợp lệ/);
  assert.ok(fs.existsSync(lock));
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await once(child, 'close');
  const content = JSON.stringify({pid:child.pid, sessionId:'123'});
  fs.writeFileSync(lock, content);
  const archived = archiveStaleDashboardLock(lock);
  assert.ok(archived.endsWith('.stale.lock'));
  assert.equal(fs.readFileSync(archived, 'utf8'), content);
  assert.equal(fs.existsSync(lock), false);
});

test('pilot displays only eligible request candidates within capture time', () => {
  const at = ms => new Date(1700000000000 + ms).toISOString();
  const request = {event:'gateway_request', schema_version:2, method:'GET',
    route:'/courses', started_at:at(0), request_id:'one'};
  const later = {...request, started_at:at(200), request_id:'two'};
  const events = [later, request, {...request, route:'/gateway/health'},
    {...request, method:'OPTIONS'}, {...request, schema_version:1},
    {...request, started_at:at(-1)}, {...request, started_at:at(5000)}];
  assert.deepEqual(pilotRequests(events, {started_at:at(0), ended_at:at(5000)}), [request, later]);
});

test('pilot accepts only confirmed row numbers and deduplicates them', () => {
  const requests = [{request_id:'one'}, {request_id:'two'}, {request_id:'three'}];
  assert.deepEqual(selectRequests('2, 1 2', requests), [requests[1], requests[0]]);
  for (const invalid of ['', 'all', '0', '-1', '1.5', '4', '1,4'])
    assert.throws(() => selectRequests(invalid, requests), /Nhập số thứ tự/);
});
