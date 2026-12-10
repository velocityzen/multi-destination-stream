import { Transform } from "node:stream";
import { describe, expect, test } from "vitest";
import { pipelineWithOutput } from "../lib/index.js";
import { passThrough, source } from "./helpers.js";

describe("pipelineWithOutput", () => {
  test("collects the last stage's output", async () => {
    const double = new Transform({
      objectMode: true,
      transform(chunk: number, _encoding, callback) {
        callback(null, chunk * 2);
      },
    });

    await expect(
      pipelineWithOutput<number>(source([1, 2, 3]), passThrough(), double),
    ).resolves.toEqual([2, 4, 6]);
  });

  test("a source alone resolves with its chunks", async () => {
    await expect(pipelineWithOutput<number>(source([1, 2]))).resolves.toEqual([
      1, 2,
    ]);
  });

  test("empty input resolves with []", async () => {
    await expect(
      pipelineWithOutput<number>(source([]), passThrough()),
    ).resolves.toEqual([]);
  });

  test("an async generator function as the last stage", async () => {
    await expect(
      pipelineWithOutput<number>(
        source([1, 2]),
        async function* (chunks: AsyncIterable<number>) {
          for await (const chunk of chunks) {
            yield chunk * 10;
          }
        },
      ),
    ).resolves.toEqual([10, 20]);
  });

  test("a web TransformStream as the last stage", async () => {
    const double = new TransformStream<number, number>({
      transform(chunk, controller) {
        controller.enqueue(chunk * 2);
      },
    });

    await expect(
      pipelineWithOutput<number>(source([1, 2]), double),
    ).resolves.toEqual([2, 4]);
  });

  test("options are passed to pipeline", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      pipelineWithOutput<number>(source([1, 2]), passThrough(), {
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/);
  });

  test("an empty options object is taken as options", async () => {
    await expect(
      pipelineWithOutput<number>(source([1]), passThrough(), {}),
    ).resolves.toEqual([1]);
  });
});
