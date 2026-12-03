const PRIME64_1 = 0x9e_37_79_b1_85_eb_ca_87n
const PRIME64_2 = 0xc2_b2_ae_3d_27_d4_eb_4fn
const PRIME64_3 = 0x16_56_67_b1_9e_37_79_f9n
const PRIME64_4 = 0x85_eb_ca_77_c2_b2_ae_63n
const PRIME64_5 = 0x27_d4_eb_2f_16_56_67_c5n
const MASK64 = 0xff_ff_ff_ff_ff_ff_ff_ffn

function u64(value: bigint): bigint {
	return value & MASK64
}

function rotl64(value: bigint, bits: bigint): bigint {
	return u64((value << bits) | (value >> (64n - bits)))
}

function readU32LE(data: Uint8Array, offset: number): bigint {
	const b0 = BigInt(data[offset] ?? 0)
	const b1 = BigInt(data[offset + 1] ?? 0)
	const b2 = BigInt(data[offset + 2] ?? 0)
	const b3 = BigInt(data[offset + 3] ?? 0)
	return b0 | (b1 << 8n) | (b2 << 16n) | (b3 << 24n)
}

function readU64LE(data: Uint8Array, offset: number): bigint {
	return readU32LE(data, offset) | (readU32LE(data, offset + 4) << 32n)
}

function round(acc: bigint, input: bigint): bigint {
	const next = rotl64(u64(acc + u64(input * PRIME64_2)), 31n)
	return u64(next * PRIME64_1)
}

function mergeRound(acc: bigint, val: bigint): bigint {
	const next = u64(u64(acc ^ round(0n, val)) * PRIME64_1)
	return u64(next + PRIME64_4)
}

function foldLanes(lanes: readonly [bigint, bigint, bigint, bigint]): bigint {
	let h64 = u64(rotl64(lanes[0], 1n) + rotl64(lanes[1], 7n) + rotl64(lanes[2], 12n) + rotl64(lanes[3], 18n))
	for (const lane of lanes) {
		h64 = mergeRound(h64, lane)
	}
	return h64
}

function processStripes(data: Uint8Array, seed: bigint): { h64: bigint; pos: number } {
	const limit = data.length - 32
	const lanes: [bigint, bigint, bigint, bigint] = [
		u64(seed + PRIME64_1 + PRIME64_2),
		u64(seed + PRIME64_2),
		u64(seed),
		u64(seed - PRIME64_1)
	]
	let pos = 0
	while (pos <= limit) {
		lanes[0] = round(lanes[0], readU64LE(data, pos))
		lanes[1] = round(lanes[1], readU64LE(data, pos + 8))
		lanes[2] = round(lanes[2], readU64LE(data, pos + 16))
		lanes[3] = round(lanes[3], readU64LE(data, pos + 24))
		pos += 32
	}
	return { h64: foldLanes(lanes), pos }
}

function mixU64Tail(h64: bigint, value: bigint): bigint {
	const xored = u64(h64 ^ round(0n, value))
	return u64(rotl64(xored, 27n) * PRIME64_1 + PRIME64_4)
}

function mixU32Tail(h64: bigint, value: bigint): bigint {
	const xored = u64(h64 ^ u64(value * PRIME64_1))
	return u64(rotl64(xored, 23n) * PRIME64_2 + PRIME64_3)
}

function mixByteTail(h64: bigint, byte: number): bigint {
	const xored = u64(h64 ^ u64(BigInt(byte) * PRIME64_5))
	return u64(rotl64(xored, 11n) * PRIME64_1)
}

function processWordTail(data: Uint8Array, startPos: number, initial: bigint): { h64: bigint; pos: number } {
	let pos = startPos
	let h64 = initial
	while (pos + 8 <= data.length) {
		h64 = mixU64Tail(h64, readU64LE(data, pos))
		pos += 8
	}
	if (pos + 4 <= data.length) {
		h64 = mixU32Tail(h64, readU32LE(data, pos))
		pos += 4
	}
	return { h64, pos }
}

function processTail(data: Uint8Array, startPos: number, initial: bigint): bigint {
	let { h64, pos } = processWordTail(data, startPos, initial)
	while (pos < data.length) {
		h64 = mixByteTail(h64, data[pos] ?? 0)
		pos += 1
	}
	return h64
}

function avalanche(initial: bigint): bigint {
	let h64 = u64(u64(initial ^ (initial >> 33n)) * PRIME64_2)
	h64 = u64(u64(h64 ^ (h64 >> 29n)) * PRIME64_3)
	return u64(h64 ^ (h64 >> 32n))
}

/**
 * Computes an unsigned 64-bit XXH64 hash matching the xxHash64 specification.
 *
 * Implemented in pure TypeScript with `BigInt` so `harness-claude` can compute
 * the subscription wire `cch` checksum with zero native addon dependencies.
 */
function xxh64(data: Uint8Array, seed = 0n): bigint {
	const { h64, pos } = data.length >= 32 ? processStripes(data, seed) : { h64: u64(seed + PRIME64_5), pos: 0 }
	const withLength = u64(h64 + BigInt(data.length))
	return avalanche(processTail(data, pos, withLength))
}

export { xxh64 }
