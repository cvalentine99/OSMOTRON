import { describe, expect, it } from 'vitest';
import { DEFAULT_SPECTRUM_FFT_SIZE, IqSpectrumAnalyzer } from '@/osmo/iqSpectrum';

describe('IqSpectrumAnalyzer', () => {
    it('detects a complex tone at +Fs/8 in the exact FFT-shifted bin with high SNR', () => {
        const N = DEFAULT_SPECTRUM_FFT_SIZE;
        const analyzer = new IqSpectrumAnalyzer(N);
        const iq = new Int16Array(N * 2);
        const amplitude = 16384; // -6.02 dBFS

        // Tone at k = +N/8 (positive frequency offset +Fs/8)
        const binOffset = N / 8;
        for (let i = 0; i < N; i++) {
            const phase = (2 * Math.PI * binOffset * i) / N;
            iq[i * 2] = Math.round(amplitude * Math.cos(phase));
            iq[i * 2 + 1] = Math.round(amplitude * Math.sin(phase));
        }

        const frame = analyzer.compute(iq, {
            channel: 'rx',
            source: 'usdr',
            centerFreqHz: 880_200_000,
            sampleRateHz: 1_083_333,
            timestampMs: 123456,
        });

        expect(frame).not.toBeNull();
        expect(frame!.binsDb.length).toBe(N);
        expect(frame!.clipCount).toBe(0);
        expect(frame!.peakDbfs).toBeGreaterThan(-7);
        expect(frame!.peakDbfs).toBeLessThan(-5);
        expect(frame!.snrDb).toBeGreaterThan(45);

        let peakIdx = 0;
        for (let i = 1; i < N; i++) {
            if (frame!.binsDb[i]! > frame!.binsDb[peakIdx]!) peakIdx = i;
        }
        expect(peakIdx).toBe(N / 2 + binOffset);
    });

    it('detects ADC clipping and DC offset accurately', () => {
        const N = 256;
        const analyzer = new IqSpectrumAnalyzer(N);
        const iq = new Int16Array(N * 2);
        for (let i = 0; i < N; i++) {
            iq[i * 2] = 32767;
            iq[i * 2 + 1] = 0;
        }

        const frame = analyzer.compute(iq, {
            channel: 'tx',
            source: 'usdr',
            centerFreqHz: 925_200_000,
            sampleRateHz: 1_083_333,
        });

        expect(frame).not.toBeNull();
        expect(frame!.clipCount).toBe(N);
        expect(frame!.dcOffsetDbfs).toBeGreaterThan(-0.5);
        expect(frame!.rmsDbfs).toBeGreaterThan(-0.5);
    });

    it('returns null when buffer is shorter than fftSize complex samples', () => {
        const analyzer = new IqSpectrumAnalyzer(512);
        expect(analyzer.compute(new Int16Array(100), {
            channel: 'rx',
            source: 'usdr',
            centerFreqHz: 900_000_000,
            sampleRateHz: 1_083_333,
        })).toBeNull();
    });

    it('rejects non-power-of-2 fftSize', () => {
        expect(() => new IqSpectrumAnalyzer(300)).toThrow(RangeError);
    });
});
