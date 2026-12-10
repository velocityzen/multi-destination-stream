import { Duplex, PassThrough, Readable, Writable } from "node:stream";

/** Chunks each destination received, by id. */
export type Received<T> = Map<string, T[]>;

/** An object-mode Writable that records what it receives under `id`. */
export function recordingWritable<T>(
  received: Received<T>,
  id: string,
  options: { objectMode?: boolean; highWaterMark?: number } = {},
): Writable {
  const chunks: T[] = [];
  received.set(id, chunks);

  return new Writable({
    objectMode: options.objectMode ?? true,
    highWaterMark: options.highWaterMark,
    write(data: T, _encoding, callback) {
      chunks.push(data);
      callback();
    },
  });
}

/**
 * An object-mode Duplex that counts what it receives and, once its input
 * ends, outputs `[id, count]`.
 */
export function countingDuplex(id: string): Duplex {
  let count = 0;
  const destination = new Duplex({
    objectMode: true,
    write(_data, _encoding, callback) {
      count += 1;
      callback();
    },
    final(callback) {
      destination.push([id, count]);
      destination.push(null);
      callback();
    },
    read() {
      // output is pushed by final
    },
  });

  return destination;
}

/** An object-mode PassThrough. */
export function passThrough(): PassThrough {
  return new PassThrough({ objectMode: true });
}

/** An object-mode Readable of `chunks`. */
export function source(chunks: readonly unknown[]): Readable {
  return Readable.from(chunks);
}

/** A Readable that outputs `chunks` and then fails with `error`. */
export function failingSource(
  chunks: readonly unknown[],
  error: Error,
): Readable {
  let index = 0;
  return new Readable({
    objectMode: true,
    highWaterMark: 1,
    read() {
      if (index < chunks.length) {
        this.push(chunks[index]);
        index += 1;
      } else {
        this.destroy(error);
      }
    },
  });
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Waits for pending I/O callbacks and the microtasks they queue. */
export function tick(times = 1): Promise<void> {
  let promise = Promise.resolve();
  for (let i = 0; i < times; i += 1) {
    promise = promise.then(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    );
  }
  return promise;
}
