// GetTreeState carries the block's Unix time in protobuf field 4.
import protobuf from 'protobufjs/minimal.js';
import type { LightClient } from '@zcashlabs/zcash.js';

function timestamp(encoded: Uint8Array, field: number): number | null {
  const reader = protobuf.Reader.create(encoded);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === field * 8) return reader.uint32() || null;
    reader.skipType(tag & 7);
  }
  return null;
}

export async function blockTime(light: LightClient, height: number, signal?: AbortSignal): Promise<number> {
  const tree = await light.getTreeState({height, signal});
  if (tree.point.height !== height) throw Error('Unexpected tree height');
  const time = timestamp(tree.encoded, 4);
  if (time !== null) return time;

  // Some servers omit the optional tree timestamp. CompactBlock.time is field 5.
  for await (const block of light.streamCompactBlocks({fromHeight: height, toHeight: height, signal})) {
    if (block.point.height !== height || block.point.hash !== tree.point.hash) throw Error('Block changed during lookup');
    const blockTimestamp = timestamp(block.encoded, 5);
    if (blockTimestamp !== null) return blockTimestamp;
  }
  throw Error('Missing block timestamp');
}

export async function birthdayByDate(light: LightClient, date: string, now = Date.now()) {
  const day = Date.parse(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day) ||
      new Date(day).toISOString().slice(0, 10) !== date) return { reason: 'invalid date' };
  if (day > now) return { reason: 'future date' };
  // Start a week before the beginning of the given UTC day, allowing for
  // approximate dates and the fact that individual block times can go backwards.
  const cutoff = day / 1000 - 7 * 86400;
  const tip = await light.getTip();
  // Historical compact-block service starts at Sapling on the built-in networks.
  // The SDK validates the endpoint's activation height against its network preset.
  const first = light.network.identity === 'zcash-mainnet' ? 419_200 :
    light.network.identity === 'zcash-testnet' ? 280_000 : 1;
  let left = first, right = tip.height, birthday: number | null = null;
  while (left <= right) {
    const height = left + Math.floor((right - left) / 2);
    const time = await blockTime(light, height);
    if (time < cutoff) {
      birthday = height;
      left = height + 1;
    } else right = height - 1;
  }
  return birthday === null ? {reason: 'before available history'} : {height: birthday};
}
