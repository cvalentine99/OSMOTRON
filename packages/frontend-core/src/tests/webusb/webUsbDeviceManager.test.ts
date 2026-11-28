import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let openBehavior: (params: any, device?: any) => Promise<boolean> = async () => true;

vi.mock('@/webusb/webUsb', () => {
    return {
        getDeviceHash: (_: any) => 'DEV_HASH',
        getWebUsbInstance: (_hash: string, params: any) => {
            const inst: any = {
                fd: params.fd,
                vid: params.vid,
                pid: params.pid,
                device: undefined,
                getSerialNumber: () => inst.device?.serialNumber ?? '',
                open: vi.fn(async (dev?: any) => {
                    inst.device = dev;
                    return openBehavior(inst, dev);
                }),
                close: vi.fn(async () => {
                    inst.fd = -1;
                }),
            };
            return inst;
        },
    };
});

vi.mock('@/control/control', async () => {
    return {
        default: async (overrides?: any) => ({ foo: 'bar', ...overrides }),
    };
});

describe('WebUsbDeviceManager', () => {
    let mod: typeof import('@/webusb/webUsbDeviceManager');
    const fakeControlModule = { foo: 'bar' };

    beforeEach(async () => {
        openBehavior = async () => true;
        vi.resetModules();
        mod = await import('@/webusb/webUsbDeviceManager');
    });

    afterEach(() => {
        delete (globalThis as any).controlModule;
        delete (globalThis as any).webUsbDeviceManager;
        vi.restoreAllMocks();
    });

    it('initControl sets global controlModule and webUsbDeviceManager', async () => {
        expect((globalThis as any).controlModule).toBeUndefined();
        expect((globalThis as any).webUsbDeviceManager).toBeUndefined();

        await mod.initControl();
        expect((globalThis as any).controlModule).toBeDefined();
        expect((globalThis as any).controlModule).toMatchObject(fakeControlModule);
        expect((globalThis as any).webUsbDeviceManager).toBeInstanceOf(mod.WebUsbDeviceManager);
        expect(mod.isControlInitialized()).toBe(true);
    });

    it('open creates new device at slot 0 and calls open', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        const dev = await mgr.open(0x1111, 0x2222);
        expect(dev).toBeDefined();
        expect(dev!.fd).toBe(0);
        // second open with same vid/pid (without distinct device) returns same instance
        const dev2 = await mgr.open(0x1111, 0x2222);
        expect(dev2).toBe(dev);
    });

    it('open allocates distinct slots (fd=0, fd=1) without overwriting open slot 0', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        const d0 = await mgr.open(0xa, 0xb);
        const d1 = await mgr.open(0xc, 0xd);
        expect(d0).toBeDefined();
        expect(d1).toBeDefined();
        expect(d0!.fd).toBe(0);
        expect(d1!.fd).toBe(1);
        expect(mgr.getDevice(0)).toBe(d0);
        expect(mgr.getDevice(1)).toBe(d1);
        expect(mgr.getDevices()).toEqual([0, 1]);
    });

    it('supports opening two distinct USBDevice instances with the same vid/pid', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        const usb1 = { vendorId: 0x3727, productId: 0x1001, serialNumber: 'USDR-001' } as any;
        const usb2 = { vendorId: 0x3727, productId: 0x1001, serialNumber: 'USDR-002' } as any;

        const d0 = await mgr.open(0x3727, 0x1001, usb1);
        const d1 = await mgr.open(0x3727, 0x1001, usb2);
        expect(d0!.fd).toBe(0);
        expect(d1!.fd).toBe(1);
        expect(mgr.getDevices()).toEqual([0, 1]);
        // Re-opening same serial returns existing handle
        expect(await mgr.open(0x3727, 0x1001, usb1)).toBe(d0);
    });

    it('does NOT cache failed open() returning false, throwing, or leaving fd=-1', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });

        // Case 1: open returns false
        openBehavior = async () => false;
        expect(await mgr.open(0x3727, 0x1001)).toBeUndefined();
        expect(mgr.getDevice(0)).toBeUndefined();
        expect(mgr.getDevices()).toEqual([]);

        // Case 2: open sets fd = -1
        openBehavior = async (inst) => {
            inst.fd = -1;
            return true;
        };
        expect(await mgr.open(0x3727, 0x1001)).toBeUndefined();
        expect(mgr.getDevice(0)).toBeUndefined();

        // Case 3: open throws
        vi.spyOn(console, 'error').mockImplementation(() => { });
        openBehavior = async () => { throw new Error('USB claim failed'); };
        expect(await mgr.open(0x3727, 0x1001)).toBeUndefined();
        expect(mgr.getDevice(0)).toBeUndefined();

        // Retry after failure succeeds cleanly at slot 0
        openBehavior = async () => true;
        const recovered = await mgr.open(0x3727, 0x1001);
        expect(recovered).toBeDefined();
        expect(recovered!.fd).toBe(0);
    });

    it('open reuses first undefined slot if present', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        const first = await mgr.open(1, 2);
        (mgr as any).webUsbDevices = [first, undefined, { fd: 2, vid: 9, pid: 9, open: vi.fn(async () => true) }];
        const newDev = await mgr.open(3, 4);
        expect(newDev).toBeDefined();
        expect(newDev!.fd).toBe(1);
    });

    it('close returns false for invalid fd and true for valid', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        expect(await mgr.close(-1)).toBe(false);
        expect(await mgr.close(0)).toBe(false);

        const dev = await mgr.open(10, 11);
        expect(dev).toBeDefined();
        const ok = await mgr.close(dev!.fd);
        expect(ok).toBe(true);
        expect(mgr.getDevice(dev!.fd)).toBeUndefined();
    });

    it('getDevice and getDevices reflect current state', async () => {
        const mgr = new mod.WebUsbDeviceManager({ module: fakeControlModule as any });
        const d0 = await mgr.open(0xa, 0xb);
        const d1 = await mgr.open(0xc, 0xd);
        const devices = mgr.getDevices();
        expect(Array.isArray(devices)).toBe(true);
        expect(devices).toContain(d0!.fd);
        expect(devices).toContain(d1!.fd);
        expect(devices.length).toBe(2);

        expect(mgr.getDevice(999)).toBeUndefined();
    });
});
