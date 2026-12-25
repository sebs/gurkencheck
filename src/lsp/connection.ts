/**
 * JSON-RPC over a pair of streams, framed the way the Language Server
 * Protocol frames it: a `Content-Length` header, a blank line, then that many
 * bytes of JSON.
 *
 * Both ends of gurkencheck's language server use it - the server over its
 * stdin and stdout, the VS Code extension over the server's - so it knows
 * nothing about either. It is the few pieces of JSON-RPC the protocol uses:
 * requests and their responses, notifications, and errors.
 */
import type {Readable, Writable} from 'node:stream';

/** The error codes JSON-RPC and the protocol define that are used here. */
export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  ServerNotInitialized: -32002,
  RequestCancelled: -32800,
} as const;

/** An error to answer a request with, carrying a JSON-RPC error code. */
export class ResponseError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type Id = number | string;

interface Message {
  jsonrpc: '2.0';
  id?: Id | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {code: number; message: string; data?: unknown} | null;
}

export type RequestHandler = (params: unknown) => unknown;
export type NotificationHandler = (params: unknown) => void;

/**
 * The header of a message, through the blank line that ends it: the length,
 * with any other header lines before and after it. Lines may end in a bare
 * line feed, which the protocol does not allow and some clients write.
 */
const HEADER = /(?:[a-z-]+:[^\r\n]*\r?\n)*?content-length:[ \t]*([^\r\n]*?)[ \t]*\r?\n(?:[^\r\n]+\r?\n)*?\r?\n/i;
const HEADER_START = 'content-length:';

/** How far into the bytes a header is looked for: headers are a few lines. */
const HEADER_WINDOW = 8 * 1024;

/** The longest body taken at its word: beyond it, the length is not one. */
const LONGEST_BODY = 1024 * 1024 * 1024;

/**
 * Cuts a byte stream into messages. Bytes arrive in pieces that need not
 * line up with the messages - half a header, three messages at once, a
 * character split across two chunks - so the body is only decoded once all
 * of it is there.
 *
 * A stream that goes wrong is picked up again at the next header. A length
 * that is too small leaves the end of its body behind, one that is too big
 * takes in the start of the next message, one that is no number says
 * nothing about where the body ends - and whatever is then in front of the
 * next header is passed over. Without that, one bad frame was the last
 * thing heard: every header after it was read as part of what the one
 * before had left, `exit` included.
 */
class Framer {
  #buffer: Buffer = Buffer.alloc(0);
  /** How far the body being waited for was searched for another message's header. */
  #searchedTo = 0;
  readonly #onProblem: (message: string) => void;

  constructor(onProblem: (message: string) => void) {
    this.#onProblem = onProblem;
  }

  /** Drops bytes that are not part of a message, saying so unless they are blank. */
  #skip(count: number): void {
    if (count <= 0) return;
    if (this.#buffer.toString('latin1', 0, Math.min(count, 200)).trim() !== '') {
      this.#onProblem(`Passed over ${count} bytes that are not part of a message.`);
    }
    this.#buffer = this.#buffer.subarray(count);
    this.#searchedTo = 0;
  }

  /** Where another message's header starts in the body being waited for, if one does. */
  #headerInBody(start: number, end: number): number | undefined {
    // From a little before where the last search ended: a header may have
    // been only half there.
    const from = Math.max(start, this.#searchedTo - 256);
    const found = HEADER.exec(this.#buffer.toString('latin1', from, end));
    this.#searchedTo = end;
    return found === null ? undefined : from + found.index;
  }

  /** Takes in a chunk, and hands back every body it completes. */
  push(chunk: Buffer): string[] {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const bodies: string[] = [];
    for (;;) {
      const window = this.#buffer.toString('latin1', 0, Math.min(this.#buffer.length, HEADER_WINDOW));
      const header = HEADER.exec(window);
      if (header === null) {
        const begun = window.toLowerCase().indexOf(HEADER_START);
        if (begun === -1) {
          // Nothing that could become a header, but for the last few bytes.
          this.#skip(window.length - (HEADER_START.length - 1));
          if (window.length < HEADER_WINDOW) {
            return bodies;
          }
          continue;
        }
        this.#skip(begun);
        if (this.#buffer.length < HEADER_WINDOW) {
          return bodies;
        }
        // The start of a header that never ends.
        this.#skip(HEADER_START.length);
        continue;
      }
      this.#skip(header.index);
      const start = header[0].length;
      const size = /^\d+$/u.test(header[1]!) ? Number(header[1]) : Number.NaN;
      if (!(size <= LONGEST_BODY)) {
        this.#onProblem(`Could not read a message, as its header gives "${header[1]}" for its length.`);
        this.#buffer = this.#buffer.subarray(start);
        continue;
      }

      let end = start + size;
      const complete = this.#buffer.length >= end;
      // Only looked into where the length is in doubt: while the body is
      // not all there, or when it does not end the way JSON does.
      const last = complete && size > 0 ? this.#buffer[end - 1] : undefined;
      if (!complete || (last !== 0x7d && last !== 0x5d && size > 0)) {
        const next = this.#headerInBody(start, Math.min(end, this.#buffer.length));
        if (next !== undefined) {
          this.#onProblem(`A message's header gave its length as ${size} bytes, and the next message starts after ${next - start}.`);
          end = next;
        } else if (!complete) {
          return bodies;
        }
      }
      bodies.push(this.#buffer.subarray(start, end).toString('utf8'));
      this.#buffer = this.#buffer.subarray(end);
      this.#searchedTo = 0;
    }
  }
}

/** Turns a message into the bytes that go on the wire. */
export function frame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/**
 * One end of a JSON-RPC conversation.
 *
 * A request with no handler is answered with MethodNotFound, as the protocol
 * asks; a notification with none is dropped, which is what the protocol asks
 * for those too - a client sends ones a server never heard of all the time.
 */
export class Connection {
  readonly #output: Writable;
  readonly #requests = new Map<string, RequestHandler>();
  readonly #notifications = new Map<string, NotificationHandler>();
  readonly #pending = new Map<Id, {resolve: (value: unknown) => void; reject: (reason: Error) => void}>();
  readonly #closed: Promise<void>;
  #nextId = 1;
  #isClosed = false;
  /** Where to say that something arrived that could not be made sense of. */
  onProblem: (message: string) => void = () => {};
  /**
   * Asked before a message is handled, for an end that takes some messages
   * only at some times: it throws a ResponseError to refuse a request, and
   * returns false to drop a notification.
   */
  gate: (method: string, isRequest: boolean) => boolean = () => true;

  constructor(input: Readable, output: Writable) {
    this.#output = output;
    const framer = new Framer((message) => this.onProblem(message));
    input.on('data', (chunk: Buffer | string) => {
      for (const body of framer.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)) {
        this.#receive(body);
      }
    });
    this.#closed = new Promise((resolve) => {
      const close = (): void => {
        if (this.#isClosed) return;
        this.#isClosed = true;
        for (const {reject} of this.#pending.values()) {
          reject(new Error('The connection closed before an answer came'));
        }
        this.#pending.clear();
        resolve();
      };
      input.on('end', close);
      input.on('close', close);
      input.on('error', close);
      // Writing to a process that has gone fails with EPIPE; that is the
      // connection closing, not something to take this process down with.
      output.on('error', close);
    });
  }

  /** Settles once the other end has gone. */
  get closed(): Promise<void> {
    return this.#closed;
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.#requests.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.#notifications.set(method, handler);
  }

  /** Sends a request and settles with its answer. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.#isClosed) {
      return Promise.reject(new Error('The connection is closed'));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {resolve: resolve as (value: unknown) => void, reject});
      this.#send({jsonrpc: '2.0', id, method, ...(params === undefined ? {} : {params})});
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send({jsonrpc: '2.0', method, ...(params === undefined ? {} : {params})});
  }

  #send(message: Message): void {
    if (this.#isClosed || this.#output.destroyed) {
      return;
    }
    this.#output.write(frame(message));
  }

  #receive(body: string): void {
    let message: Message;
    try {
      message = JSON.parse(body) as Message;
    } catch {
      this.onProblem(`Could not read a message, as it is not JSON: ${body.slice(0, 200)}`);
      this.#send({jsonrpc: '2.0', id: null, error: {code: ErrorCodes.ParseError, message: 'Not JSON'}});
      return;
    }
    // Neither a request, a notification nor an answer: a batch, which the
    // protocol does not have, an empty object, a method that is no name.
    // JSON-RPC answers these, with no id to answer to - silence left the
    // sender waiting on a request the server had never taken.
    const refuse = (what: string): void => {
      this.onProblem(`Could not read a message, as ${what}: ${body.slice(0, 200)}`);
      const id = typeof message === 'object' && message !== null && (typeof message.id === 'number' || typeof message.id === 'string') ? message.id : null;
      this.#send({jsonrpc: '2.0', id, error: {code: ErrorCodes.InvalidRequest, message: `Not a request: ${what}`}});
    };
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      refuse(Array.isArray(message) ? 'it is a list of messages, which the protocol does not take' : 'it is not an object');
      return;
    }
    if (typeof message.method !== 'string' && !('result' in message) && !('error' in message)) {
      refuse(message.method === undefined ? 'it names no method' : 'its method is not a name');
      return;
    }

    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) {
        this.#handleNotification(message.method, message.params);
      } else {
        void this.#handleRequest(message.id, message.method, message.params);
      }
      return;
    }

    if (message.id !== undefined && message.id !== null) {
      const waiting = this.#pending.get(message.id);
      if (waiting === undefined) {
        return;
      }
      this.#pending.delete(message.id);
      // JSON-RPC 1.0 had both members in every reply, one of them null, and
      // there are clients that still write it that way: a null error is an
      // answer, not an error with nothing in it to read.
      if (message.error !== undefined && message.error !== null) {
        waiting.reject(new ResponseError(message.error.code, message.error.message));
      } else {
        waiting.resolve(message.result ?? null);
      }
    }
  }

  #handleNotification(method: string, params: unknown): void {
    const handler = this.#notifications.get(method);
    if (handler === undefined) {
      return;
    }
    try {
      if (!this.gate(method, false)) {
        return;
      }
      handler(params);
    } catch (thrown) {
      this.onProblem(`Handling "${method}" failed: ${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}`);
    }
  }

  async #handleRequest(id: Id, method: string, params: unknown): Promise<void> {
    try {
      this.gate(method, true);
    } catch (thrown) {
      const code = thrown instanceof ResponseError ? thrown.code : ErrorCodes.InternalError;
      this.#send({jsonrpc: '2.0', id, error: {code, message: thrown instanceof Error ? thrown.message : String(thrown)}});
      return;
    }
    const handler = this.#requests.get(method);
    if (handler === undefined) {
      this.#send({
        jsonrpc: '2.0',
        id,
        error: {code: ErrorCodes.MethodNotFound, message: `Unhandled method ${method}`},
      });
      return;
    }
    try {
      const result = await handler(params);
      this.#send({jsonrpc: '2.0', id, result: result ?? null});
    } catch (thrown) {
      const code = thrown instanceof ResponseError ? thrown.code : ErrorCodes.InternalError;
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      if (!(thrown instanceof ResponseError)) {
        this.onProblem(`Handling "${method}" failed: ${thrown instanceof Error ? (thrown.stack ?? message) : message}`);
      }
      this.#send({jsonrpc: '2.0', id, error: {code, message}});
    }
  }
}
