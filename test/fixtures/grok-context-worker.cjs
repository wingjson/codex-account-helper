const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const capture = readline.createInterface({ input: process.stdin });
capture.on('line', line => {
  const message = JSON.parse(line);
  if (['session/new', 'session/load', 'session/prompt'].includes(message.method)) {
    fs.appendFileSync(path.join(process.cwd(), 'grok-context-wire.jsonl'), JSON.stringify(message) + '\n');
  }
});
require('./agents/fake-worker.cjs');
