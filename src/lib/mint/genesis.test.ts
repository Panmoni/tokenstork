import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	binToHex,
	decodeTransactionCommon,
	encodeCashAddress,
	hexToBin,
	type TransactionCommon
} from '@bitauth/libauth';
import { buildGenesisTx, type GenesisSpec } from './genesis';

// Not a palindrome, so a byte-order mistake in the outpoint or category shows.
const TXID = '00112233445566778899aabbccddeeff0123456789abcdeffedcba9876543210';
const TXID_WIRE = binToHex(hexToBin(TXID).reverse());
const KEY_HASH = '11'.repeat(20);
const LOCK = `76a914${KEY_HASH}88ac`;
const MAX_SUPPLY = 9223372036854775807n;
// Schnorr P2PKH unlocking script: two pushes, 65-byte signature + 33-byte key.
const SCHNORR_UNLOCK_BYTES = 100;
const MAX_FOLDED_DUST = 545;

function address(type: 'p2pkh' | 'p2pkhWithTokens' = 'p2pkh'): string {
	return encodeCashAddress({
		prefix: 'bitcoincash',
		type,
		payload: hexToBin(KEY_HASH)
	}).address;
}

function spec(over: Partial<GenesisSpec>): GenesisSpec {
	return {
		outpointTxid: TXID,
		outpointSatoshis: 100_000,
		tokenType: 'FT',
		recipientCashaddr: address(),
		...over
	};
}

function decode(hex: string): TransactionCommon {
	const tx = decodeTransactionCommon(hexToBin(hex));
	if (typeof tx === 'string') assert.fail(tx);
	return tx;
}

/** Builds, decodes, and checks what every genesis transaction shares. */
function buildAndCheck(s: GenesisSpec) {
	const build = buildGenesisTx(s);
	const tx = decode(build.unsignedTxHex);
	const [genesis, ...rest] = tx.outputs;

	assert.equal(build.categoryHex, TXID);
	assert.equal(binToHex(genesis.token!.category), TXID);
	assert.equal(binToHex(tx.inputs[0].outpointTransactionHash), TXID);
	assert.equal(tx.inputs[0].outpointIndex, 0);
	assert.ok(tx.inputs.every((i) => i.unlockingBytecode.length === 0), 'unsigned');
	// On the wire: version, input count, txid, vout; then 0xef and the category.
	const inputCount = tx.inputs.length.toString(16).padStart(2, '0');
	assert.ok(build.unsignedTxHex.startsWith(`02000000${inputCount}${TXID_WIRE}00000000`));
	assert.ok(build.unsignedTxHex.includes(`ef${TXID_WIRE}`));

	assert.ok(tx.outputs.every((o) => binToHex(o.lockingBytecode) === LOCK));
	assert.ok(rest.every((o) => o.token === undefined), 'only output 0 carries tokens');

	const outSats = tx.outputs.reduce((sum, o) => sum + o.valueSatoshis, 0n);
	const extraSats = (s.extraInputs ?? []).reduce((sum, i) => sum + i.valueSats, 0);
	assert.equal(BigInt(s.outpointSatoshis + extraSats) - outSats, BigInt(build.feeSats));
	const signedBytes = build.unsignedTxHex.length / 2 + tx.inputs.length * SCHNORR_UNLOCK_BYTES;
	assert.ok(build.feeSats >= signedBytes, 'fee pays at least 1 sat per signed byte');
	assert.ok(build.feeSats <= 2 * signedBytes + MAX_FOLDED_DUST, 'fee is not inflated');
	return { build, tx, genesis };
}

test('FT genesis carries the full supply and no NFT', () => {
	const { build, tx, genesis } = buildAndCheck(spec({ supply: 2_100_000n }));
	assert.equal(genesis.token!.amount, 2_100_000n);
	assert.equal(genesis.token!.nft, undefined);
	assert.equal(genesis.valueSatoshis, 1000n);
	assert.equal(tx.outputs.length, 2);
	assert.equal(tx.outputs[1].valueSatoshis, BigInt(build.changeSats));
	assert.equal(build.feeSats, build.estimatedTxBytes);
});

test('NFT genesis carries the commitment and capability, and no amount', () => {
	// A supply left over from the form must not reach a pure NFT.
	const { genesis } = buildAndCheck(
		spec({ tokenType: 'NFT', supply: 5n, nftCapability: 'minting', nftCommitmentHex: 'c0ffee' })
	);
	assert.equal(genesis.token!.amount, 0n);
	assert.equal(genesis.token!.nft!.capability, 'minting');
	assert.equal(binToHex(genesis.token!.nft!.commitment), 'c0ffee');
});

test('NFT genesis defaults to an immutable NFT with an empty commitment', () => {
	const { genesis } = buildAndCheck(spec({ tokenType: 'NFT' }));
	assert.equal(genesis.token!.nft!.capability, 'none');
	assert.equal(genesis.token!.nft!.commitment.length, 0);
});

test('FT+NFT genesis carries both, at the largest supply and commitment', () => {
	const commitment = 'ab'.repeat(40);
	const { genesis } = buildAndCheck(
		spec({
			tokenType: 'FT+NFT',
			supply: MAX_SUPPLY,
			nftCapability: 'mutable',
			nftCommitmentHex: commitment
		})
	);
	assert.equal(genesis.token!.amount, MAX_SUPPLY);
	assert.equal(genesis.token!.nft!.capability, 'mutable');
	assert.equal(binToHex(genesis.token!.nft!.commitment), commitment);
});

test('a token-aware recipient address gives the same locking script', () => {
	buildAndCheck(spec({ supply: 1n, recipientCashaddr: address('p2pkhWithTokens') }));
});

test('extra inputs add to the change and never move the category', () => {
	const extra = { txid: '77'.repeat(32), vout: 3, valueSats: 50_000 };
	const { build, tx } = buildAndCheck(
		spec({ outpointSatoshis: 1000, supply: 1n, extraInputs: [extra] })
	);
	assert.equal(tx.inputs.length, 2);
	assert.equal(binToHex(tx.inputs[1].outpointTransactionHash), extra.txid);
	assert.equal(tx.inputs[1].outpointIndex, 3);
	assert.equal(build.changeSats, 51_000 - 1000 - build.feeSats);
	assert.equal(tx.outputs[1].valueSatoshis, BigInt(build.changeSats));
});

test('change under 546 sats goes to the fee; 546 sats is paid out', () => {
	const fee = buildGenesisTx(spec({ supply: 1n })).estimatedTxBytes;

	const dust = buildAndCheck(spec({ supply: 1n, outpointSatoshis: 1000 + fee + 545 }));
	assert.equal(dust.tx.outputs.length, 1);
	assert.equal(dust.build.changeSats, 0);
	assert.equal(dust.build.feeSats, fee + 545);

	const paid = buildAndCheck(spec({ supply: 1n, outpointSatoshis: 1000 + fee + 546 }));
	assert.equal(paid.tx.outputs[1].valueSatoshis, 546n);
	assert.equal(paid.build.feeSats, fee);

	assert.throws(
		() => buildGenesisTx(spec({ supply: 1n, outpointSatoshis: 1000 + fee - 1 })),
		/too small to cover/
	);
});

test('invalid specs are refused', () => {
	const bad: Array<[Partial<GenesisSpec>, RegExp]> = [
		[{ supply: undefined }, /positive BigInt/],
		[{ supply: 0n }, /positive BigInt/],
		[{ supply: MAX_SUPPLY + 1n }, /exceeds CashTokens max/],
		[{ tokenType: 'NFT', nftCommitmentHex: 'zz' }, /must be hex/],
		[{ tokenType: 'NFT', nftCommitmentHex: 'ab'.repeat(41) }, /max 40 bytes/],
		[{ supply: 1n, outpointTxid: 'abc' }, /64-char hex/],
		[{ supply: 1n, recipientCashaddr: 'bitcoincash:nope' }, /decode failed/]
	];
	for (const [over, message] of bad) {
		assert.throws(() => buildGenesisTx(spec(over)), message);
	}
});
