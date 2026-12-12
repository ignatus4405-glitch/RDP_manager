'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const createUI = require('../renderer/session-list');
class Element {
  constructor(tag='') { this.tag=tag; this.children=[]; this.events={}; this._text=''; this.disabled=false; }
  set textContent(value) { this._text=String(value); this.children=[]; }
  get textContent() { return this._text + this.children.map(x => x.textContent).join(''); }
  appendChild(child) { this.children.push(child); }
  addEventListener(name,fn) { this.events[name]=fn; }
}
function setup(api, confirm=()=>true) {
  const names=['sessionListBody','sessionListStatus','sessionListRefresh','sessionLogoutAll'];
  const elements=Object.fromEntries(names.map(name=>[name,new Element()]));
  const document={getElementById:id=>elements[id],createElement:tag=>new Element(tag)};
  const user={name:'user'}; let current={user,server:'https://server',epoch:1}, revoked=0;
  const ui=createUI({document,api,identity:()=>current,confirm,onCurrentRevoked:()=>{revoked++;}});
  return {elements,ui,setIdentity:value=>{current=value;},get revoked(){return revoked;}};
}
const a='a'.repeat(43), b='b'.repeat(43);
const record=(id,current=false)=>({id,current,peer_ip:'<img src=x>',client_label:'<script>',created_at:1000,expires_at:2000});
const tick=()=>new Promise(setImmediate);
test('sessions display text safely and revoking another does not exit the current user', async()=>{
  const calls=[]; let items=[record(a,true),record(b)];
  const app=setup(async(path,opts)=>{calls.push({path,opts}); if(path==='/auth/sessions') return {sessions:items}; items=[items[0]]; return {ok:true};});
  await app.ui.load(); const rows=app.elements.sessionListBody.children;
  assert.equal(rows.length,2); assert.equal(rows[0].children[0].textContent,'<script>'); assert.equal(rows[0].children[1].textContent,'<img src=x>');
  assert.equal(rows[0].children[4].textContent,'Текущий'); assert.equal(rows[1].children[4].textContent,'Другой');
  rows[1].children[5].children[0].events.click(); await tick(); await tick();
  assert.equal(app.revoked,0); assert.equal(calls[1].path,'/auth/sessions/revoke'); assert.equal(calls[1].opts.body.session_id,b);
  assert.equal(app.elements.sessionListBody.children.length,1);
});
test('current or all sessions require confirmation and close locally only after server confirms', async()=>{
  let allow=false, release;
  const app=setup(async(path)=>path==='/auth/sessions'?{sessions:[record(a,true)]}:new Promise(resolve=>{release=resolve;}),()=>allow);
  await app.ui.load(); app.elements.sessionLogoutAll.events.click(); assert.equal(app.revoked,0); await tick();
  allow=true; app.elements.sessionLogoutAll.events.click(); assert.equal(app.revoked,0); await tick(); release({ok:true}); await tick(); assert.equal(app.revoked,1);
  const second=setup(async(path)=>path==='/auth/sessions'?{sessions:[record(a,true)]}:{ok:true}); await second.ui.load();
  second.elements.sessionListBody.children[0].children[5].children[0].events.click(); await tick(); assert.equal(second.revoked,1);
});
test('stale list responses and failed mutations do not affect a different login', async()=>{
  let resolve; const app=setup(()=>new Promise(r=>{resolve=r;}));
  const pending=app.ui.load(); app.ui.reset(); app.setIdentity({user:{name:'other'},server:'https://server',epoch:2}); resolve({sessions:[record(a)]}); await pending;
  assert.equal(app.elements.sessionListBody.children.length,0); assert.equal(app.revoked,0);
  const fail=setup(async(path)=>{if(path==='/auth/sessions')return {sessions:[record(a)]}; throw Error('offline');});
  await fail.ui.load(); fail.elements.sessionLogoutAll.events.click(); await tick();
  assert.equal(fail.revoked,0); assert.match(fail.elements.sessionListStatus.textContent,/не подтвердил/);
});
test('identity change or reset during confirmation cancels the mutation',async()=>{
 let decide;const calls=[];
 const app=setup(async path=>{calls.push(path);return {sessions:[record(a)]};},()=>new Promise(resolve=>{decide=resolve;}));
 await app.ui.load();app.elements.sessionLogoutAll.events.click();app.ui.reset();app.setIdentity({user:{name:'other'},server:'https://server',epoch:2});decide(true);await tick();
 assert.deepEqual(calls,['/auth/sessions']);assert.equal(app.revoked,0);
});
