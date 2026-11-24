'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {parse}=require('../test-model.cjs');
const {parseOptions}=require('../lib/traffic-plan.cjs');
test('model test is bounded, needs a frozen model and refuses external targets',()=>{
  const options=parse(['--model=.local-backups/models/example','--seconds=20','--seed=7']);
  assert.equal(options.sessions,1);assert.equal(options.seconds,20);
  for(const flags of [[],['--model=x','--seconds=61'],['--model=x','--seconds=0'],
    ['--model=x','--seed=-1'],['--model=x','--model=y'],['--model=x','--target=https://example.com']])
    assert.throws(()=>parse(flags));
});
test('holdout output flag preserves workload and rejects duplicate flags',()=>{
  const normal=parseOptions(['Normal','--seed=42']);
  const holdout=parseOptions(['Normal','--seed=42','--holdout']);
  assert.deepEqual(holdout,{...normal,holdout:true});
  assert.throws(()=>parseOptions(['Normal','--holdout','--holdout']));
});
