import {
  Duplex,
  type DuplexOptions,
  Readable,
  Writable,
  finished,
} from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../lib/index.js";
import {
  type Received,
  deferred,
  passThrough,
  recordingWritable,
  source,
  tick,
} from "./helpers.js";

describe("writable side", () => {
  test("pipeline resolves only after every destination has finished", async () => {
    const [first, second] = [deferred<undefined>(), deferred<undefined>()];
    const finishedIds: string[] = [];

    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination(_data, id) {
        const flush = id === "1" ? first : second;
        const destination = new Writable({
          objectMode: true,
          write(_chunk, _encoding, callback) {
            callback();
          },
          final(callback) {
            void flush.promise.then(() => {
              callback();
            });
          },
        });
        destination.on("finish", () => finishedIds.push(id));
        return destination;
      },
    });

    let resolved = false;
    const done = pipeline(source([1, 2]), stream).then(() => {
      resolved = true;
    });

    await tick(3);
    first.resolve(undefined);
    await tick(3);
    expect(resolved).toBe(false);

    second.resolve(undefined);
    await done;
    expect(finishedIds.sort()).toEqual(["1", "2"]);
  });

  test("a destination that fails to flush fails the pipeline", async () => {
    const destinations: Writable[] = [];
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination(data) {
        const destination = new Writable({
          objectMode: true,
          write(_chunk, _encoding, callback) {
            callback();
          },
          final(callback) {
            callback(data === 2 ? new Error("flush failed") : null);
          },
        });
        destinations.push(destination);
        return destination;
      },
    });

    await expect(pipeline(source([1, 2, 3]), stream)).rejects.toThrow(
      "flush failed",
    );
    await tick();
    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
    }
  });

  test("empty input finishes without creating a destination", async () => {
    let created = 0;
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => {
        created += 1;
        return passThrough();
      },
    });

    await pipeline(source([]), stream);

    expect(created).toBe(0);
  });
});

describe("readable side", () => {
  test("empty input ends the output", async () => {
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => passThrough(),
    });

    await expect(pipelineWithOutput(source([]), stream)).resolves.toEqual([]);
  });

  test("Writable destinations only: the output ends after the input", async () => {
    const received: Received<number> = new Map();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: (_data, id) => recordingWritable(received, id),
    });

    stream.resume();
    const ended = new Promise<void>((resolve, reject) => {
      finished(stream, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });

    stream.write(1);
    stream.end(2);
    await ended;

    expect(Object.fromEntries(received)).toEqual({ "1": [1], "2": [2] });
  });

  test("a destination ending early doesn't end the output while input flows", async () => {
    const input = new Readable({
      objectMode: true,
      read() {
        // pushed by the test
      },
    });

    const stream = createMultiDestinationStream<number, string>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination(data) {
        const destination = new Duplex({
          objectMode: true,
          write(_chunk, _encoding, callback) {
            callback();
          },
          read() {
            // pushed below
          },
        });

        if (data === 1) {
          // ends its output at once, before the input does
          destination.push("one");
          destination.push(null);
        } else {
          destination.on("finish", () => {
            destination.push("two");
            destination.push(null);
          });
        }

        return destination;
      },
    });

    const output = pipelineWithOutput<string>(input, stream);

    input.push(1);
    await tick(3);
    input.push(2);
    input.push(null);

    await expect(output).resolves.toEqual(["one", "two"]);
  });

  test("a destination created with its output already ended", async () => {
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () =>
        // Node supports `readable: false`; @types/node doesn't list it
        new Duplex({
          objectMode: true,
          readable: false,
          write(_chunk, _encoding, callback) {
            callback();
          },
        } as DuplexOptions),
    });

    await expect(pipelineWithOutput(source([1, 2]), stream)).resolves.toEqual(
      [],
    );
  });
});
