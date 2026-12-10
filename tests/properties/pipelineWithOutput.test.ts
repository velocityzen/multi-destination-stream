import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { PassThrough, Readable, Transform } from "node:stream";
import { describe, expect, test } from "vitest";
import { type PipelineStage, pipelineWithOutput } from "../../lib/index.js";
import { withDeadline } from "./support.js";

// Property 6 of MM-1263: any chain of stages, Node streams, async generator
// functions and web TransformStreams, with or without options, resolves with
// what applying the stages in order to the input gives.

type StageKind = "passThrough" | "increment" | "double" | "even" | "negate";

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

describe("pipelineWithOutput", () => {
  test("equals the stages applied in order", () =>
    hegel.testAsync(async (tc) => {
      const values = tc.draw(
        gs.arrays(gs.integers({ minValue: -1000, maxValue: 1000 }), {
          maxSize: 50,
        }),
        "values",
      );
      const chain = tc.draw(
        gs.arrays(gs.sampledFrom(Object.keys(stages) as StageKind[]), {
          maxSize: 5,
        }),
        "chain",
      );
      const options = tc.draw(
        gs.sampledFrom(["none", "empty", "signal"] as const),
        "options",
      );

      const made = chain.map((kind) => stages[kind].make());
      const source = Readable.from(values);
      const run =
        options === "none"
          ? pipelineWithOutput<number>(source, ...made)
          : pipelineWithOutput<number>(
              source,
              ...made,
              options === "empty"
                ? {}
                : { signal: new AbortController().signal },
            );

      const expected = chain.reduce(
        (current, kind) => stages[kind].model(current),
        values,
      );
      // -0 and 0 are the same number here
      expect((await withDeadline(run)).map((n) => n + 0)).toEqual(
        expected.map((n) => n + 0),
      );
    }));
});
