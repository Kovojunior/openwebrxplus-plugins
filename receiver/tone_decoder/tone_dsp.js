/*
 * Browser-side tone detection for OpenWebRX+.
 * Inspired by TOLYANDR's CTCSS Decoder Plugin.
 * DCS format: ETSI TS 103 236, clause 4.2 (Golay word, LSB first, 134.4 bit/s).
 */

import { createNfmEqualizer } from "./nfm_equalizer.js";

const CTCSS_TONES = [
    67.0, 69.3, 71.9, 74.4, 77.0, 79.7, 82.5, 85.4, 88.5, 91.5,
    94.8, 97.4, 100.0, 103.5, 107.2, 110.9, 114.8, 118.8, 123.0, 127.3,
    131.8, 136.5, 141.3, 146.2, 151.4, 156.7, 159.8, 162.2, 165.5, 167.9,
    171.3, 173.8, 177.3, 179.9, 183.5, 186.2, 189.9, 192.8, 196.6, 199.5,
    203.5, 206.5, 210.7, 218.1, 225.7, 229.1, 233.6, 241.8, 250.3, 254.1,
];

// The commonly used 104-code set. Keep the octal digits, including leading zeroes.
const DCS_CODES = `
    023 025 026 031 032 036 043 047 051 053 054 065 071 072 073 074
    114 115 116 122 125 131 132 134 143 145 152 155 156 162 165 172 174
    205 212 223 225 226 243 244 245 246 251 252 255 261 263 265 266 271 274
    306 311 315 325 331 332 343 346 351 356 364 365 371
    411 412 413 423 431 432 445 446 452 454 455 462 464 465 466
    503 506 516 523 526 532 546 565
    606 612 624 627 631 632 654 662 664
    703 712 723 731 732 734 743 754
`.trim().split(/\s+/);

const WORD_BITS = 23;
const WORD_MASK = (1 << WORD_BITS) - 1;
const PHASE_STEPS = 12;
const DCS_BAUD = 134.4;
const CTCSS_PEAK_STEP = 0.8;
const CTCSS_NOISE_OFFSETS = [-9, -6.5, -4, 4, 6.5, 9];
export const CTCSS_HIGHPASS_HZ = 55;
export const CTCSS_LOWPASS_HZ = 270;
export const LOWPASS_HZ = 310;

function encodeDcsWord(code) {
    const data = 0x800 | Number.parseInt(code, 8);
    let remainder = data << 11;
    for (let bit = 22; bit >= 11; bit--) {
        if (remainder & (1 << bit)) remainder ^= 0xc75 << (bit - 11);
    }
    return (remainder << 12) | data;
}

function buildDcsTable() {
    const table = new Map();
    for (const suffix of ["N", "I"]) {
        for (const code of DCS_CODES) {
            let word = encodeDcsWord(code);
            if (suffix === "I") word ^= WORD_MASK;
            const label = `D${code}${suffix}`;
            // A repeating DCS word has no unique starting bit. Rotations can
            // also make different code/polarity labels describe the same signal.
            for (let rotation = 0; rotation < WORD_BITS; rotation++) {
                if (!table.has(word)) table.set(word, []);
                table.get(word).push(label);
                word = (word >>> 1) | ((word & 1) << (WORD_BITS - 1));
            }
        }
    }
    for (const [word, aliases] of table) table.set(word, aliases.join(" / "));
    return table;
}

function coefficient(frequency, sampleRate) {
    return 2 * Math.cos(2 * Math.PI * frequency / sampleRate);
}

function goertzel(samples, coeff) {
    let previous = 0;
    let beforePrevious = 0;
    for (let i = 0; i < samples.length; i++) {
        const current = samples[i] + coeff * previous - beforePrevious;
        beforePrevious = previous;
        previous = current;
    }
    return Math.max(0, previous * previous + beforePrevious * beforePrevious
        - coeff * previous * beforePrevious);
}

class CtcssDetector {
    constructor(length, sampleRate) {
        this.windowed = new Float32Array(length);
        this.hann = Float32Array.from({ length }, (_, i) =>
            0.5 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1)));
        this.tones = CTCSS_TONES.map(tone => ({
            tone,
            center: coefficient(tone, sampleRate),
            left: coefficient(tone - CTCSS_PEAK_STEP, sampleRate),
            right: coefficient(tone + CTCSS_PEAK_STEP, sampleRate),
            noise: CTCSS_NOISE_OFFSETS.map(offset => coefficient(tone + offset, sampleRate)),
        }));
        this.noisePowers = new Float64Array(CTCSS_NOISE_OFFSETS.length);
    }

    detect(input, step) {
        const samples = this.windowed;
        const first = input.length - samples.length * step;
        const recentStart = samples.length - Math.ceil(samples.length / 8);
        let energy = 0;
        let recentEnergy = 0;
        for (let i = 0; i < samples.length; i++) {
            const value = input[first + i * step];
            const tapered = value * this.hann[i];
            samples[i] = tapered;
            energy += tapered * tapered;
            if (i >= recentStart) recentEnergy += value * value;
        }
        if (energy < samples.length * 1e-10
            || recentEnergy < (samples.length - recentStart) * 1e-10) return null;

        let best = 0;
        let second = 0;
        let candidate = null;
        for (const tone of this.tones) {
            const power = goertzel(samples, tone.center);
            if (power > best) {
                second = best;
                best = power;
                candidate = tone;
            } else {
                second = Math.max(second, power);
            }
        }
        // Show a tentative result at a lower threshold. Repeated, stronger
        // matches are required for LOCK and for updating the last result.
        const ratio = best / Math.max(second, 1e-18);
        if (!candidate || ratio < 1.42) return null;

        // Reject peaks between tones, including the ~134.4 Hz DCS turn-off tone.
        const left = goertzel(samples, candidate.left);
        const right = goertzel(samples, candidate.right);
        const curvature = 2 * best - left - right;
        const drift = curvature > 0 ? 0.5 * CTCSS_PEAK_STEP * (right - left) / curvature : Infinity;
        if (Math.abs(drift) > 1.4) return null;

        // A weak tone can stand out from nearby noise even when speech or
        // other parts of the spectrum contain most of the audio energy.
        for (let i = 0; i < candidate.noise.length; i++) {
            this.noisePowers[i] = goertzel(samples, candidate.noise[i]);
        }
        this.noisePowers.sort();
        const noise = 0.5 * (this.noisePowers[2] + this.noisePowers[3]);
        const prominence = best / Math.max(noise, 1e-18);
        if (prominence < 2.5) return null;
        return {
            tone: candidate.tone,
            lockable: ratio >= 1.7 && prominence >= 3.5 && Math.abs(drift) <= 1.05,
            strong: best >= 0.13 * energy * samples.length,
        };
    }
}

export class ToneDetector {
    constructor(inputRate, blockSize, nfmRate = null) {
        // Input is already low-pass filtered by Web Audio. Retain ~2.4 kHz
        // samples here, using the actual AudioContext rate including at 96 kHz.
        this.step = Math.max(1, Math.floor(inputRate / 2400));
        this.sampleRate = inputRate / this.step;
        const length = Math.floor(blockSize / this.step);
        this.samples = new Float32Array(length);
        this.equalizeNfm = createNfmEqualizer(length, this.sampleRate, nfmRate);
        this.equalized = this.equalizeNfm ? new Float32Array(length) : null;
        this.prefix = new Float64Array(length + 1);
        this.ctcss = new CtcssDetector(length, this.sampleRate);
        this.hann = Float32Array.from({ length }, (_, i) =>
            0.5 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1)));
        this.dcsTable = buildDcsTable();
        this.symbols = new Float64Array(WORD_BITS * 3);
    }

    analyzeDcs(input) {
        const samples = this.samples;
        // Align to the recent end of the rolling audio block.
        const first = input.length - samples.length * this.step;
        let sum = 0;
        let recentEnergy = 0;
        const recentStart = Math.max(0, samples.length - Math.round(this.sampleRate * 0.065));
        for (let i = 0; i < samples.length; i++) {
            const value = input[first + i * this.step];
            samples[i] = value;
            sum += value;
            if (i >= recentStart) recentEnergy += value * value;
        }

        const mean = sum / samples.length;
        let energy = 0;
        for (let i = 0; i < samples.length; i++) {
            const tapered = (samples[i] - mean) * this.hann[i];
            energy += tapered * tapered;
        }
        if (energy < samples.length * 1e-10
            || recentEnergy < (samples.length - recentStart) * 1e-10) {
            return null;
        }

        if (this.equalizeNfm) {
            this.equalizeNfm(samples, this.equalized);
            // A short end margin excludes edge ringing from block equalization.
            return this.detectDcs(this.equalized, Math.round(this.sampleRate * 0.018));
        }
        return this.detectDcs(samples);
    }

    analyzeCtcss(input) {
        return this.ctcss.detect(input, this.step);
    }

    detectDcs(samples, margin = 0) {
        for (let i = 0; i < samples.length; i++) this.prefix[i + 1] = this.prefix[i] + samples[i];
        let best = null;
        let bestQuality = 0;
        // Small clock errors may move bit boundaries over the 0.34–0.74 s block.
        for (const baud of [DCS_BAUD, DCS_BAUD - 0.4, DCS_BAUD + 0.4]) {
            const period = this.sampleRate / baud;
            for (let phase = 0; phase < PHASE_STEPS; phase++) {
                const end = samples.length - 1 - margin - period * phase / PHASE_STEPS;
                const count = this.readSymbols(end, period);
                if (count < WORD_BITS + 16) continue;

                // Fold repeated symbols to recover the most recent 23-bit word.
                const center = this.symbolCenter(count);
                let word = 0;
                for (let bit = 0; bit < WORD_BITS; bit++) {
                    let level = this.symbols[bit] - center;
                    if (bit + WORD_BITS < count) {
                        level += this.symbols[bit + WORD_BITS] - center;
                    }
                    if (bit + 2 * WORD_BITS < count) {
                        level += 0.7 * (this.symbols[bit + 2 * WORD_BITS] - center);
                    }
                    if (level > 0) word |= 1 << (WORD_BITS - 1 - bit);
                }
                const aliases = this.dcsTable.get(word);
                if (!aliases) continue;

                // An exact Golay word alone is insufficient. Verify the newest
                // bits against a second occurrence and score the soft decisions.
                const quality = this.checkRepeat(word, center, Math.min(count, 2 * WORD_BITS));
                if (quality > bestQuality) {
                    best = aliases;
                    bestQuality = quality;
                }
            }
        }
        return best;
    }

    readSymbols(end, period) {
        let count = 0;
        // Newest symbol first. Integrate the center of the bit to avoid edges.
        for (let i = 0; i < this.symbols.length; i++) {
            const middle = end - (i + 0.5) * period;
            const low = Math.round(middle - 0.32 * period);
            const high = Math.round(middle + 0.32 * period);
            if (low < 0) break;
            this.symbols[count++] = (this.prefix[high] - this.prefix[low]) / (high - low);
        }
        return count;
    }

    symbolCenter(count) {
        // Codes have unequal counts of zeros and ones. Estimate the midpoint of
        // the two levels rather than using the mean of the symbols.
        let low = Infinity;
        let high = -Infinity;
        for (let i = 0; i < count; i++) {
            low = Math.min(low, this.symbols[i]);
            high = Math.max(high, this.symbols[i]);
        }
        let negative = 0;
        let positive = 0;
        let negativeCount = 0;
        let positiveCount = 0;
        const midpoint = (low + high) / 2;
        for (let i = 0; i < count; i++) {
            const value = this.symbols[i];
            if (value <= midpoint) {
                negative += value;
                negativeCount++;
            } else {
                positive += value;
                positiveCount++;
            }
        }
        return ((negativeCount ? negative / negativeCount : low)
            + (positiveCount ? positive / positiveCount : high)) / 2;
    }

    checkRepeat(word, center, count) {
        let earlyErrors = 0;
        let recentErrors = 0;
        let correlation = 0;
        let energy = 0;
        let recentCorrelation = 0;
        for (let i = 0; i < count; i++) {
            const level = this.symbols[i] - center;
            const sign = word & (1 << (WORD_BITS - 1 - i % WORD_BITS)) ? 1 : -1;
            const signedLevel = sign * level;
            correlation += signedLevel;
            energy += level * level;
            if (i < 9) recentCorrelation += signedLevel;
            if (signedLevel <= 0) {
                if (i < WORD_BITS) recentErrors++;
                else earlyErrors++;
            }
        }

        if (recentErrors > 2 || earlyErrors > 2 || energy === 0) return 0;
        const quality = correlation / Math.sqrt(energy * count);
        const recentLevel = recentCorrelation / 9;
        if (quality < 0.73 || recentLevel < 0.42 * Math.sqrt(energy / count)) return 0;
        return quality;
    }
}
