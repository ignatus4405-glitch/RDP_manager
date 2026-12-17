'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createWindowsApplicationIdleFactory}=require('../windows-application-idle-factory');

test('source-mode factory binds each controller start to the actual current native window',()=>{
 let window,source,closed=0,now=0;const invocations=[],reasons=[];
 const timerFactory=createWindowsApplicationIdleFactory({getMainWindow:()=>window,executable:'fixture.exe',sourceFactory:config=>{
  invocations.push(config);return callbacks=>{source=callbacks;return()=>closed++;};
 }});
 const controller=timerFactory({powerMonitor:new EventEmitter(),now:()=>now,onLock:reason=>reasons.push(reason),setIntervalFn:()=>1,clearIntervalFn:()=>{}});
 window={isDestroyed:()=>false,getNativeWindowHandle:()=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(0x123456789n);return b;}};
 controller.start(15);assert.deepEqual(invocations,[{executable:'fixture.exe',handle:'4886718345'}]);
 now=900000;source.note();assert.deepEqual(reasons,['idle']);controller.stop();assert.equal(closed,1);
 window={isDestroyed:()=>false,getNativeWindowHandle:()=>{const b=Buffer.alloc(4);b.writeUInt32LE(42);return b;}};
 controller.start(15);assert.equal(invocations[1].handle,'42');controller.stop();assert.equal(closed,2);
});

test('source-mode factory fails startup for missing, destroyed or invalid native window',()=>{
 for(const window of [null,{isDestroyed:()=>true},{isDestroyed:()=>false,getNativeWindowHandle:()=>Buffer.alloc(3)}]){
  let called=false;const timer=createWindowsApplicationIdleFactory({getMainWindow:()=>window,executable:'fixture',sourceFactory:()=>{called=true;}})({powerMonitor:new EventEmitter(),onLock:()=>{}});
  assert.throws(()=>timer.start(15));assert.equal(called,false);assert.equal(timer.isLocked(),false);
 }
});
