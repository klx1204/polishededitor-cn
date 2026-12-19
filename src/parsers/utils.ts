import charmap from '$data/charmap.json';
import charmapZh from '$data/i18n/charmap-zh.json';

const ZH_UNKNOWN = '\uE000'; // unknown two-byte glyph, followed by 4 hex digits
const ZH_UNKNOWN_BYTE = '\uE001'; // unknown single GSC byte, followed by 2 hex digits
const ZH_RAW_PAIR = '\uE002'; // verbatim stored 7-bit box pair, followed by 4 hex digits

// Chinese text is variable-length: two-byte glyph codes (page byte + glyph byte)
// or single-byte GSC characters (digits, Latin letters, symbols). Terminator 0x53.
const ZH_TERMINATOR = 0x53;
const ZH_SPACE = 0x7f;
const ZH_CHECKSUM_SPACE = 0x7a; // 0xFA with checksum bit stripped
const ZH_CHECKSUM_TERMINATOR = 0x7b; // 0xFB with checksum bit stripped
const ZH_CHECKSUM_ZERO = 0x7c; // 0xFC with checksum bit stripped
const ZH_PAGE_MIN = 0x0f;
const ZH_PAGE_MAX = 0x2e;
// Old/other tools stored boxed names with page bytes shifted by +0x36 and a
// literal 0x53 terminator. The game itself does not use this layout.
const ZH_LEGACY_BOX_OFFSET = 0x36;

const zhCodeToChar = new Map<number, string>();
const zhCharToCode = new Map<string, number>();
for (const [hex, char] of Object.entries(charmapZh as Record<string, string>)) {
	const code = parseInt(hex, 16);
	zhCodeToChar.set(code, char);
	// Prefer ordinary 2-byte codes when writing. Skip combined glyphs (PP/HP) and
	// codes whose low byte collides with the 0x53 terminator.
	if (code > 0x4000 || (code & 0xff) === 0x53) continue;
	if (!zhCharToCode.has(char)) zhCharToCode.set(char, code);
}

// Single-byte GSC characters (0x80-0xFF) used for digits, Latin letters, symbols.
const singleByteToChar = new Map<number, string>();
const charToSingleByte = new Map<string, number>();
for (const [hex, char] of Object.entries(charmap as Record<string, string>)) {
	const code = parseInt(hex, 16);
	if (code < 0x80 || code > 0xff || typeof char !== 'string' || char.length !== 1) continue;
	if (!singleByteToChar.has(code)) singleByteToChar.set(code, char);
	if (!charToSingleByte.has(char)) charToSingleByte.set(char, code);
}

export const chineseCharMap = charmapZh as Record<string, string>;
export const chineseCodes = zhCodeToChar;

/** True if a standalone character can be encoded in the Chinese name table. */
export function isChineseChar(char: string): boolean {
	return zhCharToCode.has(char);
}

/** True if a standalone character can be encoded as a single GSC byte. */
export function isSingleByteChar(char: string): boolean {
	return charToSingleByte.has(char);
}

/** True if a parsed name contains Chinese characters or preserved unknown bytes. */
export function hasChineseName(name: string[]): boolean {
	return name.some(
		(ch) =>
			ch.startsWith(ZH_UNKNOWN) ||
			ch.startsWith(ZH_UNKNOWN_BYTE) ||
			ch.startsWith(ZH_RAW_PAIR) ||
			zhCharToCode.has(ch) ||
			/[\u3400-\u9fff]/.test(ch)
	);
}

/** Render a name array for display, hiding private-use unknown-code tokens. */
export function displayName(name: string[]): string {
	return name
		.map((ch) =>
			ch.startsWith(ZH_RAW_PAIR) || ch.startsWith(ZH_UNKNOWN)
				? '〔?〕'
				: ch.startsWith(ZH_UNKNOWN_BYTE)
					? '?'
					: ch
		)
		.join('');
}

// ---------------------------------------------------------------------------
// Plain names (player, rival, party, box names): no checksum bits.
// ---------------------------------------------------------------------------

function readPlainChineseString(file: Uint8Array, address: number, length: number): string[] {
	const name: string[] = [];
	let i = 0;
	while (i < length) {
		const byte = file[address + i];
		if (byte === 0x00 || byte === 0xff || byte === ZH_TERMINATOR) break;
		if (byte === ZH_SPACE) {
			name.push(' ');
			i++;
			continue;
		}
		if (byte >= ZH_PAGE_MIN && byte <= ZH_PAGE_MAX && i + 1 < length) {
			const low = file[address + i + 1] & 0xff;
			// Ordinary Chinese glyphs use a low byte >= 0x80; single-byte GSC
			// characters (digits/Latin) are stored below 0x80 and must not be
			// swallowed as Chinese low bytes.
			if (low >= 0x80) {
				const code = (byte << 8) | low;
				const char = zhCodeToChar.get(code);
				name.push(char ?? `${ZH_UNKNOWN}${code.toString(16).toUpperCase().padStart(4, '0')}`);
				i += 2;
				continue;
			}
		}
		const char = singleByteToChar.get(byte);
		if (char !== undefined) {
			name.push(char);
		} else {
			name.push(`${ZH_UNKNOWN_BYTE}${byte.toString(16).toUpperCase().padStart(2, '0')}`);
		}
		i++;
	}
	return name;
}

// ---------------------------------------------------------------------------
// New Box names: every stored byte is 7-bit; its MSB is a checksum bit.
//
// The Chinese ROM encodes each in-game byte before storing it:
//   0x00 -> 0x7c, 0x0a..0x29 -> +0x36, 0x2a..0x39 -> +0x40,
//   0x3a..0x3c -> +0x43, 0x53 -> 0x7b, 0x7f -> 0x7a, other bytes -> & 0x7f.
// Decoding is the inverse, except that bytes following a decoded high byte are
// restored as (stored | 0x80) directly (the game's pairing flag).
//
// Older saves/tools instead used page + 0x36 for every glyph and 0x53 as the
// terminator. That layout is not what the game's DecodeTempMon understands for
// page bytes >= 0x2a, which is why such names appear garbled in-game.
// ---------------------------------------------------------------------------

function encodeBoxByte(value: number): number {
	const a = value & 0xff;
	if (a === 0x00) return 0x7c;
	if (a >= 0x0a && a <= 0x29) return a + 0x36;
	if (a >= 0x2a && a <= 0x39) return a + 0x40;
	if (a >= 0x3a && a <= 0x3c) return a + 0x43;
	if (a >= 0x3d && a <= 0x47) return 0x1e;
	if (a === 0x53) return 0x7b;
	if (a === 0x7f) return 0x7a;
	return a & 0x7f;
}

function decodeBoxHighByte(stored: number, legacy: boolean): number | undefined {
	const s = stored & 0x7f;
	if (legacy) {
		if (s >= 0x45 && s <= 0x69) return s - ZH_LEGACY_BOX_OFFSET;
		return undefined;
	}
	if (s >= 0x40 && s <= 0x5f) return s - 0x36;
	if (s >= 0x6a && s <= 0x79) return s - 0x40;
	if (s >= 0x7d && s <= 0x7f) return s - 0x43;
	return undefined;
}

type BoxNameEncoding = 'correct' | 'legacy' | 'none';

function legacyPairCode(rawHi: number, rawLo: number): number | undefined {
	if (rawHi < 0x45 || rawHi > 0x69 || rawLo >= 0x7a) return undefined;
	const hi = rawHi - ZH_LEGACY_BOX_OFFSET;
	if (hi < ZH_PAGE_MIN || hi > 0x33) return undefined;
	return (hi << 8) | (rawLo | 0x80);
}

function detectBoxNameEncoding(file: Uint8Array, address: number, length: number): BoxNameEncoding {
	if (address + 1 >= file.length) return 'none';
	let legacyOnly = false;
	let legacyTerminator = false;
	let correct = false;
	for (let i = 0; i < length; ) {
		const raw = file[address + i] & 0x7f;
		if (raw === ZH_CHECKSUM_TERMINATOR) break;
		if (raw === ZH_CHECKSUM_SPACE || raw === ZH_CHECKSUM_ZERO) {
			i++;
			continue;
		}
		const next = i + 1 < length ? file[address + i + 1] & 0x7f : 0x7b;
		if (raw === ZH_TERMINATOR) {
			// 0x53 is the legacy terminator when followed by padding; in the real
			// box encoding it can be a page byte (0x1d) followed by a low byte.
			if (next >= 0x7a) {
				legacyTerminator = true;
				break;
			}
		}
		if (raw >= 0x60 && raw <= 0x69 && next < 0x7a) {
			// 0x60..0x69 is never a valid page in the game's real encoding.
			legacyOnly = true;
			i += 2;
			continue;
		}
		const hi = decodeBoxHighByte(raw, false);
		if (hi !== undefined && next < 0x7a) {
			const code = (hi << 8) | (next | 0x80);
			if (zhCodeToChar.has(code) || raw >= 0x6a) {
				correct = true;
				i += 2;
				continue;
			}
		}
		i++;
	}
	if (legacyOnly || legacyTerminator) return 'legacy';
	if (correct) return 'correct';
	return 'none';
}

function readBoxChineseString(
	file: Uint8Array,
	address: number,
	length: number,
	legacy: boolean
): string[] {
	const name: string[] = [];
	for (let i = 0; i < length; ) {
		const raw = file[address + i] & 0x7f;
		if (raw === ZH_CHECKSUM_TERMINATOR) break;
		const next = i + 1 < length ? file[address + i + 1] & 0x7f : 0x7b;
		if (legacy && raw === ZH_TERMINATOR && next >= 0x7a) break;
		if (raw === ZH_CHECKSUM_SPACE) {
			name.push(' ');
			i++;
			continue;
		}
		if (raw === ZH_CHECKSUM_ZERO) {
			name.push('0');
			i++;
			continue;
		}
		if (legacy) {
			const code = legacyPairCode(raw, next);
			if (code !== undefined) {
				const char = zhCodeToChar.get(code);
				name.push(char ?? `${ZH_UNKNOWN}${code.toString(16).toUpperCase().padStart(4, '0')}`);
				i += 2;
				continue;
			}
		} else {
			const hi = decodeBoxHighByte(raw, false);
			if (hi !== undefined && next < 0x7a) {
				let code = (hi << 8) | (next | 0x80);
				let char = zhCodeToChar.get(code);
				if (char === undefined) {
					const alt = (hi << 8) | next;
					char = zhCodeToChar.get(alt);
					if (char !== undefined) code = alt;
				}
				if (char !== undefined) {
					name.push(char);
				} else {
					name.push(
						`${ZH_RAW_PAIR}${((raw << 8) | next).toString(16).toUpperCase().padStart(4, '0')}`
					);
				}
				i += 2;
				continue;
			}
		}

		const char = singleByteToChar.get(raw | 0x80);
		if (char !== undefined) {
			name.push(char);
		} else {
			name.push(`${ZH_UNKNOWN_BYTE}${(raw | 0x80).toString(16).toUpperCase().padStart(2, '0')}`);
		}
		i++;
	}
	return name;
}

function writeBoxChineseString(
	file: Uint8Array,
	address: number,
	length: number,
	name: string[]
): void {
	const bytes: number[] = [];
	for (const ch of name) {
		if (ch.startsWith(ZH_RAW_PAIR)) {
			const pair = parseInt(ch.slice(ZH_RAW_PAIR.length), 16);
			if (bytes.length + 2 > length) break;
			bytes.push((pair >> 8) & 0x7f, pair & 0x7f);
			continue;
		}
		if (ch.startsWith(ZH_UNKNOWN_BYTE)) {
			const gsc = parseInt(ch.slice(ZH_UNKNOWN_BYTE.length), 16);
			if (bytes.length + 1 > length) break;
			bytes.push(encodeBoxByte(gsc));
			continue;
		}
		let code: number | undefined;
		if (ch.startsWith(ZH_UNKNOWN)) {
			code = parseInt(ch.slice(ZH_UNKNOWN.length), 16);
		} else {
			code = zhCharToCode.get(ch);
		}
		if (code !== undefined && code > 0xff) {
			if (bytes.length + 2 > length) break;
			bytes.push(encodeBoxByte(code >> 8), encodeBoxByte(code & 0xff));
			continue;
		}
		const single = code ?? charToSingleByte.get(ch);
		if (single === undefined) continue;
		if (bytes.length + 1 > length) break;
		bytes.push(encodeBoxByte(single));
	}
	while (bytes.length < length) bytes.push(ZH_CHECKSUM_TERMINATOR);
	for (let i = 0; i < length; i++) file[address + i] = bytes[i] ?? ZH_CHECKSUM_TERMINATOR;
}

// ---------------------------------------------------------------------------
// English fallback
// ---------------------------------------------------------------------------

function readEnglishString(
	file: Uint8Array,
	address: number,
	length: number,
	hasChecksum: boolean
): string[] {
	const name = [];
	for (let i = 0; i < length; i++) {
		let byte = file[address + i];
		if (hasChecksum) byte |= 0x80;
		if (byte === 0x53 || byte === 0xfb) break;
		if (byte === 0x7f || byte === 0xfa) {
			name.push(' ');
			continue;
		}
		if (byte === 0 || byte === 0xfc) {
			name.push('0');
			continue;
		}
		name.push(charmap[byte.toString(16).toUpperCase() as keyof typeof charmap] ?? '?');
	}
	return name;
}

function looksChinese(name: string[]): boolean {
	let known = 0;
	let unknown = 0;
	for (const ch of name) {
		if (zhCharToCode.has(ch)) known++;
		else if (ch.startsWith(ZH_UNKNOWN) || ch.startsWith(ZH_RAW_PAIR)) unknown++;
	}
	return known > 0 || unknown >= 2;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

export function retrieve(file: Uint8Array, address: number, bytes: number): number {
	let result = 0;
	for (let i = 0; i < bytes; i++) {
		result = (result << 8) | file[address + i];
	}
	return result;
}

export function insert(file: Uint8Array, address: number, bytes: number, x: number): Uint8Array {
	for (let i = 0; i < bytes; i++) {
		file[address + i] = (x >> ((bytes - i - 1) * 8)) & 0xff;
	}
	return file;
}

export function readString(
	file: Uint8Array,
	address: number,
	length: number,
	hasChecksum: boolean
): string[] {
	if (hasChecksum) {
		const encoding = detectBoxNameEncoding(file, address, length);
		if (encoding !== 'none') {
			return readBoxChineseString(file, address, length, encoding === 'legacy');
		}
		return readEnglishString(file, address, length, hasChecksum);
	}
	const chinese = readPlainChineseString(file, address, length);
	if (looksChinese(chinese)) return chinese;
	return readEnglishString(file, address, length, hasChecksum);
}

function writePlainChineseString(
	file: Uint8Array,
	address: number,
	length: number,
	name: string[],
	padByte: number
): void {
	const keepBytes = name.some((ch) => ch.startsWith(ZH_UNKNOWN_BYTE));
	const limit = keepBytes ? length : length - 1;
	const bytes: number[] = [];
	for (const ch of name) {
		if (ch.startsWith(ZH_UNKNOWN_BYTE)) {
			if (bytes.length + 1 > limit) break;
			bytes.push(parseInt(ch.slice(ZH_UNKNOWN_BYTE.length), 16));
			continue;
		}
		let code: number | undefined;
		if (ch.startsWith(ZH_UNKNOWN)) {
			code = parseInt(ch.slice(ZH_UNKNOWN.length), 16);
		} else {
			code = zhCharToCode.get(ch);
		}
		if (code !== undefined && code > 0xff) {
			if (bytes.length + 2 > limit) break;
			bytes.push(code >> 8, code & 0xff);
			continue;
		}
		const single = code ?? charToSingleByte.get(ch);
		if (single === undefined) continue;
		if (bytes.length + 1 > limit) break;
		bytes.push(single);
	}
	if (!keepBytes) bytes.push(ZH_TERMINATOR);
	for (let i = bytes.length; i < length; i++) bytes.push(padByte);
	for (let i = 0; i < length; i++) file[address + i] = bytes[i];
}

export function writeString(
	file: Uint8Array,
	address: number,
	length: number,
	name: string[],
	hasChecksum: boolean,
	padByte = hasChecksum ? 0xfb : 0x53
): Uint8Array {
	// Leave untouched names byte-for-byte identical. This preserves the exact
	// terminator/padding style (and therefore the box Pokémon checksum) when the
	// user edits some other field of the same Pokémon.
	const current = readString(file, address, length, hasChecksum);
	const unchanged = current.length === name.length && current.every((char, i) => char === name[i]);
	const legacyBox = hasChecksum && detectBoxNameEncoding(file, address, length) === 'legacy';
	if (unchanged && !legacyBox) return file;

	if (hasChineseName(name)) {
		// Old legacy box names are always rewritten into the game's real encoding.
		if (hasChecksum) writeBoxChineseString(file, address, length, name);
		else writePlainChineseString(file, address, length, name, padByte);
		return file;
	}

	for (let i = 0; i < name.length; i++) {
		if (name[i] === ' ') {
			file[address + i] = hasChecksum ? 0xfa : 0x7f;
			continue;
		}
		if (name[i] === '0' && hasChecksum) {
			file[address + i] = 0xfc;
			continue;
		}
		file[address + i] = parseInt(
			Object.keys(charmap).find((c) => charmap[c as keyof typeof charmap] === name[i]) ?? '53',
			16
		);
	}
	if (length === name.length) return file;
	const englishPad = hasChecksum ? 0xfb : 0x53;
	file[address + name.length] = englishPad;
	for (let i = name.length + 1; i < length; i++) {
		file[address + i] = englishPad;
	}
	return file;
}
