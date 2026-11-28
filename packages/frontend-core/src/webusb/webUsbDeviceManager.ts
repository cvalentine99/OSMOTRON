import initControlModule from '@/control/control'
import type { ControlModule } from '@/control/control'
import type { WebUsb } from './webUsbBase';
import { getDeviceHash, getWebUsbInstance } from './webUsb';

declare global {
    var webUsbDeviceManager: WebUsbDeviceManager | undefined;
}

let initControlPromise: Promise<void> | undefined;

export async function initControl(overrides?: Partial<ControlModule>) {
    if (isControlInitialized()) return;
    if (!initControlPromise) {
        initControlPromise = (async () => {
            try {
                if (globalThis.controlModule === undefined)
                    globalThis.controlModule = await initControlModule(overrides);
                if (globalThis.webUsbDeviceManager === undefined && globalThis.controlModule !== undefined) {
                    globalThis.webUsbDeviceManager = new WebUsbDeviceManager({ module: globalThis.controlModule });
                }
            } finally {
                initControlPromise = undefined;
            }
        })();
    }
    await initControlPromise;
}

export function isControlInitialized(): boolean {
    return globalThis.controlModule !== undefined && globalThis.webUsbDeviceManager !== undefined;
}

export class WebUsbDeviceManager {
    public module: ControlModule | undefined;
    protected webUsbDevices: Array<WebUsb | undefined>;

    constructor(params: WebUsbManagerParams) {
        this.webUsbDevices = [];
        this.module = params.module;
    }

    async open(vid: number, pid: number, device?: USBDevice): Promise<WebUsb | undefined> {
        if (!this.module) {
            console.error('Error: control module is not defined');
            return undefined;
        }

        // Reuse an already-open handle if it matches the requested device
        for (let i = 0; i < this.webUsbDevices.length; ++i) {
            const dev = this.webUsbDevices[i];
            if (dev === undefined || dev.fd < 0) continue;
            if (device) {
                const sameRef = dev.device === device;
                const sameSerial = Boolean(device.serialNumber)
                    && dev.vid === vid
                    && dev.pid === pid
                    && dev.getSerialNumber?.() === device.serialNumber;
                if (sameRef || sameSerial) {
                    return dev;
                }
            } else if (dev.vid === vid && dev.pid === pid) {
                return dev;
            }
        }

        // Find first free slot, or append a new slot instead of overwriting slot 0
        let fd = -1;
        for (let i = 0; i < this.webUsbDevices.length; ++i) {
            if (this.webUsbDevices[i] === undefined) {
                fd = i;
                break;
            }
        }
        if (fd < 0) {
            fd = this.webUsbDevices.length;
        }

        const instance = getWebUsbInstance(
            getDeviceHash({ vendorId: vid, productId: pid }),
            { fd, module: this.module, vid, pid },
        );
        if (instance === undefined) {
            console.error(`Error: unsupported WebUSB device vid=0x${vid.toString(16)}, pid=0x${pid.toString(16)}`);
            return undefined;
        }

        // Reserve slot during open() so control callbacks (init_lib -> read/write_ep1) can look up fd
        this.webUsbDevices[fd] = instance;
        let opened: boolean | void = false;
        try {
            opened = await instance.open(device);
        } catch (err) {
            console.error(`Error opening WebUSB device vid=0x${vid.toString(16)}, pid=0x${pid.toString(16)}:`, err);
            this.webUsbDevices[fd] = undefined;
            return undefined;
        }

        if (opened === false || instance.fd < 0) {
            this.webUsbDevices[fd] = undefined;
            return undefined;
        }

        return instance;
    }

    async close(fd: number): Promise<boolean> {
        if (fd < 0 || fd >= this.webUsbDevices.length || this.webUsbDevices[fd] === undefined) return false;
        const dev = this.webUsbDevices[fd];
        try {
            await dev?.close();
        } finally {
            if (this.webUsbDevices[fd] === dev) {
                this.webUsbDevices[fd] = undefined;
            }
        }
        return true;
    }

    async closeAll() {
        for (let fd = 0; fd < this.webUsbDevices.length; ++fd) {
            await this.close(fd);
        }
    }

    getDevice(fd: number): WebUsb | undefined {
        if (fd < 0 || fd >= this.webUsbDevices.length || this.webUsbDevices[fd] === undefined) return undefined;
        return this.webUsbDevices[fd];
    }

    getDevices(): Array<number> {
        const ret = new Array<number>();
        for (let i = 0; i < this.webUsbDevices.length; ++i) {
            const dev = this.webUsbDevices[i];
            if (dev !== undefined) ret.push(dev.fd);
        }

        return ret;
    }
}

export interface WebUsbManagerParams {
    module: ControlModule,
}
