const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const sessionId = 'isolated-reload-session';
const root = process.cwd();
fs.appendFileSync(path.join(root, 'worker-starts.jsonl'), JSON.stringify({ pid: process.pid, sessionId }) + '\n');
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
let waiting;
const timer = setInterval(() => {
  if (!waiting || !fs.existsSync(path.join(root, 'finish-worker'))) return;
  fs.appendFileSync(path.join(root, 'work.txt'), 'finished-once\n');
  output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RELOAD_SURVIVED' } } } });
  output({ jsonrpc: '2.0', id: waiting.id, result: { stopReason: 'end_turn' } });
  waiting = undefined;
}, 25);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const result = value => output({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.method === 'initialize') result({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  else if (message.method === 'session/new') result({ sessionId, configOptions: [] });
  else if (message.method === 'session/prompt') waiting = message;
  else if (message.method === 'session/cancel' && waiting) {
    output({ jsonrpc: '2.0', id: waiting.id, result: { stopReason: 'cancelled' } });
    waiting = undefined;
  }
}).on('close', () => { clearInterval(timer); });
