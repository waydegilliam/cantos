const PRIME64_1 = 0x9e_37_79_b1_85_eb_ca_87n
const PRIME64_2 = 0xc2_b2_ae_3d_27_d4_eb_4fn
const PRIME64_3 = 0x16_56_67_b1_9e_37_79_f9n
const PRIME64_4 = 0x85_eb_ca_77_c2_b2_ae_63n
const PRIME64_5 = 0x27_d4_eb_2f_16_56_67_c5n

function u64(value: bigint): bigint {
	return BigInt.asUintN(64, value)
}

function rotl64(value: bigint, bits: bigint): bigint {
	return u64((value << bits) | (value >> (64n - bits)))
}

function round(acc: bigint, input: bigint): bigint {
	const added = u64(acc + u64(input * PRIME64_2))
	return u64(rotl64(added, 31n) * PRIME64_1)
}

function mergeRound(acc: bigint, val: bigint): bigint {
	const mixed = u64(acc ^ round(0n, val))
	return u64(u64(mixed * PRIME64_1) + PRIME64_4)
}

function processStripes(view: DataView, seed: bigint): { h64: bigint; pos: number } {
	const limit = view.byteLength - 32
	const lanes: [bigint, bigint, bigint, bigint] = [
		u64(seed + PRIME64_1 + PRIME64_2),
		u64(seed + PRIME64_2),
		u64(seed),
		u64(seed - PRIME64_1)
	]
	let pos = 0
	while (pos <= limit) {
		lanes[0] = round(lanes[0], view.getBigUint64(pos, true))
		lanes[1] = round(lanes[1], view.getBigUint64(pos + 8, true))
		lanes[2] = round(lanes[2], view.getBigUint64(pos + 16, true))
		lanes[3] = round(lanes[3], view.getBigUint64(pos + 24, true))
		pos += 32
	}
	let h64 = u64(rotl64(lanes[0], 1n) + rotl64(lanes[1], 7n) + rotl64(lanes[2], 12n) + rotl64(lanes[3], 18n))
	for (const lane of lanes) {
		h64 = mergeRound(h64, lane)
	}
	return { h64, pos }
}

function processTail(view: DataView, startPos: number, initial: bigint): bigint {
	let pos = startPos
	let h64 = initial
	while (pos + 8 <= view.byteLength) {
		const k1 = round(0n, view.getBigUint64(pos, true))
		h64 = u64(rotl64(u64(h64 ^ k1), 27n) * PRIME64_1 + PRIME64_4)
		pos += 8
	}
	if (pos + 4 <= view.byteLength) {
		const k1 = u64(BigInt(view.getUint32(pos, true)) * PRIME64_1)
		h64 = u64(rotl64(u64(h64 ^ k1), 23n) * PRIME64_2 + PRIME64_3)
		pos += 4
	}
	while (pos < view.byteLength) {
		const k1 = u64(BigInt(view.getUint8(pos)) * PRIME64_5)
		h64 = u64(rotl64(u64(h64 ^ k1), 11n) * PRIME64_1)
		pos += 1
	}
	return h64
}

/**
 * Computes an unsigned 64-bit XXH64 hash matching the xxHash64 specification.
 *
 * Implemented in pure TypeScript with `BigInt` and `DataView` so `harness-claude`
 * can compute the subscription wire `cch` checksum with zero native dependencies.
 */
function xxh64(data: Uint8Array, seed = 0n): bigint {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
	const { h64, pos } = view.byteLength >= 32 ? processStripes(view, seed) : { h64: u64(seed + PRIME64_5), pos: 0 }
	let hash = processTail(view, pos, u64(h64 + BigInt(view.byteLength)))
	hash = u64(u64(hash ^ (hash >> 33n)) * PRIME64_2)
	hash = u64(u64(hash ^ (hash >> 29n)) * PRIME64_3)
	return u64(hash ^ (hash >> 32n))
}

export { xxh64 }
