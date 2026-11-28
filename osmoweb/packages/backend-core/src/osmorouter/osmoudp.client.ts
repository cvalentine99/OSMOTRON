import udp from 'dgram';
import { Buffer } from 'buffer';
import { CircularBuffer } from '@websdr/core/utils';
import type { ServiceAddr } from '@/osmorouter/lib/common.types';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

export class OsmoUdpClient {
    protected readonly logger;
    protected circularBuffer = new CircularBuffer<Buffer>(100);
    protected client: udp.Socket;
    protected _onConnect: () => void;
    protected _onDisconnect: () => void;
    protected _onMessageInternal: (msg: Buffer, rinfo: udp.RemoteInfo) => void;
    protected _onError: (err: Error) => void;
    protected _name: string = '';
    protected uri: string;
    protected port: number;
    protected bindPort: number = -1;
    protected _running: boolean = true;
    protected _connected: boolean = false;
    protected _closed: boolean = false;
    onMessage: ((msg: Buffer) => void) | undefined = undefined;

    constructor(params: ServiceAddr, name: string = '', logger?: LoggerInterface) {
        this._name = name;
        this.logger = logger ?? new SimpleLogger(OsmoUdpClient.name);
        this.uri = params.serviceUri;
        this.port = params.servicePort;
        this._onConnect = this.onConnect.bind(this);
        this._onDisconnect = this.onDisconnect.bind(this);
        this._onMessageInternal = this.onMessageInternal.bind(this);
        this._onError = this.onError.bind(this);
        this.client = udp.createSocket('udp4');
    }

    get name() {
        return this._name !== '' ? this._name : this.port.toString();
    }

    get connected() {
        return this._connected && !this._closed;
    }

    resolveBindAddress(): string {
        const configured = process.env.OSMO_UDP_BIND_ADDRESS?.trim();
        if (configured) return configured;
        const normalizedUri = this.uri.trim().toLowerCase();
        if (normalizedUri === 'localhost' || normalizedUri === '127.0.0.1' || normalizedUri === '::1') {
            return '127.0.0.1';
        }
        return '0.0.0.0';
    }

    connect(port: number): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (this._closed) {
                reject(new Error(`OsmoUdpClient(${this.name}) is already closed`));
                return;
            }
            let settled = false;
            const settleResolve = () => {
                if (!settled) {
                    settled = true;
                    resolve();
                }
            };
            const settleReject = (err: Error) => {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            };

            try {
                this._running = true;
                this.bindPort = port;
                const bindAddress = this.resolveBindAddress();

                const onBindError = (err: Error) => {
                    this.client.removeListener('listening', onListening);
                    this.logger.error(`Unable to bind Media socket at ${bindAddress}:${this.bindPort}`, err);
                    this.disconnect();
                    settleReject(err);
                };

                const onListening = () => {
                    this.client.removeListener('error', onBindError);
                    if (this._closed) {
                        settleReject(new Error(`OsmoUdpClient(${this.name}) closed while binding`));
                        return;
                    }
                    this.client.addListener('connect', this._onConnect);
                    this.client.addListener('close', this._onDisconnect);
                    this.client.addListener('message', this._onMessageInternal);
                    this.client.addListener('error', this._onError);
                    try {
                        this.client.connect(this.port, this.uri, (connectErr?: Error) => {
                            if (connectErr) {
                                this.logger.error(`Unable to connect Media socket at ${bindAddress}:${this.bindPort} to ${this.uri}:${this.port}`, connectErr);
                                this.disconnect();
                                settleReject(connectErr);
                                return;
                            }
                            this._connected = true;
                            this.logger.log(`Created connection from ${bindAddress}:${this.bindPort} to ${this.uri}:${this.port}`);
                            settleResolve();
                        });
                    } catch (err) {
                        this.logger.error(`Unable to connect Media socket at ${bindAddress}:${this.bindPort}`, err);
                        this.disconnect();
                        settleReject(err instanceof Error ? err : new Error(String(err)));
                    }
                };

                this.logger.log(`OsmoUdpClient(${this.name}).connect to port ${port} (bind ${bindAddress})`);
                this.client.once('error', onBindError);
                this.client.once('listening', onListening);
                this.client.bind({
                    address: bindAddress,
                    port: this.bindPort,
                    exclusive: true,
                });
            } catch (err) {
                this.logger.error(`Unable configure Media socket at ${this.uri}:${this.bindPort}`, err);
                this.disconnect();
                settleReject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    disconnect() {
        this._running = false;
        this._connected = false;
        // Wake any pending circularBuffer.waitForChangeSize() so async generator exits cleanly
        this.circularBuffer.clear();
        if (this._closed) return;
        this._closed = true;
        try {
            this.client.removeListener('connect', this._onConnect);
            this.client.removeListener('close', this._onDisconnect);
            this.client.removeListener('message', this._onMessageInternal);
            this.client.removeListener('error', this._onError);
            this.client.close();
        } catch (err) {
            this.logger.error(err);
        }
    }

    async *get() {
        while (this._running) {
            while (this._running && !this.circularBuffer.isEmpty()) {
                const buf = this.circularBuffer.front();
                this.circularBuffer.pop_front();
                if (buf !== undefined) yield buf;
            }
            if (!this._running) break;
            await this.circularBuffer.waitForChangeSize();
        }
    }

    onConnect() {
        this.logger.log(`OsmoUdpClient(${this._name}).onConnect: connection to ${this.uri}:${this.port} (binding to port ${this.bindPort}) established`)
    }

    onDisconnect() {
        this.logger.log(`OsmoUdpClient(${this._name}).onDisconnect: disconnected from ${this.uri}:${this.port}`)
        this.disconnect();
    }

    onMessageInternal(msg: Buffer, rinfo: udp.RemoteInfo) {
        this.logger.debug?.(`OsmoUdpClient(${this._name}).onMessage: Data received from server : ${msg.toString('hex')}`)
        this.logger.debug?.(`OsmoUdpClient(${this._name}).onMessage: Received ${msg.byteLength} bytes from ${rinfo.address}:${rinfo.port}`)
        this.circularBuffer.push_back(msg);
        if (this.onMessage) this.onMessage(msg);
    }

    onError(err: Error) {
        this.logger.error(`OsmoUdpClient(${this._name}).onError: ${err}`)
        this.disconnect();
    }

    send(data: Buffer) {
        if (this._closed || !this._connected) {
            this.logger.debug?.(`OsmoUdpClient(${this._name}).send ignored: socket not connected`);
            return;
        }
        try {
            this.client.send(data);
        } catch (error) {
            this.logger.error(`OsmoUdpClient(${this._name}).sendData: ${error}`)
            this.disconnect();
        }
    }
}
