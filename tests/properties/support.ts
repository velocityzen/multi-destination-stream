import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Duplex, Transform, Writable } from "node:stream";

/**
 * Shared generators, destinations and helpers for the property tests.
 *
 * A test case draws a small pool of ids, then chunks that pick their id from
 * the pool, so most ids get several chunks. Each id gets a destination plan
 * drawn up front, so draws never depend on the order streams run in, and a
 * failing case replays and shrinks the same way every time.
 */

/** A chunk: its id and its position in the input. */
export interface Chunk {
  id: string;
  seq: number;
}

/**
 * Ids that break plain-object lookups, the empty string, and ids from the
 * whole of Unicode.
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
];

export const ids = gs.oneOf(
  gs.sampledFrom(awkwardIds),
  gs.sampledFrom(["a", "b", "c"]),
  gs.text({ maxSize: 4 }),
);

/** 1 to `max` distinct ids. */
export function drawIdPool(tc: TestCase, max = 6): string[] {
  const pool = tc.draw(gs.arrays(ids, { minSize: 1, maxSize: max }), "pool");
  return [...new Set(pool)];
}

/** Chunks whose ids come from `pool`, numbered in input order. */
export function drawChunks(
  tc: TestCase,
  pool: readonly string[],
  maxSize = 40,
): Chunk[] {
  const picked = tc.draw(
    gs.arrays(gs.sampledFrom(pool), { maxSize }),
    "chunkIds",
  );
  return picked.map((id, seq) => ({ id, seq }));
}

/** How a destination answers: at once, on a microtask, or on the next turn. */
export type Delay = "sync" | "microtask" | "immediate";

export const delays = gs.sampledFrom<Delay>(["sync", "microtask", "immediate"]);

export function after(delay: Delay, callback: () => void): void {
  switch (delay) {
    case "sync":
      callback();
      return;
    case "microtask":
      queueMicrotask(callback);
      return;
    case "immediate":
      setImmediate(callback);
      return;
  }
}

/**
 * A destination's kind: a Writable that records its chunks, a Transform that
 * echoes each chunk to the output, a Duplex that outputs a summary once its
 * input ends, or a Duplex that outputs one marker and ends its output at once,
 * while its input goes on.
 */
export type Kind = "writable" | "echo" | "summary" | "early";

/** How `createNewDestination` hands the destination over. */
export type Creation = "sync" | "resolved" | "delayed";

export interface Plan {
  kind: Kind;
  creation: Creation;
  write: Delay;
  final: Delay;
  highWaterMark: number | undefined;
}

export const highWaterMarks = gs.oneOf(
  gs.just(undefined),
  gs.integers({ minValue: 1, maxValue: 4 }),
  gs.sampledFrom([16, 1024]),
);

export function drawPlan(tc: TestCase, kinds: readonly Kind[]): Plan {
  return {
    kind: tc.draw(gs.sampledFrom([...kinds]), "kind"),
    creation: tc.draw(
      gs.sampledFrom<Creation>(["sync", "resolved", "delayed"]),
      "creation",
    ),
    write: tc.draw(delays, "write"),
    final: tc.draw(delays, "final"),
    highWaterMark: tc.draw(highWaterMarks, "destinationHighWaterMark"),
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

  let destination: Duplex | Writable;
  switch (plan.kind) {
    case "writable":
      destination = new Writable({
        ...options,
        write(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          after(plan.write, callback);
        },
        final(callback) {
          after(plan.final, callback);
        },
      });
      break;

    case "echo":
      destination = new Transform({
        ...options,
        transform(chunk: Chunk, _encoding, callback) {
          received.push(chunk);
          after(plan.write, () => {
            callback(null, chunk);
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
          after(plan.write, callback);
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
          after(plan.write, callback);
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

  const record: Record = { id, received, destination, peakBuffered: 0 };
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
export function create<T>(creation: Creation, make: () => T): T | Promise<T> {
  switch (creation) {
    case "sync":
      return make();
    case "resolved":
      return Promise.resolve().then(make);
    case "delayed":
      return new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            resolve(make());
          } catch (error) {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(error);
          }
        });
      });
  }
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
