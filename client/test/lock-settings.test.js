'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const create=require('../renderer/lock-settings');
class Element {constructor(){this.value='';this.disabled=false;this.textContent='';this.events={};}addEventListener(name,fn){this.events[name]=fn;}}
function setup(api,role='admin'){
 const elements=Object.fromEntries(['lockSettingsForm','lockSettingsMinutes','lockSettingsSave','lockSettingsStatus'].map(id=>[id,new Element()]));
 let current={user:{role},server:'https://server',epoch:1};
 const ui=create({document:{getElementById:id=>elements[id]},api,identity:()=>current});
 return {ui,elements,change:value=>{current=value;},submit:()=>elements.lockSettingsForm.events.submit({preventDefault(){}})};
}
test('administrator reads and saves validated policy',async()=>{
 const calls=[];const a=setup(async(path,opts)=>{calls.push({path,opts});return {idle_minutes:opts?.body?.idle_minutes??15};});
 await a.ui.load();assert.equal(a.elements.lockSettingsMinutes.value,'15');assert.equal(a.elements.lockSettingsSave.disabled,false);
 a.elements.lockSettingsMinutes.value='20';await a.submit();assert.deepEqual(calls[1].opts,{method:'PUT',body:{idle_minutes:20},noStore:true});assert.match(a.elements.lockSettingsStatus.textContent,/сохранена/);
 for(const value of ['0','1441','2.5','-1','1e2','']){a.elements.lockSettingsMinutes.value=value;await a.submit();assert.match(a.elements.lockSettingsStatus.textContent,/целое число/);}
 assert.equal(calls.length,2);
});
test('non-administrator never loads or saves the setting',async()=>{
 let calls=0;const a=setup(async()=>{calls++;},'employee');await a.ui.load();a.elements.lockSettingsMinutes.value='10';await a.submit();assert.equal(calls,0);assert.equal(a.elements.lockSettingsSave.disabled,true);
});
test('stale responses after logout do not alter a new session',async()=>{
 let finish;const a=setup(()=>new Promise(r=>{finish=r;}));const pending=a.ui.load();a.ui.reset();a.change({user:{role:'admin'},server:'https://server',epoch:2});finish({idle_minutes:15});await pending;
 assert.equal(a.elements.lockSettingsMinutes.value,'');assert.equal(a.elements.lockSettingsSave.disabled,true);assert.equal(a.elements.lockSettingsStatus.textContent,'');
});
test('invalid server response and network errors do not enable saving',async()=>{
 for(const answer of [async()=>({idle_minutes:'15'}),async()=>{throw Error('network');}]){const a=setup(answer);await a.ui.load();assert.equal(a.elements.lockSettingsSave.disabled,true);assert.match(a.elements.lockSettingsStatus.textContent,/Не удалось/);}
});
