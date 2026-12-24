const readline=require('node:readline');
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
const tool=process.argv[2];const args=process.argv.slice(3);
if(args[0]==='mcp'){process.stdout.write(JSON.stringify((process.env.CODEX_HOME||'').includes('TEAM_HOME_TEST')?[{name:'external_write_service'}]:[]));process.exit(0);}
if(tool==="claude"&&args[0]==="--help"){process.stdout.write("  --effort <level>   Effort level for the current session (low, medium, high)\n  --model <MODEL>    Model\n");process.exit(0);}
function output(value){process.stdout.write(JSON.stringify(value)+'\n');}
if(tool==='grok'){
  const rl=readline.createInterface({input:process.stdin});let waiting;let effort="low";let model="grok-test";
  const modelLevels = {"grok-test":["low","high"], "grok-4.7":["low","medium","high","xhigh"], "grok-4.5":["low","medium","high"]};
  const choices = values => values.map(value => ({value, name:value}));
  const configOptions = () => [
    {id:"model",name:"Model",category:"model",type:"select",currentValue:model,options:choices(Object.keys(modelLevels))},
    {id:"reasoning_effort",name:"Effort",category:"thought_level",type:"select",currentValue:effort,options:choices(modelLevels[model])}
  ];
  const models = () => ({currentModelId:model,availableModels:Object.entries(modelLevels).map(([modelId,levels])=>({modelId,name:modelId,_meta:{reasoningEfforts:levels.map(value=>({value}))}}))});
  rl.on('line',line=>{
    const m=JSON.parse(line);const result=x=>output({jsonrpc:'2.0',id:m.id,result:x});
    if(args.includes('--hang-setup')&&m.method==='session/new')return;
    if((args.includes('--auth-setup')&&m.method==='session/new')||(args.includes('--auth-prompt')&&m.method==='session/prompt')){
      output({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}});return;
    }
    if(m.method==='initialize')result({protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
    else if(m.method==='session/new'||m.method==='session/load')result({sessionId:'test-grok-session',configOptions:configOptions(),models:models()});
    else if(m.method==='session/set_config_option'){
      if(m.params.configId==='model')model=m.params.value;
      else if(!args.includes('--ignore-effort'))effort=m.params.value;
      result({configOptions:configOptions()});
    }
    else if(m.method==='session/prompt'){
      const prompt=m.params.prompt.map(x=>x.text||'').join('');
      if(prompt.includes('WRITE_PROBE')){
        waiting=m;
        output({jsonrpc:'2.0',id:900,method:'session/request_permission',params:{sessionId:'test-grok-session',toolCall:{toolCallId:'edit-1',title:'Write file',kind:prompt.match(/WRITE_PROBE_(edit|execute|delete|move)/)?.[1]||'edit',locations:[{path:join(process.cwd(),'permission.txt')}]},options:[{optionId:'allow',name:'Allow once',kind:'allow_once'},{optionId:'deny',name:'Deny once',kind:'reject_once'}]}});
      }else if(prompt.includes('LONG'))waiting=m;
      else {output({jsonrpc:'2.0',method:'session/update',params:{sessionId:'test-grok-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'GROK_OK'}}}});result({stopReason:'end_turn',_meta:{modelId:model}});}
    }else if(m.id===900){const allowed=m.result.outcome.outcome==='selected'&&m.result.outcome.optionId==='allow';if(allowed)writeFileSync(join(process.cwd(),'permission.txt'),'written');output({jsonrpc:'2.0',id:waiting.id,result:{stopReason:allowed?'end_turn':'cancelled'}});waiting=null;}
    else if(m.method==='session/cancel'&&waiting){output({jsonrpc:'2.0',id:waiting.id,result:{stopReason:'cancelled'}});waiting=null;}
  });
}else{
  let prompt='';process.stdin.on('data',x=>prompt+=x);process.stdin.on('end',()=>{
    const report={args,prompt};writeFileSync(join(process.cwd(),'launch.json'),JSON.stringify(report));
    if(prompt.includes('LONG')){setInterval(()=>{},1000);return;}
    if(tool==='claude'){
      output({type:'system',subtype:'init',session_id:'test-claude-session',model:'qwen-test'});
      if(prompt.includes('FAIL_AUTH')){output({type:'result',subtype:'success',is_error:true,result:'403 model denied',session_id:'test-claude-session'});return;}
      if(prompt.includes('NO_RESULT'))return;
      const line=JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'CLAUDE_OK'}]}})+'\n';
      process.stdout.write(line.slice(0,10));process.stdout.write(line.slice(10));
      output({type:'result',subtype:'success',is_error:false,result:'CLAUDE_OK',session_id:'test-claude-session',permission_denials:[]});
    }else{
      output({type:'thread.started',thread_id:'test-codex-session'});
      if(prompt.includes('RECONNECT'))output({type:'error',message:'Reconnecting... 1/5'});
      if(prompt.includes('HARD_ERROR'))output({type:'error',message:'Reconnecting failed: permission denied'});
      if(prompt.includes('EMPTY_REPLY')){output({type:'turn.completed',usage:{}});return;}
      if(prompt.includes('BAD_EXIT'))process.exitCode=1;
      if(prompt.includes('REVIEW_JSON')){output({type:'item.completed',item:{type:'agent_message',text:'I will inspect the implementation.'}});output({type:'item.completed',item:{type:'agent_message',text:'{"findings":[]}'}});output({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}});return;}
      output({type:'item.completed',item:{type:'agent_message',text:'CODEX_OK'}});
      if(prompt.includes('FAIL_AUTH'))output({type:'turn.failed',error:{message:'401 auth failed'}});
      else if(!prompt.includes('NO_RESULT'))output({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}});
    }
  });
}
