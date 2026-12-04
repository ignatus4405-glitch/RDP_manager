'use strict';
// Loopback reverse proxy exercises both HTTP ticket issuance and WS upgrade.
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const express=require('express');const {WebSocket}=require('ws');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-origin-proxy-'));
process.env.RDP_MANAGER_DATA=dir;process.env.RDP_MANAGER_SECRET='proxy-test-only';
const {db}=require('../src/db'),{signToken}=require('../src/auth'),router=require('../src/api'),{attachRdpGateway}=require('../src/rdp-gateway');

test('proxy forwards browser Origin for API and WS, rejecting different or stripped origins', {timeout:20000},async t=>{
  const user=Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('proxy-test','x','admin')").run().lastInsertRowid);
  const id=Number(db.prepare("INSERT INTO connections(type,name,address,port) VALUES('rdp','test','127.0.0.1',3389)").run().lastInsertRowid);
  const app=express();app.use(express.json());app.use('/api',router);
  const backend=http.createServer(app),wss=attachRdpGateway(backend);
  await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve));
  const backendPort=backend.address().port;
  const proxy=http.createServer((req,res)=>{
    const upstream=http.request({host:'127.0.0.1',port:backendPort,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
    upstream.on('error',()=>res.destroy());req.pipe(upstream);
  });
  proxy.on('upgrade',(req,socket,head)=>{
    const upstream=http.request({host:'127.0.0.1',port:backendPort,path:req.url,headers:req.headers});
    upstream.on('upgrade',(response,up,upHead)=>{
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders.reduce((s,v,i)=>s+(i%2?`${v}\r\n`:`${v}: `),'')}\r\n`);
      if(head.length)up.write(head);if(upHead.length)socket.write(upHead);up.pipe(socket);socket.pipe(up);
    });
    upstream.on('response',response=>{socket.end(`HTTP/1.1 ${response.statusCode} Denied\r\nConnection: close\r\n\r\n`);response.resume();});
    upstream.on('error',()=>socket.destroy());upstream.end();
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));proxy.closeAllConnections?.();await new Promise(r=>proxy.close(r));await new Promise(r=>backend.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const token=signToken({sub:user,username:'proxy-test',role:'admin',ver:0}), base=`http://127.0.0.1:${proxy.address().port}`;
  const issue=async()=>{const res=await fetch(base+'/api/rdp/ticket',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',origin:base},body:JSON.stringify({connection_id:id})});assert.equal(res.status,200);return (await res.json()).ticket;};
  const connect=(ticket,origin)=>new Promise((resolve,reject)=>{
    const options=origin===undefined?{}:{origin};const ws=new WebSocket(base.replace('http:','ws:')+'/ws/rdp?ticket='+ticket,options);
    ws.once('open',()=>{ws.terminate();resolve(101);});ws.once('unexpected-response',(_,res)=>{res.resume();resolve(res.statusCode);});ws.once('error',reject);
  });
  assert.equal(await connect(await issue(),base),101);
  const bad=await issue();assert.equal(await connect(bad,'https://unrelated.invalid'),401);assert.equal(await connect(bad,base),401);
  assert.equal(await connect(await issue(),undefined),401);
});
