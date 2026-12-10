import { Duplex, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../lib/index.js";
import {
  type Received,
  deferred,
  failingSource,
  recordingWritable,
  source,
  tick,
} from "./helpers.js";

function recordingStream(
  received: Received<number>,
  destinations: Writable[],
  createError?: (id: string) => Error | undefined,
) {
  return createMultiDestinationStream<number>({
    objectMode: true,
    // one chunk in flight, so the source fails only after the stream has
    // taken every chunk before the failure
    highWaterMark: 1,
    getDestinationId: String,
    createNewDestination(_data, id) {
      const error = createError?.(id);
      if (error) {
        return Promise.reject(error);
      }

      const destination = recordingWritable(received, id);
      destinations.push(destination);
      return Promise.resolve(destination);
    },
  });
}

describe("errors", () => {
  test("a failing source destroys every destination", async () => {
    const received: Received<number> = new Map();
    const destinations: Writable[] = [];
    const stream = recordingStream(received, destinations);

    await expect(
      pipeline(failingSource([1, 1, 2, 2, 1], new Error("stop")), stream),
    ).rejects.toThrow("stop");

    expect(Object.fromEntries(received)).toEqual({
      "1": [1, 1, 1],
      "2": [2, 2],
    });
    expect(destinations).toHaveLength(2);
    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
      expect(destination.writableFinished).toBe(false);
    }
  });

  test("a rejected createNewDestination fails the pipeline", async () => {
    const received: Received<number> = new Map();
    const destinations: Writable[] = [];
    const stream = recordingStream(received, destinations, (id) =>
      id === "2" ? new Error("Failed to create destination") : undefined,
    );

    await expect(pipeline(source([1, 1, 2, 2, 1]), stream)).rejects.toThrow(
      "Failed to create destination",
    );

    expect(Object.fromEntries(received)).toEqual({ "1": [1, 1] });
    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
    }
  });

  test("a rejection with a non-Error value fails the pipeline with an Error", async () => {
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      createNewDestination: () => Promise.reject("no destination"),
    });

    await expect(pipeline(source([1]), stream)).rejects.toThrow(
      new Error("no destination"),
    );
  });

  test("a createNewDestination that throws fails the pipeline", async () => {
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination() {
        throw new Error("create threw");
      },
    });

    await expect(pipeline(source([1]), stream)).rejects.toThrow("create threw");
  });

  test("a getDestinationId that throws fails the pipeline", async () => {
    const received: Received<number> = new Map();
    const destinations: Writable[] = [];
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId(data) {
        if (data === 3) {
          throw new Error("no id");
        }
        return String(data);
      },
      createNewDestination(_data, id) {
        const destination = recordingWritable(received, id);
        destinations.push(destination);
        return destination;
      },
    });

    await expect(pipeline(source([1, 2, 3]), stream)).rejects.toThrow("no id");

    expect(destinations).toHaveLength(2);
    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
    }
  });

  test("nothing is routed after a write fails synchronously", async () => {
    const received: Received<number> = new Map();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId(data) {
        if (data === 1) {
          throw new Error("no id");
        }
        return "all";
      },
      createNewDestination: (_data, id) => recordingWritable(received, id),
    });
    const errors: Error[] = [];
    stream.on("error", (error) => errors.push(error));

    // buffered together, so Node writes them in one go
    stream.cork();
    for (const chunk of [0, 1, 2, 3]) {
      stream.write(chunk);
    }
    stream.uncork();
    await tick(2);

    expect(received.get("all")).toEqual([0]);
    expect(errors.map((error) => error.message)).toEqual(["no id"]);
  });

  test("a destination error fails the pipeline and destroys the others", async () => {
    const destinations: Writable[] = [];
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination(data) {
        const destination = new Writable({
          objectMode: true,
          write(_chunk, _encoding, callback) {
            callback(data === 2 ? new Error("write failed") : null);
          },
        });
        destinations.push(destination);
        return destination;
      },
    });

    await expect(pipeline(source([1, 2, 1]), stream)).rejects.toThrow(
      "write failed",
    );
    await tick();

    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
    }
  });

  test("a destination whose output closes before it ends fails the stream", async () => {
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => {
        const destination = new Duplex({
          objectMode: true,
          write(_chunk, _encoding, callback) {
            callback();
          },
          read() {
            // never ends its output
          },
        });
        destination.on("finish", () => {
          destination.destroy();
        });
        return destination;
      },
    });

    await expect(pipelineWithOutput(source([1]), stream)).rejects.toThrow(
      "Premature close",
    );
  });

  test("a destination whose write throws fails the pipeline", async () => {
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () =>
        new Writable({
          objectMode: true,
          write() {
            throw new Error("write threw");
          },
        }),
    });

    await expect(pipeline(source([1]), stream)).rejects.toThrow("write threw");
  });

  test("a destination destroyed while the stream waits for it to drain fails the pipeline", async () => {
    // takes one chunk and never finishes it
    const destination = new Writable({
      objectMode: true,
      highWaterMark: 1,
      write() {
        destination.destroy();
      },
    });
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => destination,
    });

    await expect(pipeline(source([1, 1]), stream)).rejects.toThrow(
      "Premature close",
    );
    expect(destination.destroyed).toBe(true);
  });

  test("a write to a destination destroyed without an error fails the stream", async () => {
    const received: Received<number> = new Map();
    const destination = recordingWritable(received, "1");
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => destination,
    });
    const error = new Promise<Error>((resolve) => {
      stream.on("error", resolve);
    });

    stream.write(1);
    await tick();
    destination.destroy();
    stream.write(1);

    expect((await error).message).toBe("Premature close");
    expect(received.get("1")).toEqual([1]);
  });

  test("a destination destroyed once ended with nothing left to write counts as finished", async () => {
    // as it does for Node's own finished() and pipeline(), even though its
    // final() never completes
    const destination = new Writable({
      objectMode: true,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(_callback) {
        // a flush that never ends
      },
    });
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => destination,
    });

    stream.write(1);
    stream.end();
    await tick();
    expect(destination.writableEnded).toBe(true);
    expect(destination.writableFinished).toBe(false);
    destination.destroy();

    await expect(
      finished(stream, { readable: false }),
    ).resolves.toBeUndefined();
  });

  test("a destination destroyed with a write in progress fails the stream", async () => {
    const destination = new Writable({
      objectMode: true,
      write(_chunk, _encoding, _callback) {
        // a write that never ends
      },
    });
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => destination,
    });

    stream.write(1);
    stream.end();
    await tick();
    expect(destination.writableEnded).toBe(true);
    destination.destroy();

    await expect(finished(stream, { readable: false })).rejects.toMatchObject({
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
  });

  test("errors reach the stream's own listeners outside pipeline", async () => {
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => Promise.reject(new Error("create failed")),
    });

    const error = new Promise<Error>((resolve) => {
      stream.on("error", resolve);
    });
    stream.write(1);

    expect((await error).message).toBe("create failed");
    // the stream doesn't listen to its own errors, so with no user listener
    // they are uncaught, as with any other stream
    expect(stream.listenerCount("error")).toBe(1);
  });

  test("a destination created after a destroy is destroyed", async () => {
    const pending = deferred<Writable>();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => pending.promise,
    });
    stream.on("error", () => {
      // expected
    });

    stream.write(1);
    await tick();
    stream.destroy(new Error("abort"));

    const written: unknown[] = [];
    const late = new Writable({
      objectMode: true,
      write(chunk, _encoding, callback) {
        written.push(chunk);
        callback();
      },
    });
    pending.resolve(late);
    await tick(2);

    expect(late.destroyed).toBe(true);
    expect(written).toEqual([]);
  });

  test("a rejection after a destroy doesn't emit a second error", async () => {
    const pending = deferred<Writable>();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => pending.promise,
    });
    const errors: Error[] = [];
    stream.on("error", (error) => errors.push(error));

    stream.write(1);
    await tick();
    stream.destroy(new Error("abort"));
    pending.reject(new Error("late"));
    await tick(2);

    expect(errors.map((error) => error.message)).toEqual(["abort"]);
  });

  test("destroying the stream destroys its destinations", async () => {
    const received: Received<number> = new Map();
    const destinations: Writable[] = [];
    const stream = recordingStream(received, destinations);

    stream.write(1);
    stream.write(2);
    await tick(2);
    stream.destroy();
    await tick();

    expect(destinations).toHaveLength(2);
    for (const destination of destinations) {
      expect(destination.destroyed).toBe(true);
    }
  });
});
