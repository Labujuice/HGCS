/**
 * Transports: Web Serial (real ttyACM/ttyUSB, or a virtual ttyACM fed by the
 * UDP/TCP/TTY bridge) and an in-memory pair for tests / mock vehicles.
 */
import type { Transport } from './types.ts';

export class MemoryTransport implements Transport {
  name: string;
  peer: MemoryTransport | null = null;
  private dataCbs: ((d: Uint8Array) => void)[] = [];
  private closeCbs: (() => void)[] = [];
  private closed = false;
  opened = false;

  constructor(name = 'memory') { this.name = name; }

  async open(): Promise<void> { this.opened = true; this.closed = false; }

  async close(): Promise<void> {
    this.opened = false;
    this.closed = true;
    for (const cb of this.closeCbs) cb();
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error(`${this.name}: transport closed`);
    const peer = this.peer;
    if (!peer) return;
    const copy = data.slice();
    queueMicrotask(() => peer.deliver(copy));
  }

  deliver(data: Uint8Array): void {
    for (const cb of this.dataCbs) cb(data);
  }

  onData(cb: (d: Uint8Array) => void): void { this.dataCbs.push(cb); }
  onClose(cb: () => void): void { this.closeCbs.push(cb); }
}

/** Two connected endpoints: bytes sent on one arrive on the other. */
export function createMemoryPair(): [Transport, Transport] {
  const a = new MemoryTransport('memory-a');
  const b = new MemoryTransport('memory-b');
  a.peer = b;
  b.peer = a;
  return [a, b];
}

export function isWebSerialSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

export interface WebSerialOptions {
  baudRate?: number;
  /** Pre-selected port (e.g. from navigator.serial.getPorts()); if omitted,
   *  open() calls requestPort() and therefore needs a user gesture. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  port?: any;
  filters?: unknown[];
}

export class WebSerialTransport implements Transport {
  name = 'web-serial';
  private baudRate: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private port: any;
  private filters?: unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private reader: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private writer: any = null;
  private dataCbs: ((d: Uint8Array) => void)[] = [];
  private closeCbs: (() => void)[] = [];
  private closing = false;

  constructor(options: WebSerialOptions = {}) {
    this.baudRate = options.baudRate ?? 57600;
    this.port = options.port ?? null;
    this.filters = options.filters;
  }

  /** Ports the user has already granted access to (no gesture needed). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static async grantedPorts(): Promise<any[]> {
    if (!isWebSerialSupported()) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (navigator as any).serial.getPorts();
  }

  async open(): Promise<void> {
    if (!isWebSerialSupported()) throw new Error('Web Serial is not supported in this browser');
    if (!this.port) {
      // Must be called from a user gesture (click handler) in the UI.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.port = await (navigator as any).serial.requestPort(
        this.filters ? { filters: this.filters } : undefined,
      );
    }
    await this.port.open({ baudRate: this.baudRate });
    this.closing = false;
    const info = this.port.getInfo?.();
    if (info?.usbVendorId !== undefined) {
      this.name = `web-serial (${info.usbVendorId.toString(16)}:${(info.usbProductId ?? 0).toString(16)})`;
    }
    this.writer = this.port.writable.getWriter();
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      while (this.port?.readable && !this.closing) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value && value.length) {
              for (const cb of this.dataCbs) cb(value as Uint8Array);
            }
          }
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
    } catch {
      // Port disappeared / read error: fall through to onClose.
    }
    if (!this.closing) for (const cb of this.closeCbs) cb();
  }

  async send(data: Uint8Array): Promise<void> {
    if (!this.writer) throw new Error('web-serial: not open');
    await this.writer.write(data);
  }

  async close(): Promise<void> {
    this.closing = true;
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    try { this.writer?.releaseLock(); } catch { /* already gone */ }
    this.writer = null;
    try { await this.port?.close(); } catch { /* already gone */ }
    for (const cb of this.closeCbs) cb();
  }

  onData(cb: (d: Uint8Array) => void): void { this.dataCbs.push(cb); }
  onClose(cb: () => void): void { this.closeCbs.push(cb); }
}
