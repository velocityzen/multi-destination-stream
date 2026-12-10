import { Duplex, Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import { createMultiDestinationStream } from "../lib/index.js";
import { tick } from "./helpers.js";

/** A Duplex that outputs 1..total as fast as it's read. */
function producer(total: number, produced: { count: number }): Duplex {
  return new Duplex({
    objectMode: true,
    highWaterMark: 4,
    write(_chunk, _encoding, callback) {
      callback();
    },
    read() {
      if (produced.count < total) {
        produced.count += 1;
        this.push(produced.count);
      } else {
        this.push(null);
      }
    },
  });
}

describe("output backpressure", () => {
  test("destinations stop when nobody reads the output", async () => {
    const produced = { count: 0 };
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      highWaterMark: 4,
      getDestinationId: String,
      createNewDestination: () => producer(100_000, produced),
    });

    stream.write(1);
    await tick(20);

    // the stream's buffer plus the destination's own
    expect(stream.readableLength).toBeLessThanOrEqual(8);
    expect(produced.count).toBeLessThan(20);
  });

  test("reading resumes every paused destination, and each chunk arrives once", async () => {
    const counters = [{ count: 0 }, { count: 0 }, { count: 0 }];
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      highWaterMark: 2,
      getDestinationId: String,
      createNewDestination: (data) =>
        producer(1000, counters[data] ?? { count: 0 }),
    });

    stream.write(0);
    stream.write(1);
    stream.end(2);

    let total = 0;
    let sum = 0;
    for await (const chunk of stream as AsyncIterable<number>) {
      total += 1;
      sum += chunk;
      if (total % 100 === 0) {
        // a slow consumer
        await tick();
      }
    }

    expect(total).toBe(3000);
    expect(sum).toBe(3 * ((1000 * 1001) / 2));
  });
});

/**
 * An object-mode Writable whose writes wait until `release` is called, and
 * that records the chunks it has started on.
 */
function heldWritable(highWaterMark: number) {
  const started: number[] = [];
  const pending: Array<() => void> = [];
  const destination = new Writable({
    objectMode: true,
    highWaterMark,
    write(chunk: number, _encoding, callback) {
      started.push(chunk);
      pending.push(callback);
    },
  });

  return {
    destination,
    started,
    release() {
      for (const callback of pending.splice(0)) {
        callback();
      }
    },
  };
}

describe("input backpressure", () => {
  test("destinations work in parallel", async () => {
    const held = new Map<string, ReturnType<typeof heldWritable>>();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination(_data, id) {
        const destination = heldWritable(16);
        held.set(id, destination);
        return destination.destination;
      },
    });

    stream.write(1);
    stream.write(2);
    await tick();

    // both have started before either has finished its chunk
    expect(held.get("1")?.started).toEqual([1]);
    expect(held.get("2")?.started).toEqual([2]);

    const done = new Promise((resolve) => stream.on("finish", resolve));
    stream.end();
    for (const destination of held.values()) {
      destination.release();
    }
    await done;
  });

  test("a destination holds at most its highWaterMark, and the stream waits for it to drain", async () => {
    const held = heldWritable(2);
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      highWaterMark: 100,
      getDestinationId: () => "id",
      createNewDestination: () => held.destination,
    });

    for (let chunk = 1; chunk <= 10; chunk += 1) {
      stream.write(chunk);
    }
    await tick();

    expect(held.destination.writableLength).toBe(2);
    expect(stream.writableLength).toBe(9);

    const done = new Promise((resolve) => stream.on("finish", resolve));
    stream.end();
    while (held.started.length < 10) {
      held.release();
      await tick();
    }
    held.release();
    await done;

    expect(held.started).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});
