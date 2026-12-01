'use strict';
const {test} = require('node:test'); const assert=require('node:assert/strict');
const {rdpCaRoots} = require('../src/rdp-ca-roots');
test('RDP CA roots combine Node defaults and operating system roots without dropping configured extras', () => {
  const calls=[];
  const roots=rdpCaRoots({getCACertificates(which){calls.push(which); return which==='default'?['node','extra']:['node','os'];}});
  assert.deepEqual(calls,['default','system']); assert.deepEqual(roots,['node','extra','os']);
  assert.equal(rdpCaRoots({}),undefined);
  assert.equal(rdpCaRoots({getCACertificates(){throw new Error('unsupported');}}),undefined);
  assert.equal(rdpCaRoots({getCACertificates(){return [];}}),undefined);
});

test('configured CA validates the real RDP TLS socket but never skips hostname verification', {timeout:10000}, async t => {
  const net=require('node:net'), tls=require('node:tls'), fs=require('node:fs'), path=require('node:path'), os=require('node:os');
  const {execFile}=require('node:child_process'), {promisify}=require('node:util');
  const cert=path.join(__dirname,'fixtures/rdp-integration-a-cert.pem');
  const key=path.join(__dirname,'fixtures/rdp-integration-a-key.pem');
  const context=tls.createSecureContext({cert:fs.readFileSync(cert),key:fs.readFileSync(key)});
  const peers=new Set();
  const server=net.createServer(sock=>{sock.on('error',()=>{});sock.once('data',()=>{
    sock.write(Buffer.from([3,0,0,4])); const peer=new tls.TLSSocket(sock,{isServer:true,secureContext:context}); peers.add(peer);
    peer.on('error',()=>{});peer.on('close',()=>peers.delete(peer));
  });});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-ca-test-'));
  t.after(async()=>{for(const p of peers)p.destroy();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
  const program=`
    const {performRDPHandshake}=require('./server/src/rdp-gateway');
    const {evaluateRdpSocket}=require('./server/src/rdp-certificate-socket');
    (async()=>{const port=Number(process.argv[1]); const {tlsSocket:s}=await performRDPHandshake('127.0.0.1',port,Buffer.from([1]));
      const good=evaluateRdpSocket({socket:s,host:'localhost',port});
      const bad=evaluateRdpSocket({socket:s,host:'wrong.example',port});
      console.log(JSON.stringify({authorized:s.authorized,good:good.reason,bad:bad.decision}));s.destroy();})().catch(e=>{console.error(e);process.exitCode=1});`;
  const env={...process.env,NODE_EXTRA_CA_CERTS:cert,RDP_MANAGER_DATA:dir,RDP_MANAGER_SECRET:'ca-test-secret'};
  const {stdout}=await promisify(execFile)(process.execPath,['-e',program,String(server.address().port)],{cwd:path.join(__dirname,'../..'),env});
  assert.deepEqual(JSON.parse(stdout.trim()),{authorized:true,good:'trusted_ca',bad:'reject'});
});
