// The README's examples, so they keep compiling and doing what it says.
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../lib/index.js";

test("split numbers into one file per number", async () => {
  const dir = await mkdtemp(join(tmpdir(), "multi-destination-stream-"));

  try {
    const stream = createMultiDestinationStream<number>({
      writableObjectMode: true,
      getDestinationId: (n) => String(n),
      createNewDestination: (_n, id) =>
        createWriteStream(join(dir, `${id}.txt`)),
    });

    await pipeline(Readable.from([1, 1, 2, 2, 1]), stream);

    expect(await readFile(join(dir, "1.txt"), "utf8")).toBe("111");
    expect(await readFile(join(dir, "2.txt"), "utf8")).toBe("22");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("count chunks per id with Duplex destinations", async () => {
  function counter(id: string): Duplex {
    let count = 0;
    const destination = new Duplex({
      objectMode: true,
      write(_chunk, _encoding, callback) {
        count += 1;
        callback();
      },
      final(callback) {
        destination.push({ id, count });
        destination.push(null);
        callback();
      },
      read() {
        // output is pushed by final
      },
    });
    return destination;
  }

  const stream = createMultiDestinationStream<
    string,
    { id: string; count: number }
  >({
    objectMode: true,
    getDestinationId: (word) => word,
    createNewDestination: (_word, id) => counter(id),
  });

  const counts = await pipelineWithOutput<{ id: string; count: number }>(
    Readable.from(["a", "b", "a"]),
    stream,
  );

  expect(counts).toEqual(
    expect.arrayContaining([
      { id: "a", count: 2 },
      { id: "b", count: 1 },
    ]),
  );
  expect(counts).toHaveLength(2);
});
