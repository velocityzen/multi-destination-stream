import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../lib/index.js";
import {
  type Received,
  countingDuplex,
  passThrough,
  recordingWritable,
  source,
} from "./helpers.js";

describe("routing", () => {
  test("each chunk goes to the destination for its id, in order", async () => {
    const received: Received<number> = new Map();
    const created: Array<[number, string]> = [];

    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: (data) => String(data % 3),
      createNewDestination(data, id) {
        created.push([data, id]);
        return Promise.resolve(recordingWritable(received, id));
      },
    });

    await pipeline(source([1, 2, 3, 4, 5, 6, 7]), stream);

    expect(created).toEqual([
      [1, "1"],
      [2, "2"],
      [3, "0"],
    ]);
    expect(Object.fromEntries(received)).toEqual({
      "0": [3, 6],
      "1": [1, 4, 7],
      "2": [2, 5],
    });
  });

  test("createNewDestination may return the destination itself", async () => {
    const received: Received<number> = new Map();
    const stream = createMultiDestinationStream<number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: (_data, id) => recordingWritable(received, id),
    });

    await pipeline(source([1, 2, 1]), stream);

    expect(Object.fromEntries(received)).toEqual({ "1": [1, 1], "2": [2] });
  });

  test("ids that are Object.prototype keys are ordinary ids", async () => {
    const ids = [
      ...new Set([
        "__proto__",
        ...Object.getOwnPropertyNames(Object.prototype),
        "write",
        "on",
        "",
      ]),
    ];
    const received: Received<string> = new Map();

    const stream = createMultiDestinationStream<string>({
      objectMode: true,
      getDestinationId: (data) => data,
      createNewDestination: (_data, id) => recordingWritable(received, id),
    });

    await pipeline(source([...ids, ...ids]), stream);

    expect([...received.keys()]).toEqual(ids);
    for (const id of ids) {
      expect(received.get(id)).toEqual([id, id]);
    }
  });

  test("Duplex destinations' output is merged into the stream's output", async () => {
    const stream = createMultiDestinationStream<number, [string, number]>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: (_data, id) => countingDuplex(id),
    });

    const output = await pipelineWithOutput<[string, number]>(
      source([1, 1, 2, 2, 1, 1, 2, 3]),
      stream,
    );

    expect(output.sort()).toEqual([
      ["1", 4],
      ["2", 3],
      ["3", 1],
    ]);
  });

  test("Writable and Duplex destinations mix", async () => {
    const received: Received<number> = new Map();
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      getDestinationId: (data) => (data % 2 === 0 ? "even" : "odd"),
      createNewDestination: (_data, id) =>
        id === "even" ? recordingWritable(received, id) : passThrough(),
    });

    const output = await pipelineWithOutput<number>(
      source([1, 2, 3, 4, 5]),
      stream,
    );

    expect(output).toEqual([1, 3, 5]);
    expect(received.get("even")).toEqual([2, 4]);
  });

  test("the output can be read with for await", async () => {
    const stream = createMultiDestinationStream<number, number>({
      objectMode: true,
      getDestinationId: String,
      createNewDestination: () => passThrough(),
    });

    stream.end(7);

    const output: number[] = [];
    for await (const chunk of stream as AsyncIterable<number>) {
      output.push(chunk);
    }

    expect(output).toEqual([7]);
  });

  test("the stream's own write, final and read options are ignored", async () => {
    const received: Received<number> = new Map();
    const ignored = () => {
      throw new Error("a user option replaced the stream's own");
    };

    const options = {
      objectMode: true,
      write: ignored,
      writev: ignored,
      final: ignored,
      read: ignored,
      getDestinationId: String,
      createNewDestination: (_data: number, id: string) =>
        recordingWritable(received, id),
    };

    const stream = createMultiDestinationStream<number>(options);

    await pipeline(source([1, 2]), stream);

    expect(Object.fromEntries(received)).toEqual({ "1": [1], "2": [2] });
  });
});

describe("byte mode", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "multi-destination-stream-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("Buffers reach byte destinations byte for byte", async () => {
    const chunks = [
      Buffer.from([0x00, 0xff, 0xfe]),
      Buffer.from([0x01, 0xc3]),
      Buffer.from([0x02, 0x28]),
      Buffer.from([0x03]),
    ];
    const received: Received<Buffer> = new Map();

    const stream = createMultiDestinationStream<Buffer>({
      getDestinationId: (data) => String(data[0] % 2),
      createNewDestination: (_data, id) =>
        recordingWritable(received, id, { objectMode: false }),
    });

    await pipeline(Readable.from(chunks, { objectMode: false }), stream);

    expect(Buffer.concat(received.get("0") ?? [])).toEqual(
      Buffer.concat([chunks[0], chunks[2]] as Buffer[]),
    );
    expect(Buffer.concat(received.get("1") ?? [])).toEqual(
      Buffer.concat([chunks[1], chunks[3]] as Buffer[]),
    );
  });

  test("strings keep their encoding when the stream doesn't decode them", async () => {
    const received: Received<Buffer> = new Map();
    const stream = createMultiDestinationStream<string>({
      decodeStrings: false,
      getDestinationId: (data) => String(data.length),
      createNewDestination: (_data, id) =>
        recordingWritable(received, id, { objectMode: false }),
    });

    stream.write("68656c6c6f", "hex");
    stream.write("ab");
    stream.end("√");
    await new Promise((resolve) => stream.on("finish", resolve));

    expect(Buffer.concat(received.get("10") ?? []).toString()).toBe("hello");
    expect(Buffer.concat(received.get("2") ?? []).toString()).toBe("ab");
    expect(Buffer.concat(received.get("1") ?? []).toString()).toBe("√");
  });

  test("a string written with the buffer encoding in object mode", async () => {
    const received: Received<Buffer> = new Map();
    const stream = createMultiDestinationStream<string>({
      objectMode: true,
      getDestinationId: () => "bytes",
      createNewDestination: (_data, id) =>
        recordingWritable(received, id, { objectMode: false }),
    });

    stream.end("text", "buffer" as BufferEncoding);
    await new Promise((resolve) => stream.on("finish", resolve));

    expect(Buffer.concat(received.get("bytes") ?? []).toString()).toBe("text");
  });

  test("numbers go to file destinations as text", async () => {
    const stream = createMultiDestinationStream<number>({
      writableObjectMode: true,
      getDestinationId: String,
      createNewDestination: (data) =>
        createWriteStream(join(dir, String(data))),
    });

    await pipeline(source([1, 1, 2, 2, 1, 1, 2, 2]), stream);

    // pipeline resolves after the files are flushed and closed
    expect(await readFile(join(dir, "1"), "utf8")).toBe("1111");
    expect(await readFile(join(dir, "2"), "utf8")).toBe("2222");
  });

  test("an object for a byte destination fails the pipeline", async () => {
    const stream = createMultiDestinationStream<object>({
      objectMode: true,
      getDestinationId: () => "bytes",
      createNewDestination: () =>
        new Writable({
          write(_data, _encoding, callback) {
            callback();
          },
        }),
    });

    await expect(pipeline(source([{ a: 1 }]), stream)).rejects.toThrow(
      "A byte-mode destination takes a string, Buffer, Uint8Array, number, bigint or boolean, not an Object",
    );
  });
});
