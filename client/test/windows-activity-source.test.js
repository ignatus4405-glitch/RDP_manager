'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createWindowsActivitySource}=require('../windows-activity-source');
function setup(){
 let time=0,tick,notes=0,failures=0,killed=0,ended=0;const child=new EventEmitter();child.stdout=new EventEmitter();child.stdin={end(){ended++;}};child.kill=()=>{killed++;};
 const start=createWindowsActivitySource({executable:'fixture',handle:'42',now:()=>time,spawnProcess:()=>child,setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}});
 const dispose=start({note:()=>{notes++;},unavailable:()=>{failures++;}});
 return {child,dispose,time:n=>{time=n;},tick:()=>tick(),notes:()=>notes,failures:()=>failures,killed:()=>killed,ended:()=>ended};
}
test('activity source accepts only a ready helper and heartbeats; cleanup ignores late events',()=>{
 const a=setup();a.child.stdout.emit('data',Buffer.from('REA'));a.child.stdout.emit('data',Buffer.from('DY\nACTIVITY\nALIVE\n'));
 assert.equal(a.notes(),1);a.time(4000);a.tick();assert.equal(a.failures(),0);a.dispose();a.child.emit('exit',0);a.child.stdout.emit('data',Buffer.from('ACTIVITY\n'));
 assert.equal(a.notes(),1);assert.equal(a.failures(),0);assert.equal(a.killed(),1);assert.equal(a.ended(),1);
});
test('activity messages cannot replace a missing heartbeat and helper failure fails closed once',()=>{
 const a=setup();a.child.stdout.emit('data',Buffer.from('READY\n'));a.time(5001);a.child.stdout.emit('data',Buffer.from('ACTIVITY\n'));a.tick();
 assert.equal(a.failures(),1);assert.equal(a.killed(),1);a.child.emit('error',Error('later'));assert.equal(a.failures(),1);a.dispose();
});
test('unready, malformed and oversized protocol messages fail closed',()=>{
 for(const value of ['ACTIVITY\n','READY\nREADY\n','READY\nother\n','A'.repeat(257)]){
  const a=setup();a.child.stdout.emit('data',Buffer.from(value));assert.equal(a.failures(),1,value);a.dispose();
 }
});
test('helper termination, timeout and invalid time fail closed',()=>{
 for(const failure of [a=>a.child.emit('exit',0),a=>{a.time(5001);a.tick();},a=>{a.time(1);a.tick();a.time(0);a.tick();}]){
  const a=setup();failure(a);assert.equal(a.failures(),1);a.dispose();
 }
});

test('dead helper invalidates the actual experimental activity tracker',()=>{
 const {createApplicationIdleTracker}=require('../application-idle-tracker');let now=0,tick,child=new EventEmitter();child.stdout=new EventEmitter();child.stdin={end(){}};child.kill=()=>{};
 const input=createWindowsActivitySource({executable:'fixture',handle:'123',now:()=>now,spawnProcess:()=>child,setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}});
 const tracker=createApplicationIdleTracker({startInput:input,now:()=>now});tracker.start();child.stdout.emit('data',Buffer.from('READY\n'));now=3000;child.stdout.emit('data',Buffer.from('ACTIVITY\n'));assert.equal(tracker.idleSeconds(),0);
 now=5001;tick();assert.throws(()=>tracker.idleSeconds(),/unavailable/);child.stdout.emit('data',Buffer.from('ALIVE\n'));assert.throws(()=>tracker.idleSeconds(),/unavailable/);tracker.stop();
});


test('late protocol messages cannot revive the source before a delayed timer callback',()=>{
 for(const value of ['READY\n','ALIVE\n','ACTIVITY\n','ALIVE\nACTIVITY\n']){
  const a=setup();if(value !== 'READY\n') a.child.stdout.emit('data',Buffer.from('READY\n'));
  a.time(5001);a.child.stdout.emit('data',Buffer.from(value));
  assert.equal(a.failures(),1,value);assert.equal(a.notes(),0,value);a.tick();assert.equal(a.failures(),1);a.dispose();
 }
});

test('messages at the deadline are accepted, but a clock regression in protocol fails closed',()=>{
 const a=setup();a.child.stdout.emit('data',Buffer.from('READY\n'));a.time(5000);a.child.stdout.emit('data',Buffer.from('ALIVE\nACTIVITY\n'));
 assert.equal(a.notes(),1);assert.equal(a.failures(),0);a.time(4999);a.child.stdout.emit('data',Buffer.from('ACTIVITY\n'));
 assert.equal(a.failures(),1);assert.equal(a.notes(),1);a.dispose();
});

test('readiness is confirmed only by READY and fails on termination or disposal',async()=>{
 let a=setup();let result='pending';a.dispose.ready.then(v=>{result=v;});await Promise.resolve();assert.equal(result,'pending');
 a.child.stdout.emit('data',Buffer.from('READY\n'));assert.equal(await a.dispose.ready,true);a.dispose();
 a=setup();a.child.emit('exit',1);assert.equal(await a.dispose.ready,false);a.dispose();
 a=setup();a.dispose();assert.equal(await a.dispose.ready,false);
});

test('native helper receives the manager owner PID and rejects invalid PIDs',()=>{
 let args;const child=new EventEmitter();child.stdout=new EventEmitter();child.stdin={end(){}};child.kill=()=>{};
 const start=createWindowsActivitySource({executable:'fixture',handle:'42',ownerPid:123,spawnProcess:(...values)=>{args=values;return child;},setIntervalFn:()=>1,clearIntervalFn:()=>{}});
 const stop=start({note:()=>{},unavailable:()=>{}});assert.deepEqual(args[1],['42','123']);stop();
 for(const ownerPid of [0,-1,1.5,0x100000000,'123'])assert.throws(()=>createWindowsActivitySource({executable:'fixture',handle:'42',ownerPid}));
});
