const { createInterface } = require('node:readline');
const { appendFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
let config = { model: 'gemini-a', thought_level: 'low', mode: 'default' }, loaded = null, pending;
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: config.model, options: ['gemini-a', 'gemini-b'].map(value => ({ value, name: value })) },
  { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: config.thought_level, options: (config.model === 'gemini-a' ? ['low', 'high'] : ['high', 'xhigh']).map(value => ({ value, name: value })) },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: config.mode, options: ['default', 'accept-edits', 'plan'].map(value => ({ value, name: value })) }
];
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const report = () => writeFileSync(join(process.cwd(), 'acp-report.json'), JSON.stringify({ args, config, loaded }));
if (!args.includes('acp')) {
  let input = '';
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    const request = JSON.parse(input);
    const prompt = request.message.content;
    loaded = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;
    config.mode = args[args.indexOf('--mode') + 1]; report();
    if (prompt.includes('CHECK_NETWORK') && !args.includes('--reconnected')) {
      const error = 'Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": ' +
        (prompt.includes('NO_AUTH') ? '401 Unauthorized' : 'EOF');
      const usage = { input_tokens: prompt.includes('USED') ? 1 : 0, output_tokens: 0, total_tokens: 0 };
      if (prompt.includes('STARTED')) output({ event: 'init', conversation_id: 'existing' });
      if (prompt.includes('TOOL')) output({ event: 'step_update', step_update: { step_type: 'tool' } });
      output({ event: 'result', result: { status: 'ERROR', error, usage: prompt.includes('NO_USAGE') ? undefined : usage,
        response: prompt.includes('PARTIAL') ? 'partial' : '' } });
      if (prompt.includes('LATE')) output({ event: 'init', conversation_id: 'late' });
      return;
    }
    output({ event: 'init', conversation_id: loaded || 'review-session', init: { model: 'gemini-review' } });
    if (prompt.includes('LONG')) { setInterval(() => {}, 1000); return; }
    if (prompt.includes('CLOSE_EARLY')) return;
    if (prompt.includes('MALFORMED')) { process.stdout.write('BROKEN JSON\n' + JSON.stringify({event:'result',result:{status:'SUCCESS',response:'must not succeed'}}) + '\n'); return; }
    if (prompt.includes('FAIL_AUTH')) return output({ event: 'result', result: { status: 'ERROR', error: 'Authentication required', response: '' } });
    if (/WRITE_PROBE|EXECUTE_PROBE/.test(prompt)) {
      output({ event: 'step_update', step_update: { step_type: 'tool', tool_name: prompt.includes('WRITE_PROBE') ? 'write_file' : 'run_command', tool_info: { error: { type: 'TOOL_ERROR', message: 'permission check failed: user denied permission' } } } });
      return output({ event: 'result', result: { status: 'SUCCESS', response: 'operation denied' } });
    }
    output({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"findings":[]}' } });
    output({ event: 'result', result: { status: 'SUCCESS', response: '{"findings":[]}' } });
  });
} else {
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (args.includes('--trace') && message.method) appendFileSync(join(process.cwd(), 'methods.txt'), message.method + '\n');
  const result = value => output({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.method === 'initialize') result({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'oauth-personal', name: 'Personal' }] });
  else if (message.method === 'authenticate') output({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Do not initiate authentication during probing' } });
  else if (message.method === 'session/new' || message.method === 'session/load') {
    if (args.includes('--hang-setup')) return;
    if (args.includes('--auth-error')) return output({ jsonrpc:'2.0', id:message.id, error:{code:-32000,message:'Authentication required'} });
    if (args.includes('--model-eof')) return output({ jsonrpc:'2.0', id:message.id, error:{code:-32000,message:'failed to get model config: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'} });
    if (message.method === 'session/load') {
      loaded = message.params.sessionId;
      output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: loaded, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_REPLY_MUST_NOT_BE_RETURNED' } } } });
    }
    if (args.includes('--early-tool')) output({ jsonrpc:'2.0', id:901, method:'session/request_permission', params:{sessionId:'new-session', toolCall:{toolCallId:'early',title:'premature tool',kind:'execute',rawInput:{command:'npm test'}}, options:[{optionId:'allow',name:'Allow once',kind:'allow_once'}]} });
    const initial = args.includes('--mode-only') ? options().filter(o=>o.id==='mode') : options();
    result({ sessionId: loaded || 'new-session', configOptions: initial });
  } else if (message.method === 'session/set_config_option') {
    const { configId, value } = message.params;
    if (!options().find(option => option.id === configId)?.options.some(option => option.value === value)) return output({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Invalid option' } });
    config[configId] = value;
    if (configId === 'model') config.thought_level = config.model === 'gemini-a' ? 'low' : 'high';
    if (args.includes('--switch-after-effort') && configId === 'thought_level') config.model = 'gemini-b';
    const updated = options();
    if (args.includes('--mode-only')) return result({configOptions:updated.filter(o=>o.id==='mode')});
    if (args.includes('--empty-after-mode') && configId === 'mode') updated[0].options = [];
    result({ configOptions: updated });
  } else if (message.method === 'session/prompt') {
    report(); const prompt = message.params.prompt.map(part => part.text || '').join('');
    if (prompt.includes('CLOSE_EARLY')) return process.exit(0);
    if (prompt.includes('FAIL_AUTH')) return output({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required: please log in' } });
    if (prompt.includes('LONG')) { pending = message; return; }
    if (/WRITE_PROBE|EXECUTE_PROBE|WRITE_OUTSIDE|WRITE_NO_LOCATIONS/.test(prompt)) {
      pending = message;
      const execute = prompt.includes('EXECUTE_PROBE');
      const locations = execute || prompt.includes('WRITE_NO_LOCATIONS') ? undefined : [{ path: join(process.cwd(), prompt.includes('WRITE_OUTSIDE') ? '..' : '.', 'written.txt') }];
      return output({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: loaded || 'new-session', toolCall: { toolCallId: 'edit', title: execute ? 'Run validation command' : 'Edit file', kind: execute ? 'execute' : 'edit', ...(execute ? {rawInput:{CommandLine:'npm test'}} : {}), ...(locations ? { locations } : {}) }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Reject', kind: 'reject_once' }] } });
    }
    output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: loaded || 'new-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ANTIGRAVITY_OK' } } } });
    result({ stopReason: 'end_turn' });
  } else if (message.id === 900) {
    const allowed = message.result?.outcome?.optionId === 'allow';
    if (allowed) writeFileSync(join(process.cwd(), 'written.txt'), 'written');
    output({ jsonrpc: '2.0', id: pending.id, result: { stopReason: allowed ? 'end_turn' : 'cancelled' } }); pending = null;
  } else if (message.method === 'session/cancel' && pending) {
    output({ jsonrpc: '2.0', id: pending.id, result: { stopReason: 'cancelled' } }); pending = null;
  }
});
}
