'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createIdleLockController}=require('../idle-lock-controller');
function setup() {
  let seconds=0, tick=null, removed=0; const locks=[], errors=[];
  const monitor=new EventEmitter(); monitor.getSystemIdleTime=()=>seconds;
  const control=createIdleLockController({powerMonitor:monitor,onLock:reason=>locks.push(reason),onError:error=>errors.push(error),setIntervalFn:fn=>{tick=fn;return {unref(){}};},clearIntervalFn:()=>{removed++;}});
  return {monitor,control,locks,errors,setIdle:value=>{seconds=value;},tick:()=>tick(),get removed(){return removed;}};
}
test('system inactivity locks once at the configured threshold and does not stop sessions',()=>{
  const app=setup(); app.control.start(15); assert.equal(app.control.isLocked(),false);
  app.setIdle(899);app.tick();assert.equal(app.control.isLocked(),false);
  app.setIdle(900);app.tick();app.tick();assert.deepEqual(app.locks,['idle']); assert.equal(app.control.isLocked(),true);
  // No close/disconnect dependency is invoked by this timer.
  assert.equal(app.control.unlock(),true); app.setIdle(0);app.tick();assert.equal(app.control.isLocked(),false);
  app.control.stop();assert.equal(app.control.isActive(),false);assert.equal(app.removed,1);
});
test('OS lock and suspend immediately lock; listener cleanup and repeated start are safe',()=>{
  const app=setup();app.control.start(15);app.control.start(20);
  assert.equal(app.monitor.listenerCount('lock-screen'),1); app.monitor.emit('lock-screen'); assert.deepEqual(app.locks,['system-lock']);
  app.control.unlock();app.monitor.emit('suspend');assert.deepEqual(app.locks,['system-lock','suspend']);
  app.control.stop();assert.equal(app.monitor.listenerCount('lock-screen'),0);assert.equal(app.monitor.listenerCount('suspend'),0);
});
test('changed policy applies immediately; bad idle data fails closed',()=>{
  const app=setup();app.control.start(15);app.setIdle(121);app.control.update(2);assert.equal(app.control.isLocked(),true);
  assert.throws(()=>app.control.update(0));assert.throws(()=>app.control.start('15'));
  app.control.unlock();app.setIdle(NaN);app.tick();assert.equal(app.control.isLocked(),true);assert.equal(app.locks.at(-1),'idle-unavailable');assert.equal(app.errors.length,1);
});
test('lock callback failure stays locked until a trusted caller unlocks',()=>{
  const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;const errors=[];
  const c=createIdleLockController({powerMonitor:monitor,onLock:()=>{throw Error('window failure');},onError:e=>errors.push(e),setIntervalFn:()=>1,clearIntervalFn:()=>{}});
  c.start(15);assert.equal(c.lock('manual'),true);assert.equal(c.isLocked(),true);assert.equal(errors.length,1);assert.equal(c.lock('manual'),false);c.stop();
});

test('OS lock or suspend during a lock invalidates pending unlock work',()=>{
 const monitor=new EventEmitter(), reasons=[];monitor.getSystemIdleTime=()=>0;
 const c=createIdleLockController({powerMonitor:monitor,onLock:()=>{},onRelock:r=>reasons.push(r),setIntervalFn:()=>1,clearIntervalFn:()=>{}});
 c.start(15);monitor.emit('lock-screen');monitor.emit('suspend');monitor.emit('lock-screen');
 assert.equal(c.isLocked(),true);assert.deepEqual(reasons,['suspend','system-lock']);c.stop();
});
