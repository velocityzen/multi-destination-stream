import { Duplex } from "node:stream";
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
