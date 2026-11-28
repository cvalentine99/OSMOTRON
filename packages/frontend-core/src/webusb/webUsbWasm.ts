// import type { ControlModule } from '@/control/control'
import { WebUsb } from './webUsbBase'

const debug_webusbwasm = false;

/**
 * WASM-backed `WebUsb` implementation. Contains the legacy implementation
 * that uses the Emscripten/ControlModule (`send_command`) to talk to
 * firmware. Concrete drivers that rely on the wasm control module should
 * extend this class.
 */
export abstract class WebUsbWasm extends WebUsb {
    static readonly COMMAND_MIN_BUFFER_SIZE = 512;
    static readonly COMMAND_MAX_BUFFER_SIZE = 4096;
    static readonly DEBUG_COMMAND_BUFFER_SIZE = 4096;

    /**
     * Implement the abstract hook using the wasm control module.
     */
    async sendCommandToDevice(req: Record<string, any>): Promise<Record<string, any>> {
        if (!this.module) return { error: "Control module is not initialized" };
        if (!this.device) return { error: "Device is not initialized" };

        const req_str = JSON.stringify(req);
        if (req_str.length >= WebUsbWasm.COMMAND_MAX_BUFFER_SIZE) {
            return {
                error: `Command payload too large (${req_str.length} bytes, max ${WebUsbWasm.COMMAND_MAX_BUFFER_SIZE - 1})`,
            };
        }

        const inBufSize = Math.max(WebUsbWasm.COMMAND_MIN_BUFFER_SIZE, req_str.length + 1);
        const outBufSize = WebUsbWasm.COMMAND_MAX_BUFFER_SIZE;
        let in_cmd = 0;
        let out_res = 0;

        try {
            in_cmd = this.module._malloc(inBufSize);
            out_res = this.module._malloc(outBufSize);
            if (!in_cmd || !out_res) {
                return { error: "WASM memory allocation failed" };
            }

            this.module.stringToAscii(req_str, in_cmd);
            if (debug_webusbwasm) {
                this._start_ms = Date.now();
                console.log('1. WebUsbWasm.sendCommandToDevice: req = ', req);
            }
            const res = await this.module.ccall("send_command", "number", ["number", "number", "number", "number", "number"],
                [this.fd, in_cmd, req_str.length, out_res, outBufSize], { async: true }
            );
            if (debug_webusbwasm) {
                this._end_ms = Date.now();
                console.log('2. WebUsbWasm.sendCommandToDevice: res = ', res, 'duration', this._end_ms - this._start_ms);
            }

            if (res !== 0) {
                return { error: res };
            }
            const out_res_str = this.module.AsciiToString(out_res);
            return JSON.parse(out_res_str);
        } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        } finally {
            if (in_cmd) this.module._free(in_cmd);
            if (out_res) this.module._free(out_res);
        }
    }

    /**
     * Implement the abstract debug method by delegating to the WASM helper.
     */
    async sendDebugCommandToDevice(req: string): Promise<string> {
        if (!this.module) return 'Error: module is not initialized';
        if (!this.device) return 'Error: device is not initialized';
        if (typeof req !== 'string') return 'Error: invalid debug command';
        if (req.length >= WebUsbWasm.DEBUG_COMMAND_BUFFER_SIZE) {
            return `Error: debug command payload too large (${req.length} bytes, max ${WebUsbWasm.DEBUG_COMMAND_BUFFER_SIZE - 1})`;
        }

        const bufSize = WebUsbWasm.DEBUG_COMMAND_BUFFER_SIZE;
        let in_cmd = 0;
        let out_res = 0;

        try {
            in_cmd = this.module._malloc(bufSize);
            out_res = this.module._malloc(bufSize);
            if (!in_cmd || !out_res) {
                return 'Error: WASM memory allocation failed';
            }

            this.module.stringToAscii(req, in_cmd);
            const res = await this.module.ccall("send_debug_command", "number", ["number", "number", "number", "number", "number"],
                [this.fd, in_cmd, req.length, out_res, bufSize], { async: true }
            );

            const ret = this.module.AsciiToString(out_res);
            if (debug_webusbwasm) console.log('wasmSendDebugCommand("', req, '") => ', res, ': ', ret);
            if (res !== 0 && !ret) {
                return `Error: debug command failed (${res})`;
            }
            return ret;
        } catch (err) {
            return `Error: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
            if (in_cmd) this.module._free(in_cmd);
            if (out_res) this.module._free(out_res);
        }
    }

    async open(device?: USBDevice): Promise<boolean> {
        if (!this.module) {
            console.error('Control module is not initialized');
            return false;
        }
        return super.open(device);
    }
}
