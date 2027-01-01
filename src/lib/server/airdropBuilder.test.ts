import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	binToHex,
	binToUtf8,
	decodeTransactionCommon,
	encodeCashAddress,
	hexToBin
} from '@bitauth/libauth';
import { equalSplit, weightedSplit, type Recipient, type SplitResult } from '../airdrop/distribute';
import {
	AirdropBuildError,
	buildAirdropChunk,
	MAX_RECIPIENTS_PER_CHUNK,
	type AirdropChunkSpec
} from './airdropBuilder';
import type { WalletUtxo } from './walletUtxos';

const CATEGORY = '00112233445566778899aabbccddeeff0123456789abcdeffedcba9876543210';
const SENDER_HASH = 'ff'.repeat(20);
const MAX_TX_BYTES = 100_000;
// Largest P2PKH unlock: two pushes, 72-byte ECDSA signature + 33-byte key.
const MAX_UNLOCK_BYTES = 107;
const MAX_FOLDED_DUST = 545;

const address = (hash: string) =>
	encodeCashAddress({ prefix: 'bitcoincash', type: 'p2pkh', payload: hexToBin(hash) }).address;
const lock = (hash: string) => `76a914${hash}88ac`;
const recipientHash = (i: number) => (i + 1).toString(16).padStart(40, '0');

function holders(weights: bigint[]): Recipient[] {
	return weights.map((weight, i) => ({ cashaddr: address(recipientHash(i)), weight }));
}

let nextTxid = 0;
function utxo(valueSats: bigint, tokenData?: WalletUtxo['tokenData']): WalletUtxo {
	const txid = (++nextTxid).toString(16).padStart(64, '0');
	return { txid, vout: 1, valueSats, height: 800_000, tokenData };
}
const ft = (amount: bigint) => utxo(1000n, { categoryHex: CATEGORY, amount });

function chunkSpec(split: SplitResult, wallet: WalletUtxo[]): AirdropChunkSpec {
	return {
		airdropId: 'deadbeef-0000-4000-8000-000000000000',
		senderCashaddr: address(SENDER_HASH),
		sourceCategoryHex: CATEGORY,
		recipients: split.allocations.map((a) => ({
			cashaddr: a.cashaddr,
			amountBaseUnits: a.amount
		})),
		// The API passes the whole wallet as both lists.
		availableTokenUtxos: wallet,
		availableBchUtxos: wallet
	};
}

/** Builds and decodes one chunk, and checks that tokens and sats balance. */
function buildAndCheck(total: bigint, split: SplitResult, wallet: WalletUtxo[]) {
	const build = buildAirdropChunk(chunkSpec(split, wallet));
	const tx = decodeTransactionCommon(hexToBin(build.unsignedTxHex));
	if (typeof tx === 'string') assert.fail(tx);

	const spent = tx.inputs.map((input) => {
		const txid = binToHex(input.outpointTransactionHash);
		const found = wallet.find((u) => u.txid === txid && u.vout === input.outpointIndex);
		assert.ok(found, `input ${txid} comes from the wallet`);
		return found;
	});
	assert.equal(new Set(spent).size, spent.length, 'no input is spent twice');
	assert.deepEqual(
		build.sourceOutputs.map((s) => [
			s.outpointTransactionHash,
			s.outpointIndex,
			s.valueSatoshis,
			s.token?.categoryHex,
			s.token?.amount
		]),
		spent.map((u) => [
			u.txid,
			u.vout,
			u.valueSats.toString(),
			u.tokenData?.categoryHex,
			u.tokenData?.amount.toString()
		])
	);
	assert.ok(build.sourceOutputs.every((s) => s.lockingBytecodeHex === lock(SENDER_HASH)));

	// Output 0 is the audit tag, then one output per recipient, in order.
	const n = split.allocations.length;
	const [audit, ...rest] = tx.outputs;
	assert.equal(binToHex(audit.lockingBytecode.slice(0, 2)), '6a10');
	assert.equal(binToUtf8(audit.lockingBytecode.slice(2)), 'TS-DROP-deadbeef');
	assert.equal(audit.valueSatoshis, 0n);
	const paid = rest.slice(0, n);
	assert.deepEqual(
		paid.map((o) => [binToHex(o.lockingBytecode), o.token?.amount, o.valueSatoshis]),
		split.allocations.map((a, i) => [lock(recipientHash(i)), a.amount, 800n])
	);

	// What is left is change, and all of it goes back to the sender.
	const change = rest.slice(n);
	assert.ok(change.every((o) => binToHex(o.lockingBytecode) === lock(SENDER_HASH)));
	for (const o of rest) {
		if (o.token) {
			assert.equal(binToHex(o.token.category), CATEGORY);
			assert.equal(o.token.nft, undefined);
		}
	}

	const tokens = (outputs: typeof rest) =>
		outputs.reduce((sum, o) => sum + (o.token?.amount ?? 0n), 0n);
	assert.equal(tokens(paid) + split.leftover, total);
	assert.equal(tokens(change), build.changeTokenAmount);
	const tokensIn = spent.reduce((sum, u) => sum + (u.tokenData?.amount ?? 0n), 0n);
	assert.equal(tokens(rest), tokensIn, 'no token is burned or created');

	const satsIn = spent.reduce((sum, u) => sum + u.valueSats, 0n);
	const satsOut = tx.outputs.reduce((sum, o) => sum + o.valueSatoshis, 0n);
	assert.equal(satsIn - satsOut, BigInt(build.feeSats));
	const signedBytes = build.unsignedTxHex.length / 2 + tx.inputs.length * MAX_UNLOCK_BYTES;
	assert.ok(build.feeSats >= signedBytes, 'fee pays at least 1 sat per signed byte');
	assert.ok(build.feeSats <= 2 * signedBytes + MAX_FOLDED_DUST, 'fee is not inflated');
	return { build, tx, spent, signedBytes };
}

test('equal split pays every recipient the same and returns the residue', () => {
	const total = 1000n;
	const split = equalSplit(total, holders([1n, 50n, 900n]));
	assert.deepEqual(split.allocations.map((a) => a.amount), [333n, 333n, 333n]);
	const { build } = buildAndCheck(total, split, [ft(1000n), utxo(100_000n)]);
	assert.equal(build.changeTokenAmount, 1n);
});

test('holdings-weighted split pays in proportion to each holding', () => {
	const total = 1_000_000n;
	const split = weightedSplit(total, holders([1n, 2n, 4n]));
	assert.deepEqual(split.allocations.map((a) => a.amount), [142_857n, 285_714n, 571_428n]);
	const { build } = buildAndCheck(total, split, [ft(5_000_000n), utxo(100_000n)]);
	assert.equal(build.changeTokenAmount, 4_000_001n);
});

test('an exact spend makes no token change output', () => {
	const total = 900n;
	const split = equalSplit(total, holders([1n, 1n, 1n]));
	const { build, tx } = buildAndCheck(total, split, [ft(900n), utxo(100_000n)]);
	assert.equal(build.changeTokenAmount, 0n);
	assert.equal(tx.outputs.filter((o) => o.token).length, 3);
});

test('BCH change under 546 sats goes to the fee; 546 sats is paid out', () => {
	const split = equalSplit(1000n, holders([1n, 1n]));
	const roomy = buildAndCheck(1000n, split, [ft(1000n), utxo(100_000n)]).build;
	const noChange = 100_000n - BigInt(roomy.changeSats);

	const dust = buildAndCheck(1000n, split, [ft(1000n), utxo(noChange + 545n)]);
	assert.equal(dust.build.changeSats, 0);
	assert.equal(dust.build.feeSats, roomy.feeSats + 545);
	assert.equal(dust.tx.outputs.length, 3);

	const paid = buildAndCheck(1000n, split, [ft(1000n), utxo(noChange + 546n)]);
	assert.equal(paid.tx.outputs[3].valueSatoshis, 546n);
	assert.equal(paid.build.feeSats, roomy.feeSats);
});

test('inputs are only pure-FT UTXOs of the category, plus plain BCH', () => {
	const total = 1000n;
	const nft = utxo(1000n, {
		categoryHex: CATEGORY,
		amount: 9999n,
		commitmentHex: 'aa',
		capability: 'none'
	});
	const otherToken = utxo(1000n, { categoryHex: 'ee'.repeat(32), amount: 9999n });
	const fts = [ft(400n), ft(700n)];
	const bch = utxo(100_000n);
	const wallet = [nft, otherToken, ...fts, bch];
	const { spent } = buildAndCheck(total, equalSplit(total, holders([1n, 1n])), wallet);
	assert.deepEqual(new Set(spent), new Set([...fts, bch]));
});

for (const [mode, splitFn] of [
	['equal', equalSplit],
	['holdings-weighted', weightedSplit]
] as const) {
	test(`${mode} split fits ${MAX_RECIPIENTS_PER_CHUNK} recipients in one transaction`, () => {
		assert.equal(MAX_RECIPIENTS_PER_CHUNK, 600);
		const total = 9_000_000_000_000_000_000n; // near the 2^63 - 1 cap: widest amounts
		const split = splitFn(total, holders(Array.from({ length: 600 }, (_, i) => BigInt(i + 1))));
		const { tx, signedBytes } = buildAndCheck(total, split, [ft(total), utxo(1_000_000n)]);
		assert.equal(tx.outputs.filter((o) => o.token).length, split.leftover > 0n ? 601 : 600);
		assert.ok(signedBytes < MAX_TX_BYTES, `${signedBytes} bytes signed`);
	});
}

test('601 recipients are refused', () => {
	const total = 601n;
	const split = equalSplit(total, holders(Array.from({ length: 601 }, () => 1n)));
	assert.throws(
		() => buildAirdropChunk(chunkSpec(split, [ft(total), utxo(1_000_000n)])),
		(err) => err instanceof AirdropBuildError && /MAX_RECIPIENTS_PER_CHUNK \(600\)/.test(err.message)
	);
});

test('a wallet short of tokens or BCH is refused', () => {
	const split = equalSplit(1000n, holders([1n, 1n]));
	assert.throws(
		() => buildAirdropChunk(chunkSpec(split, [ft(999n), utxo(100_000n)])),
		/source-token UTXO pool insufficient/
	);
	assert.throws(
		() => buildAirdropChunk(chunkSpec(split, [ft(1000n), utxo(600n)])),
		/BCH funding UTXO pool insufficient/
	);
});
