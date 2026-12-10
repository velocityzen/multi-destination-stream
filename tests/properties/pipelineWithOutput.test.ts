import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { PassThrough, Readable, Transform } from "node:stream";
import { describe, expect, test } from "vitest";
import { type PipelineStage, pipelineWithOutput } from "../../lib/index.js";
import { withDeadline } from "./support.js";

// Property 6 of MM-1263: any chain of stages, Node streams, async generator
// functions and web TransformStreams, that map, drop, repeat or delay values,
// with or without options, resolves with what applying the stages in order to
// the input gives, or rejects with an AbortError when the signal is aborted.

type StageKind =
  | "passThrough"
  | "increment"
  | "double"
  | "even"
  | "negate"
  | "twice"
  | "positive"
  | "slow"
  | "tight";

const stages: Record<
  StageKind,
  {
    make: () => PipelineStage;
    model: (values: number[]) => number[];
  }
> = {
  passThrough: {
    make: () => new PassThrough({ objectMode: true }),
    model: (values) => values,
  },
  // a Node Transform
  increment: {
    make: () =>
      new Transform({
        objectMode: true,
        transform(n: number, _encoding, callback) {
          callback(null, n + 1);
        },
      }),
    model: (values) => values.map((n) => n + 1),
  },
  // an async generator function
  double: {
    make: () =>
      async function* (source: AsyncIterable<number>) {
        for await (const n of source) {
          yield n * 2;
        }
      },
    model: (values) => values.map((n) => n * 2),
  },
  // a Transform that drops chunks
  even: {
    make: () =>
      new Transform({
        objectMode: true,
        transform(n: number, _encoding, callback) {
          callback(null, n % 2 === 0 ? n : undefined);
        },
      }),
    model: (values) => values.filter((n) => n % 2 === 0),
  },
  // an async generator function that yields each value twice
  twice: {
    make: () =>
      async function* (source: AsyncIterable<number>) {
        for await (const n of source) {
          yield n;
          yield n;
        }
      },
    model: (values) => values.flatMap((n) => [n, n]),
  },
  // a web TransformStream that drops values
  positive: {
    make: () =>
      new TransformStream<number, number>({
        transform(n, controller) {
          if (n > 0) {
            controller.enqueue(n);
          }
        },
      }),
    model: (values) => values.filter((n) => n > 0),
  },
  // a Transform that answers on the next turn
  slow: {
    make: () =>
      new Transform({
        objectMode: true,
        transform(n: number, _encoding, callback) {
          setImmediate(callback, null, n);
        },
      }),
    model: (values) => values,
  },
  // a PassThrough that buffers nothing
  tight: {
    make: () => new PassThrough({ objectMode: true, highWaterMark: 0 }),
    model: (values) => values,
  },
  // a web TransformStream
  negate: {
    make: () =>
      new TransformStream<number, number>({
        transform(n, controller) {
          controller.enqueue(-n);
        },
      }),
    model: (values) => values.map((n) => -n),
  },
};

/** Any safe integer, any double (NaN and the infinities too). */
const numbers = gs.oneOf(gs.integers(), gs.floats());

const optionsFor = {
  empty: () => ({}),
  signal: () => ({ signal: new AbortController().signal }),
  aborted: () => ({ signal: AbortSignal.abort() }),
  end: () => ({ end: true }),
  noEnd: () => ({ end: false }),
};

describe("pipelineWithOutput", () => {
  test("equals the stages applied in order", () =>
    hegel.testAsync(async (tc) => {
      const values = tc.draw(
        gs.oneOf(
          gs.arrays(numbers),
          // up to 5000 values, repeating a short pattern
          gs
            .tuples(
              gs.arrays(numbers, { minSize: 1, maxSize: 8 }),
              gs.integers({ minValue: 0, maxValue: 5000 }),
            )
            .map(([pattern, length]) =>
              Array.from(
                { length },
                (_, i) => pattern[i % pattern.length] ?? 0,
              ),
            ),
        ),
        "values",
      );
      const chain = tc.draw(
        gs.arrays(gs.sampledFrom(Object.keys(stages) as StageKind[]), {
          maxSize: 30,
        }),
        "chain",
      );
      const options = tc.draw(
        gs.sampledFrom([
          "none",
          "empty",
          "signal",
          "aborted",
          "end",
          "noEnd",
        ] as const),
        "options",
      );

      tc.event(`options: ${options}`);
      tc.eventValue("values", values.length);
      tc.eventValue("stages", chain.length);
      const made = chain.map((kind) => stages[kind].make());
      const source = Readable.from(values);
      const run =
        options === "none"
          ? pipelineWithOutput<number>(source, ...made)
          : pipelineWithOutput<number>(source, ...made, optionsFor[options]());

      if (options === "aborted") {
        await expect(withDeadline(run)).rejects.toMatchObject({
          name: "AbortError",
        });
        return;
      }

      const expected = chain.reduce(
        (current, kind) => stages[kind].model(current),
        values,
      );
      // -0 and 0 are the same number here
      expect((await withDeadline(run, 30_000)).map((n) => n + 0)).toEqual(
        expected.map((n) => n + 0),
      );
    }));
});
