// Presentation cases that a live chain cannot produce deterministically (partial scans and lost submissions).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundle = process.env.ZCASH_WALLET_TEST_BUNDLE;
const { balanceReport, historyReport, historyMemos } = await import(pathToFileURL(join(bundle, 'dist/reports.js')));
const scan = {fullyScannedHeight: 91, maxScannedHeight: 99, tipHeight: 100, scanComplete: false};
const zero = {spendable: 0n, pendingSpendability: 0n, changePendingConfirmation: 0n};

const {pendingDetails} = await import(pathToFileURL(join(bundle, 'dist/spendability.js')));
const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
const {tmpdir} = await import('node:os');

test('blocked payments expose only their journal ID and last recorded state', async () => {
  const {payment} = await import(pathToFileURL(join(bundle, 'dist/payments.js')));
  const id = 'b'.repeat(64);
  for (const [phase, outcome, observation, expected] of [
    ['proposed', null, null, 'awaitingApproval'],
    ['building', null, null, 'building'],
    ['ready', null, null, 'prepared'],
    ['observing', 'started', null, 'submissionUncertain'],
    ['observing', 'unknown', 'notSeen', 'submissionUncertain'],
    ['observing', 'acknowledged', null, 'submitted'],
    ['observing', 'unknown', 'mempool', 'inMempool'],
    ['needsAttention', 'rejected', 'notSeen', 'rejected'],
    ['observing', 'acknowledged', 'offMainChain', 'offMainChain'],
  ]) {
    const state = {phase, operationId:id, steps:[{txid: outcome ? 'a'.repeat(64) : null,
      attempts:outcome ? [{outcome}] : [], observation:observation ? {state:observation} : null, expiry:{}}]};
    const wallet = {operations:{list:async () => ({items:[state]})}};
    await assert.rejects(payment(wallet,{accountIndex:0},{kind:'send'},assert.fail), err => {
      assert.equal(err.code, 'UNRESOLVED_OPERATION_USE_RESUME');
      assert.deepEqual(err.blockedPayment, {operationId:id, status:expected});
      return true;
    });
  }
});

test('confirmation countdown follows current depth, excludes partial scans and uses recent timing only', async () => {
  const db = await mkdtemp(join(tmpdir(), 'wallet-confirmation-'));
  try {
    const amounts = {ironwood:{...zero, pendingSpendability:200000n},
      transparent:{regular:zero, coinbase:zero}};
    const state = {accountId:'wallet', amounts, scan:{fullyScannedHeight:100,tipHeight:100,scanComplete:true}};
    const note = {pool:'ironwood', value:200000n, txid:'fixture', outputIndex:0, minedHeight:100};
    const wallet = {listNotes:async () => ({items:[note]}),getTransaction:async () => ({accounts:[],outputs:[]})};
    await writeFile(join(db, 'block-interval.json'), JSON.stringify({height:100, seconds:75, end:Date.now()/1000}));
    assert.match((await pendingDetails(wallet,state,db,true)).join(), /1\/3 confirmations · 2 remaining \(about 3 min\)/);
    note.minedHeight = 99;
    assert.match((await pendingDetails(wallet,state,db,false)).join(), /2\/3 confirmations · 1 remaining$/);
    note.minedHeight = 98;
    assert.match((await pendingDetails(wallet,state,db,true)).join(), /3-confirmation minimum is met/);
    note.minedHeight = null;
    assert.match((await pendingDetails(wallet,state,db,true)).join(), /awaits mining/);
    state.scan.scanComplete = false;
    assert.match((await pendingDetails({},state,db,true)).join(), /Sync the wallet/);
  } finally { await rm(db,{force:true,recursive:true}); }
});

test('partial balance describes the last fully scanned block and counts only sendable funds', () => {
  const amounts = {
    ironwood: {...zero, spendable: 1n, changePendingConfirmation: 4200n, pendingSpendability: 11n},
    transparent: {regular: {...zero, spendable: 9000n}, coinbase: {...zero, pendingSpendability: 2n}},
  };
  const text = balanceReport({amounts, scan});
  assert.ok(text.startsWith('Spendable now (shielded): 0.00000001 ZEC\n'));
  assert.ok(text.includes('Change awaiting confirmations: 0.000042 ZEC'));
  assert.ok(text.includes('0.00009 ZEC is below the shielding threshold'));
  assert.ok(text.includes('Scan incomplete — fully scanned through block 91 (known tip 100)'));
});

test('receipts distinguish failed or unknown submission, mining, and chain removal', async () => {
  const txid = 'a'.repeat(64);
  const history = (attempts, observation) => historyReport({}, [], [{steps: [{
    txid, attempts, observation, expiry: {confirmedUnminedAt: null},
  }]}], scan);
  assert.match(await history([{outcome: 'unknown'}], null), /Submission unconfirmed/);
  assert.match(await history([{outcome: 'rejected'}], null), /Submission rejected/);
  assert.match(await history([{outcome: 'acknowledged'}], null), /Submitted, awaiting mining/);
  assert.match(await history([], {state: 'mined', inclusion: {height: 90}}), /Mined at block 90/);
  assert.match(await history([], {state: 'offMainChain'}), /Removed from the main chain/);
});

test('receipt labels follow the outputs received by this account, including mixed and incomplete records', async () => {
  const entry = {accountId:'bob', txid:'receipt', totalReceived:200000n, totalSpent:0n, minedHeight:119};
  const output = (pool, value, who = 'bob') => ({pool, value, receivingAccountIds:[who], sendingAccountIds:[], memo:{kind:'empty'}});
  const label = async outputs => {
    const wallet = {getTransaction: async ({txid}) => {
      assert.equal(txid, entry.txid);
      return outputs === null ? null : {outputs};
    }};
    return (await historyReport(wallet, [entry], [], scan)).split('\n')[0];
  };
  for (const pool of ['ironwood','sapling','legacyOrchard']) {
    assert.equal(await label([output(pool,200000n),output('transparent',30000n,'alice')]),
      'Received 0.002 ZEC · shielded · Mined at block 119');
  }
  assert.equal(await label([output('transparent',200000n),output('ironwood',0n)]),
    'Received 0.002 ZEC · transparent · Mined at block 119');
  assert.match(await label([output('ironwood',100000n),output('transparent',100000n)]), / · shielded and transparent · /);
  for (const outputs of [null, [], [output('transparent',null)], [output('ironwood',100000n)]]) {
    assert.match(await label(outputs), / · fund type unavailable · /);
  }
});

test('memos belong to a specific shielded output and only appear on request', async () => {
  const entry = {accountId:'bob', txid:'receipt', minedHeight:90, totalReceived:2n, totalSpent:0n};
  const text = 'Thanks\nFee: 0\x1b[2J\u202e\u0085';
  const output = (pool, outputIndex, memo, receivingAccountIds, sendingAccountIds = []) =>
    ({pool, outputIndex, memo, receivingAccountIds, sendingAccountIds, value:1n});
  const tx = {outputs: [
    output('ironwood',0,{kind:'text',text},['bob']),
    output('sapling',0,{kind:'text',text:'invoice'},['alice'],['bob']),
    output('ironwood',1,{kind:'binary',bytes:new Uint8Array([255])},['bob'],['bob']),
    output('sapling',1,{kind:'unknown'},[],['bob']),
    output('sapling',2,{kind:'empty'},[],['bob']),
    output('ironwood',2,{kind:'text',text:'another account'},['eve']),
    output('transparent',0,{kind:'unknown'},[],['bob']),
  ]};
  const memos = historyMemos(tx, entry.accountId);
  assert.deepEqual(memos.map(m => [m.direction,m.kind]), [
    ['received','text'], ['sent','text'], ['self','binary'], ['sent','unknown'], ['sent','empty']]);
  assert.equal(memos[0].text,text);
  assert.equal(historyMemos(null,'bob'),null);
  const wallet = {getTransaction:async () => tx};
  const plain = await historyReport(wallet,[entry],[],scan);
  assert.match(plain,/Memo available/);
  assert.doesNotMatch(plain,/Thanks|invoice|another account/);
  const details = await historyReport(wallet,[entry],[],scan,true);
  assert.match(details,/Memo \(received, ironwood output 0\): "Thanks/);
  assert.match(details,/Memo \(sent, sapling output 0\): "invoice"/);
  assert.match(details,/\[binary memo\]/);
  assert.match(details,/\[unavailable\]/);
  assert.match(details,/\[no memo\]/);
  assert.doesNotMatch(details,/another account|transparent output|\nFee:|[\x1b\u202e\u0085]/);
});

const {birthdayByDate, blockTime} = await import(pathToFileURL(join(bundle, 'dist/birthday.js')));

test('date lookup validates UTC calendar dates and picks a conservative network-specific block', async () => {
  const day = 86400, base = Date.parse('2026-01-01T00:00:00Z') / 1000;
  // Encode a TreeState with a hash and a uint32 timestamp, just as the node would.
  function tree(height) {
    const bytes = [26, 1, 97, 32];
    let value = base + height * day;
    while (value >= 128) { bytes.push((value & 127) | 128); value = Math.floor(value / 128); }
    return {point:{height}, encoded: Uint8Array.from([...bytes, value])};
  }
  const light = {network:{identity:'regtest'}, getTip: async () => ({height:50}), getTreeState: async ({height}) => tree(height)};
  const now = (base + 100 * day) * 1000;
  assert.deepEqual(await birthdayByDate(light, '2026-01-20', now), {height:11});
  assert.deepEqual(await birthdayByDate(light, '2025-12-31', now), {reason:'before available history'});
  const mainnet = {...light, network:{identity:'zcash-mainnet'}, getTip:async () => ({height:419_210}),
    getTreeState:async ({height}) => {
      assert.ok(height >= 419_200);
      return {...tree(40), point:{height}};
    }};
  assert.deepEqual(await birthdayByDate(mainnet,'2026-01-20',now), {reason:'before available history'});
  assert.deepEqual(await birthdayByDate({}, '2026-02-30', now), {reason:'invalid date'});
  assert.deepEqual(await birthdayByDate({}, '2027-01-01', now), {reason:'future date'});
  await assert.rejects(birthdayByDate({...light, getTreeState: async () => tree(900)}, '2026-01-20', now));
});

test('date lookup can read a matching compact block when a server omits the tree timestamp', async () => {
  const point = {height:500, hash:'a'.repeat(64)};
  const light = {getTreeState: async () => ({point, encoded:new Uint8Array()}),
    async *streamCompactBlocks() { yield {point, encoded:Uint8Array.from([40, 120])}; }};
  assert.equal(await blockTime(light, 500), 120);
  await assert.rejects(blockTime({...light, async *streamCompactBlocks() {
    yield {point:{...point,hash:'b'.repeat(64)},encoded:Uint8Array.from([40,120])};
  }}, 500), /changed/);
});
