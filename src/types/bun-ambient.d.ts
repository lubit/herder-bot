declare module "bun:sqlite" {
  export interface Changes {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export class Statement<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]> {
    all(...params: ParamsType): ReturnType[];
    get(...params: ParamsType): ReturnType | null;
    run(...params: ParamsType): Changes;
    finalize(): void;
  }

  export class Database {
    constructor(filename?: string, options?: { readonly?: boolean; create?: boolean; strict?: boolean });
    readonly filename: string;
    readonly inTransaction: boolean;
    exec(sql: string): this;
    run(sql: string, ...params: unknown[]): Changes;
    query<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]>(
      sql: string
    ): Statement<ReturnType, ParamsType>;
    prepare<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]>(
      sql: string
    ): Statement<ReturnType, ParamsType>;
    transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): {
      (...args: Args): Result;
      immediate(...args: Args): Result;
    };
    close(throwOnError?: boolean): void;
  }
}

declare module "bun:test" {
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: () => void | Promise<void>, timeout?: number): void;
  export function test(name: string, fn: () => void | Promise<void>, timeout?: number): void;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;

  export interface Matchers<T> {
    toBe(expected: T): void;
    toEqual(expected: unknown): void;
    toMatchObject(expected: object): void;
    toStrictEqual(expected: unknown): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeGreaterThan(n: number): void;
    toBeGreaterThanOrEqual(n: number): void;
    toBeLessThan(n: number): void;
    toBeLessThanOrEqual(n: number): void;
    toContain(item: unknown): void;
    toMatch(pattern: RegExp | string): void;
    toHaveLength(length: number): void;
    toThrow(expected?: string | RegExp | Error): void;
    resolves: Matchers<Awaited<T>>;
    rejects: Matchers<unknown>;
    not: Matchers<T>;
  }

  export function expect<T>(actual: T): Matchers<T>;
}

declare namespace Bun {
  export namespace TOML {
    export function parse(input: string): unknown;
  }

  export interface ServerWebSocket<Data = unknown> {
    data: Data;
    readonly readyState: number;
    send(data: string | Uint8Array): number;
    close(code?: number, reason?: string): void;
  }

  export interface Server<Data = unknown> {
    readonly port: number;
    readonly hostname: string;
    readonly url: URL;
    upgrade(req: Request, options?: { data?: Data; headers?: HeadersInit }): boolean;
    stop(closeActiveConnections?: boolean): Promise<void>;
  }

  export interface ServeOptions<Data = unknown> {
    port?: number;
    hostname?: string;
    unix?: string;
    fetch(req: Request, server: Server<Data>): Response | Promise<Response> | undefined;
    websocket?: {
      idleTimeout?: number;
      open?(ws: ServerWebSocket<Data>): void | Promise<void>;
      message(ws: ServerWebSocket<Data>, message: string | Buffer): void | Promise<void>;
      close?(ws: ServerWebSocket<Data>, code: number, reason: string): void | Promise<void>;
    };
  }

  export function serve<Data = unknown>(options: ServeOptions<Data>): Server<Data>;
  export function sleep(ms: number): Promise<void>;

  export interface Terminal {
    write(data: string | Uint8Array): number;
    close(): void;
  }

  export function spawn(command: string[], options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    terminal: { cols?: number; rows?: number; data(terminal: Terminal, bytes: Uint8Array): void };
  }): { readonly exited: Promise<number>; readonly terminal?: Terminal };
}

interface ImportMeta {
  readonly dir: string;
}
