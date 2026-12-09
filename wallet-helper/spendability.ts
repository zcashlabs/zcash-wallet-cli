import { createLightClient, formatZec } from '@zcashlabs/zcash.js';
import type { WalletBalance, WalletClient } from '@zcashlabs/zcash.js';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blockTime } from './birthday.js';
import { confirmations, shieldPolicy } from './payments.js';

// Cache only public block timing, alongside the SDK's local database. A balance
// read stays offline and ignores a sample left over from a different scan.
export async function recordBlockInterval(db: string, endpoint: string, height: number) {
  if (height < 100 || await interval(db, height) !== null) return;
  const light = await createLightClient(endpoint, {network: 'mainnet'});
  const signal = AbortSignal.timeout(4000);
  const [start, end] = await Promise.all([blockTime(light, height - 100, signal), blockTime(light, height, signal)]);
  const seconds = (end - start) / 100;
  if (seconds <= 0 || Math.abs(Date.now() / 1000 - end) > 3600) return;
  const path = join(db, 'block-interval.json');
  await writeFile(path + '.tmp', JSON.stringify({height, seconds, end}), {mode: 0o600});
  await rename(path + '.tmp', path);
}

async function interval(db: string, height: number) {
  try {
    const sample = JSON.parse(await readFile(join(db, 'block-interval.json'), 'utf8'));
    if (sample.height === height && Number.isFinite(sample.seconds) && sample.seconds > 0 &&
        Math.abs(Date.now() / 1000 - sample.end) <= 3600) return Number(sample.seconds);
  } catch { /* Missing or stale timing does not change confirmation depth. */ }
  return null;
}

export async function pendingDetails(wallet: WalletClient, {amounts, scan, accountId}: WalletBalance,
                                     db: string, mainnet: boolean): Promise<string[]> {
  if (!amounts) return [];
  const lines: string[] = [];
  if (amounts.transparent.regular.spendable + amounts.transparent.coinbase.spendable >= shieldPolicy.shieldingThreshold)
    lines.push('Transparent funds must be shielded before a shielded send. Use zcash-wallet-cli shield.');
  const pool = amounts.ironwood;
  if (!pool.changePendingConfirmation && !pool.pendingSpendability) return lines;
  const tip = scan.tipHeight;
  if (!scan.scanComplete || tip === null || scan.fullyScannedHeight !== tip)
    return [...lines, 'Sync the wallet to the chain tip to check confirmations.'];
  const seconds = mainnet ? await interval(db, tip) : null;
  const pending = pool.changePendingConfirmation + pool.pendingSpendability;
  let explained = 0n;
  let confirmedValue = 0n;
  const minimum = Math.max(confirmations.trusted, confirmations.untrusted);
  let cursor: string | undefined;
  do {
    const page = await wallet.listNotes({accountId, pool: 'ironwood', spendState: 'unspent',
      limit: 200, ...(cursor ? {cursor} : {})});
    for (const note of page.items) {
      if (note.lock || note.uneconomic) continue;
      if (note.minedHeight === null) {
        explained += note.value;
        lines.push(formatZec(note.value) + ' ZEC awaits mining. Confirmations begin when it is mined.');
        continue;
      }
      const depth = tip - note.minedHeight + 1;
      if (depth < 1) continue;
      if (depth >= minimum) {
        confirmedValue += note.value;
        continue;
      }
      const tx = await wallet.getTransaction({txid: note.txid});
      const output = tx?.outputs.find(o => o.pool === note.pool && o.outputIndex === note.outputIndex);
      const shielding = tx?.accounts.some(a => a.accountId === accountId && a.isShielding);
      const change = output?.isChange === true;
      const required = change || shielding ? confirmations.trusted : confirmations.untrusted;
      const remaining = required - depth;
      if (remaining <= 0) continue;
      explained += note.value;
      const kind = shielding ? 'Shielded funds' : change ? 'Change' : 'Receipt';
      const eta = seconds === null ? '' : ' (about ' + Math.ceil(remaining * seconds / 60) + ' min)';
      lines.push(kind + ' ' + formatZec(note.value) + ' ZEC · ' + depth + '/' + required +
        ' confirmations · ' + remaining + ' remaining' + eta);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  // Confirmation depth is necessary, but the SDK may need another block to
  // make a received note spendable. Never promote it based on height alone.
  if (pending > explained) {
    const met = confirmedValue >= pool.spendable + pending - explained && confirmations.trusted === confirmations.untrusted
      ? 'The ' + minimum + '-confirmation minimum is met. ' : '';
    lines.push(formatZec(pending - explained) + ' ZEC is still pending in the wallet. ' + met +
      'Sync again after the next block to check spendability.');
  }
  return lines;
}
