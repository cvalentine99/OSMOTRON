export type SpectrumChannel = 'rx' | 'tx';
export type SpectrumSource = 'usdr' | 'xmass';

export interface SpectrumFrame {
    channel: SpectrumChannel;
    source: SpectrumSource;
    centerFreqHz: number;
    sampleRateHz: number;
    fftSize: number;
    binsDb: Float32Array;
    peakDbfs: number;
    rmsDbfs: number;
    noiseFloorDbfs: number;
    snrDb: number;
    dcOffsetDbfs: number;
    clipCount: number;
    timestampMs: number;
}

export interface SpectrumComputeMeta {
    channel: SpectrumChannel;
    source: SpectrumSource;
    centerFreqHz: number;
    sampleRateHz: number;
    timestampMs?: number;
}

export const DEFAULT_SPECTRUM_FFT_SIZE = 512;
const FULL_SCALE_I16 = 32768;
const CLIP_THRESHOLD_I16 = 32760;
const MIN_DBFS = -120;

/**
 * Zero-dependency, low-allocation Radix-2 complex FFT spectrum analyzer for CI16 IQ buffers.
 * Designed to run inside Web Workers (uSDR WebUSB) or Node host sidecars (xMASS PCIe)
 * without allocating per-frame scratch buffers.
 */
export class IqSpectrumAnalyzer {
    readonly fftSize: number;
    private readonly _window: Float32Array;
    private readonly _windowCoherentGain: number;
    private readonly _bitRev: Uint16Array;
    private readonly _cosTable: Float32Array;
    private readonly _sinTable: Float32Array;
    private readonly _re: Float32Array;
    private readonly _im: Float32Array;
    private readonly _scratchSort: Float32Array;

    constructor(fftSize: number = DEFAULT_SPECTRUM_FFT_SIZE) {
        if (!Number.isInteger(fftSize) || fftSize < 16 || (fftSize & (fftSize - 1)) !== 0) {
            throw new RangeError(`IqSpectrumAnalyzer: fftSize must be a power of 2 >= 16 (got ${fftSize})`);
        }
        this.fftSize = fftSize;
        this._window = new Float32Array(fftSize);
        this._bitRev = new Uint16Array(fftSize);
        this._cosTable = new Float32Array(fftSize >> 1);
        this._sinTable = new Float32Array(fftSize >> 1);
        this._re = new Float32Array(fftSize);
        this._im = new Float32Array(fftSize);
        this._scratchSort = new Float32Array(fftSize);

        // Precompute Hann window and coherent gain
        let winSum = 0;
        const twoPiOverNMinus1 = (2 * Math.PI) / (fftSize - 1);
        for (let i = 0; i < fftSize; i++) {
            const w = 0.5 * (1 - Math.cos(twoPiOverNMinus1 * i));
            this._window[i] = w;
            winSum += w;
        }
        this._windowCoherentGain = winSum;

        // Precompute bit-reversal indices
        const bits = Math.round(Math.log2(fftSize));
        for (let i = 0; i < fftSize; i++) {
            let rev = 0;
            let x = i;
            for (let b = 0; b < bits; b++) {
                rev = (rev << 1) | (x & 1);
                x >>= 1;
            }
            this._bitRev[i] = rev;
        }

        // Precompute FFT twiddle factors: exp(-j * 2*pi*k / N)
        const half = fftSize >> 1;
        for (let k = 0; k < half; k++) {
            const angle = (-2 * Math.PI * k) / fftSize;
            this._cosTable[k] = Math.cos(angle);
            this._sinTable[k] = Math.sin(angle);
        }
    }

    compute(iq: Int16Array, meta: SpectrumComputeMeta): SpectrumFrame | null {
        const N = this.fftSize;
        if (!iq || iq.length < N * 2) {
            return null;
        }

        let sumI = 0;
        let sumQ = 0;
        let powerSum = 0;
        let clipCount = 0;

        for (let i = 0; i < N; i++) {
            const rawI = iq[i << 1]!;
            const rawQ = iq[(i << 1) + 1]!;
            if (rawI >= CLIP_THRESHOLD_I16 || rawI <= -CLIP_THRESHOLD_I16) clipCount++;
            if (rawQ >= CLIP_THRESHOLD_I16 || rawQ <= -CLIP_THRESHOLD_I16) clipCount++;

            const fi = rawI / FULL_SCALE_I16;
            const fq = rawQ / FULL_SCALE_I16;
            sumI += fi;
            sumQ += fq;
            powerSum += fi * fi + fq * fq;

            const w = this._window[i]!;
            const rev = this._bitRev[i]!;
            this._re[rev] = fi * w;
            this._im[rev] = fq * w;
        }

        // Iterative Cooley-Tukey Radix-2 DIT FFT
        for (let size = 2; size <= N; size <<= 1) {
            const halfSize = size >> 1;
            const tableStep = N / size;
            for (let start = 0; start < N; start += size) {
                for (let k = 0; k < halfSize; k++) {
                    const twIdx = k * tableStep;
                    const wr = this._cosTable[twIdx]!;
                    const wi = this._sinTable[twIdx]!;
                    const evenIdx = start + k;
                    const oddIdx = evenIdx + halfSize;
                    const oddRe = this._re[oddIdx]!;
                    const oddIm = this._im[oddIdx]!;
                    const tRe = wr * oddRe - wi * oddIm;
                    const tIm = wr * oddIm + wi * oddRe;
                    const evenRe = this._re[evenIdx]!;
                    const evenIm = this._im[evenIdx]!;
                    this._re[evenIdx] = evenRe + tRe;
                    this._im[evenIdx] = evenIm + tIm;
                    this._re[oddIdx] = evenRe - tRe;
                    this._im[oddIdx] = evenIm - tIm;
                }
            }
        }

        // FFT-shift into [-Fs/2 .. 0 .. +Fs/2) in dBFS
        const binsDb = new Float32Array(N);
        const half = N >> 1;
        const normSq = this._windowCoherentGain * this._windowCoherentGain;
        let peakDbfs = MIN_DBFS;

        for (let i = 0; i < N; i++) {
            const srcIdx = (i + half) & (N - 1);
            const re = this._re[srcIdx]!;
            const im = this._im[srcIdx]!;
            const magSq = (re * re + im * im) / normSq;
            const db = magSq > 1e-12 ? Math.max(MIN_DBFS, 10 * Math.log10(magSq)) : MIN_DBFS;
            binsDb[i] = db;
            this._scratchSort[i] = db;
            if (db > peakDbfs) peakDbfs = db;
        }

        this._scratchSort.sort();
        const noiseFloorDbfs = this._scratchSort[half]!;
        const snrDb = Math.max(0, peakDbfs - noiseFloorDbfs);

        const rmsSq = powerSum / N;
        const rmsDbfs = rmsSq > 1e-12 ? Math.max(MIN_DBFS, 10 * Math.log10(rmsSq)) : MIN_DBFS;

        const meanI = sumI / N;
        const meanQ = sumQ / N;
        const dcSq = meanI * meanI + meanQ * meanQ;
        const dcOffsetDbfs = dcSq > 1e-12 ? Math.max(MIN_DBFS, 10 * Math.log10(dcSq)) : MIN_DBFS;

        return {
            channel: meta.channel,
            source: meta.source,
            centerFreqHz: meta.centerFreqHz,
            sampleRateHz: meta.sampleRateHz,
            fftSize: N,
            binsDb,
            peakDbfs,
            rmsDbfs,
            noiseFloorDbfs,
            snrDb,
            dcOffsetDbfs,
            clipCount,
            timestampMs: meta.timestampMs ?? Date.now(),
        };
    }
}
