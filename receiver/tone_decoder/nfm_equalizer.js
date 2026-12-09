/*
This software is part of libcsdr, a set of simple DSP routines for 
Software Defined Radio.

Copyright (c) 2014, Andras Retzler <randras@sdr.hu>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * Neither the name of the copyright holder nor the
      names of its contributors may be used to endorse or promote products
      derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL ANDRAS RETZLER BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

// FIR coefficients from luarvique/csdr 0.18.45 (predefined.h).
// Copied the 79 coefficients used by NfmDeephasis::getFilter.
const NFM_TAPS = {
    11025: [
        0.00113162, 0.000911207, 0.00173815, -0.000341385, -0.000849373, -0.00033066, -0.00290692, -0.00357326,
        -0.0031917, -0.00607078, -0.00659201, -0.00601551, -0.00886603, -0.00880243, -0.00759841, -0.0100344,
        -0.0088993, -0.00664423, -0.00835258, -0.00572919, -0.00214109, -0.00302443, 0.00132902, 0.00627003,
        0.00596494, 0.0120731, 0.0180437, 0.0176243, 0.0253776, 0.0316572, 0.0298485, 0.0393389,
        0.0446019, 0.0389943, 0.0516463, 0.0521951, 0.0350192, 0.0600945, 0.0163128, -0.217526,
        -0.378533, -0.217526, 0.0163128, 0.0600945, 0.0350192, 0.0521951, 0.0516463, 0.0389943,
        0.0446019, 0.0393389, 0.0298485, 0.0316572, 0.0253776, 0.0176243, 0.0180437, 0.0120731,
        0.00596494, 0.00627003, 0.00132902, -0.00302443, -0.00214109, -0.00572919, -0.00835258, -0.00664423,
        -0.0088993, -0.0100344, -0.00759841, -0.00880243, -0.00886603, -0.00601551, -0.00659201, -0.00607078,
        -0.0031917, -0.00357326, -0.00290692, -0.00033066, -0.000849373, -0.000341385, 0.00173815,
    ],
    12000: [
        -0.000797535, -0.00062889, -0.000440927, -0.00285251, -0.00356201, -0.00294376, -0.00520536, -0.00674245,
        -0.00568865, -0.00717659, -0.00925804, -0.007806, -0.00789726, -0.0100409, -0.00829135, -0.00649798,
        -0.00810243, -0.00624269, -0.00234178, -0.00279327, -0.00111539, 0.00475363, 0.00597673, 0.00706616,
        0.0143584, 0.0176202, 0.0175866, 0.0253651, 0.030897, 0.0289982, 0.0359555, 0.044091,
        0.0389462, 0.0431552, 0.0553087, 0.0421578, 0.0378057, 0.0628383, -0.0103318, -0.23323,
        -0.369357, -0.23323, -0.0103318, 0.0628383, 0.0378057, 0.0421578, 0.0553087, 0.0431552,
        0.0389462, 0.044091, 0.0359555, 0.0289982, 0.030897, 0.0253651, 0.0175866, 0.0176202,
        0.0143584, 0.00706616, 0.00597673, 0.00475363, -0.00111539, -0.00279327, -0.00234178, -0.00624269,
        -0.00810243, -0.00649798, -0.00829135, -0.0100409, -0.00789726, -0.007806, -0.00925804, -0.00717659,
        -0.00568865, -0.00674245, -0.00520536, -0.00294376, -0.00356201, -0.00285251, -0.000440927,
    ],
};

function transform(real, imaginary, cosines, sines, inverse) {
    const size = real.length;
    for (let i = 1, reversed = 0; i < size; i++) {
        let bit = size >>> 1;
        while (reversed & bit) {
            reversed ^= bit;
            bit >>>= 1;
        }
        reversed ^= bit;
        if (i < reversed) {
            const r = real[i];
            const q = imaginary[i];
            real[i] = real[reversed];
            imaginary[i] = imaginary[reversed];
            real[reversed] = r;
            imaginary[reversed] = q;
        }
    }

    for (let length = 2; length <= size; length *= 2) {
        const half = length / 2;
        const step = size / length;
        for (let offset = 0; offset < size; offset += length) {
            for (let k = 0; k < half; k++) {
                const a = offset + k;
                const b = a + half;
                const cos = cosines[k * step];
                const sin = sines[k * step] * (inverse ? 1 : -1);
                const r = real[b] * cos - imaginary[b] * sin;
                const q = real[b] * sin + imaginary[b] * cos;
                real[b] = real[a] - r;
                imaginary[b] = imaginary[a] - q;
                real[a] += r;
                imaginary[a] += q;
            }
        }
    }
}

export function createNfmEqualizer(length, sampleRate, receiverRate) {
    // The OpenWebRX+ browser negotiates an output rate <= 12 kHz in NFM.
    // Match csdr's 11.025 kHz fallback for rates just below 12 kHz.
    if (!(receiverRate >= 11025 && receiverRate <= 12000)) return null;
    const taps = NFM_TAPS[receiverRate === 12000 ? 12000 : 11025];

    // Pad the audio block before filtering. Keep a little space at each end
    // for the impulse response of the regularized inverse.
    const size = 2 ** Math.ceil(Math.log2(length + sampleRate * 0.12));
    const offset = (size - length) >>> 1;
    const real = new Float64Array(size);
    const imaginary = new Float64Array(size);
    const gainReal = new Float64Array(size);
    const gainImaginary = new Float64Array(size);
    const cosines = Float64Array.from({ length: size / 2 }, (_, k) => Math.cos(2 * Math.PI * k / size));
    const sines = Float64Array.from({ length: size / 2 }, (_, k) => Math.sin(2 * Math.PI * k / size));

    for (let bin = 1; bin < size; bin++) {
        const frequency = (bin <= size / 2 ? bin : bin - size) * sampleRate / size;
        const magnitude = Math.abs(frequency);
        if (magnitude < 4 || magnitude >= 240) continue;
        const angle = 2 * Math.PI * frequency / receiverRate;
        let r = 0;
        let q = 0;
        for (let k = 0; k < taps.length; k++) {
            // Remove the bulk delay. Keep the remaining phase response.
            // csdr multiplies taps against oldest-to-newest input samples.
            const phase = angle * ((taps.length - 1) / 2 - k);
            r += taps[k] * Math.cos(phase);
            q -= taps[k] * Math.sin(phase);
        }
        const taper = magnitude <= 155 ? 1 : 0.5 + 0.5 * Math.cos(Math.PI * (magnitude - 155) / 85);
        // Where the NFM filter removes energy, cap the inverse gain.
        const factor = taper / (r * r + q * q + 0.007 ** 2);
        gainReal[bin] = r * factor;
        gainImaginary[bin] = -q * factor;
    }

    return function equalize(samples, output) {
        real.fill(0);
        imaginary.fill(0);
        real.set(samples, offset);
        transform(real, imaginary, cosines, sines, false);
        for (let i = 0; i < size; i++) {
            const r = real[i];
            real[i] = r * gainReal[i] - imaginary[i] * gainImaginary[i];
            imaginary[i] = r * gainImaginary[i] + imaginary[i] * gainReal[i];
        }
        transform(real, imaginary, cosines, sines, true);
        for (let i = 0; i < length; i++) output[i] = real[offset + i] / size;
    };
}
