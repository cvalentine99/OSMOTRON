#!/usr/bin/env python3
"""
Zero-RF Passive RX Spectrum & Deep RFIC Sensor Worker for Wavelet uSDR / xMASS.
Strictly RX-only (never instantiates or activates any TX stream) and strictly
bound to Wavelet `driver=usdr` via SoapySDR.
"""
import argparse
import json
import math
import os
import queue
import signal
import sys
import threading
import time

# Isolate clean JSON-lines stdout pipe before importing/opening SoapyUSDR
# (libusdr prints diagnostic logs to C fd 1; redirect fd 1 -> fd 2).
_OUT_FD = os.dup(1)
os.dup2(2, 1)
_OUT_FP = os.fdopen(_OUT_FD, "w", buffering=1)
_OUT_LOCK = threading.Lock()


def emit(obj: dict) -> None:
    line = json.dumps(obj, separators=(",", ":"))
    with _OUT_LOCK:
        try:
            _OUT_FP.write(line + "\n")
            _OUT_FP.flush()
        except BrokenPipeError:
            pass


def _is_true_sensor(val: object) -> bool:
    return str(val).strip().lower() in ("true", "1", "yes")


def main() -> int:
    parser = argparse.ArgumentParser(description="Wavelet uSDR Zero-RF Passive RX Worker")
    parser.add_argument("--bus", required=True)
    parser.add_argument("--freq", type=float, required=True)
    parser.add_argument("--rate", type=float, required=True)
    parser.add_argument("--bw", type=float, required=True)
    parser.add_argument("--lna", type=float, default=6.0)
    parser.add_argument("--vga1", type=float, default=20.0)
    parser.add_argument("--vga2", type=float, default=15.0)
    parser.add_argument("--antenna", default="AUTO")
    parser.add_argument("--clock", default="internal")
    parser.add_argument("--format", default="CS16", choices=["CS16", "CS12"])
    parser.add_argument("--dc-removal", type=int, default=1)
    parser.add_argument("--fps", type=float, default=14.0)
    args = parser.parse_args()

    try:
        import numpy as np
        import SoapySDR
        from SoapySDR import SOAPY_SDR_CS16, SOAPY_SDR_RX
    except Exception as exc:
        emit({"type": "ERROR", "message": f"Missing Python RF dependency: {exc}"})
        return 2

    stop_event = threading.Event()

    def _handle_sig(_sig, _frame):
        stop_event.set()

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)

    state = {
        "freq": float(args.freq),
        "rate": float(args.rate),
        "bw": float(args.bw),
        "lna": float(args.lna),
        "vga1": float(args.vga1),
        "vga2": float(args.vga2),
        "antenna": str(args.antenna),
        "clock": str(args.clock),
        "dcRemoval": bool(args.dc_removal),
    }

    sdr = None
    stream = None
    stream_active = False
    stream_stalled = False
    cmd_queue: "queue.Queue[dict]" = queue.Queue()
    sdr_lock = threading.Lock()

    def _read_clock_locks_unlocked() -> tuple[bool, bool]:
        clk_ok = True
        ref_ok = True
        try:
            clk_ok = _is_true_sensor(sdr.readSensor("clock_locked"))
        except Exception:
            pass
        try:
            ref_ok = _is_true_sensor(sdr.readSensor("ref_locked"))
        except Exception:
            pass
        return clk_ok, ref_ok

    def apply_rf_settings(patch: dict) -> None:
        nonlocal stream, stream_active
        if sdr is None:
            return
        with sdr_lock:
            # Close & reopen stream around clock or antenna/external-mixer changes because
            # Wavelet SoapyUSDR only halts USB/PCIe DMA in closeStream(), preventing I2C0 MSI
            # timeouts and queued-buffer discards when Si5332 MXLO_EN / EXT_MIXER_EN toggles.
            needs_stream_reopen = stream is not None and stream_active and (
                ("clock" in patch and patch["clock"] in ("internal", "external") and str(patch["clock"]) != state["clock"])
                or ("antenna" in patch and patch["antenna"] in ("AUTO", "LNAH", "LNAL", "LNAW") and str(patch["antenna"]) != state["antenna"])
            )
            closed_here = False
            if needs_stream_reopen:
                try:
                    sdr.deactivateStream(stream)
                    sdr.closeStream(stream)
                    stream = None
                    stream_active = False
                    closed_here = True
                except Exception as exc:
                    emit({"type": "WARN", "message": f"closeStream before retune: {exc}"})

            try:
                if "clock" in patch and patch["clock"] in ("internal", "external"):
                    target_clock = str(patch["clock"])
                    try:
                        sdr.setClockSource(target_clock)
                        if target_clock == "external":
                            time.sleep(0.15)
                            clk_ok, ref_ok = _read_clock_locks_unlocked()
                            if not clk_ok or not ref_ok:
                                sdr.setClockSource("internal")
                                state["clock"] = "internal"
                                emit(
                                    {
                                        "type": "WARN",
                                        "revertedClockSource": "internal",
                                        "message": "No external reference clock detected (Si5332 failed to lock) — automatically reverted to internal clock.",
                                    }
                                )
                            else:
                                state["clock"] = "external"
                        else:
                            state["clock"] = "internal"
                    except Exception as exc:
                        if target_clock == "external":
                            try:
                                sdr.setClockSource("internal")
                            except Exception:
                                pass
                            state["clock"] = "internal"
                            emit(
                                {
                                    "type": "WARN",
                                    "revertedClockSource": "internal",
                                    "message": f"External reference clock failed ({exc}) — reverted to internal clock.",
                                }
                            )
                        else:
                            emit({"type": "WARN", "message": f"setClockSource: {exc}"})

                if "antenna" in patch and patch["antenna"] in ("AUTO", "LNAH", "LNAL", "LNAW"):
                    try:
                        sdr.setAntenna(SOAPY_SDR_RX, 0, str(patch["antenna"]))
                        state["antenna"] = str(patch["antenna"])
                    except Exception as exc:
                        emit({"type": "WARN", "message": f"setAntenna: {exc}"})

                if "bw" in patch:
                    bw = max(500e3, min(40e6, float(patch["bw"])))
                    sdr.setBandwidth(SOAPY_SDR_RX, 0, bw)
                    state["bw"] = float(sdr.getBandwidth(SOAPY_SDR_RX, 0))

                if "freq" in patch:
                    freq = max(100e3, min(3800e6, float(patch["freq"])))
                    sdr.setFrequency(SOAPY_SDR_RX, 0, freq)
                    state["freq"] = float(sdr.getFrequency(SOAPY_SDR_RX, 0))

                if "lna" in patch:
                    lna = max(0.0, min(6.0, float(patch["lna"])))
                    sdr.setGain(SOAPY_SDR_RX, 0, "LNA", lna)
                    state["lna"] = float(sdr.getGain(SOAPY_SDR_RX, 0, "LNA"))

                if "vga1" in patch:
                    vga1 = max(5.0, min(31.0, float(patch["vga1"])))
                    sdr.setGain(SOAPY_SDR_RX, 0, "VGA1", vga1)
                    state["vga1"] = float(sdr.getGain(SOAPY_SDR_RX, 0, "VGA1"))

                if "vga2" in patch:
                    vga2 = max(0.0, min(60.0, float(patch["vga2"])))
                    sdr.setGain(SOAPY_SDR_RX, 0, "VGA2", vga2)
                    state["vga2"] = float(sdr.getGain(SOAPY_SDR_RX, 0, "VGA2"))

                if "dcRemoval" in patch:
                    try:
                        sdr.setDCOffsetMode(SOAPY_SDR_RX, 0, bool(patch["dcRemoval"]))
                        state["dcRemoval"] = bool(patch["dcRemoval"])
                    except Exception as exc:
                        emit({"type": "WARN", "message": f"setDCOffsetMode: {exc}"})
            finally:
                if closed_here and not stop_event.is_set():
                    try:
                        stream = sdr.setupStream(SOAPY_SDR_RX, SOAPY_SDR_CS16, [0], {"linkFormat": args.format})
                        sdr.activateStream(stream)
                        stream_active = True
                    except Exception as exc:
                        emit({"type": "WARN", "message": f"reopen stream after retune: {exc}"})

    def read_sensors(frames_emitted: int, stream_errors: int) -> dict:
        out = {
            "type": "SENSORS",
            "timestamp": time.time(),
            "actualFreqHz": state["freq"],
            "actualSampleRateHz": state["rate"],
            "actualBandwidthHz": state["bw"],
            "rxAntenna": state["antenna"],
            "clockSource": state["clock"],
            "lnaDb": state["lna"],
            "vga1Db": state["vga1"],
            "vga2Db": state["vga2"],
            "dcRemoval": state["dcRemoval"],
            "framesEmitted": frames_emitted,
            "streamErrors": stream_errors,
        }
        with sdr_lock:
            try:
                t = float(sdr.readSensor("board_temp"))
                if math.isfinite(t):
                    out["boardTempC"] = round(t, 1)
            except Exception:
                pass
            try:
                out["clockLocked"] = _is_true_sensor(sdr.readSensor("clock_locked"))
            except Exception:
                pass
            try:
                out["refLocked"] = _is_true_sensor(sdr.readSensor("ref_locked"))
            except Exception:
                pass
            try:
                out["loLocked"] = _is_true_sensor(sdr.readSensor(SOAPY_SDR_RX, 0, "lo_locked"))
            except Exception:
                pass
        return out

    def stdin_reader():
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                except Exception:
                    continue
                if cmd.get("cmd") == "stop":
                    stop_event.set()
                    return
                if cmd.get("cmd") == "retune" and isinstance(cmd.get("patch"), dict):
                    cmd_queue.put(cmd["patch"])
        except Exception:
            pass
        finally:
            stop_event.set()

    frames_emitted = 0
    stream_errors = 0
    consecutive_timeouts = 0
    consecutive_fatal = 0
    MAX_CONSECUTIVE_TIMEOUTS = 12  # ~3.0s at 250ms readStream timeout
    MAX_CONSECUTIVE_FATAL = 5

    try:
        sdr = SoapySDR.Device({"driver": "usdr", "bus": args.bus})
        sdr.setSampleRate(SOAPY_SDR_RX, 0, max(1e6, min(40e6, args.rate)))
        state["rate"] = float(sdr.getSampleRate(SOAPY_SDR_RX, 0))
        apply_rf_settings(state)

        stream_args = {"linkFormat": args.format}
        stream = sdr.setupStream(SOAPY_SDR_RX, SOAPY_SDR_CS16, [0], stream_args)
        mtu = int(sdr.getStreamMTU(stream) or 1920)
        if mtu < 512:
            mtu = 1920
        sdr.activateStream(stream)
        stream_active = True

        emit({"type": "READY", "mtu": mtu, "bus": args.bus})
        emit(read_sensors(0, 0))

        reader_thread = threading.Thread(target=stdin_reader, daemon=True)
        reader_thread.start()

        fft_size = 512
        window = np.hanning(fft_size).astype(np.float32)
        win_norm_sq = float(np.sum(window) ** 2)
        buf = np.zeros(mtu * 2, dtype=np.int16)

        frame_interval = 1.0 / max(2.0, min(25.0, float(args.fps)))
        last_frame_ts = 0.0
        last_sensor_ts = time.monotonic()

        while not stop_event.is_set():
            # Drain any pending retune commands synchronously on the SDR thread (never race readStream)
            applied_any = False
            while True:
                try:
                    patch = cmd_queue.get_nowait()
                except queue.Empty:
                    break
                try:
                    apply_rf_settings(patch)
                    applied_any = True
                except Exception as exc:
                    emit({"type": "WARN", "message": f"retune failed: {exc}"})
            if applied_any:
                consecutive_timeouts = 0
                consecutive_fatal = 0
                emit(read_sensors(frames_emitted, stream_errors))
                continue

            sr = sdr.readStream(stream, [buf], mtu, timeoutUs=250000)
            if sr.ret <= 0:
                if stop_event.is_set():
                    break
                if sr.ret == -1:  # SOAPY_SDR_TIMEOUT
                    consecutive_timeouts += 1
                    if consecutive_timeouts >= MAX_CONSECUTIVE_TIMEOUTS:
                        stream_stalled = True
                        emit(
                            {
                                "type": "ERROR",
                                "message": f"Wavelet uSDR RX stream stalled on {args.bus} (consecutive USB/PCIe timeouts). Device may have been disconnected or claimed by another process.",
                            }
                        )
                        return 3
                else:
                    stream_errors += 1
                    consecutive_fatal += 1
                    if consecutive_fatal >= MAX_CONSECUTIVE_FATAL:
                        stream_stalled = True
                        emit(
                            {
                                "type": "ERROR",
                                "message": f"Wavelet uSDR RX stream error on {args.bus} (SoapySDR ret={sr.ret}). Stopping cleanly.",
                            }
                        )
                        return 4
                continue

            consecutive_timeouts = 0
            consecutive_fatal = 0

            now_mono = time.monotonic()
            if now_mono - last_frame_ts >= frame_interval and sr.ret >= fft_size:
                last_frame_ts = now_mono
                n_samps = sr.ret
                raw_i = buf[: n_samps * 2 : 2]
                raw_q = buf[1 : n_samps * 2 : 2]

                # Clip count & RMS on first fft_size samples
                seg_i = raw_i[:fft_size]
                seg_q = raw_q[:fft_size]
                clip_count = int(
                    np.count_nonzero(np.abs(seg_i) >= 32760) + np.count_nonzero(np.abs(seg_q) >= 32760)
                )

                fi = seg_i.astype(np.float32) / 32768.0
                fq = seg_q.astype(np.float32) / 32768.0
                rms_sq = float(np.mean(fi * fi + fq * fq))
                rms_dbfs = max(-120.0, 10.0 * math.log10(max(1e-12, rms_sq)))
                dc_sq = float(np.mean(fi) ** 2 + np.mean(fq) ** 2)
                dc_dbfs = max(-120.0, 10.0 * math.log10(max(1e-12, dc_sq)))

                # Average up to 3 non-overlapping 512-pt FFT segments within this burst for crisp noise floor
                n_segs = min(3, n_samps // fft_size)
                power_acc = np.zeros(fft_size, dtype=np.float64)
                for seg_idx in range(n_segs):
                    off = seg_idx * fft_size
                    ci = raw_i[off : off + fft_size].astype(np.float32) / 32768.0
                    cq = raw_q[off : off + fft_size].astype(np.float32) / 32768.0
                    spec = np.fft.fftshift(np.fft.fft((ci + 1j * cq) * window))
                    power_acc += (spec.real * spec.real + spec.imag * spec.imag) / win_norm_sq
                power_avg = power_acc / max(1, n_segs)
                bins_db = np.maximum(-120.0, 10.0 * np.log10(np.maximum(1e-12, power_avg)))

                peak_dbfs = float(np.max(bins_db))
                noise_floor = float(np.median(bins_db))
                snr_db = max(0.0, peak_dbfs - noise_floor)
                frames_emitted += 1

                emit(
                    {
                        "type": "SPECTRUM_FRAME",
                        "frame": {
                            "channel": "rx",
                            "source": "usdr",
                            "centerFreqHz": state["freq"],
                            "sampleRateHz": state["rate"],
                            "fftSize": fft_size,
                            "binsDb": [round(float(v), 2) for v in bins_db],
                            "peakDbfs": round(peak_dbfs, 2),
                            "rmsDbfs": round(rms_dbfs, 2),
                            "noiseFloorDbfs": round(noise_floor, 2),
                            "snrDb": round(snr_db, 2),
                            "dcOffsetDbfs": round(dc_dbfs, 2),
                            "clipCount": clip_count,
                            "timestampMs": int(time.time() * 1000),
                        },
                    }
                )

            if now_mono - last_sensor_ts >= 1.0:
                last_sensor_ts = now_mono
                emit(read_sensors(frames_emitted, stream_errors))

        return 0
    except Exception as exc:
        emit({"type": "ERROR", "message": str(exc)})
        return 1
    finally:
        # Guard teardown with a hard 2.5s watchdog so a wedged C++ libusdr USB call can never hang forever.
        if stream_stalled:
            os._exit(3)
        if sdr is not None and stream is not None:
            def _force_exit():
                time.sleep(2.5)
                os._exit(0)
            threading.Thread(target=_force_exit, daemon=True).start()
            try:
                sdr.deactivateStream(stream)
            except Exception:
                pass
            try:
                sdr.closeStream(stream)
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
