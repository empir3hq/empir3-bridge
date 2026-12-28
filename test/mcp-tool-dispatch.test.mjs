import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import localToken from '../src/local-token.js';

function sample(schema) {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf || schema.oneOf) return sample((schema.anyOf || schema.oneOf)[0]);
  switch (schema.type) {
    case 'object': return Object.fromEntries((schema.required || []).map(k=>[k,sample(schema.properties[k])]));
    case 'array': return Array.from({length:schema.minItems || 1},()=>sample(schema.items));
    case 'number': case 'integer': return schema.minimum ?? 1;
    case 'boolean': return false;
    default: return 'fixture';
  }
}

// Exercise real SDK validation, handlers, serialization and refusal propagation.
// The isolated wrapper never dispatches input, recordings, paid requests or writes.
test('every registered MCP tool reaches its endpoint and respects refusals', {timeout:60000}, async t=>{
  const state=await mkdtemp(join(tmpdir(),'bridge-mcp-dispatch-'));
  await mkdir(join(state,'Empir3'));
  await writeFile(join(state,'Empir3','bridge-settings.json'),JSON.stringify({
    handlers:{higgsfield:{enabled:true}},customProviders:[{kind:'chat',slug:'fixture'}],
  }));
  const token='d'.repeat(64), calls=[];
  const refusal={success:false,code:'target_closed',error:'target_closed: fixture'};
  let ack='fixture',reply=refusal;
  const service=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    res.setHeader('Content-Type','application/json');
    if(url.pathname==='/api/health'){
      const proof=localToken.identityProof(token,url.searchParams.get('challenge'),{service:'wrapper',host:'127.0.0.1',port:service.address().port});
      return res.end(JSON.stringify({ok:true,engine:'empir3-bridge',proof}));
    }
    let raw='';
    for await(const chunk of req) raw+=chunk;
    calls.push({url,body:raw && JSON.parse(raw)});
    if(url.pathname==='/api/screenshot')res.setHeader('X-Empir3-Target',ack);
    res.end(JSON.stringify({ok:true,result:reply}));
  });
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  const root=fileURLToPath(new URL('..',import.meta.url));
  const transport=new StdioClientTransport({
    command:process.execPath,args:[join(root,'node_modules/tsx/dist/cli.mjs'),join(root,'src/mcp-server.ts')],cwd:root,
    env:{...process.env,BRIDGE_URL:'http://127.0.0.1:'+service.address().port,EMPIR3_BRIDGE_NONCE:token,
      APPDATA:state,USERPROFILE:state,HOME:state,LOCALAPPDATA:state},stderr:'pipe',
  });
  const client=new Client({name:'dispatch-test',version:'1.0.0'});
  try {
    await client.connect(transport);
    const {tools}=await client.listTools();
    const target={surface:'browser',tabId:'fixture'};
    const args={
      browser_text:{target}, browser_screenshot:{target},browser_type:{selector:'#field',text:'test'},
      desktop_screenshot:{region:'focus'},
      desktop_sequence:{target:{surface:'desktop',windowHandle:7},steps:[
        {action:'click',x:10,y:20},{action:'key',keys:['CTRL','A']},{action:'type',text:'test'},{action:'key',keys:['ENTER']},
      ]},
    };
    const invoke=name=>client.callTool({name,arguments:args[name]});
    const failures=[];
    t.diagnostic(tools.length+' tools');
    assert.ok(tools.length>50);
    for (const tool of tools) {
      const {name}=tool;
      args[name]??=sample(tool.inputSchema);
      calls.length=0;
      const result=await invoke(name);
      if(!calls.length) failures.push(name+' no dispatch '+result.content[0]?.text?.slice(-180));
      else if(calls.some(c=>c.body) && (!result.isError || !result.content[0]?.text?.includes('target_closed'))) failures.push(name+' swallowed refusal');
      if(name==='desktop_sequence')assert.deepEqual(calls[0]?.body.steps,[
        {action:'click_xy',x:10,y:20},{action:'press',keys:['CTRL','A']},{action:'type',value:'test'},{action:'press',keys:['ENTER']},
      ]);
      if(name==='browser_text')assert.deepEqual(calls[0]?.body.target,target);
      if(name==='browser_screenshot')assert.equal(calls[0]?.url.searchParams.get('targetId'),target.tabId);
      if(name==='desktop_screenshot')assert.equal(calls[0]?.body.region,'focus');
    }
    assert.deepEqual(failures,[]);
    reply={success:false,receipts:[{action:'click_xy',verified:true}],error:'control_paused'};
    const partial=await invoke('desktop_sequence');
    assert.equal(partial.isError,true);
    assert.deepEqual(JSON.parse(partial.content[0].text),reply);
    ack='other';
    reply={success:true,targetId:ack,text:'private'};
    for(const name of ['browser_text','browser_screenshot']){
      const result=await invoke(name);
      assert.equal(result.isError,true);
      assert.match(result.content[0].text,/target_mismatch/);
      assert.doesNotMatch(result.content[0].text,/private/);
    }
  }finally{
    await client.close();
    service.closeAllConnections();
    await new Promise(resolve=>service.close(resolve));
    await rm(state,{recursive:true,force:true});
  }
});
