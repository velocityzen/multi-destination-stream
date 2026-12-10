import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Duplex } from "node:stream";
import { describe, expect, test } from "vitest";
import { createMultiDestinationStream } from "../../lib/index.js";
import {
  type Delay,
  check,
  cycle,
  delayPatterns,
  drawStreamOptions,
  highWaterMarks,
  tick,
  withDeadline,
} from "./support.js";

// Property 4 of MM-1263: whatever the consumer's pace, the high-water marks
// and how fast each producer answers, the stream's output buffer never holds
// more than its readable high-water mark plus one chunk per readable
// destination, and every chunk the destinations produce is delivered once, in
// order per destination.

interface Produced {
  id: number;
  n: number;
}

/** A Duplex that outputs `count` chunks as fast as it is read. */
function producer(
  id: number,
  count: number,
  highWaterMark: number | undefined,
  delays: Delay[],
): Duplex {
  let n = 0;
  const wait = cycle(delays);
  return new Duplex({
    objectMode: true,
    highWaterMark,
    write(_chunk, _encoding, callback) {
      callback();
    },
    read() {
      wait(() => {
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
      const producers = tc.draw(
        gs.oneOf(
          gs.integers({ minValue: 1, maxValue: 4 }),
          gs.sampledFrom([16, 64]),
        ),
        "producers",
      );
      // at most 4000 chunks in all, shared among the producers
      const most = Math.floor(4000 / producers);
      const counts = tc
        .draw(
          gs.arrays(
            gs.oneOf(
              gs.integers({ minValue: 0, maxValue: 200 }),
              gs.sampledFrom([0, 1, 15, 16, 17, 1000]),
              gs.integers({ minValue: 0, maxValue: 3000 }),
            ),
            { minSize: producers, maxSize: producers },
          ),
          "counts",
        )
        .map((count) => Math.min(count, most));
      const options = drawStreamOptions(tc);
      const producerHighWaterMarks = tc.draw(
        gs.arrays(highWaterMarks, { minSize: producers, maxSize: producers }),
        "producerHighWaterMarks",
      );
      const producerDelays = tc.draw(
        gs.arrays(delayPatterns, { minSize: producers, maxSize: producers }),
        "producerDelays",
      );
      // how many turns the consumer waits after each chunk, in rotation
      const pauses = tc.draw(
        gs.arrays(
          gs.oneOf(
            gs.integers({ minValue: 0, maxValue: 2 }),
            gs.integers({ minValue: 0, maxValue: 20 }),
          ),
          { minSize: 1, maxSize: 6 },
        ),
        "pauses",
      );

      const stream = createMultiDestinationStream<number, Produced>({
        ...options,
        objectMode: true,
        getDestinationId: String,
        createNewDestination: (id) =>
          producer(
            id,
            counts[id] ?? 0,
            producerHighWaterMarks[id],
            producerDelays[id] ?? ["sync"],
          ),
      });

      const bound = stream.readableHighWaterMark + counts.length;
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

      await withDeadline(consume(), 30_000);

      tc.eventValue("chunks", received.length);
      if (largest >= stream.readableHighWaterMark) {
        tc.event("the output buffer reached its highWaterMark");
      }
      if (largest > stream.readableHighWaterMark) {
        tc.event("the output buffer went past its highWaterMark");
      }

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
