import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Duplex } from "node:stream";
import { describe, expect, test } from "vitest";
import { createMultiDestinationStream } from "../../lib/index.js";
import {
  type Delay,
  after,
  check,
  delays,
  tick,
  withDeadline,
} from "./support.js";

// Property 4 of MM-1263: whatever the consumer's pace, the stream's output
// buffer never holds more than its high-water mark plus one chunk per readable
// destination, and every chunk the destinations produce is delivered once,
// in order per destination.

interface Produced {
  id: number;
  n: number;
}

/** A Duplex that outputs `count` chunks as fast as it is read. */
function producer(
  id: number,
  count: number,
  highWaterMark: number,
  delay: Delay,
): Duplex {
  let n = 0;
  return new Duplex({
    objectMode: true,
    highWaterMark,
    write(_chunk, _encoding, callback) {
      callback();
    },
    read() {
      after(delay, () => {
        if (n < count) {
          n += 1;
          this.push({ id, n } satisfies Produced);
        } else {
          this.push(null);
        }
      });
    },
  });
}

describe("backpressure", () => {
  test("the output buffer stays bounded and every chunk arrives once", () =>
    hegel.testAsync(async (tc) => {
      const counts = tc.draw(
        gs.arrays(gs.integers({ minValue: 0, maxValue: 200 }), {
          minSize: 1,
          maxSize: 4,
        }),
        "counts",
      );
      const highWaterMark = tc.draw(
        gs.integers({ minValue: 1, maxValue: 16 }),
        "highWaterMark",
      );
      const producerHighWaterMark = tc.draw(
        gs.integers({ minValue: 1, maxValue: 8 }),
        "producerHighWaterMark",
      );
      const delay = tc.draw(delays, "delay");
      // how many turns the consumer waits after each chunk, in rotation
      const pauses = tc.draw(
        gs.arrays(gs.integers({ minValue: 0, maxValue: 2 }), {
          minSize: 1,
          maxSize: 6,
        }),
        "pauses",
      );

      const stream = createMultiDestinationStream<number, Produced>({
        objectMode: true,
        highWaterMark,
        getDestinationId: String,
        createNewDestination: (id) =>
          producer(id, counts[id] ?? 0, producerHighWaterMark, delay),
      });

      const bound = highWaterMark + counts.length;
      let largest = 0;
      const received: Produced[] = [];

      const consume = async () => {
        let i = 0;
        for await (const chunk of stream as AsyncIterable<Produced>) {
          largest = Math.max(largest, stream.readableLength);
          received.push(chunk);
          const pause = pauses[i % pauses.length] ?? 0;
          i += 1;
          if (pause > 0) {
            await tick(pause);
            largest = Math.max(largest, stream.readableLength);
          }
        }
      };

      counts.forEach((_count, id) => {
        stream.write(id);
      });
      stream.end();

      await withDeadline(consume(), 10_000);

      check(
        largest <= bound,
        () => `the output buffer held ${largest} chunks, over ${bound}`,
      );

      const expected = counts.flatMap((count, id) =>
        Array.from({ length: count }, (_, n) => ({ id, n: n + 1 })),
      );
      const byProducer = (chunks: Produced[]) =>
        counts.map((_count, id) => chunks.filter((chunk) => chunk.id === id));
      expect(byProducer(received)).toEqual(byProducer(expected));
    }));
});
