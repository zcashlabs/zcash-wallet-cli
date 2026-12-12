/** Run with the bundled Node.js runtime. Starts a disposable native THS Regtest with manual mining. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { cp } from 'node:fs/promises';
import { createRequire } from 'node:module';

const bundle = resolve(process.env.ZCASH_WALLET_TEST_BUNDLE);
const root = await mkdtemp(join(tmpdir(), 'zcash-wallet-payment-test-'));
const sdk = join(bundle, 'node_modules/@zcashlabs/zcash.js/dist/src');
const { parseZec, formatZec } = await import(pathToFileURL(join(sdk, 'index.js')));
const { withTestTHS } = await import(pathToFileURL(join(sdk, 'testing.js')));
const grpc = createRequire(join(bundle, 'package.json'))('@grpc/grpc-js');
const profiles = join(root, 'profiles');
const testBundle = join(root, 'bundle');
const driver = fileURLToPath(new URL('./wallet_payment_terminal.py', import.meta.url));

function cli(args, options = {}) {
  const child = spawn('python3', [driver], { env: { ...process.env, ZCASH_WALLET_TEST_PROFILES: profiles,
    ZCASH_WALLET_DEV_BUNDLE: testBundle }, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end(JSON.stringify({ args, ...options }));
  return new Promise((done, fail) => {
    let out = '';
    child.stdout.on('data', data => { out += data; });
    child.on('error', fail);
    child.on('close', code => {
      if (code !== 0) return fail(Error('CLI fixture failed for ' + args[0]));
      try { done(JSON.parse(out)); } catch (error) { fail(error); }
    });
  });
}

// Start identical closed wallets at a saved block and compare at one fixed target.
async function verifyInterruptedSync(ths, hooks) {
  const profile = 'interrupted-sync';
  const initial = (await cli(['balance'])).value.scan.fullyScannedHeight;
  assert.ok(Number.isInteger(initial));
  await cp(join(profiles, 'payer'), join(profiles, profile), {recursive: true});
  await ths.produceBlock(50); // Multiple SDK batches, so there is a real intermediate checkpoint.
  const reference = (await cli(['sync'])).value;
  const {height, hash} = reference.target;
  const args = ['sync', '--height', String(height), '--hash', hash];
  hooks.paceRanges = true;
  let screen;
  try {
    screen = (await cli(args, {profile, presentation: 'terminal', interruptAbove: initial})).value;
  } finally { hooks.paceRanges = false; }
  assert.ok(screen.includes('\r\x1b[2K'), 'interactive scan updates the same line');
  assert.ok(!screen.includes('Sync complete'));
  const durable = (await cli(['balance'], {profile})).value.scan.fullyScannedHeight;
  assert.ok(durable > initial && durable < height, 'Ctrl+C retained a partial checkpoint');

  const resumed = (await cli(args, {profile, presentation: 'redirected'})).value;
  assert.ok(resumed.progress.includes('Resuming from saved block ' + durable + ' / ' + height));
  assert.doesNotMatch(resumed.progress, /[\r\x1b]/);
  assert.equal(resumed.stdout.trim(), 'Sync complete at block ' + height + ' (100%).');
  const actual = (await cli(['balance'], {profile})).value;
  assert.equal(actual.scan.fullyScannedHeight, reference.scan.fullyScannedHeight);
  assert.deepEqual(actual.amounts, reference.balance.amounts);

  const caughtUp = (await cli(['sync'], {profile, presentation: 'redirected'})).value;
  assert.ok(caughtUp.progress.includes('Saved block ' + height + ' · Checking chain tip…'));
  assert.doesNotMatch(caughtUp.progress, /target unknown|ETA unknown|Resuming/);
  assert.equal(caughtUp.stdout, resumed.stdout);
  console.log('Passed Ctrl+C sync recovery: resumed at block ' + durable + ', matched balance and target ' + height);
}

// Read exactly what a user saw on the private terminal before signing.
function checkSendReview(screen, recipient, amount, privacy, memo) {
  const lines = screen.split('\n');
  assert.equal(lines[0], 'Review payment');
  assert.deepEqual(lines.filter(line => line.startsWith('Recipient (')), [`Recipient (${privacy}): ${recipient}`]);
  assert.ok(lines.includes(`Amount: ${amount} ZEC`));
  assert.deepEqual(lines.filter(line => line.startsWith('Memo:')), memo ? ['Memo: ' + JSON.stringify(memo)] : []);
  const feeLine = lines.find(line => line.startsWith('Network fee:'));
  const fee = parseZec(/^Network fee: ([0-9.]+) ZEC$/.exec(feeLine)[1]);
  const total = formatZec(parseZec(amount) + fee);
  assert.ok(lines.includes(`Total (amount + fee): ${total} ZEC`));
  assert.equal(lines.includes('The shielded recipient address and amount are hidden on the blockchain.'), privacy === 'shielded');
  assert.equal(lines.includes('The transparent recipient address and amount will be public on the blockchain.'), privacy === 'public');
  const operationId = /^Operation ID: (\S+)$/.exec(lines.at(-1))[1];
  return {operationId, fee};
}

// Compare the actual CLI outputs on both sides of a mined transfer, including the reviewed fee.
async function transfer(ths, sender, receiver, amount, memo) {
  const call = async (profile, args, options = {}) => cli(args, { profile, ...options });
  const destination = (await call(receiver, ['address'])).value.address;
  const balance = async profile => BigInt((await call(profile, ['balance'])).value.amounts.total);
  const senderBefore = await balance(sender);
  const receiverBefore = await balance(receiver);
  const request = (await call(receiver, ['receive', '--amount', amount], {presentation: 'text'})).value.trim();
  assert.equal(request, 'zcash:' + destination + '?amount=' + amount);
  const screen = (await call(receiver, ['receive', '--amount', amount], {presentation: 'terminal'})).value;
  assert.equal(screen.trimEnd().split('\n').at(-1), request);
  const decoded = execFileSync(process.env.ZCASH_WALLET_TEST_QR_DECODER, {input: screen, encoding: 'utf8'}).trimEnd();
  assert.equal(decoded, request);
  const args = memo ? ['send', destination, amount, '--memo'] : ['send', decoded];
  // A QR-decoded request and the equivalent pasted address must disclose the same payment.
  let pasted;
  if (!memo) {
    const declined = await call(sender, ['send', destination, amount], {decision: 'yes'});
    assert.equal(declined.value.payment.phase, 'abandoned');
    pasted = declined.reviews[0];
  }
  const sent = await call(sender, args, { decision: 'approve', memo });
  const [review] = sent.reviews;
  const {operationId, fee} = checkSendReview(review, destination, amount, 'shielded', memo);
  if (pasted) {
    // Only the operation identity may differ between these two proposals.
    const withoutId = screen => screen.split('\n').filter(line => !line.startsWith('Operation ID:'));
    assert.deepEqual(withoutId(pasted), withoutId(review));
    console.log('Passed shielded approval: pasted address and decoded QR show the same recipient, amount, fee and total');
  }
  const pendingTxid = sent.value.payment.steps[0].txid;
  const pending = (await call(sender, ['history'], {presentation: 'text'})).value;
  const pendingRow = pending.split('\n').findIndex(line => line.trim() === pendingTxid);
  assert.ok(pendingRow > 0, 'submitted transaction appears in history');
  assert.doesNotMatch(pending.split('\n')[pendingRow - 1], /Mined at block/);

  for (let depth = 1; depth <= 4; depth++) {
    await ths.produceBlock(1);
    for (const who of [sender, receiver]) {
      const sdk = (await call(who, ['sync'])).value.balance.amounts.ironwood;
      const report = (await call(who, ['balance'], {presentation: 'text'})).value;
      assert.ok(report.startsWith('Spendable now (shielded): ' + formatZec(BigInt(sdk.spendable)) + ' ZEC\n'));
      if (depth >= 3 && BigInt(sdk.pendingSpendability) > 0n)
        assert.match(report, /still pending in the wallet/);
      if (who === receiver && depth === 4) assert.equal(BigInt(sdk.spendable), receiverBefore + parseZec(amount));
      const label = who === sender ? 'Change' : 'Receipt';
      if (depth < 3) {
        assert.ok(report.includes(label + ' ') && report.includes(depth + '/3 confirmations · ' +
          (3 - depth) + ' remaining'), label + ' at depth ' + depth + ': ' + report);
      } else assert.doesNotMatch(report, /[12]\/3 confirmations/);
    }
  }
  await ths.produceBlock(1);
  await call(sender, ['sync']);
  await call(receiver, ['sync']);
  const receipt = (await call(sender, ['resume', operationId])).value.payment;
  assert.equal(receipt.steps.length, 1);
  const [{ txid, observation }] = receipt.steps;
  assert.equal(observation.state, 'mined');
  const value = parseZec(amount);
  assert.ok(fee > 0n);
  assert.equal(await balance(sender), senderBefore - value - fee);
  assert.equal(await balance(receiver), receiverBefore + value);
  for (const [profile, delta] of [[sender, -value - fee], [receiver, value]]) {
    const history = (await call(profile, ['history'])).value.items.filter(entry => entry.txid === txid);
    assert.equal(history.length, 1, 'exactly one matching transaction in ' + profile);
    assert.equal(BigInt(history[0].balanceDelta), delta);
    assert.equal(history[0].minedHeight, observation.inclusion.height);
    const human = (await call(profile, ['history'], {presentation: 'text'})).value.split('\n');
    assert.equal(human.filter(line => line.trim() === txid).length, 1);
    const row = human[human.findIndex(line => line.trim() === txid) - 1];
    assert.ok(row.includes((profile === sender ? 'Sent ' : 'Received ') + amount + ' ZEC'));
    assert.ok(row.includes('Mined at block ' + observation.inclusion.height));
    if (profile === sender) assert.ok(row.includes('Fee ' + formatZec(fee) + ' ZEC'));
    if (memo) {
      assert.ok(!('memos' in history[0]), 'default JSON keeps its existing fields');
      assert.ok(!human.join('\n').includes(memo), 'default text keeps the memo private');
      const idLine = human.findIndex(line => line.trim() === txid);
      assert.equal(human[idLine + 1].trim(), 'Memo available');
      const detailed = (await call(profile, ['history','--memos'])).value.items.find(entry => entry.txid === txid);
      const direction = profile === sender ? 'sent' : 'received';
      assert.ok(detailed.memos.some(m => m.kind === 'text' && m.text === memo && m.direction === direction));
      const display = (await call(profile, ['history','--memos'], {presentation:'text'})).value;
      assert.ok(display.includes(JSON.stringify(memo)));
    }
    const data = (await call(profile, ['balance'])).value;
    assert.ok((await call(profile, ['balance'], {presentation: 'text'})).value
      .startsWith('Spendable now (shielded): ' + formatZec(BigInt(data.amounts.ironwood.spendable)) + ' ZEC\n'));
  }
  return txid;
}

async function verifyReceivingWallet(ths, endpoint, payerAddress, hooks) {
  const receiver = args => cli(args, { profile: 'receiver' });
  const opened = (await receiver(['init', '--endpoint', endpoint])).value;
  const address = (await receiver(['address'])).value.address;
  assert.notEqual(address, payerAddress);
  assert.equal((await cli(['receive'], {profile: 'receiver', presentation: 'text'})).value.trim(), address);
  for (const invalid of ['0', '0.000000001', '1e-4', '21000000.00000001']) {
    assert.match((await cli(['receive', '--amount', invalid], {profile: 'receiver', success: false})).value.error,
      /INVALID_PAYMENT_REQUEST/);
  }
  // Give the new account blocks to scan after its birthday before expecting amounts.
  await ths.produceBlock(3);
  await receiver(['sync']);
  assert.equal((await receiver(['balance'])).value.amounts.total, '0');
  const empty = (await cli(['balance'], {profile: 'receiver', presentation: 'text'})).value;
  assert.ok(empty.startsWith('Spendable now (shielded): 0 ZEC\n') && empty.includes('Scan complete'));

  const before = hooks.attempts.length;
  const unfunded = await cli(['send', payerAddress, '1'], { profile: 'receiver', success: false });
  assert.match(unfunded.value.error, /INSUFFICIENT_FUNDS/);
  assert.equal(hooks.attempts.length, before, 'an unfunded wallet must not broadcast');
  const incoming = await transfer(ths, 'payer', 'receiver', '0.002');
  const outgoing = await transfer(ths, 'receiver', 'payer', '0.001', 'return payment');
  assert.notEqual(incoming, outgoing);
  assert.equal(hooks.attempts.length, before + 2, 'one broadcast per approved transfer');

  const remaining = (await receiver(['balance'])).value.amounts.total;
  assert.ok(BigInt(remaining) > 0n);
  const minedHistory = items => items.map(({ txid, minedHeight, balanceDelta }) => ({ txid, minedHeight, balanceDelta }))
    .sort((a, b) => a.txid.localeCompare(b.txid));
  const originalHistory = minedHistory((await receiver(['history'])).value.items);
  assert.deepEqual(originalHistory.map(item => item.txid), [incoming, outgoing].sort());
  const backup = join(profiles, 'receiver', 'profile', 'recovery.age');
  for (const [profile, scan] of [['restored-birthday', ['--birthday', String(opened.birthday)]],
                                 ['restored-full', ['--full-scan']],
                                 ['restored-date', ['--date', new Date(1000 * (await receiver(['history'])).value.items
                                    .find(item => item.txid === incoming).blockTime).toISOString().slice(0, 10)]]]) {
    const restored = (args, options = {}) => cli(args, { profile, password: 'new disposable password', ...options });
    const args = ['restore', '--endpoint', endpoint, ...scan, '--backup', backup];
    if (profile === 'restored-birthday') {
      const rejected = await restored(args, { backupPassword: 'incorrect', success: false });
      assert.match(rejected.value.error, /original backup passphrase/i);
    }
    await restored(args);
    assert.equal((await restored(['address'])).value.address, address);
    await restored(['sync']);
    assert.equal((await restored(['balance'])).value.amounts.total, remaining);
    const items = (await restored(['history'])).value.items;
    assert.deepEqual(minedHistory(items), originalHistory);
    console.log('Passed funded wallet recovery with ' + scan[0] + ': address, balance, and both mined transactions');
  }
  // Derive the viewing key from the public Regtest payer seed using the SDK.
  const {createWalletClient, defineNetwork, encodeNetworkParameters, accountIndex, viewing} =
    await import(pathToFileURL(join(sdk, 'index.js')));
  const config = ths.config();
  const network = await defineNetwork({identity: config.instance, genesisHash: config.genesisHash,
    ...encodeNetworkParameters({encoding:'regtest',Overwinter:1,Sapling:1,Blossom:1,Heartwood:1,Canopy:1,Nu5:1,Nu6:1,Nu6_1:1,Nu6_2:1,Nu6_3:1,Nu7:1})});
  const ephemeral = await createWalletClient(endpoint, {network, storage: {kind:'memory'}});
  let key;
  try {
    const {signer} = await ephemeral.accounts.import({mnemonic: Buffer.from('abandon '.repeat(23) + 'art'),
      accountIndex: accountIndex(0), birthday:'fullScan'});
    try {
      const account = await signer.getAccount({network, selector:{kind:'derived', accountIndex:accountIndex(0)}});
      key = await viewing.export({account, format:'ufvk', acknowledge:'discloses-viewing-authority'});
    } finally { await signer.dispose(); }
  } finally { await ephemeral.close(); }
  const baseline = (args) => cli(args, {profile:'payer-full'});
  await baseline(['restore','--full-scan','--endpoint',endpoint]);
  await baseline(['sync']);
  const payerHistory = (await baseline(['history'])).value.items;
  const date = new Date(Math.min(...payerHistory.filter(x => x.blockTime).map(x => x.blockTime)) * 1000)
    .toISOString().slice(0, 10);
  const watched = args => cli(args, {profile:'watch-date', viewingKey:key});
  await watched(['watch','--date',date,'--endpoint',endpoint]);
  await watched(['sync']);
  assert.equal((await watched(['address'])).value.address, payerAddress);
  assert.equal((await watched(['balance'])).value.amounts.total, (await baseline(['balance'])).value.amounts.total);
  assert.deepEqual(minedHistory((await watched(['history'])).value.items), minedHistory(payerHistory));
  console.log('Passed funded watch-only date recovery against a full scan');
  // Repeat Bob's two equal receipts to shielded and transparent addresses. His
  // transparent receipt must leave the amount available for a normal send alone.
  const publicAddress = (await receiver(['address','--transparent'])).value.address;
  const shieldedBefore = (await receiver(['balance'])).value.amounts.ironwood.spendable;
  const publicSend = (await cli(['send', publicAddress, '0.002'], {decision:'approve'})).value.payment;
  await ths.produceBlock(5);
  await cli(['sync']);
  await receiver(['sync']);
  const publicReceipt = (await cli(['resume', publicSend.operationId])).value.payment;
  assert.equal(publicReceipt.steps[0].observation.state, 'mined');
  const rows = (await cli(['history'], {profile:'receiver', presentation:'text'})).value.split('\n');
  for (const [id, type] of [[incoming,'shielded'], [publicSend.steps[0].txid,'transparent']]) {
    const i = rows.findIndex(line => line.trim() === id);
    assert.ok(i > 0 && rows[i - 1].startsWith('Received 0.002 ZEC · ' + type + ' · Mined at block '),
      'expected a ' + type + ' receipt for ' + id + ': ' + rows[i - 1]);
  }
  const balances = (await cli(['balance'], {profile:'receiver', presentation:'text'})).value;
  assert.ok(balances.startsWith('Spendable now (shielded): ' + formatZec(BigInt(shieldedBefore)) + ' ZEC\n'));
  assert.ok(balances.includes('Transparent funds ready for shielding (before fees): 0.002 ZEC'));
  console.log('Passed shielded and transparent receipt labels and separate spendable balance');
  console.log('Passed two-wallet send and receive, exact balances and fees, mined history, return payment and funded backup restore');
}

// A loopback gRPC relay can drop one SendTransaction before dispatch or after node acceptance.
// Hash the wire request to prove an explicit retry preserves the finalized transaction bytes.
async function relay(target) {
  assert.equal(new URL(target).hostname, '127.0.0.1');
  const destination = new grpc.Client(new URL(target).host, grpc.credentials.createInsecure());
  const service = {}, handlers = {}, server = new grpc.Server();
  const wire = buffer => buffer;
  const stream = new Set(['GetSubtreeRoots', 'GetBlockRange', 'GetTaddressTransactions', 'GetMempoolStream']);
  const hooks = { drop: '', attempts: [], paceRanges: false };
  for (const method of ['GetLatestBlock', 'GetLightdInfo', 'GetTransaction', 'GetAddressUtxos', 'GetTaddressBalance',
    'GetTreeState', 'SendTransaction', ...stream]) {
    const path = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/' + method;
    service[method] = { path, requestStream: false, responseStream: stream.has(method), requestSerialize: wire,
      requestDeserialize: wire, responseSerialize: wire, responseDeserialize: wire };
    handlers[method] = (call, reply) => {
      if (process.env.ZCASH_WALLET_TEST_TRACE) console.error(method);
      if (stream.has(method)) {
        const forward = () => {
          const response = destination.makeServerStreamRequest(path, wire, wire, call.request);
          call.once('cancelled', () => response.cancel());
          response.on('error', err => call.destroy(err)).pipe(call);
        };
        if (method === 'GetBlockRange' && hooks.paceRanges) {
          const timer = setTimeout(forward, 1200);
          call.once('cancelled', () => clearTimeout(timer));
        } else forward();
        return;
      }
      let drop = '';
      if (method === 'SendTransaction') {
        hooks.attempts.push(createHash('sha256').update(call.request).digest('hex'));
        drop = hooks.drop; hooks.drop = '';
      }
      const unavailable = { code: grpc.status.UNAVAILABLE, details: 'Regtest test interruption' };
      if (drop === 'before') return reply(unavailable);
      destination.makeUnaryRequest(path, wire, wire, call.request,
        (err, body) => { if (err && process.env.ZCASH_WALLET_TEST_TRACE) console.error(method, err.code, err.details);
          if (drop === 'after') reply(unavailable); else reply(err, body); });
    };
  }
  server.addService(service, handlers);
  const port = await new Promise((ok, fail) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(),
    (error, value) => error ? fail(error) : ok(value)));
  return { endpoint: 'http://127.0.0.1:' + port, hooks, close() { destination.close(); server.forceShutdown(); } };
}

try {
  await mkdir(profiles);
  await mkdir(join(testBundle, 'dist'), { recursive: true });
  await symlink(join(bundle, 'bin'), join(testBundle, 'bin'));
  await writeFile(join(testBundle, 'VERSION'), 'dev\n');
  await writeFile(join(testBundle, 'package.json'), '{"type":"module"}');
  // SDK 0.1.3 still passes --native, removed in THS 0.5 when native became the default.
  const adapter = join(root, 'ths-native');
  await writeFile(adapter, [
    '#!/usr/bin/env python3',
    'import os, sys',
    'args = [a for a in sys.argv[1:] if a != "--native"]',
    'if "start" in args and "ZCASH_WALLET_TEST_PORT_OFFSET" in os.environ:',
    '    args.extend(["--port-offset", os.environ["ZCASH_WALLET_TEST_PORT_OFFSET"]])',
    'os.execv(os.environ["THS_BINARY"], ["ths", *args])',
  ].join('\n'), {mode: 0o700});
  await withTestTHS(async ths => {
    const config = ths.config();
    const sdkUrl = pathToFileURL(join(sdk, 'index.js')).href;
    const serviceUrl = pathToFileURL(join(bundle, 'dist/service.js')).href;
    // Only the temporary test entry selects Regtest. The release entry always selects mainnet.
    await writeFile(join(testBundle, 'dist/helper.js'), [
      'import { defineNetwork, encodeNetworkParameters } from ' + JSON.stringify(sdkUrl) + ';',
      'import { serve } from ' + JSON.stringify(serviceUrl) + ';',
      'await serve(await defineNetwork({ identity:' + JSON.stringify(config.instance) + ',genesisHash:' +
        JSON.stringify(config.genesisHash) + ", ...encodeNetworkParameters({encoding:'regtest',Overwinter:1,Sapling:1,Blossom:1,Heartwood:1,Canopy:1,Nu5:1,Nu6:1,Nu6_1:1,Nu6_2:1,Nu6_3:1,Nu7:1})}), process.argv[1].endsWith('payment-helper.js'));",
    ].join('\n'));
    await symlink('helper.js', join(testBundle, 'dist/payment-helper.js'));
    if (process.env.ZCASH_WALLET_TEST_MODE === 'interactive') {
      // The shell, these profiles and this Regtest helper live only in this disposable test.
      console.log('Disposable wallet Regtest. ENDPOINT, ALICE, BOB and REGTEST_NAME are set. Type exit to finish.');
      const shell = spawn('/bin/bash', ['--noprofile', '--norc', '-i'], {
        stdio: 'inherit', cwd: root,
        env: { ...process.env, PATH: [dirname(process.env.ZCASH_WALLET_TEST_BINARY), dirname(process.env.THS_BINARY), process.env.PATH].join(delimiter), ZCASH_WALLET_DEV_BUNDLE: testBundle,
          REGTEST_NAME: config.instance, ENDPOINT: config.lightwalletd, ALICE: join(profiles, 'alice'),
          BOB: join(profiles, 'bob'), HISTFILE: '/dev/null', PS1: 'wallet-regtest> ' },
      });
      await new Promise((done, fail) => {
        shell.on('error', fail);
        shell.on('exit', (code, signal) => code === 0 ? done() : fail(Error('Regtest shell exited: ' + (signal ?? code))));
      });
      return;
    }
    const proxy = await relay(config.lightwalletd);
    try {
      await ths.produceBlock(3);
      const guided = fileURLToPath(new URL('./wallet_cli_linux.py', import.meta.url));
      await new Promise((ok, fail) => {
        const child = spawn('python3', [guided, 'WalletCLI.test_guided_first_run', '-v'], {
          stdio: 'inherit', env: {...process.env, ZCASH_WALLET_DEV_BUNDLE: testBundle, ZCASH_WALLET_GUIDED_REGTEST: proxy.endpoint}});
        child.on('error', fail);
        child.on('close', code => code === 0 ? ok() : fail(Error('Guided wallet setup failed')));
      });
      const birthday = await ths.rpc('getblockcount');
      await cli(['restore', '--birthday', String(birthday), '--endpoint', proxy.endpoint]);
      await cli(['sync']);
      const address = (await cli(['address'])).value.address;
      const publicAddress = (await cli(['address', '--transparent'])).value.address;
      await ths.fundAddress(address, 5_000_000n, { idempotencyKey: 'fund-private-regtest' });
      await ths.produceBlock(5);
      await cli(['sync']);
      await verifyInterruptedSync(ths, proxy.hooks);
      const amount = '0.002';
      const cancelled = await cli(['send', publicAddress, amount, '--yes'], {decision: ''});
      assert.equal(cancelled.value.payment.phase, 'abandoned');
      checkSendReview(cancelled.reviews[0], publicAddress, amount, 'public');
      assert.equal(proxy.hooks.attempts.length, 0);
      console.log('Passed transparent approval: public address and amount disclosed, cancellation did not broadcast');
      // Terminate both the CLI and its private helper while waiting at the unsigned review.
      const interrupted = await cli(['send', publicAddress, amount], {decision: '', crash: true});
      const {operationId: unsigned} = checkSendReview(interrupted.reviews[0], publicAddress, amount, 'public');
      assert.ok((await cli(['resume'])).value.operations.some(s => s.operationId === unsigned));
      assert.equal((await cli(['resume', unsigned])).value.payment.steps.some(s => s.txid), false);
      const blocked = (await cli(['send', publicAddress, amount], {success:false, presentation:'terminal'})).value;
      assert.match(blocked, /Your new payment was not sent/);
      assert.match(blocked, /last known state\): Awaiting approval/);
      const command = blocked.trimEnd().split('\n').at(-1);
      const detail = (await cli(['shield'], {success:false})).value;
      assert.match(detail.error, /UNRESOLVED_OPERATION_USE_RESUME/);
      assert.equal(detail.operation_id, unsigned);
      assert.equal(detail.resume_command, command);
      assert.equal(detail.last_known_state, 'Awaiting approval');
      // Run the exact suggested arguments without supplying the driver's usual wallet path.
      const [binary, ...argv] = JSON.parse(execFileSync('python3', ['-c',
        'import json,shlex,sys;print(json.dumps(shlex.split(sys.stdin.read())))'], {input:command}));
      assert.equal(binary, 'zcash-wallet-cli');
      assert.deepEqual(argv, ['--wallet-dir=' + join(profiles, 'payer'), 'resume', unsigned]);
      assert.equal((await cli(argv, {profile:null})).value.payment.operationId, unsigned);
      assert.equal(proxy.hooks.attempts.length, 0);
      assert.equal((await cli(['resume', unsigned, '--abandon'], {decision: 'approve'})).value.payment.phase, 'abandoned');
      assert.equal(proxy.hooks.attempts.length, 0);
      // Fund an owned public receiver by sending from the same test account.
      proxy.hooks.drop = 'after';
      const sent = await cli(['send', publicAddress, amount], { decision: 'approve' });
      const {operationId: op} = checkSendReview(sent.reviews[0], publicAddress, amount, 'public');
      assert.equal(proxy.hooks.attempts.length, 1);
      const seen = (await cli(['resume', op])).value.payment;
      assert.ok(seen.steps[0].txid);
      assert.equal(seen.steps[0].observation.state, 'mempool');
      assert.equal((await cli(['resume', seen.steps[0].txid])).value.payment.operationId, op);
      const blockedAfterBroadcast = (await cli(['send', publicAddress, amount], {success:false})).value;
      assert.equal(blockedAfterBroadcast.operation_id, op);
      // The persisted journal may still contain the uncertain submission rather than the live observation.
      assert.ok(['Submission outcome unknown', 'Seen in the mempool, awaiting mining',
        'Submission acknowledged, awaiting mining'].includes(blockedAfterBroadcast.last_known_state),
        blockedAfterBroadcast.last_known_state);
      assert.equal(proxy.hooks.attempts.length, 1);
      console.log('Passed blocked send and shield: exact resume command selected the original payment without rebroadcast');
      await cli(['resume', op, '--retry'], { success: false });
      await ths.produceBlock(5);
      await cli(['sync']);
      assert.equal((await cli(['resume', op])).value.payment.steps[0].observation.state, 'mined');
      assert.equal(proxy.hooks.attempts.length, 1);

      const eligible = (await cli(['balance'], {presentation: 'text'})).value;
      assert.ok(eligible.includes('Transparent funds ready for shielding (before fees): 0.002 ZEC'));
      proxy.hooks.drop = 'before';
      const shielding = await cli(['shield'], {decision: 'approve'});
      const shieldId = shielding.reviews[0].operationId;
      assert.ok(shielding.reviews[0].steps.some(step => step.inputs.some(i => i.pool === 'transparent')));
      assert.equal(proxy.hooks.attempts.length, 2);
      const txid = (await cli(['resume', shieldId])).value.payment.steps[0].txid;
      const retry = await cli(['resume', shieldId, '--retry'], { decision: 'approve' });
      assert.equal(retry.value.payment.steps[0].txid, txid);
      assert.equal(proxy.hooks.attempts.length, 3);
      assert.equal(proxy.hooks.attempts[1], proxy.hooks.attempts[2]);
      for (let depth = 1; depth <= 4; depth++) {
        await ths.produceBlock(1);
        await cli(['sync']);
        const report = (await cli(['balance'], {presentation: 'text'})).value;
        if (depth < 3) assert.match(report, new RegExp('Shielded funds .* ' + depth + '/3 confirmations'));
        else assert.doesNotMatch(report, /[12]\/3 confirmations/);
      }
      await ths.produceBlock(1);
      await cli(['sync']);
      assert.equal((await cli(['balance'])).value.amounts.transparent.regular.total, '0');
      const shieldHistory = (await cli(['history'], {presentation: 'text'})).value.split('\n');
      const row = shieldHistory[shieldHistory.findIndex(line => line.trim() === txid) - 1];
      assert.ok(row.includes('Shielding') && row.includes('Mined at block') && row.includes('Fee '));
      assert.equal((await cli(['resume', shieldId])).value.payment.steps[0].observation.state, 'mined');

      await cli(['send', address, '0.000000001'], {success: false});
      await cli(['send', 'zcash:' + address + '?amount=0.01&amount.1=0.02'], {success: false});
      assert.equal(proxy.hooks.attempts.length, 3);
      await verifyReceivingWallet(ths, proxy.endpoint, address, proxy.hooks);
      // Keep the relay's event loop alive while the release binaries sync through it.
      const updateTest = fileURLToPath(new URL('./test_wallet_update.py', import.meta.url));
      await new Promise((ok, fail) => {
        const child = spawn('python3', [updateTest, 'Update.test_reopen_and_sync_across_update', '-v'], {
          stdio: 'inherit', env: {...process.env, UPDATE_REGTEST_HELPER:testBundle, UPDATE_REGTEST_ENDPOINT:proxy.endpoint,
            ZCASH_WALLET_TEST_PREVIOUS:join(dirname(process.env.THS_BINARY),'wallet-cli-0.0.1'),
            ZCASH_WALLET_TEST_NEXT:join(dirname(process.env.THS_BINARY),'wallet-cli-0.0.2')}});
        child.on('error', fail);
        child.on('close', code => code === 0 ? ok() : fail(Error('Wallet update reopen test failed')));
      });
      const beforeMemo = proxy.hooks.attempts.length;
      const uri = 'zcash:' + address + '?amount=0.001&memo=' + Buffer.from('regtest memo').toString('base64url');
      const memoSend = await cli(['send', uri, '--request-id', 'repeatable-memo-payment'], {decision:'approve'});
      await ths.produceBlock(2); await cli(['sync']);
      const {operationId: memoId} = checkSendReview(memoSend.reviews[0], address, '0.001', 'shielded', 'regtest memo');
      const receipt = (await cli(['resume', memoId])).value.payment;
      assert.equal(receipt.steps[0].observation.state, 'mined');
      const walletHistory = (await cli(['history'])).value.items;
      assert.ok(walletHistory.some(entry => entry.txid === receipt.steps[0].txid));
      await cli(['send', uri, '--request-id', 'repeatable-memo-payment'], {success: false});
      const oldHeight = receipt.steps[0].observation.inclusion.height;
      const oldBlock = await ths.rpc('getblockhash', [oldHeight]);
      await ths.reorg(2, {keepTransactions: true});
      const replacement = await ths.rpc('getblockhash', [oldHeight]);
      assert.notEqual(replacement, oldBlock);
      const refreshed = (await cli(['resume', receipt.operationId])).value.payment.steps[0];
      assert.equal(refreshed.txid, receipt.steps[0].txid);
      assert.ok(['mined', 'mempool', 'offMainChain', 'notSeen'].includes(refreshed.observation.state));
      if (refreshed.observation.state === 'mined') {
        const block = await ths.rpc('getblock', [await ths.rpc('getblockhash', [refreshed.observation.inclusion.height]), 1]);
        assert.ok(block.tx.includes(refreshed.txid));
      }
      assert.equal(proxy.hooks.attempts.length, beforeMemo + 1);
      console.log('Passed chain reorganization, idempotency, funded send, decline, shielding, memo, journal reopen, lost response and exact-byte retry on Regtest');
    } finally { proxy.close(); }
  }, { executable: adapter, runtimeDir: process.env.THS_RUNTIME_DIR, timeoutMs: 180_000 });
} finally { await rm(root, {recursive:true,force:true}); }
