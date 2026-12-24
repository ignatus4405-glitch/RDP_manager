'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createApplicationIdleTracker}=require('../application-idle-tracker');
function setup(){let time=0,source,closed=0;const tracker=createApplicationIdleTracker({now:()=>time,startInput:value=>{source=value;return()=>{closed++;};}});return {tracker,source:()=>source,time:value=>{time=value;},closed:()=>closed};}
test('manager activity resets its own clock, not unrelated system activity or remote traffic',()=>{
 const a=setup();a.tracker.start();a.time(899000);assert.equal(a.tracker.idleSeconds(),899);
 // An unrelated application emits no trusted manager input.
 a.time(900000);assert.equal(a.tracker.idleSeconds(),900);
 a.source().note();a.time(915000);assert.equal(a.tracker.idleSeconds(),15);a.tracker.stop();assert.equal(a.closed(),1);
});
test('locked input and callbacks from a previous session cannot extend inactivity',()=>{
 const a=setup();a.tracker.start();const old=a.source();a.time(30000);a.tracker.lock();a.time(100000);old.note();assert.equal(a.tracker.idleSeconds(),100);
 assert.equal(a.tracker.unlock(),true);a.time(115000);assert.equal(a.tracker.idleSeconds(),15);
 a.tracker.stop();a.time(200000);a.tracker.start();old.note();a.time(220000);old.unavailable(Error('stale'));
 assert.equal(a.tracker.idleSeconds(),20);a.tracker.stop();assert.equal(a.closed(),2);
});
test('source failure and clock rollback stay failed until stopped',()=>{
 const a=setup();a.tracker.start();a.time(1000);a.source().note();a.time(999);
 assert.throws(()=>a.tracker.idleSeconds(),/часы/);a.time(2000);assert.throws(()=>a.tracker.idleSeconds(),/часы/);a.tracker.stop();
 a.tracker.start();a.source().unavailable(Error('hook stopped'));assert.throws(()=>a.tracker.idleSeconds(),/hook stopped/);assert.throws(()=>a.tracker.unlock(),/hook stopped/);a.tracker.stop();
});
test('source startup failure cleans up and refuses to report a working tracker',()=>{
 let disposed=0;const tracker=createApplicationIdleTracker({startInput:({unavailable})=>{unavailable(Error('missing hook'));return()=>{disposed++;};}});
 assert.throws(()=>tracker.start(),/missing hook/);assert.equal(disposed,1);assert.throws(()=>tracker.idleSeconds(),/не запущено/);
});

test('experimental manager activity clock drives a 15-minute idle controller independently of system activity',()=>{
 const {EventEmitter}=require('node:events'),{createIdleLockController}=require('../idle-lock-controller');
 const a=setup();a.tracker.start();const power=new EventEmitter();let tick,reason;
 power.getSystemIdleTime=()=>a.tracker.idleSeconds();
 const controller=createIdleLockController({powerMonitor:power,onLock:value=>{reason=value;a.tracker.lock();},setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}});
 controller.start(15);a.time(899000);tick();assert.equal(controller.isLocked(),false);
 a.time(900000);tick();assert.equal(controller.isLocked(),true);assert.equal(reason,'idle');
 a.source().note();a.time(960000);a.tracker.unlock();controller.unlock();tick();assert.equal(controller.isLocked(),false);
 a.time(1859999);tick();assert.equal(controller.isLocked(),false);a.time(1860000);tick();assert.equal(controller.isLocked(),true);
 controller.stop();a.tracker.stop();
});
test('experimental input source failure causes the composed idle controller to lock',()=>{
 const {EventEmitter}=require('node:events'),{createIdleLockController}=require('../idle-lock-controller');
 const a=setup();a.tracker.start();const power=new EventEmitter();let tick,reason;
 power.getSystemIdleTime=()=>a.tracker.idleSeconds();
 const controller=createIdleLockController({powerMonitor:power,onLock:value=>{reason=value;},setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}});
 controller.start(15);a.source().unavailable(Error('hook stopped'));tick();assert.equal(reason,'idle-unavailable');assert.equal(controller.isLocked(),true);
 controller.stop();a.tracker.stop();
});


test('composed controller checks the expired idle deadline before recording activity',()=>{
 const {EventEmitter}=require('node:events'),{createIdleLockController}=require('../idle-lock-controller');
 let time=0,source,controller,tick;const power=new EventEmitter();
 const tracker=createApplicationIdleTracker({now:()=>time,beforeActivity:()=>controller.check(),startInput:value=>{source=value;return()=>{};}});
 power.getSystemIdleTime=()=>tracker.idleSeconds();
 controller=createIdleLockController({powerMonitor:power,onLock:()=>tracker.lock(),setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}});
 tracker.start();controller.start(15);time=899999;source.note();assert.equal(controller.isLocked(),false);
 time=1799999;source.note();assert.equal(controller.isLocked(),true);assert.equal(tracker.idleSeconds(),900);
 time=1800000;tracker.unlock();controller.unlock();tick();assert.equal(controller.isLocked(),false);
 controller.stop();tracker.stop();
});

test('pre-activity guard failure and teardown during guard never record input',()=>{
 let time=0,source,tracker;tracker=createApplicationIdleTracker({now:()=>time,beforeActivity:()=>{throw Error('guard failed');},startInput:value=>{source=value;return()=>{};}});
 tracker.start();time=100;source.note();assert.throws(()=>tracker.idleSeconds(),/guard failed/);tracker.stop();
 tracker=createApplicationIdleTracker({now:()=>time,beforeActivity:()=>tracker.stop(),startInput:value=>{source=value;return()=>{};}});
 tracker.start();time=200;source.note();assert.throws(()=>tracker.idleSeconds(),/не запущено/);
});
