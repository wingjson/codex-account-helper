const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const root = process.env.CAGE_TEST_ROOT;
const mode = process.env.CAGE_TEST_MODE;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const file = join(root, 'calls.jsonl');
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : '';
  appendFileSync(file, JSON.stringify({ args, input, cwd: process.cwd() }) + '\n');
  const reply = data => console.log(JSON.stringify({ protocol: 1, status: 'completed', data }));
  if (args[0] === 'agent') {
    if (args[1] === 'request') return reply({ http_status: 200, body: { ready: true, projects: [] } });
    const operation = args[2];
    const now = Date.now() / 1000;
    if (operation === 'proxy.status') {
      if (mode === 'offline' || (mode === 'reconnect' && !previous.includes('"proxy.status"'))) return process.exit(1);
      return reply({ selected: 'fixture', network_open: mode !== 'closed' });
    }
    if (operation === 'settings.get') return reply({ exit_policy: { mode: 'static', ip: '192.0.2.1', country_code: 'TW' } });
    if (operation === 'status') return reply({ location: { country_code: 'TW', ip: '192.0.2.1' }, safety: {
      gate: { mode: 'open', policy_verified: true, fault: false, until: new Date(Date.now() + 60000).toISOString() },
      exit_ip: '192.0.2.1', verified_at: new Date().toISOString(),
    } });
    if (operation === 'claude-accounts.change' && mode === 'refresh-fails') return process.exit(1);
    const refreshed = operation === 'claude-accounts.change';
    const observed = refreshed || mode === 'watch-account' ? now : now - 600;
    const id = (mode === 'watch-account' && previous.includes('"-p"') ? 'c' : 'a').repeat(24);
    const profile = refreshed && mode === 'profile-changed' ? 'd'.repeat(24) : 'b'.repeat(24);
    const quota = { observed_at: observed, five_hour: { used_percentage: 0, resets_at: 0 },
      seven_day: { used_percentage: mode === 'reserved' ? 80 : 0, resets_at: 0 } };
    if (mode.startsWith('live-')) quota.seven_day.observed_at = now - 600;
    // A used window always has a future reset, including the reserved scenario.
    if (mode === 'reserved') quota.seven_day.resets_at = now + 86400;
    const account = { id, profile_id: profile, source: 'managed', enabled: true, status: 'ready', usage_status: 'reported', quota,
      email: 'claude@example.invalid', organization: 'fixture-org' };
    const accounts = [account];
    if (refreshed && mode === 'additional-account') accounts.unshift({ ...account, id: 'c'.repeat(24), profile_id: 'd'.repeat(24) });
    return reply({ detection_status: 'signed_out', accounts });
  }
  if (args[3] === 'python3') {
    const now = Date.now() / 1000;
    const quota = { five_hour: { used_percentage: 0, resets_at: 0, observed_at: now },
      seven_day: { used_percentage: mode === 'live-reserved' ? 80 : 0, resets_at: now + 86400, observed_at: now } };
    if (mode === 'live-missing') delete quota.seven_day;
    console.log(JSON.stringify({ identity: mode === 'live-identity' ? 'wrong-account' : args.at(-1), quota }));
    return;
  }
  if (args[0] === 'run' && args[4] === 'cage-stop-review') return;
  console.log('CAGE_CLAUDE_JSONL_V1');
  if (mode === 'lost-result') return;
  if (mode === 'error-details') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 503,
      errors: ['Upstream connection failed', 'password="private-secret" api_key=private-key user=claude@example.invalid file=C:/Users/Private/debug.txt url=https://private.example/path Authorization: Bearer abc.def.secret'] }));
    return;
  }
  if (mode === 'error-auth') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 401, errors: ['Authentication failed'] }));
    return;
  }
  if (mode === 'error-result') {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Requested model is unavailable' }));
    return;
  }
  if (mode === 'watch-account') { setInterval(() => {}, 1000); return; }
  const finish = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', result: '已確認摘要。' }));
  if (mode === 'live-watch') setTimeout(finish, 16000); else finish();
});
