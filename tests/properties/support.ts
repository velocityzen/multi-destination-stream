import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Duplex, type DuplexOptions, Transform, Writable } from "node:stream";

/**
 * Shared generators, destinations and helpers for the property tests.
 *
 * Each test case draws its own policy first (pool size, chunk shape, delay
 * patterns, kinds of destination and how they are created), then the values
 * under that policy, so some cases go deep into one corner and the union
 * covers the input space. Every destination's plan is drawn up front, so
 * draws never depend on the order streams run in, and a failing case replays
 * and shrinks the same way every time.
 */

/** A chunk: its id and its position in the input. */
export interface Chunk {
  id: string;
  seq: number;
}

/**
 * Ids that break plain-object lookups or look like other values, the empty
 * string, and strings that differ only in Unicode normalization.
 */
const awkwardIds = [
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "prototype",
  "write",
  "on",
  "",
  "0",
  "01",
  "-0",
  "NaN",
  "undefined",
  "null",
  " ",
  "\0",
  "\u00e9",
  "e\u0301",
  "\u212b",
  "\u00c5",
];

/** Lone surrogates: valid in a JS string, not in UTF-8. */
const loneSurrogates = gs
  .integers({ minValue: 0xd800, maxValue: 0xdfff })
  .map((code) => String.fromCharCode(code));

/** Ids up to 8000 characters, built from a short pattern. */
const longIds = gs
  .tuples(
    gs.text({ minSize: 1, maxSize: 4 }),
    gs.integers({ minValue: 1, maxValue: 2000 }),
  )
  .map(([pattern, times]) => pattern.repeat(times));

export const ids = gs.oneOf(
  gs.sampledFrom(awkwardIds),
  gs.text(),
  gs.text({ alphabet: "ab", maxSize: 3 }),
  loneSurrogates,
  longIds,
);

/** How many ids a test case uses: one, a few, or many. */
const poolSizes = gs.oneOf(
  gs.integers({ minValue: 1, maxValue: 8 }),
  gs.sampledFrom([16, 17, 64, 256]),
);

/** As many distinct ids as the drawn pool size. */
export function drawIdPool(tc: TestCase): string[] {
  const size = tc.draw(poolSizes, "poolSize");
  return tc.draw(
    gs.arrays(ids, { minSize: size, maxSize: size, unique: true }),
    "pool",
  );
}

/** Run lengths around the default object-mode highWaterMark, and long runs. */
const runLengths = gs.oneOf(
  gs.integers({ minValue: 1, maxValue: 20 }),
  gs.sampledFrom([15, 16, 17, 1023, 1024, 1025]),
  gs.integers({ minValue: 1, maxValue: 3000 }),
);

/**
 * Chunks whose ids come from `pool`, numbered in input order, at most `cap`
 * of them. A test case picks each chunk's id on its own, writes runs of one
 * id, which fill that destination while the others idle, or goes round the
 * pool, which reaches every id however large the pool.
 */
export function drawChunks(
  tc: TestCase,
  pool: readonly string[],
  cap = 3000,
): Chunk[] {
  const shape = tc.draw(
    gs.sampledFrom(["picks", "runs", "round"]),
    "chunkShape",
  );
  let picked: string[];
  if (shape === "round") {
    const length = tc.draw(
      gs.integers({ minValue: 0, maxValue: cap }),
      "roundChunks",
    );
    picked = Array.from({ length }, (_, seq) => pool[seq % pool.length] ?? "");
  } else if (shape === "picks") {
    const maxSize = tc.draw(gs.sampledFrom([40, 300, cap]), "maxChunks");
    picked = tc.draw(
      gs.arrays(gs.sampledFrom(pool), { maxSize: Math.min(maxSize, cap) }),
      "chunkIds",
    );
  } else {
    const runs = tc.draw(
      gs.arrays(gs.tuples(gs.sampledFrom(pool), runLengths), { maxSize: 20 }),
      "runs",
    );
    picked = runs
      .flatMap(([id, length]) => Array.from({ length }, () => id))
      .slice(0, cap);
  }
  return picked.map((id, seq) => ({ id, seq }));
}

/**
 * How a destination answers: at once, on a microtask, on process.nextTick, on
 * the next turn of the event loop, or after a timer.
 */
export type Delay = "sync" | "microtask" | "nextTick" | "immediate" | "timer";

export const delays = gs.sampledFrom<Delay>([
  "sync",
  "microtask",
  "nextTick",
  "immediate",
  "timer",
]);

/** A destination's delays, used in turn: one, or a mix. */
export const delayPatterns = gs.arrays(delays, { minSize: 1, maxSize: 4 });

export function after(delay: Delay, callback: () => void): void {
  switch (delay) {
    case "sync":
      callback();
      return;
    case "microtask":
      queueMicrotask(callback);
      return;
    case "nextTick":
      process.nextTick(callback);
      return;
    case "immediate":
      setImmediate(callback);
      return;
    case "timer":
      setTimeout(callback, 0);
      return;
  }
}

/** Calls `after` with each delay of `pattern` in turn. */
export function cycle(
  pattern: readonly Delay[],
): (callback: () => void) => void {
  let i = 0;
  return (callback) => {
    const delay = pattern[i % pattern.length] ?? "sync";
    i += 1;
    after(delay, callback);
  };
}

/**
 * A destination's kind:
 *
 * - writable: a Writable that records its chunks
 * - writev: a Writable that takes its buffered chunks in batches
 * - hidden: a Duplex whose readable side is off, so its output isn't read
 * - echo: a Transform that outputs each chunk `copies` times (0 drops it)
 * - summary: a Duplex that outputs a summary once its input ends
 * - early: a Duplex that outputs one marker and ends its output at once,
 *   while its input goes on
 */
export type Kind =
  "writable" | "writev" | "hidden" | "echo" | "summary" | "early";

/** The kinds whose output nobody needs to read. */
export const writableKinds: readonly Kind[] = ["writable", "writev", "hidden"];

export const allKinds: readonly Kind[] = [
  ...writableKinds,
  "echo",
  "summary",
  "early",
];

/**
 * How `createNewDestination` hands the destination over: returned, through a
 * promise resolved now, on the next turn or after a timer, or through a
 * thenable that calls back at once or on the next turn.
 */
export type Creation =
  "sync" | "resolved" | "delayed" | "timer" | "syncThenable" | "lateThenable";

export const creations = gs.sampledFrom<Creation>([
  "sync",
  "resolved",
  "delayed",
  "timer",
  "syncThenable",
  "lateThenable",
]);

export interface Plan {
  kind: Kind;
  creation: Creation;
  write: Delay[];
  final: Delay;
  highWaterMark: number | undefined;
  /** How many times an echo outputs each chunk. */
  copies: number;
}

/**
 * The default, 0 (every write waits for 'drain'), small values, the default
 * object-mode mark and its neighbours, and anything up to 100,000.
 */
export const highWaterMarks = gs.oneOf(
  gs.just(undefined),
  gs.just(0),
  gs.integers({ minValue: 1, maxValue: 4 }),
  gs.sampledFrom([15, 16, 17, 1024, 16_384]),
  gs.integers({ minValue: 0, maxValue: 100_000 }),
);

/**
 * The stream's own options: one highWaterMark for both sides or one for each,
 * and autoDestroy and emitClose left out, on or off.
 */
export function drawStreamOptions(tc: TestCase): DuplexOptions {
  const sides = tc.draw(gs.sampledFrom(["both", "split"]), "highWaterMarks");
  const marks: DuplexOptions =
    sides === "both"
      ? { highWaterMark: tc.draw(highWaterMarks, "highWaterMark") }
      : {
          readableHighWaterMark: tc.draw(
            highWaterMarks,
            "readableHighWaterMark",
          ),
          writableHighWaterMark: tc.draw(
            highWaterMarks,
            "writableHighWaterMark",
          ),
        };
  const flag = gs.oneOf(gs.just(undefined), gs.booleans());
  return {
    ...marks,
    autoDestroy: tc.draw(flag, "autoDestroy"),
    emitClose: tc.draw(flag, "emitClose"),
  };
}

export function drawPlan(tc: TestCase, kinds: readonly Kind[]): Plan {
  return {
    kind: tc.draw(gs.sampledFrom([...kinds]), "kind"),
    creation: tc.draw(creations, "creation"),
    write: tc.draw(delayPatterns, "write"),
    final: tc.draw(delays, "final"),
    highWaterMark: tc.draw(highWaterMarks, "destinationHighWaterMark"),
    copies: tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "copies"),
  };
}

/**
 * What a destination saw: the chunks written to it, and the most chunks it
 * held at once, written but not yet processed.
 */
export interface Record {
  id: string;
  received: Chunk[];
  destination: Duplex | Writable;
  peakBuffered: number;
  /** The most chunks a writev destination took at once. */
  largestBatch: number;
}

/** A summary destination's single output. */
export interface Summary {
  id: string;
  count: number;
}

/** An early destination's single output. */
export interface Early {
  id: string;
  early: true;
}

/** Builds the destination a plan describes, recording what it receives. */
export function buildDestination(
  id: string,
  plan: Plan,
  records: Map<string, Record>,
): Duplex | Writable {
  const received: Chunk[] = [];
  const options = { objectMode: true, highWaterMark: plan.highWaterMark };
  const wait = cycle(plan.write);
  const record: Record = {
    id,
    received,
    destination: undefined as unknown as Writable,
    peakBuffered: 0,
    largestBatch: 0,
  };

  let destination: Duplex | Writable;
  switch (plan.kind) {
    case "writable":
      destination = new Writable({
        ...options,
        write(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          wait(callback);
        },
        final(callback) {
          after(plan.final, callback);
        },
      });
      break;

    case "writev":
      destination = new Writable({
        ...options,
        writev(chunks: Array<{ chunk: Chunk }>, callback) {
          received.push(...chunks.map(({ chunk }) => chunk));
          record.largestBatch = Math.max(record.largestBatch, chunks.length);
          wait(callback);
        },
        final(callback) {
          after(plan.final, callback);
        },
      });
      break;

    case "hidden":
      destination = new Duplex({
        ...options,
        readable: false,
        write(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          wait(callback);
        },
        final(callback) {
          after(plan.final, callback);
        },
        read() {
          // the readable side is off
        },
      } as DuplexOptions);
      break;

    case "echo":
      destination = new Transform({
        ...options,
        transform(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          wait(() => {
            for (let copy = 0; copy < plan.copies; copy += 1) {
              this.push(chunk);
            }
            callback();
          });
        },
        flush(callback) {
          after(plan.final, callback);
        },
      });
      break;

    case "summary": {
      const summary = new Duplex({
        ...options,
        write(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          wait(callback);
        },
        final(callback) {
          after(plan.final, () => {
            summary.push({ id, count: received.length } satisfies Summary);
            summary.push(null);
            callback();
          });
        },
        read() {
          // the summary is pushed by final
        },
      });
      destination = summary;
      break;
    }

    case "early": {
      const early = new Duplex({
        ...options,
        write(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          wait(callback);
        },
        final(callback) {
          after(plan.final, callback);
        },
        read() {
          // pushed below
        },
      });
      early.push({ id, early: true } satisfies Early);
      early.push(null);
      destination = early;
      break;
    }
  }

  record.destination = destination;
  const write = destination.write.bind(destination) as (
    ...args: unknown[]
  ) => boolean;
  (destination as { write: (...args: unknown[]) => boolean }).write = (
    ...args
  ) => {
    const accepted = write(...args);
    record.peakBuffered = Math.max(
      record.peakBuffered,
      destination.writableLength,
    );
    return accepted;
  };

  records.set(id, record);
  return destination;
}

/** Hands a destination over the way the plan says. */
export function create<T>(
  creation: Creation,
  make: () => T,
): T | PromiseLike<T> {
  switch (creation) {
    case "sync":
      return make();
    case "resolved":
      return Promise.resolve().then(make);
    case "delayed":
      return later(setImmediate, make);
    case "timer":
      return later((callback) => setTimeout(callback, 0), make);
    case "syncThenable":
      return thenable((settle) => {
        settle();
      }, make);
    case "lateThenable":
      return thenable(setImmediate, make);
  }
}

function later<T>(
  schedule: (callback: () => void) => unknown,
  make: () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    schedule(() => {
      try {
        resolve(make());
      } catch (error) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      }
    });
  });
}

/**
 * A PromiseLike that isn't a Promise. It settles once, when `schedule` first
 * calls back, and hands every `then` the same outcome.
 */
function thenable<T>(
  schedule: (callback: () => void) => unknown,
  make: () => T,
): PromiseLike<T> {
  let outcome: { value: T } | { error: unknown } | undefined;
  const settle = () => {
    if (!outcome) {
      try {
        outcome = { value: make() };
      } catch (error) {
        outcome = { error };
      }
    }
    return outcome;
  };

  return {
    then<R1 = T, R2 = never>(
      onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      schedule(() => {
        const settled = settle();
        if ("error" in settled) {
          onRejected?.(settled.error);
        } else {
          onFulfilled?.(settled.value);
        }
      });
      // the stream ignores what then returns
      return undefined as unknown as PromiseLike<R1 | R2>;
    },
  };
}

/** The chunks for each id, in input order. */
export function byId(chunks: readonly Chunk[]): Map<string, Chunk[]> {
  const model = new Map<string, Chunk[]>();
  for (const chunk of chunks) {
    let forId = model.get(chunk.id);
    if (!forId) {
      forId = [];
      model.set(chunk.id, forId);
    }
    forId.push(chunk);
  }
  return model;
}

/** Fails when `promise` hasn't settled within `ms`. */
export function withDeadline<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`did not settle within ${ms} ms`));
    }, ms);
  });

  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

/** Waits for pending I/O callbacks and the microtasks they queue. */
export async function tick(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Throws with `message` unless `condition` holds. */
export function check(condition: boolean, message: () => string): void {
  if (!condition) {
    throw new Error(message());
  }
}

export function show(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v,
  );
}
