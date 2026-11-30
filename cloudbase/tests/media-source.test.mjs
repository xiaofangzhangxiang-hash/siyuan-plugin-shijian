import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {normalizeImageSource,isPublicIPv4,createImageDownloader,sniffImage} from '../lib/media-source.mjs';
const url='https://mmbiz.qpic.cn/synthetic/0?wx_fmt=png';const png=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
const resolver=(addresses=['93.184.216.34'])=>()=>({resolve4:async host=>{assert.equal(host,'mmbiz.qpic.cn');return addresses;},cancel(){}});
async function fixture(handler,run){const server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));try{await run(server.address().port);}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}}
function transport(port,seen=[]){return (options,callback)=>{
 seen.push(options);assert.equal(options.protocol,'https:');assert.equal(options.hostname,'mmbiz.qpic.cn');assert.equal(options.servername,'mmbiz.qpic.cn');assert.equal(options.port,443);assert.equal(options.rejectUnauthorized,true);assert.equal(options.agent,false);
 options.lookup('mmbiz.qpic.cn',{all:true},(error,addresses)=>{assert.equal(error,null);assert.deepEqual(addresses,[{address:'93.184.216.34',family:4}]);});
 assert.equal(options.headers.Authorization,undefined);return http.request({host:'127.0.0.1',port,path:options.path,method:'GET'},callback);
};}
test('image source candidate defaults disabled and upgrades only exact official host to HTTPS',()=>{
 assert.equal(normalizeImageSource(url),null);assert.equal(normalizeImageSource(url,{enabled:true}),url);assert.equal(normalizeImageSource(url.replace('https:','http:'),{enabled:true}),url);
 for(const candidate of ['https://mmbiz.qpic.cn.evil.test/x','https://127.0.0.1/x','https://mmbiz.qpic.cn@evil.test/x','https://user:secret@mmbiz.qpic.cn/x','https://@mmbiz.qpic.cn/x','https://mmbiz.qpic.cn:444/x','https://mmbiz.qpic.cn/x#','https://mmbiz.qpic.cn/x#fragment','https://mmbiz.qpic.cn./x','file:///tmp/x','https://mmbiz.qpic.cn/\\evil','https://mmbiz.qpic.cn/x\n'])assert.equal(normalizeImageSource(candidate,{enabled:true}),null,candidate);
});
test('all public IPv4 checks reject special, metadata, multicast, IPv6 and ambiguous encodings',()=>{
 for(const address of ['0.1.2.3','10.1.2.3','127.0.0.1','100.64.0.1','169.254.169.254','172.16.0.1','172.31.255.254','192.0.0.1','192.0.2.4','192.88.99.1','192.168.1.1','198.18.1.1','198.19.2.2','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1','2130706433','0177.0.0.1'])assert.equal(isPublicIPv4(address),false,address);
 assert.equal(isPublicIPv4('93.184.216.34'),true);assert.equal(isPublicIPv4('8.8.8.8'),true);
});
test('mixed public/private DNS fails before HTTP and canceled DNS ends before transfer',async()=>{
 let connections=0;const downloader=createImageDownloader({enabled:true,resolverFactory:resolver(['93.184.216.34','127.0.0.1']),request:()=>{connections++;throw Error();}});
 await assert.rejects(downloader(url,{deadlineAt:Date.now()+1000}),e=>e.code==='source_rejected');assert.equal(connections,0);
 let canceled=false;const slow=createImageDownloader({enabled:true,resolverFactory:()=>{let reject;return{resolve4:()=>new Promise((_r,j)=>{reject=j;}),cancel(){canceled=true;reject(Error());}};},request:()=>{connections++;}});
 await assert.rejects(slow(url,{deadlineAt:Date.now()+120}),e=>e.code==='network_timeout');assert.equal(canceled,true);assert.equal(connections,0);
});
test('bounded pinned transfer accepts magic bytes, not declared type, and rejects redirects/no followup',async()=>{
 const seen=[];await fixture((_q,r)=>{r.writeHead(200,{'Content-Type':'application/octet-stream'});r.end(png);},async port=>{
 const download=createImageDownloader({enabled:true,resolverFactory:resolver(),request:transport(port,seen)});assert.deepEqual(await download(url,{deadlineAt:Date.now()+1000}),png);assert.equal(seen.length,1);
 });
 let count=0;await fixture((_q,r)=>{count++;r.writeHead(302,{Location:'http://127.0.0.1/private'});r.end();},async port=>{const download=createImageDownloader({enabled:true,resolverFactory:resolver(),request:transport(port)});await assert.rejects(download(url,{deadlineAt:Date.now()+1000}),e=>e.code==='source_rejected');});assert.equal(count,1);
});
test('length, chunked oversize, compression and active SVG are rejected',async()=>{
 const cases=[{header:{'Content-Length':'524289'},body:Buffer.alloc(0),code:'too_large'}, {header:{},body:Buffer.alloc(524289),code:'too_large'}, {header:{'Content-Encoding':'gzip'},body:png,code:'source_rejected'}, {header:{'Content-Type':'image/png'},body:Buffer.from('<svg onload="private()"/>'),code:'type_mismatch'}];
 for(const scenario of cases)await fixture((_q,r)=>{r.writeHead(200,scenario.header);r.end(scenario.body);},async port=>{const download=createImageDownloader({enabled:true,resolverFactory:resolver(),request:transport(port)});await assert.rejects(download(url,{deadlineAt:Date.now()+1000}),e=>e.code===scenario.code);});
 assert.equal(sniffImage(Buffer.from([255,216,255,0])).mime,'image/jpeg');assert.equal(sniffImage(Buffer.from('GIF89a')).mime,'image/gif');assert.equal(sniffImage(Buffer.from('RIFF0000WEBP')).mime,'image/webp');
});
test('absolute download deadline destroys a live slow response; no late success or dangling request',async()=>{
 let close;const closed=new Promise(r=>{close=r;});await fixture((_q,r)=>{r.writeHead(200);r.write(png);r.once('close',()=>close(r.writableEnded));},async port=>{
 const download=createImageDownloader({enabled:true,resolverFactory:resolver(),request:transport(port)});const start=Date.now();await assert.rejects(download(url,{deadlineAt:Date.now()+120}),e=>e.code==='network_timeout');assert(Date.now()-start<700);assert.equal(await closed,false);
 });
});
test('512KiB default permits a 420908-byte image; an old 256KiB lease still rejects it',async()=>{
 const bytes=Buffer.alloc(420908);png.copy(bytes);
 await fixture((_q,r)=>r.end(bytes),async port=>{
  const download=createImageDownloader({enabled:true,resolverFactory:resolver(),request:transport(port)});
  assert.deepEqual(await download(url,{deadlineAt:Date.now()+1000}),bytes);
  await assert.rejects(download(url,{maxBytes:262144,deadlineAt:Date.now()+1000}),e=>e.code==='too_large');
 });
});
