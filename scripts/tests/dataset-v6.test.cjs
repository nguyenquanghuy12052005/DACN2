const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {labelWindow, checkIsolation, prepare} = require('../collect-dataset-v6.cjs');
const {auditFeatureOverlap, auditPartitionOverlap} = require('../lib/feature-overlap.cjs');

test('identical inputs across splits are flagged regardless of label or session identity', () => {
  const row = {partition:'train',window_label:'Normal',session_id:'a',f:0};
  assert.equal(auditPartitionOverlap([row,{...row,window_label:'Mixed_Traffic'}],['f']).repeated_rows,0);
  const result = auditPartitionOverlap([row,{...row,partition:'test',session_id:'b',window_label:'Mixed_Traffic'}],['f']);
  assert.equal(result.repeated_rows,1);
  assert.equal(result.examples[0].other.session_id,'b');
});

test('feature overlap blocks complete legitimate collisions but retains partial overlaps', () => {
  const labels = ['Normal','Flash_Crowd','Pure_L7_DDoS','Mixed_Traffic'];
  const [normal,crowd,pure,mixed] = labels;
  const row = (window_label, f, partition='train') => ({partition,window_label,f,session_id:'source'});
  const rows = [row(normal,0),row(crowd,1),row(pure,0),row(mixed,1),row(mixed,2),
    row(pure,9,'test'),row(normal,0,'test')];
  const result = auditFeatureOverlap(rows,['train','test'],['f'],labels);
  assert.deepEqual(result.issues,['train: all Pure_L7_DDoS vectors match legitimate traffic']);
  assert.equal(result.partitions.train.by_class[mixed].shared_with_legitimate,1);
  assert.equal(result.partitions.train.by_class[mixed].rows,2);
  assert.deepEqual(result.partitions.train.by_class[mixed].examples[0].other_labels,[crowd]);
});

const human = id => ({client_id:id, ground_truth:'legitimate'});
const attack = {client_id:'test-client', ground_truth:'attack'};

test('v6 labels come from observed roles, allow a small minority, and require crowd evidence', () => {
  assert.equal(labelWindow([human('a')], 'baseline'), 'Normal');
  assert.equal(labelWindow([human('a'), human('b')], 'crowd', true), 'Flash_Crowd');
  assert.equal(labelWindow([human('a'), human('b')], 'crowd', false), null);
  assert.equal(labelWindow([attack, attack], 'challenge'), 'Pure_L7_DDoS');
  assert.equal(labelWindow([...Array(20).fill(attack), human('a')], 'challenge'), 'Mixed_Traffic');
  assert.equal(labelWindow([attack, undefined], 'challenge'), null);
});

test('v6 prevents overlap through device, network, gateway, session or request identity', () => {
  const base = {manifest:{session_id:'s1'}, group:'g1', device_group:'d1',
    network_group:'n1', partition:'train', requestIds:new Set(['r1'])};
  const next = {manifest:{session_id:'s2'}, group:'g2', device_group:'d2',
    network_group:'n2', partition:'holdout', requestIds:new Set(['r2'])};
  assert.doesNotThrow(() => checkIsolation([base,next]));
  for (const key of ['device_group','network_group','group','manifest','requestIds'])
    assert.throws(() => checkIsolation([base,{...next,[key]:base[key]}]), /overlap|Repeated/);
});

test('v6 offline pilot replays Gateway data and retains unknown coverage and unlabelled rows', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'dacn2-v6-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const catalogue = path.join(root,'catalogue.json');
  const write = (file, value) => fs.writeFileSync(file,JSON.stringify(value));
  const jsonl = (file, values) => fs.writeFileSync(file,values.map(value => JSON.stringify(value)).join('\n')+'\n');
  const at = ms => new Date(1700000000000+ms).toISOString();
  const cohorts = {
    train:{gapBase:200, gapStep:37, repeatedBase:90, mixedBase:150, latencyBase:30, seed:179, routes:['/courses','/courses/:id']},
    validation:{gapBase:225, gapStep:29, repeatedBase:113, mixedBase:176, latencyBase:34, seed:491, routes:['/courses/:id','/courses']},
    test:{gapBase:183, gapStep:43, repeatedBase:104, mixedBase:165, latencyBase:28, seed:739, routes:['/courses','/courses/:id']},
  };
  function session(name, mode, roles, unknown = false, partition = 'train', windows = 1, pattern = 'default', cohort = cohorts[partition]) {
    const dir = path.join(root,name);
    fs.mkdirSync(dir);
    write(path.join(dir,'manifest.json'),{schema_version:'traffic-window.v2',state:'closed',session_id:name,
      split_group_id:'gateway-'+partition,started_at:at(0),ended_at:at(windows*5000)});
    const labels = Array.from({length:windows}, (_, window) => roles.map((role,i) => ({
      request_id:`${name}-${window}-${i}`,client_id:'c'+i,ground_truth:role,
      source:role === 'attack' ? 'authorized_capture' : 'human_observed',
    }))).flat();
    jsonl(path.join(dir,'truth.jsonl'), labels.filter(label => label.ground_truth));
    write(path.join(dir,'fingerprint-profiles.json'),{version:'contract-fixture',
      entries:[{ja4:'ja4',akamai_md5:'h2',ua_families:['chromium']}]});
    const events = [{event:'gateway_tls',connection_id:1,ja4:unknown?'unknown':'ja4',has_grease:true},
      {event:'gateway_h2',connection_id:1,status:'headers_observed',akamai:{md5:'h2'}}];
    labels.forEach((label,index) => {
      const window = Math.floor(index / roles.length);
      const i = index % roles.length;
      // Offline fixture includes identical windows on purpose to exercise the overlap audit.
      // Consecutive shared windows also share the prior request used by IAT/Markov.
      const shared = [1, 2].includes(window%5);
      const gap = cohort.gapBase + window%7*cohort.gapStep;
      const profileGap = shared ? gap : pattern === 'repeated' ? cohort.repeatedBase + window%4*47 :
        pattern === 'interleaved' ? cohort.mixedBase + window%6*53 : gap;
      const routeIndex = pattern === 'repeated' && !shared ? window : i+window;
      const time = window*5000 + i*profileGap;
      const draw = Math.imul((window + 1) ^ cohort.seed, 2654435761) >>> 0;
      const latency = cohort.latencyBase + 12*draw/2**32;
      events.push({event:'gateway_request',schema_version:2,request_id:label.request_id,route:cohort.routes[routeIndex%2],
        method:'GET',started_at:at(time),completed_at:at(time+latency),client_ip:'127.0.0.2',
        is_static:false,query_hash:'none',upstream_response_ms:latency,protocol:'HTTP/2.0',connection_id:1,ua_family:'chromium'});
      events.push({event:'gateway_h2_stream',connection_id:1,stream_id:2*index+1,started_at:at(time),status:'opened'});
    });
    jsonl(path.join(dir,'events.jsonl'),events);
    return {capture:name,truth:name+'/truth.jsonl',mode,partition,gateway_group:'gateway-'+partition,
      device_group:'device-'+partition,network_group:'nat-'+partition};
  }
  const sessions = [session('base','baseline',['legitimate','legitimate']),
    session('crowd','crowd',['legitimate','legitimate','legitimate']),
    session('mixed','challenge',['legitimate','attack']),
    session('unknown','challenge',['attack','attack'],true),
    session('unlabelled','challenge',['attack',null])];
  write(catalogue,{schema:'dacn2-dataset.v6',sessions});
  const output = path.join(root,'output');
  const report = await prepare(catalogue,output);
  assert.equal(report.ready,false);
  assert.equal(report.coverage.train.considered,5);
  assert.deepEqual(report.coverage.train.reasons,{eligible:3,missing_features:1,unlabelled:1});
  assert.equal(report.coverage.train.by_class.Flash_Crowd.eligible,1,'clients sharing NAT must remain eligible');
  assert.match(fs.readFileSync(path.join(output,'dataset.csv'),'utf8'),/^ID,window_label,/);
  assert.equal(fs.existsSync(path.join(output,'train-X.csv')),false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output,'markov-reference.json'))).train_session_ids,['base']);
  await assert.rejects(() => prepare(catalogue,output), /EEXIST/);

  const partitions = ['train','validation','test'];
  const size = process.env.DACN2_PILOT_FIXTURE_ROWS ?? '12';
  assert.ok(['12','100','1000'].includes(size),'DACN2_PILOT_FIXTURE_ROWS must be 12, 100 or 1000');
  const scale = Number(size) / 100;
  const distribution = size === '12' ? Object.fromEntries(partitions.map(part => [part,[1,1,1,1]])) :
    Object.fromEntries(Object.entries({
      train:[36,22,12,10], validation:[4,2,2,2], test:[3,1,3,3],
    }).map(([part, counts]) => [part,counts.map(count => count*scale)]));
  const counts = ['legitimate','legitimate'];
  const pilotSessions = partitions.flatMap(part => [
    session(part+'-base','baseline',counts,false,part,distribution[part][0]),
    session(part+'-crowd','crowd',[...counts,'legitimate'],false,part,distribution[part][1]),
    session(part+'-pure','challenge',['attack','attack'],false,part,distribution[part][2],'repeated'),
    session(part+'-mixed','challenge',['attack','legitimate'],false,part,distribution[part][3],'interleaved'),
  ]);
  write(catalogue,{schema:'dacn2-dataset.v6',sessions:pilotSessions});
  const incomplete = await prepare(catalogue,path.join(root,'final'));
  assert.equal(incomplete.ready,false);
  assert.match(incomplete.issues.join('\n'), /2400/);
  assert.deepEqual(incomplete.partition_overlap.examples,[]);
  const pilotOutput = path.join(root,'pilot');
  const cli = path.resolve(__dirname,'../collect-dataset-v6.cjs');
  const stdout = execFileSync(process.execPath,[cli,catalogue,pilotOutput,'--pilot'],{encoding:'utf8'});
  assert.match(stdout,/ZIP Colab:.*pilot-colab.zip/);
  const pilotReport = JSON.parse(fs.readFileSync(path.join(pilotOutput,'quality-report.json')));
  assert.equal(pilotReport.dataset_mode,'pilot');
  assert.equal(pilotReport.ready,true);
  assert.equal(pilotReport.partition_overlap.repeated_rows,0);
  if (size !== '12')
    assert.deepEqual(partitions.map(part => pilotReport.coverage[part].eligible),
      [0.8,0.1,0.1].map(fraction => Number(size)*fraction));
  for (const part of partitions)
    assert.deepEqual(Object.values(pilotReport.coverage[part].by_class).map(row => row.eligible), distribution[part]);
  assert.deepEqual(pilotReport.feature_overlap.issues,[]);
  if (size !== '12') {
    const overlap = pilotReport.feature_overlap.partitions.test.by_class;
    for (const label of ['Pure_L7_DDoS','Mixed_Traffic']) {
      assert.ok(overlap[label].shared_with_legitimate > 0);
      assert.ok(overlap[label].shared_with_legitimate < overlap[label].rows);
    }
  }
  assert.equal(fs.existsSync(path.join(pilotOutput,'holdout-X.csv')),false);
  const archive = path.join(pilotOutput,'pilot-colab.zip');
  execFileSync('python',['-m','zipfile','-t',archive]);
  const listing = execFileSync('python',['-m','zipfile','-l',archive],{encoding:'utf8'});
  assert.doesNotMatch(listing,/events\.jsonl|request-labels\.jsonl|holdout-X\.csv/);
  assert.match(listing,/test-X\.csv/);
  if (process.env.DACN2_PILOT_TEST_ZIP)
    fs.copyFileSync(archive,process.env.DACN2_PILOT_TEST_ZIP,fs.constants.COPYFILE_EXCL);

  write(catalogue,{schema:'dacn2-dataset.v6',sessions:pilotSessions.slice(0,-1)});
  const missing = await prepare(catalogue,path.join(root,'missing'),{pilot:true});
  assert.equal(missing.ready,false);
  assert.ok(missing.issues.includes('test lacks eligible Mixed_Traffic'));
  const cloned = session('cloned-test-base','baseline',counts,false,'test',1,'default',cohorts.train);
  write(catalogue,{schema:'dacn2-dataset.v6',sessions:[...pilotSessions,cloned]});
  const blockedDir = path.join(root,'overlap');
  const blocked = await prepare(catalogue,blockedDir,{pilot:true});
  assert.equal(blocked.ready,false);
  assert.ok(blocked.issues.includes('Identical feature vectors appear in different partitions'));
  assert.equal(fs.existsSync(path.join(blockedDir,'test-X.csv')),false);
});
