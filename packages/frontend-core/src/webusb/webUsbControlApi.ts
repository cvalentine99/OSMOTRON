import { isDebugMode } from "@/common/debug";
import { WASMErrno } from "@/common/wasmErrno";
import { WebUsbEndpoints } from "./webUsbBase";

const debug_ep_log = false;
const debug_write_log = false;

function mapUsbErrorToErrno(err: unknown): number {
    if (!err) return WASMErrno.EIO;
    const name = typeof err === 'object' && 'name' in err ? String((err as any).name) : '';
    const msg = typeof err === 'object' && 'message' in err ? String((err as any).message) : String(err);

    if (name === 'NotFoundError' || name === 'InvalidStateError' || /disconnect|not\s+found|no\s+such\s+device|closed/i.test(msg)) {
        return WASMErrno.ENODEV;
    }
    if (name === 'TimeoutError' || /timeout|timed\s*out/i.test(msg)) {
        return WASMErrno.ETIMEDOUT;
    }
    if (name === 'SecurityError' || /access\s+denied|permission/i.test(msg)) {
        return WASMErrno.EACCES;
    }
    if (/stall|pipe/i.test(msg)) {
        return WASMErrno.EPIPE;
    }
    return WASMErrno.EIO;
}

async function writeEndpoint(
    ep: WebUsbEndpoints,
    fnName: string,
    fd: number,
    data: number,
    len: number,
): Promise<number> {
    if (isDebugMode() || debug_ep_log) {
        console.log(`${fnName}(${fd}, ${data}, ${len}): `);
    }
    try {
        const dev = globalThis.webUsbDeviceManager?.getDevice(fd);
        if (!dev || !dev.module || !dev.write) {
            console.error(`${fnName} error: dev = `, dev, 'webUsbWorkerManager', globalThis.webUsbDeviceManager, 'fd', fd);
            return WASMErrno.ENODEV;
        }
        const heap = dev.module.HEAPU8;
        const ptr = data >>> 0;
        if (!heap || !Number.isInteger(len) || len < 0 || ptr + len > heap.byteLength) {
            console.error(`${fnName} error: invalid buffer bounds (ptr=${ptr}, len=${len}, heap=${heap?.byteLength})`);
            return WASMErrno.EINVAL;
        }
        if (len === 0) return 0;

        // Copy out of WASM HEAPU8 before yielding to async transferOut so WASM memory growth/mutation cannot corrupt in-flight transfers
        const buf = new Uint8Array(heap.buffer, heap.byteOffset + ptr, len).slice();
        if (isDebugMode()) console.log(buf.subarray(0, 10));

        const result = await dev.write(ep, buf as BufferSource);
        if (!result) {
            return WASMErrno.ENODEV;
        }
        if (result.status !== 'ok') {
            return result.status === 'stall' ? WASMErrno.EPIPE : WASMErrno.EIO;
        }
        return typeof result.bytesWritten === 'number' ? result.bytesWritten : len;
    } catch (err) {
        console.error(`${fnName} transfer error:`, err);
        return mapUsbErrorToErrno(err);
    }
}

async function readEndpoint(
    ep: WebUsbEndpoints,
    fnName: string,
    tag: string,
    fd: number,
    data: number,
    len: number,
): Promise<number> {
    if (isDebugMode() || debug_ep_log) {
        console.log(`${fnName}(${fd}, ${data}, ${len}): `);
    }
    try {
        const dev = globalThis.webUsbDeviceManager?.getDevice(fd);
        if (!dev || !dev.module || !dev.read) {
            console.error(`${fnName} error: dev = `, dev, 'webUsbWorkerManager', globalThis.webUsbDeviceManager, 'fd', fd);
            return WASMErrno.ENODEV;
        }
        const heap = dev.module.HEAPU8;
        const ptr = data >>> 0;
        if (!heap || !Number.isInteger(len) || len < 0 || ptr + len > heap.byteLength) {
            console.error(`${fnName} error: invalid buffer bounds (ptr=${ptr}, len=${len}, heap=${heap?.byteLength})`);
            return WASMErrno.EINVAL;
        }
        if (len === 0) return 0;

        const result = await dev.read(ep, len);
        if (!result) {
            return WASMErrno.ENODEV;
        }
        if (result.status !== 'ok' || !result.data) {
            if (result.status === 'stall') return WASMErrno.EPIPE;
            if (result.status === 'babble') return WASMErrno.EMSGSIZE;
            return WASMErrno.EIO;
        }

        const readLen = result.data.byteLength;
        if (readLen > len) {
            console.error(`${fnName} error: received ${readLen} bytes exceeding buffer length ${len}`);
            return WASMErrno.EMSGSIZE;
        }

        // Re-read HEAPU8 after await in case WASM memory buffer was replaced
        const currentHeap = dev.module.HEAPU8;
        if (!currentHeap || ptr + readLen > currentHeap.byteLength) {
            return WASMErrno.EINVAL;
        }
        const buf = new Uint8Array(currentHeap.buffer, currentHeap.byteOffset + ptr, len);
        const readbackvalue = new Uint8Array(result.data.buffer, result.data.byteOffset, readLen);
        buf.set(readbackvalue);
        if (isDebugMode()) {
            console.log(` => ${tag} ${readbackvalue}`);
        }
        return readbackvalue.length;
    } catch (err) {
        console.error(`${fnName} transfer error:`, err);
        return mapUsbErrorToErrno(err);
    }
}

export async function write_ep1(fd: number, data: number, len: number): Promise<number> {
    return writeEndpoint(WebUsbEndpoints.CONTROL_EP, 'write_ep1', fd, data, len);
}

export async function write_ep2(fd: number, data: number, len: number): Promise<number> {
    return writeEndpoint(WebUsbEndpoints.NOTIFY_EP, 'write_ep2', fd, data, len);
}

export async function read_ep1(fd: number, data: number, len: number): Promise<number> {
    return readEndpoint(WebUsbEndpoints.CONTROL_EP, 'read_ep1', 'rb', fd, data, len);
}

export async function read_ep2(fd: number, data: number, len: number): Promise<number> {
    return readEndpoint(WebUsbEndpoints.NOTIFY_EP, 'read_ep2', 'ntfy', fd, data, len);
}

export async function write_log_js(fd: number, severity: number, str: number): Promise<number> {
    try {
        if (isDebugMode() || debug_write_log) {
            const dev = globalThis.webUsbDeviceManager?.getDevice(fd);
            if (!dev || !dev.module) return 0;
            const s = dev.module.AsciiToString(str);
            console.log(`write_log_js(${fd}, ${severity}, ${s})`);
        }
    } catch {
        // Never allow logging failures to propagate into WASM Asyncify
    }
    return 0;
}
