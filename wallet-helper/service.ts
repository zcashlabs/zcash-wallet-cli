import { pendingDetails, recordBlockInterval } from './spendability.js';
import { accountIndex, blockHash, formatZec, diversifierIndex, createLightClient, createWalletClient, isZcashError, resolveBirthday } from '@zcashlabs/zcash.js';
import type { BuiltinNetwork, Network, WalletClient } from '@zcashlabs/zcash.js';
import { listPayments, payment, paymentAmount, PaymentError, BlockedPaymentError, confirmations, shieldPolicy } from './payments.js';
import type { Approve, PaymentAction } from './payments.js';
import { balanceReport, historyMemos, historyReport } from './reports.js';
import { birthdayByDate } from './birthday.js';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

interface Request {
  protocol: 1;
  action: 'birthdayByDate' | 'tip' | 'init' | 'restore' | 'watch' | 'sync' | 'address' | 'balance' | 'history' | 'probe' | 'transparentAddress' | 'payment' | 'balanceReport' | 'historyReport' | 'historyWithMemos' | 'historyReportWithMemos';
  payment?: PaymentAction;
  endpoint: string;
  db: string;
  key: string;
  secret?: string;
  birthday?: number;
  date?: string;
  height?: number;
  hash?: string;
  amount?: string;
}

function emit(type: string, data: unknown, blockedPayment?: BlockedPaymentError['blockedPayment']) {
  process.stdout.write(JSON.stringify({ type, data, blockedPayment }, (_, value) =>
    typeof value === 'bigint' ? value.toString() : value) + '\n');
}

async function sync(wallet: WalletClient, input: Request, birthday?: number) {
  const target = input.height !== undefined && input.hash !== undefined
    ? { height: input.height, hash: blockHash(input.hash) } : undefined;
  const initial = await wallet.getSyncStatus();
  let height = initial.scan.fullyScannedHeight;
  // The birthday is the first block to scan, not a completed checkpoint.
  const start = height ?? (birthday === undefined ? null : Math.max(0, birthday - 1));
  let targetHeight = target?.height ?? null;
  const report = (initial: boolean) => emit('progress', { initial, start, height, target: targetHeight });
  report(true);

  // Observe the same finite sync; watchSync() would start a second, background scan.
  // Heartbeats let the terminal withdraw an old ETA even during a slow status read.
  let reading: Promise<void> | undefined;
  const timer = setInterval(() => {
    report(false);
    if (reading) return;
    reading = wallet.getSyncStatus().then(status => {
      height = status.scan.fullyScannedHeight;
      targetHeight = status.target?.height ?? target?.height ?? null;
      report(false);
    }).catch(() => {}).finally(() => { reading = undefined; });
  }, 1000);
  try {
    const status = await wallet.sync(target ? { target } : {});
    if (!status.targetReached || !status.target) throw new Error('incomplete');
    return { target: status.target, scan: status.scan };
  } finally {
    clearInterval(timer);
    await reading;
  }
}

async function execute(input: Request, network: Network | BuiltinNetwork, approve?: Approve) {
  if (input.protocol !== 1) throw new Error('protocol');
  if (input.action === 'birthdayByDate') {
    const light = await createLightClient(input.endpoint, { network });
    const result = await birthdayByDate(light, input.date ?? '');
    if (result.height !== undefined) {
      // Test the previous tree while an interactive caller can still choose a full scan.
      await resolveBirthday({light, firstScanHeight: result.height});
    }
    return result;
  }
  if (input.action === 'tip') {
    const light = await createLightClient(input.endpoint, { network });
    const { height, hash } = await light.getTip();
    return { height, hash };
  }
  if (!/^[0-9a-f]{64}$/.test(input.key)) throw new Error('protocol');
  const encryptionKey = Buffer.from(input.key, 'hex');
  input.key = '';
  const wallet = await createWalletClient(input.endpoint, {
    network, confirmations,
    ...(input.action === 'payment' && input.payment?.kind === 'shield' ? {transactionPolicy: shieldPolicy} : {}),
    storage: { kind: 'node-filesystem', path: input.db, encryptionKey },
  }).finally(() => encryptionKey.fill(0));
  try {
    if (['init', 'watch', 'restore'].includes(input.action)) {
      if ((await wallet.accounts.list()).length || !input.secret) throw new Error('account');
      if (input.action === 'init') await sync(wallet, input);
      const birthday = input.birthday === undefined ? 'fullScan' : await resolveBirthday({
        light: await createLightClient(input.endpoint, { network }), firstScanHeight: input.birthday,
      });
      if (input.action === 'watch') {
        const record = await wallet.accounts.import({ viewingKey: input.secret, viewOnly: true, birthday });
        return { id: record.id, birthday: record.birthdayHeight, viewOnly: record.viewOnly };
      }
      const mnemonic = Buffer.from(input.secret, 'utf8');
      delete input.secret;
      try {
        const { account, signer } = input.action === 'init'
          ? await wallet.accounts.create({ mnemonic })
          : await wallet.accounts.import({ mnemonic, accountIndex: accountIndex(0), birthday });
        await signer.dispose();
        return { id: account.id, birthday: account.birthdayHeight, viewOnly: account.viewOnly };
      } finally { mnemonic.fill(0); }
    }
    const accounts = await wallet.accounts.list();
    if (accounts.length !== 1) throw new Error('account');
    const accountId = accounts[0].id;
    switch (input.action) {
      case 'sync': {
        const result = await sync(wallet, input, accounts[0].birthdayHeight);
        const balance = await wallet.getBalance({ accountId });
        if (network === 'mainnet') {
          // Timing queries are independent of the user's funds and never block a completed scan on failure.
          await recordBlockInterval(input.db, input.endpoint, result.target.height).catch(() => {});
        }
        return { ...result, balance };
      }
      case 'address': {
        const amount = input.amount === undefined ? undefined : formatZec(paymentAmount(input.amount));
        const request = { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } as const;
        // Keep the shielded address outside the SDK's low-index transparent address allocation.
        // Read an issued address before calling at(), which records a new exposure.
        const index = diversifierIndex(1n << 32n);
        const existing = (await wallet.addresses.list({ accountId })).find(record => record.index === index);
        if (existing && !existing.intendedPools.every(pool => pool === 'ironwood')) throw new Error('address policy');
        const record = existing ?? await wallet.addresses.at({ accountId, index, request });
        return amount === undefined ? { address: record.address }
          : { address: record.address, uri: `zcash:${record.address}?amount=${amount}` };
      }
      case 'transparentAddress': {
        const request = { format: 'transparent' } as const;
        return { address: await wallet.addresses.current({ accountId, request }) ??
          (await wallet.addresses.next({ accountId, request })).address, privacy: 'public' };
      }
      case 'payment':
        if (!approve || !input.payment) throw new Error('protocol');
        return await payment(wallet, accounts[0], input.payment, approve);
      case 'balance': return await wallet.getBalance({ accountId });
      case 'balanceReport': {
        const balance = await wallet.getBalance({ accountId });
        const details = await pendingDetails(wallet, balance, input.db, network === 'mainnet');
        return [balanceReport(balance), ...details].join('\n');
      }
      case 'history':
      case 'historyReport':
      case 'historyWithMemos':
      case 'historyReportWithMemos': {
        const items = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await wallet.getHistory({ accountId, limit: 200, ...(cursor ? { cursor } : {}) });
          items.push(...page.items);
          if (!page.nextCursor) {
            if (input.action === 'historyReport' || input.action === 'historyReportWithMemos') {
              return await historyReport(wallet, items, await listPayments(wallet), page.scan, input.action === 'historyReportWithMemos');
            }
            if (input.action === 'historyWithMemos') {
              const detailed = [];
              for (const entry of items) {
                const tx = await wallet.getTransaction({txid: entry.txid});
                detailed.push({...entry, memos: historyMemos(tx, entry.accountId)});
              }
              return {items: detailed, scan: page.scan, historyComplete: page.historyComplete};
            }
            return { items, scan: page.scan, historyComplete: page.historyComplete };
          }
          cursor = page.nextCursor;
        }
      }
      case 'probe': {
        const balance = await wallet.getBalance({ accountId });
        // A new worker generates a fresh scan revision even for identical durable state.
        const { revision: _sessionRevision, ...scan } = balance.scan;
        const operations = (await listPayments(wallet)).map(({ revision: _revision, ...state }) => state);
        // Empty phase-1 wallets must still compare equal to their previous helper's probe.
        return { account: accounts[0], amounts: balance.amounts, scan, ...(operations.length ? { operations } : {}) };
      }
      default: throw new Error('unknown operation');
    }
  } finally { await wallet.close(); }
}

export async function serve(network: BuiltinNetwork | Network, interactive = false) {
  try {
    if (!interactive) {
      const input = JSON.parse(readFileSync(0, 'utf8')) as Request;
      emit('result', await execute(input, network));
      return;
    }
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const reader = lines[Symbol.asyncIterator]();
    try {
      const request = await reader.next();
      if (request.done) throw new Error('missing request');
      const input = JSON.parse(request.value) as Request;
      if (input.action !== 'payment') throw new Error('protocol');
      const result = await execute(input, network, async review => {
        emit('review', review);
        const next = await reader.next();
        if (next.done) return { approved: false };
        const reply = JSON.parse(next.value);
        if (reply.operationId !== review.operationId || reply.commitment !== review.commitment ||
            typeof reply.approved !== 'boolean') throw new Error('invalid decision');
        return reply;
      });
      emit('result', result);
    } finally { lines.close(); process.stdin.destroy(); }
  } catch (error) {
    emit('error', isZcashError(error) || error instanceof PaymentError ? error.code : 'WALLET_OPERATION_FAILED',
      error instanceof BlockedPaymentError ? error.blockedPayment : undefined);
    process.exitCode = 1;
  }
}
