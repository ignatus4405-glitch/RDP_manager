'use strict';
// Disposable test server: actual API/ticket store/gateway, loopback only.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-origin-ci-'));
process.env.RDP_MANAGER_DATA=dir; process.env.RDP_MANAGER_SECRET='ci-origin-test-secret';
const express=require('express');
const {db}=require('../../../server/src/db');
const {signToken}=require('../../../server/src/auth');
const router=require('../../../server/src/api');
const {attachRdpGateway}=require('../../../server/src/rdp-gateway');
const uid=Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('origin-ci','x','admin')").run().lastInsertRowid);
const id=Number(db.prepare("INSERT INTO connections(type,name,address,port) VALUES('rdp','origin-test','127.0.0.1',3389)").run().lastInsertRowid);
const app=express();app.use(express.json());app.use('/api',router);
const server=http.createServer(app);const wss=attachRdpGateway(server);
server.listen(0,'127.0.0.1',()=>process.send({port:server.address().port,id,token:signToken({sub:uid,username:'origin-ci',role:'admin',ver:0})}));
process.on('message',async message=>{
  if(message!=='stop')return;
  for(const ws of wss.clients)ws.terminate();
  await new Promise(resolve=>wss.close(resolve));await new Promise(resolve=>server.close(resolve));
  db.close();fs.rmSync(dir,{recursive:true,force:true});process.exit(0);
});
