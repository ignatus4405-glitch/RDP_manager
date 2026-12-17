'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createApplicationIdleController}=require('../application-idle-controller');
function fixture(overrides={}) {
 let time=0,source,tick,closed=0;const reasons=[],errors=[],power=new EventEmitter();
 const controller=createApplicationIdleController({powerMonitor:power,now:()=>time,startInput:value=>{source=value;return()=>closed++;},onLock:r=>reasons.push(r),onError:e=>errors.push(e),setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{},...overrides});
 return {controller,power,reasons,errors,source:()=>source,time:n=>{time=n;},tick:()=>tick(),closed:()=>closed};
}
test('late manager input locks before it can extend the deadline, and verified unlock restarts it',()=>{
 const a=fixture();a.controller.start(15);a.time(899999);a.source().note();a.time(1799999);a.source().note();
 assert.deepEqual(a.reasons,['idle']);assert.equal(a.controller.isLocked(),true);a.source().note();
 assert.equal(a.controller.unlock(),true);a.time(2699998);a.tick();assert.equal(a.controller.isLocked(),false);
 a.time(2699999);a.tick();assert.equal(a.controller.isLocked(),true);a.controller.stop();assert.equal(a.closed(),1);
});
test('source failure immediately locks and cannot be unlocked without restarting the source',()=>{
 const a=fixture();a.controller.start(15);a.source().unavailable(Error('lost'));assert.deepEqual(a.reasons,['idle-unavailable']);
 assert.equal(a.controller.isLocked(),true);assert.throws(()=>a.controller.unlock(),/lost/);a.controller.stop();assert.equal(a.power.listenerCount('lock-screen'),0);
});
test('OS lock and suspend latch the controller; policy change checks the existing idle time',()=>{
 const a=fixture();a.controller.start(15);a.power.emit('lock-screen');assert.deepEqual(a.reasons,['system-lock']);assert.equal(a.controller.unlock(),true);
 a.time(120000);a.controller.update(1);assert.deepEqual(a.reasons,['system-lock','idle']);assert.equal(a.controller.unlock(),true);
 a.power.emit('suspend');assert.deepEqual(a.reasons,['system-lock','idle','suspend']);a.controller.stop();
});
test('startup failure and invalid policy do not leave event handlers or sources active',()=>{
 const failed=fixture({startInput:()=>{throw Error('no input');}});assert.throws(()=>failed.controller.start(15),/no input/);assert.equal(failed.power.listenerCount('lock-screen'),0);
 const invalid=fixture();assert.throws(()=>invalid.controller.start(0),/таймаут/);assert.equal(invalid.closed(),1);assert.equal(invalid.power.listenerCount('suspend'),0);
});

test('real adapter heartbeat failure immediately locks the composition',()=>{
 const {createWindowsActivitySource}=require('../windows-activity-source');let time=0,tickSource,child=new EventEmitter(),reason;
 child.stdout=new EventEmitter();child.stdin={end(){}};child.kill=()=>{};
 const source=createWindowsActivitySource({executable:'fixture',handle:'42',now:()=>time,spawnProcess:()=>child,setIntervalFn:fn=>{tickSource=fn;return 1;},clearIntervalFn:()=>{}});
 const controller=createApplicationIdleController({powerMonitor:new EventEmitter(),startInput:source,now:()=>time,onLock:r=>{reason=r;},setIntervalFn:()=>1,clearIntervalFn:()=>{}});
 controller.start(15);child.stdout.emit('data',Buffer.from('READY\n'));time=5001;tickSource();
 assert.equal(reason,'idle-unavailable');assert.equal(controller.isLocked(),true);assert.throws(()=>controller.unlock(),/unavailable/);controller.stop();
});

test('source failure while locked invalidates a pending unlock, but stale sources cannot relock a later run',()=>{
 const relocks=[];const a=fixture({onRelock:reason=>relocks.push(reason)});
 a.controller.start(15);const old=a.source();a.power.emit('lock-screen');old.unavailable(Error('lost'));
 assert.deepEqual(relocks,['idle-unavailable']);assert.throws(()=>a.controller.unlock(),/lost/);
 a.controller.stop();a.controller.start(15);a.power.emit('lock-screen');old.unavailable(Error('late old failure'));
 assert.deepEqual(relocks,['idle-unavailable']);assert.equal(a.controller.unlock(),true);a.controller.stop();
});

test('relock callback failure is reported and cannot make a failed source unlockable',()=>{
 const a=fixture({onRelock:()=>{throw Error('relock failed');}});a.controller.start(15);a.power.emit('lock-screen');a.source().unavailable(Error('lost'));
 assert.match(a.errors[0].message,/relock failed/);assert.equal(a.controller.isLocked(),true);assert.throws(()=>a.controller.unlock(),/lost/);a.controller.stop();
});

test('failure recording input locks immediately without waiting for the next timer tick',()=>{
 let source,reads=0;const reasons=[];
 const controller=createApplicationIdleController({
  powerMonitor:new EventEmitter(), startInput:callbacks=>{source=callbacks;return()=>{};},
  // Startup and pre-activity check succeed; recording the event fails.
  now:()=>++reads === 4 ? NaN : 0,
  onLock:reason=>reasons.push(reason),setIntervalFn:()=>1,clearIntervalFn:()=>{},
 });
 controller.start(15);source.note();
 assert.deepEqual(reasons,['idle-unavailable']);assert.equal(controller.isLocked(),true);
 assert.throws(()=>controller.unlock(),/часы/);controller.stop();
});

test('readiness waits for input startup and rejects a stopped or failed generation',async()=>{
 let resolve,source;const controller=createApplicationIdleController({powerMonitor:new EventEmitter(),startInput:callbacks=>{
  source=callbacks;const stop=()=>{};stop.ready=new Promise(r=>{resolve=r;});return stop;
 },onLock:()=>{},setIntervalFn:()=>1,clearIntervalFn:()=>{}});
 controller.start(15);let settled=false;const ready=controller.ready().then(value=>{settled=true;return value;});
 await Promise.resolve();assert.equal(settled,false);resolve(true);assert.equal(await ready,true);
 controller.stop();controller.start(15);const pending=controller.ready();source.unavailable(Error('lost'));resolve(true);assert.equal(await pending,false);controller.stop();
});
