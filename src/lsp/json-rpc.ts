import type { ChildProcess } from 'node:child_process';
import { logger } from '../logger.js';
import type { LSPMessage } from './types.js';

/**
 * Callback for incoming messages that are NOT response correlations.
 * These are server-initiated notifications and requests.
 */
export type MessageHandler = (message: LSPMessage) => void;

/**
 * JSON-RPC 2.0 transport over stdio with Content-Length framing.
 *
 * Handles:
 * - Content-Length message framing (send and receive)
 * - JSON-RPC 2.0 encoding/decoding
 * - Request/response correlation via ID tracking
 * - Timeout management for pending requests
 *
 * Does NOT handle LSP semantics (initialization, adapters, diagnostics).
 */
export class JsonRpcTransport {
  private nextId = 1;
  private pendingRequests: Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }
  > = new Map();
  private buffer: Buffer = Buffer.alloc(0);

  constructor(
    private readonly process: ChildProcess,
    private readonly onMessage: MessageHandler
  ) {
    this.setupStdoutHandler();
  }

  /**
   * Set up the stdout data handler for Content-Length framing.
   * Uses byte-accurate Buffer slicing per LSP spec (UTF-8 Content-Length).
   */
  private setupStdoutHandler(): void {
    const headerSep = Buffer.from('\r\n\r\n');

    this.process.stdout?.on('data', (data: Buffer | string) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8');
      this.buffer = Buffer.concat([this.buffer, chunk]);

      while (true) {
        const headerEndIndex = this.buffer.indexOf(headerSep);
        if (headerEndIndex === -1) break;

        const headerPart = this.buffer.subarray(0, headerEndIndex).toString('ascii');
        const contentLengthMatch = headerPart.match(/Content-Length:\s*(\d+)/i);

        if (contentLengthMatch?.[1]) {
          const contentLength = Number.parseInt(contentLengthMatch[1], 10);
          const messageStart = headerEndIndex + 4;

          if (this.buffer.length >= messageStart + contentLength) {
            const messageContent = this.buffer
              .subarray(messageStart, messageStart + contentLength)
              .toString('utf-8');
            this.buffer = this.buffer.subarray(messageStart + contentLength);

            try {
              const message: LSPMessage = JSON.parse(messageContent);
              this.handleIncoming(message);
            } catch (error) {
              logger.error(`Failed to parse LSP message: ${error}\n`);
            }
          } else {
            break;
          }
        } else {
          this.buffer = this.buffer.subarray(headerEndIndex + 4);
        }
      }
    });
  }

  /**
   * Handle an incoming message: correlate responses, delegate requests & notifications.
   */
  private handleIncoming(message: LSPMessage): void {
    // Only correlate responses (JSON-RPC responses never have a `method` field;
    // server-initiated requests have both `id` and `method` and must not collide).
    if (!message.method && message.id !== undefined && this.pendingRequests.has(message.id)) {
      const request = this.pendingRequests.get(message.id);
      if (!request) return;
      const { resolve, reject } = request;
      this.pendingRequests.delete(message.id);

      if (message.error) {
        reject(new Error(message.error.message || 'LSP Error'));
      } else {
        resolve(message.result);
      }
      return;
    }

    // Delegate notifications and server-initiated requests to the handler
    if (message.method) {
      this.onMessage(message);
    }
  }

  /**
   * Send a raw LSP message with Content-Length framing.
   */
  sendMessage(message: LSPMessage): void {
    const content = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(content)}\r\n\r\n`;
    this.process.stdin?.write(header + content);
  }

  /**
   * Send a JSON-RPC request and wait for the correlated response.
   * Returns a promise that resolves with the result or rejects on error/timeout.
   */
  sendRequest(method: string, params: unknown, timeout = 30000): Promise<unknown> {
    const id = this.nextId++;
    const message: LSPMessage = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`LSP request timeout: ${method} (${timeout}ms)`));
      }, timeout);

      this.pendingRequests.set(id, {
        resolve: (value: unknown) => {
          clearTimeout(timeoutId);
          resolve(value);
        },
        reject: (reason?: unknown) => {
          clearTimeout(timeoutId);
          reject(reason);
        },
      });

      this.sendMessage(message);
    });
  }

  /**
   * Reject all pending requests. Called when the server process exits unexpectedly.
   */
  rejectAllPending(reason: string): void {
    const pending = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const { reject } of pending) {
      reject(new Error(reason));
    }
  }

  /**
   * Send a JSON-RPC notification (no response expected).
   */
  sendNotification(method: string, params: unknown): void {
    const message: LSPMessage = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.sendMessage(message);
  }
}
