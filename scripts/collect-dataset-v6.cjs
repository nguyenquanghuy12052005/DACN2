'use strict';

// Offline ingestion and replay. All inputs are captures saved before this command.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {auditFeatureOverlap, auditPartitionOverlap} = require('./lib/feature-overlap.cjs');
const {FEATURES, VERSION, replay} = require('./lib/feature-window.cjs');
const {CLASSES, fitMarkov, writeTrainingPartitions} = require('./lib/training-data.cjs');
const PARTITIONS = ['train', 'validation', 'test', 'holdout'];
const PILOT_PARTITIONS = PARTITIONS.slice(0, 3);
const ID = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

function read(file, max = 64 * 1024 * 1024) {
  if (fs.statSync(file).size > max) throw Error('Capture exceeds file size limit: ' + file);
  return fs.readFileSync(file);
}

function parseLines(bytes) {
  const lines = bytes.toString('utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length > 100000) throw Error('Capture exceeds 100000 events');
  return lines.map(line => JSON.parse(line));
}

const isRequest = e => e.event === 'gateway_request' && e.method !== 'OPTIONS' &&
  !['/health', '/gateway/health'].includes(e.route);

function labelWindow(records, mode, surge) {
  if (!records.length || records.some(record => !record)) return null;
  const legitimate = records.filter(record => record.ground_truth === 'legitimate');
  if (!legitimate.length) return 'Pure_L7_DDoS';
  if (legitimate.length < records.length) return 'Mixed_Traffic';
  if (mode === 'baseline') return 'Normal';
  return mode === 'crowd' && surge && new Set(legitimate.map(record => record.client_id)).size >= 2
    ? 'Flash_Crowd' : null;
}

function loadSession(entry, root) {
  const {partition, device_group, network_group, mode} = entry;
  if (!PARTITIONS.includes(partition) || ![device_group, network_group, entry.gateway_group].every(value => typeof value === 'string' && ID.test(value)) ||
      !['baseline', 'crowd', 'challenge'].includes(mode)) throw Error('Invalid catalogue entry');
  const dir = path.resolve(root, entry.capture);
  const manifest = JSON.parse(read(path.join(dir, 'manifest.json'), 1024 * 1024));
  const {session_id, started_at, ended_at} = manifest;
  const start = Date.parse(started_at), end = Date.parse(ended_at);
  const group = manifest.source_gateway_session_id ?? manifest.split_group_id ?? session_id;
  if (typeof session_id !== 'string' || !ID.test(session_id) || group !== entry.gateway_group ||
      (manifest.split_group_id && manifest.split_group_id !== group) || manifest.schema_version !== VERSION ||
      manifest.state !== 'closed' || !Number.isFinite(end-start) || end-start < 5000 || end-start > 3600000 ||
      manifest.malformed_lines || manifest.duplicates) throw Error('Invalid or incomplete capture manifest');
  const raw = read(path.join(dir, 'events.jsonl'));
  if (manifest.events_sha256 && manifest.events_sha256 !== digest(raw)) throw Error('Capture hash mismatch');
  const profilesFile = path.join(dir, 'fingerprint-profiles.json');
  const profiles = fs.existsSync(profilesFile) ? read(profilesFile, 1024 * 1024) : null;
  if (manifest.profiles_sha256 && (!profiles || digest(profiles) !== manifest.profiles_sha256)) throw Error('Fingerprint profile hash mismatch');
  const events = parseLines(raw);
  const windows = new Map(), requestIds = new Set();
  for (const event of events.filter(e => e.event === 'gateway_request')) {
    if (event.schema_version !== 2 || typeof event.request_id !== 'string' || !ID.test(event.request_id) ||
        requestIds.has(event.request_id) || !Number.isFinite(Date.parse(event.started_at))) throw Error('Invalid or duplicate Gateway request');
    requestIds.add(event.request_id);
    const time = Date.parse(event.started_at);
    if (!isRequest(event) || time < start || time >= end) continue;
    const index = Math.floor((time-start)/5000);
    if (!windows.has(index)) windows.set(index, []);
    windows.get(index).push(event.request_id);
  }
  const truthPath = path.resolve(root, entry.truth);
  const truth = read(truthPath);
  if (manifest.ground_truth_sha256 && path.resolve(dir, 'request-labels.jsonl') === truthPath &&
      manifest.ground_truth_sha256 !== digest(truth)) throw Error('Ground truth hash mismatch');
  const labels = new Map();
  for (const row of parseLines(truth)) {
    const sources = row.ground_truth === 'legitimate' ? ['human_observed', 'scripted_legitimate', 'authorized_capture'] :
      row.ground_truth === 'attack' ? ['authorized_capture'] : [];
    if (!sources.includes(row.source) || typeof row.client_id !== 'string' || !ID.test(row.client_id) ||
        !requestIds.has(row.request_id) || labels.has(row.request_id)) throw Error('Invalid, unmatched or duplicate ground truth');
    labels.set(row.request_id, row);
  }
  const inWindow = [...windows.values()].flat();
  const legitimate = inWindow.filter(id => labels.get(id)?.ground_truth === 'legitimate').length;
  return {manifest, group, partition, device_group, network_group, mode, events, raw, truth, profiles, windows, requestIds, labels,
    legitimateRps: legitimate / ((end-start)/1000), completeBaseline: legitimate > 0 && inWindow.length === legitimate};
}

function checkIsolation(sessions) {
  const identities = new Map(), ids = new Set(), requests = new Set();
  for (const s of sessions) {
    const id = s.manifest.session_id;
    if (ids.has(id)) throw Error('Repeated capture session');
    ids.add(id);
    for (const request of s.requestIds) {
      if (requests.has(request)) throw Error('Repeated request across captures');
      requests.add(request);
    }
    for (const key of ['group', 'device_group', 'network_group']) {
      const value = key + ':' + s[key];
      const previous = identities.get(value);
      if (previous && previous !== s.partition) throw Error('Partition overlap: ' + value);
      identities.set(value, s.partition);
    }
  }
}

async function prepare(catalogue, output, {pilot = false} = {}) {
  const config = JSON.parse(read(catalogue, 1024 * 1024));
  if (config.schema !== 'dacn2-dataset.v6' || !Array.isArray(config.sessions) ||
      !config.sessions.length || config.sessions.length > 1000) throw Error('Invalid v6 catalogue');
  const sessions = config.sessions.map(entry => loadSession(entry, path.dirname(catalogue)));
  if (pilot && sessions.some(s => s.partition === 'holdout'))
    throw Error('Reserve holdout captures outside the pilot catalogue');
  checkIsolation(sessions);
  const split = new Map(sessions.map(s => [s.group, s.partition]));
  const reference = fitMarkov(sessions.filter(s => s.mode === 'baseline' && s.completeBaseline)
    .map(s => ({...s, manifest: {...s.manifest, window_label: 'Normal'},
      events: s.events.filter(e => e.event !== 'gateway_request' || s.labels.get(e.request_id)?.ground_truth === 'legitimate')
        .filter(e => e.event !== 'gateway_request' || (Date.parse(e.started_at) >= Date.parse(s.manifest.started_at) &&
          Date.parse(e.started_at) < Date.parse(s.manifest.ended_at)))})), split);
  fs.mkdirSync(output);
  const audit = [], rows = [], provenance = [];
  for (const s of sessions) {
    const {session_id, started_at, ended_at} = s.manifest;
    const dir = path.join(output, 'sessions', session_id);
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, 'events.jsonl'), s.raw);
    fs.writeFileSync(path.join(dir, 'request-labels.jsonl'), s.truth);
    if (s.profiles) fs.writeFileSync(path.join(dir, 'fingerprint-profiles.json'), s.profiles);
    json(path.join(dir, 'manifest.json'), {schema_version:VERSION, session_id, started_at, ended_at,
      split_group_id:s.group, split_role:s.partition, state:'closed'});
    const recovered = await replay(dir, ended_at, reference);
    if (recovered.malformed_lines || recovered.duplicates) throw Error('Replay integrity failure: ' + session_id);
    const baselines = sessions.filter(other => other.mode === 'baseline' && other.completeBaseline &&
      ['group','device_group','network_group'].every(key => other[key] === s[key]));
    const surge = baselines.length > 0 && baselines.every(other => s.legitimateRps > other.legitimateRps);
    const truthSources = {};
    for (const label of s.labels.values()) truthSources[label.source] = (truthSources[label.source] ?? 0) + 1;
    provenance.push({session_id, partition:s.partition, split_group_id:s.group, mode:s.mode,
      device_group:s.device_group, network_group:s.network_group, legitimate_rps:s.legitimateRps,
      paired_baselines:baselines.map(other => other.manifest.session_id), surge_observed:surge,
      late_completions:recovered.late_completions, truth_sources:truthSources,
      events_sha256:digest(s.raw), truth_sha256:digest(s.truth), profiles_sha256:s.profiles ? digest(s.profiles) : null});
    for (const row of parseLines(read(path.join(dir, 'windows.jsonl')))) {
      const index = Math.floor((Date.parse(row.window_start)-Date.parse(started_at))/5000);
      const labels = (s.windows.get(index) ?? []).map(id => s.labels.get(id));
      const target = labelWindow(labels, s.mode, surge);
      const missing = FEATURES.filter(key => !Number.isFinite(row[key]));
      const c = row.coverage;
      const captureOK = c.requests === labels.length && c.requests >= 2 && c.ip === c.requests &&
        c.query === c.requests && c.static === c.requests && c.grease === c.requests &&
        c.m_cross === c.requests && c.h2_capture_errors === 0 && c.h2_streams > 0;
      const reason = row.window_status !== 'complete' ? row.window_status : !target ? 'unlabelled' :
        missing.length ? 'missing_features' : !captureOK ? 'capture_coverage' : 'eligible';
      Object.assign(row, {window_label:target, partition:s.partition, reason, missing, device_group:s.device_group,
        network_group:s.network_group, legitimate_requests:labels.filter(r => r?.ground_truth === 'legitimate').length,
        attack_requests:labels.filter(r => r?.ground_truth === 'attack').length});
      audit.push(row);
      if (reason === 'eligible') rows.push(row);
    }
  }
  const coverage = Object.fromEntries(PARTITIONS.map(part => {
    const selected = audit.filter(row => row.partition === part);
    const eligible = selected.filter(row => row.reason === 'eligible');
    return [part, {considered:selected.length, eligible:eligible.length,
      groups:new Set(eligible.map(row => row.split_group_id)).size,
      by_class:Object.fromEntries(CLASSES.map(label => [label, {
        considered:selected.filter(row => row.window_label === label).length,
        eligible:eligible.filter(row => row.window_label === label).length}])),
      reasons:Object.fromEntries([...new Set(selected.map(row => row.reason))]
        .map(reason => [reason, selected.filter(row => row.reason === reason).length]))}];
  }));
  const partitions = pilot ? PILOT_PARTITIONS : PARTITIONS;
  const feature_overlap = auditFeatureOverlap(rows, partitions, FEATURES, CLASSES);
  const issues = partitions.flatMap(part => CLASSES.filter(label => coverage[part].by_class[label].eligible === 0)
    .map(label => part + ' lacks eligible ' + label));
  issues.push(...feature_overlap.issues);
  const development = rows.filter(row => row.partition !== 'holdout');
  if (!pilot && development.length < 2400) issues.push('Need >=2400 eligible development windows');
  if (!pilot && new Set(development.map(row => row.split_group_id)).size < 25) issues.push('Need >=25 eligible development Gateway groups');
  if (reference.train_session_ids.some(id => !rows.some(row => row.session_id === id && row.window_label === 'Normal')))
    issues.push('Every Markov source must contribute an eligible Normal train window');
  const constant_train_features = FEATURES.filter(key => new Set(development.filter(row => row.partition === 'train').map(row => row[key])).size < 2);
  const partition_overlap = auditPartitionOverlap(rows, FEATURES);
  if (partition_overlap.repeated_rows) issues.push('Identical feature vectors appear in different partitions');
  const dataset_mode = pilot ? 'pilot' : 'final';
  const report = {dataset_version:'dacn2-dataset.v6', dataset_mode, ready:issues.length === 0, issues, coverage,
    constant_train_features, repeated_vectors_across_partitions:partition_overlap.repeated_rows,
    partition_overlap, feature_overlap};
  const columns = ['ID','window_label',...FEATURES,'partition','session_id','split_group_id','device_group','network_group',
    'window_start','reason','legitimate_requests','attack_requests','missing'];
  fs.writeFileSync(path.join(output, 'dataset.csv'), columns.join(',') + '\n' + audit.map((r,i) =>
    columns.map(key => key === 'ID' ? i+1 : key === 'missing' ? r.missing.join('|') : r[key] ?? '').join(',')).join('\n') + '\n');
  json(path.join(output,'quality-report.json'), report);
  json(path.join(output,'dataset-diagnostics.json'), {coverage, provenance});
  json(path.join(output,'markov-reference.json'), reference);
  json(path.join(output,'schema.json'), {schema_version:VERSION, dataset_version:report.dataset_version, dataset_mode, feature_order:FEATURES,
    label_map:Object.fromEntries(CLASSES.map((label,i) => [i,label])), units:{iat:'seconds', t_up:'seconds', r_ip:'requests/second/IP'}});
  if (report.ready) writeTrainingPartitions(output, rows, split, partitions);
  return report;
}

function packPilot(output) {
  const files = ['schema.json','quality-report.json','dataset-diagnostics.json','markov-reference.json',
    ...PILOT_PARTITIONS.flatMap(part => ['-X.csv','-y.csv','-groups.jsonl'].map(suffix => part + suffix))];
  const archive = 'pilot-colab.zip';
  execFileSync('python', ['-m', 'zipfile', '-c', archive, ...files], {cwd:output, stdio:'inherit'});
  return path.join(output, archive);
}

if (require.main === module) {
  const [catalogue, output, flag, ...extra] = process.argv.slice(2);
  if (!catalogue || !output || extra.length || (flag && flag !== '--pilot')) {
    console.error('Usage: node scripts/collect-dataset-v6.cjs CATALOGUE.json NEW_OUTPUT_DIRECTORY [--pilot]');
    process.exitCode = 1;
  } else prepare(path.resolve(catalogue), path.resolve(output), {pilot:flag === '--pilot'}).then(report => {
    console.log(JSON.stringify(report));
    if (report.ready && report.dataset_mode === 'pilot') console.log('ZIP Colab: ' + packPilot(path.resolve(output)));
    if (!report.ready) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = {prepare, labelWindow, checkIsolation};
