import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import cloudbase from '@cloudbase/node-sdk';
const sdkRequire=createRequire(new URL('../../node_modules/@cloudbase/node-sdk/package.json',import.meta.url));
const axios=sdkRequire('axios');
async function main(){
  assert.equal(axios.VERSION,'0.35.0');const seen=[];
  const server=http.createServer(async(req,res)=>{
    let input='';for await(const chunk of req)input+=chunk;
    seen.push({path:req.url,method:req.method});
    res.setHeader('Content-Type','application/json');
    if(req.url.includes('/rpc/shijian_local_smoke_v1')){
      assert.equal(JSON.parse(input).p_value,7);res.end(JSON.stringify({ok:true,synthetic:true}));
    }else if(req.url==='/axios')res.end(JSON.stringify({ok:true}));
    else if(req.url.includes('/auth/v1/token/clientCredential'))res.end(JSON.stringify({access_token:'synthetic-local-access-token',expires_in:3600,token_type:'Bearer'}));
    else{res.statusCode=404;res.end(JSON.stringify({error:'not_found'}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const host='127.0.0.1:'+server.address().port;
  try{
    const transport=axios.create({baseURL:'http://'+host,proxy:false,timeout:1500});
    assert.equal((await transport.get('/axios')).data.ok,true);
    assert.equal((await transport.post('/axios',{synthetic:true})).data.ok,true);
    // Explicitly synthetic app/key, and all endpoints redirected with the official SDK endpoint API.
    // This is NOT a CloudBase IAM/real-environment authorization test.
    const app=cloudbase.init({env:'shijian-local-synthetic-sdk',accessKey:'synthetic-local-key-not-a-real-credential',timeout:1500});
    app.registerHost(host,'http');
    const result=await app.rdb().rpc('shijian_local_smoke_v1',{p_value:7});
    assert.equal(result.error,null);assert.deepEqual(result.data,{ok:true,synthetic:true});
    assert(seen.some(x=>x.path.includes('/rpc/shijian_local_smoke_v1')));
  }finally{await new Promise(resolve=>server.close(resolve));}
}
main().then(()=>{ process.stdout.write(JSON.stringify({axios:"0.35.0",sdkRdbLocalTransport:true})+"\n"); process.exit(0); },()=>{process.stderr.write("SDK synthetic local transport failed\n");process.exit(1);});
