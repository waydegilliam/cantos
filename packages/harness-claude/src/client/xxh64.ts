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
	const lo = readU32LE(data, offset)
	const hi = readU32LE(data, offset + 4)
	return lo | (hi << 32n)
}

function round(acc: bigint, input: bigint): bigint {
	let next = u64(acc + u64(input * PRIME64_2))
	next = rotl64(next, 31n)
	return u64(next * PRIME64_1)
}

function mergeRound(acc: bigint, val: bigint): bigint {
	const folded = round(0n, val)
	let next = u64(acc ^ folded)
	next = u64(next * PRIME64_1)
	return u64(next + PRIME64_4)
}

/** Pure-TypeScript XXH64 hash matching xxHash64 reference specification. */
function xxh64(data: Uint8Array, seed = 0n): bigint {
	const len = data.length
	let pos = 0
	let h64 = 0n

	if (len >= 32) {
		const limit = len - 32
		let v1 = u64(seed + PRIME64_1 + PRIME64_2)
		let v2 = u64(seed + PRIME64_2)
		let v3 = u64(seed)
		let v4 = u64(seed - PRIME64_1)

		while (pos <= limit) {
			v1 = round(v1, readU64LE(data, pos))
			v2 = round(v2, readU64LE(data, pos + 8))
			v3 = round(v3, readU64LE(data, pos + 16))
			v4 = round(v4, readU64LE(data, pos + 24))
			pos += 32
		}

		h64 = u64(rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n))
		h64 = mergeRound(h64, v1)
		h64 = mergeRound(h64, v2)
		h64 = mergeRound(h64, v3)
		h64 = mergeRound(h64, v4)
	} else {
		h64 = u64(seed + PRIME64_5)
	}

	h64 = u64(h64 + BigInt(len))

	while (pos + 8 <= len) {
		const k1 = round(0n, readU64LE(data, pos))
		h64 = u64(h64 ^ k1)
		h64 = u64(rotl64(h64, 27n) * PRIME64_1 + PRIME64_4)
		pos += 8
	}

	if (pos + 4 <= len) {
		h64 = u64(h64 ^ u64(readU32LE(data, pos) * PRIME64_1))
		h64 = u64(rotl64(h64, 23n) * PRIME64_2 + PRIME64_3)
		pos += 4
	}

	while (pos < len) {
		h64 = u64(h64 ^ u64(BigInt(data[pos] ?? 0) * PRIME64_5))
		h64 = u64(rotl64(h64, 11n) * PRIME64_1)
		pos += 1
	}

	h64 = u64(h64 ^ (h64 >> 33n))
	h64 = u64(h64 * PRIME64_2)
	h64 = u64(h64 ^ (h64 >> 29n))
	h64 = u64(h64 * PRIME64_3)
	h64 = u64(h64 ^ (h64 >> 32n))
	return h64
}

export { xxh64 }
