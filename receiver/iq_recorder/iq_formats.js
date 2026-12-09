/*
 * IQ Recorder for OpenWebRX+
 * The synchronized stereo framing follows libcsdr's StereoAdpcmEncoder.
 */

const FRAME_BYTES = 4;
const ADPCM_SYNC_HEADER = 12;
// csdr writes an initial pair and 1000 further pairs between sync headers.
const ADPCM_BLOCK_BYTES = 2002;
const INDEX_ADJUST = [-1, -1, -1, -1, 2, 4, 6, 8];
const STEP_SIZE = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37,
    41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173,
    190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
    6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289,
    16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function writeAscii(bytes, offset, label) {
    for (let i = 0; i < label.length; i++) bytes[offset + i] = label.charCodeAt(i);
}

export class StereoAdpcmDecoder {
    constructor() {
        this.index = [0, 0];
        this.predictor = [0, 0];
        this.pending = new Uint8Array(0);
        this.remaining = 0;
        this.synced = false;
    }

    decode(payload) {
        let bytes = payload;
        if (this.pending.length) {
            bytes = new Uint8Array(this.pending.length + payload.length);
            bytes.set(this.pending);
            bytes.set(payload, this.pending.length);
        }

        // Two encoded bytes contain two I/Q pairs, eight bytes after decoding.
        const output = new Int16Array(bytes.length * 2);
        const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;
        let written = 0;

        while (offset < bytes.length) {
            if (this.remaining === 0) {
                if (offset + ADPCM_SYNC_HEADER > bytes.length) break;
                const sync = input.getUint32(offset) === 0x53594e43; // SYNC
                const indexI = input.getUint16(offset + 4, true);
                const indexQ = input.getUint16(offset + 8, true);
                if (!sync || indexI >= STEP_SIZE.length || indexQ >= STEP_SIZE.length) {
                    if (this.synced) throw new Error("ADPCM stream lost synchronization.");
                    offset++;
                    continue;
                }

                this.index[0] = indexI;
                this.index[1] = indexQ;
                this.predictor[0] = input.getInt16(offset + 6, true);
                this.predictor[1] = input.getInt16(offset + 10, true);
                this.remaining = ADPCM_BLOCK_BYTES;
                this.synced = true;
                offset += ADPCM_SYNC_HEADER;
            } else {
                if (offset + 2 > bytes.length) break;
                const i = bytes[offset];
                const q = bytes[offset + 1];
                output[written++] = this.decodeSample(i & 15, 0);
                output[written++] = this.decodeSample(q & 15, 1);
                output[written++] = this.decodeSample(i >>> 4, 0);
                output[written++] = this.decodeSample(q >>> 4, 1);
                offset += 2;
                this.remaining -= 2;
            }
        }

        this.pending = bytes.slice(offset);
        const samples = output.subarray(0, written);
        if (littleEndian) return new Uint8Array(samples.buffer, 0, samples.byteLength);

        const pcm = new Uint8Array(samples.byteLength);
        const view = new DataView(pcm.buffer);
        for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
        return pcm;
    }

    decodeSample(nibble, channel) {
        const step = STEP_SIZE[this.index[channel]];
        let change = step >>> 3;
        if (nibble & 4) change += step;
        if (nibble & 2) change += step >>> 1;
        if (nibble & 1) change += step >>> 2;
        if (nibble & 8) change = -change;
        const sample = Math.max(-32768, Math.min(32767, this.predictor[channel] + change));
        this.predictor[channel] = sample;
        this.index[channel] = Math.max(0, Math.min(88, this.index[channel] + INDEX_ADJUST[nibble & 7]));
        return sample;
    }
}

function writeSystemTime(view, offset, date) {
    const fields = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDay(),
        date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(),
        date.getUTCMilliseconds()];
    fields.forEach((value, index) => view.setUint16(offset + index * 2, value, true));
}

export function wavHeader(recording) {
    const { byteLength, sampleRate, frequency, halfWidth, startedAt } = recording;
    // 32-bit CenterFreq is part of the SpectraVue auxi layout. For higher
    // bands the exact frequency is still in the filename and SigMF.
    const auxSize = frequency <= 0xffffffff ? 68 : 0;
    const headerSize = 44 + (auxSize ? 8 + auxSize : 0);
    const bytes = new Uint8Array(headerSize);
    const view = new DataView(bytes.buffer);
    writeAscii(bytes, 0, "RIFF");
    view.setUint32(4, headerSize - 8 + byteLength, true);
    writeAscii(bytes, 8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 2, true); // I then Q
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * FRAME_BYTES, true);
    view.setUint16(32, FRAME_BYTES, true);
    view.setUint16(34, 16, true);

    if (auxSize) {
        writeAscii(bytes, 36, "auxi");
        view.setUint32(40, auxSize, true);
        writeSystemTime(view, 44, startedAt);
        writeSystemTime(view, 60, new Date(startedAt.getTime() + byteLength * 1000 / (FRAME_BYTES * sampleRate)));
        view.setUint32(76, frequency, true);
        view.setUint32(88, 2 * halfWidth, true);
    }
    writeAscii(bytes, headerSize - 8, "data");
    view.setUint32(headerSize - 4, byteLength, true);
    return bytes;
}

export function sigmfMetadata(recording) {
    const { byteLength, sampleRate, frequency, halfWidth, startedAt, compression } = recording;
    const description = compression === "adpcm"
        ? "OpenWebRX+ IQ capture. The receiver transmitted IQ using lossy IMA ADPCM."
        : "OpenWebRX+ IQ capture. Interleaved 16-bit I/Q as received from the server.";
    return {
        global: {
            "core:version": "1.2.5",
            "core:datatype": "ci16_le",
            "core:sample_rate": sampleRate,
            "core:recorder": "OpenWebRX+ IQ Recorder",
            "core:description": `${description} UTC start time is the browser's first retained sample arrival.`,
        },
        captures: [{
            "core:sample_start": 0,
            "core:frequency": frequency,
            "core:datetime": startedAt.toISOString(),
        }],
        annotations: [{
            "core:sample_start": 0,
            "core:sample_count": byteLength / FRAME_BYTES,
            "core:freq_lower_edge": frequency - halfWidth,
            "core:freq_upper_edge": frequency + halfWidth,
            "core:label": "Selected IQ filter passband",
        }],
    };
}
