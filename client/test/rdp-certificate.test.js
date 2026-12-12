'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const {verifyRdpCertificate}=require('../renderer/rdp-certificate');
const fp=Array(32).fill('AB').join(':'); const oldFp=Array(32).fill('CD').join(':');
const challenge='a'.repeat(43);
const candidate={decision:'confirm',reason:'self_signed',host:'rdp.example',port:3389,fingerprint:fp,challenge};
function fixture(certificate=candidate) {
  const calls=[], prompts=[]; let current=true, answer=true;
  const args={connectionId:4, isCurrent:()=>current, prompt:msg=>{prompts.push(msg);return answer;},
    request:async(path,opts)=>{calls.push({path,opts});return path.endsWith('/inspect')?certificate:{ok:true};}};
  return {args,calls,prompts,cancel:()=>{answer=false;},leave:()=>{current=false;}};
}
test('self-signed confirmation shows exact target and fingerprint before sending the challenge',async()=>{
  const f=fixture();assert.equal(await verifyRdpCertificate(f.args),true);
  assert.match(f.prompts[0],/rdp\.example:3389/);assert.ok(f.prompts[0].includes(fp));
  assert.match(f.prompts[0],/независимому каналу/);
  assert.deepEqual(f.calls.map(c=>c.path),['/rdp/certificate/inspect','/rdp/certificate/confirm']);
  assert.deepEqual(f.calls[1].opts.body,{connection_id:4,challenge});
});
test('changed certificate displays both hashes and explicit warning',async()=>{
  const f=fixture({...candidate,reason:'certificate_changed',previousHost:'old.example',previousPort:3390,previousFingerprint:oldFp});
  assert.equal(await verifyRdpCertificate(f.args),true);assert.match(f.prompts[0],/подмена/);assert.ok(f.prompts[0].includes(fp));assert.ok(f.prompts[0].includes(oldFp));
});
test('denial, stale attempt, rejection and malformed server data never confirm',async()=>{
  const f=fixture();f.cancel();await assert.rejects(verifyRdpCertificate(f.args),/не подтверждён/);assert.equal(f.calls.length,1);
  const stale=fixture();stale.leave();assert.equal(await verifyRdpCertificate(stale.args),false);assert.equal(stale.prompts.length,0);
  const rejected=fixture({decision:'reject'});await assert.rejects(verifyRdpCertificate(rejected.args));assert.equal(rejected.calls.length,1);
  for(const bad of [{...candidate,fingerprint:'bad'}, {...candidate,host:'bad\naddress'}, {...candidate,challenge:'bad'}, {...candidate,reason:'certificate_changed'}]) {
    const x=fixture(bad);await assert.rejects(verifyRdpCertificate(x.args),/некорректные/);assert.equal(x.prompts.length,0);assert.equal(x.calls.length,1);
  }
});
test('CA trust needs no prompt, and cancelled navigation after confirmation stops the session',async()=>{
  const trusted=fixture({decision:'accept'});assert.equal(await verifyRdpCertificate(trusted.args),true);assert.equal(trusted.prompts.length,0);
  const f=fixture();f.args.prompt=()=>{f.leave();return true;};assert.equal(await verifyRdpCertificate(f.args),false);assert.equal(f.calls.length,1);
  const pending=fixture();pending.args.request=async path=>{if(path.endsWith('/inspect'))return candidate;pending.leave();return {ok:true};};
  assert.equal(await verifyRdpCertificate(pending.args),false);
});


test('certificate rejection diagnostics distinguish known reasons without exposing arbitrary server input',async()=>{
  const examples={probe_failed:/соединение.*сервер/i,untrusted_certificate:/доверия или имени/,certificate_expired_or_not_yet_valid:/истёк или ещё не действует/,target_unavailable:/карточку/,unauthorized:/Войдите заново/};
  for(const [reason,expected] of Object.entries(examples)) {const f=fixture({decision:'reject',reason});await assert.rejects(verifyRdpCertificate(f.args),expected);assert.equal(f.calls.length,1);assert.equal(f.prompts.length,0);}
  for(const reason of ['secret-from-server','toString',null]) {const f=fixture({decision:'reject',reason});await assert.rejects(verifyRdpCertificate(f.args),error=>!error.message.includes('secret-from-server') && /Не удалось проверить/.test(error.message));}
});
test('asynchronous confirmation must explicitly approve and cannot outlive the connection attempt',async()=>{
  let decide;const f=fixture();f.args.prompt=()=>new Promise(resolve=>{decide=resolve;});
  const pending=verifyRdpCertificate(f.args);await new Promise(setImmediate);f.leave();decide(true);
  assert.equal(await pending,false);assert.equal(f.calls.length,1);
  for (const answer of [false,undefined,'yes',1]) {
    const x=fixture();x.args.prompt=async()=>answer;
    await assert.rejects(verifyRdpCertificate(x.args),/не подтверждён/);assert.equal(x.calls.length,1);
  }
});
