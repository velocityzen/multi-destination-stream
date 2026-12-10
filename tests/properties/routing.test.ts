import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../../lib/index.js";
import {
  type Chunk,
  type Early,
  type Plan,
  type Record,
  type Summary,
  buildDestination,
  byId,
  check,
  create,
  cycle,
  delayPatterns,
  drawChunks,
  drawIdPool,
  drawPlan,
  allKinds,
  drawStreamOptions,
  highWaterMarks,
  writableKinds,
  show,
  withDeadline,
} from "./support.js";

// Property 1 of MM-1263: for any chunks, ids, destination kinds, ways of
// creating destinations and high-water marks, every chunk reaches the
// destination for its id, in order, exactly once; each id gets one
// destination, created with its first chunk; the pipeline resolves only after
// every destination has finished; and the output is the union of the
// destinations' outputs, each destination's in order.

describe("routing", () => {
  for (const consume of ["pipeline", "pipelineWithOutput"] as const) {
    test(`matches the model, consumed with ${consume}`, () =>
      hegel.testAsync(async (tc) => {
        const pool = drawIdPool(tc);
        const chunks = drawChunks(tc, pool);
        // the output of readable destinations must be read, so plain
        // pipeline only gets Writables
        const kinds = consume === "pipeline" ? writableKinds : allKinds;
        const plans = new Map<string, Plan>(
          pool.map((id) => [id, drawPlan(tc, kinds)]),
        );
        const options = drawStreamOptions(tc);

        const records = new Map<string, Record>();
        const created: Array<[Chunk, string]> = [];

        const stream = createMultiDestinationStream<Chunk, unknown>({
          ...options,
          objectMode: true,
          getDestinationId: (chunk) => chunk.id,
          createNewDestination(chunk, id) {
            created.push([chunk, id]);
            const plan = plans.get(id);
            if (!plan) {
              throw new Error(`no plan for ${show(id)}`);
            }
            return create(plan.creation, () =>
              buildDestination(id, plan, records),
            );
          },
        });

        const output =
          consume === "pipeline"
            ? await withDeadline(
                pipeline(Readable.from(chunks), stream),
                20_000,
              ).then(() => [])
            : await withDeadline(
                pipelineWithOutput<unknown>(Readable.from(chunks), stream),
                20_000,
              );

        // every destination had finished when the pipeline resolved, and
        // never held more than its highWaterMark, or one chunk when that is 0
        for (const record of records.values()) {
          check(
            record.destination.writableFinished,
            () => `${show(record.id)} hadn't finished`,
          );
          const limit = Math.max(record.destination.writableHighWaterMark, 1);
          check(
            record.peakBuffered <= limit,
            () =>
              `${show(record.id)} held ${record.peakBuffered} chunks, over its highWaterMark of ${limit}`,
          );
        }

        const model = byId(chunks);

        tc.eventValue("chunks", chunks.length);
        tc.eventValue("destinations", records.size);
        for (const record of records.values()) {
          const limit = record.destination.writableHighWaterMark;
          if (limit === 0) {
            tc.event("a destination with highWaterMark 0");
          }
          if (limit > 0 && record.peakBuffered >= limit) {
            tc.event("a destination filled its buffer");
          }
          if (record.largestBatch > 1) {
            tc.event("a writev destination took a batch");
          }
          tc.event(`creation: ${plans.get(record.id)?.creation ?? "?"}`);
          tc.event(`kind: ${plans.get(record.id)?.kind ?? "?"}`);
        }

        // one destination per id, created with its first chunk, in order
        expect(created).toEqual(
          [...model].map(([id, forId]) => [forId[0], id]),
        );

        // each destination got exactly its chunks, in order
        expect(
          new Map([...records].map(([id, r]) => [id, r.received])),
        ).toEqual(model);

        // the output: each echo's copies of its chunks, in order per
        // destination, one summary per summary destination, and one marker
        // per early destination
        const echoed = new Map<string, Chunk[]>();
        const summaries: Summary[] = [];
        const earlies: string[] = [];
        for (const item of output) {
          if ("seq" in (item as object)) {
            const chunk = item as Chunk;
            echoed.set(chunk.id, [...(echoed.get(chunk.id) ?? []), chunk]);
          } else if ("early" in (item as object)) {
            earlies.push((item as Early).id);
          } else {
            summaries.push(item as Summary);
          }
        }

        const expectedEchoes = new Map(
          [...model].flatMap(([id, forId]) => {
            const plan = plans.get(id);
            if (plan?.kind !== "echo" || plan.copies === 0) {
              return [];
            }
            const copies = forId.flatMap((chunk) =>
              Array.from({ length: plan.copies }, () => chunk),
            );
            return [[id, copies] as const];
          }),
        );
        expect(echoed).toEqual(expectedEchoes);

        const expectedSummaries = [...model]
          .filter(([id]) => plans.get(id)?.kind === "summary")
          .map(([id, forId]) => ({ id, count: forId.length }));
        expect(sortById(summaries)).toEqual(sortById(expectedSummaries));

        expect(earlies.sort()).toEqual(
          [...model.keys()]
            .filter((id) => plans.get(id)?.kind === "early")
            .sort(),
        );
      }));
  }
});

// Property 2 of MM-1263: in byte mode, any bytes and strings, in any
// encoding, routed by what the stream is given, reach their destination byte
// for byte, whatever the high-water marks and string decoding on either side.

type ByteChunk =
  { data: Uint8Array } | { text: string; encoding: BufferEncoding | undefined };

const encodings = gs.sampledFrom<BufferEncoding>([
  "utf8",
  "utf-8",
  "utf16le",
  "ucs2",
  "latin1",
  "binary",
  "ascii",
  "hex",
  "base64",
  "base64url",
]);

/** Up to 70,000 bytes, built from a short pattern. */
const bigBinary = gs
  .tuples(
    gs.binary({ minSize: 1, maxSize: 16 }),
    gs.integers({ minValue: 0, maxValue: 70_000 }),
  )
  .map(([pattern, size]) => Buffer.alloc(size, pattern));

const byteChunks = gs.oneOf<ByteChunk>(
  gs.binary().map((data) => ({ data })),
  bigBinary.map((data) => ({ data })),
  gs
    .tuples(gs.text(), gs.optional(encodings))
    .map(([text, encoding]) => ({ text, encoding: encoding ?? undefined })),
);

const destinationCounts = gs.oneOf(
  gs.integers({ minValue: 1, maxValue: 4 }),
  gs.sampledFrom([16, 255, 256]),
  gs.integers({ minValue: 1, maxValue: 256 }),
);

/** Writes `items` one by one, honouring backpressure, then ends `stream`. */
async function writeAll(
  stream: Writable,
  items: readonly unknown[],
  write: (item: unknown) => boolean,
): Promise<void> {
  for (const item of items) {
    if (!write(item)) {
      await once(stream, "drain");
    }
  }
  stream.end();
  await finished(stream, { readable: false });
}

describe("byte mode", () => {
  test("bytes arrive byte for byte", () =>
    hegel.testAsync(async (tc) => {
      const chunks = tc.draw(
        gs.oneOf(
          gs.arrays(byteChunks),
          // up to 3000 one-byte chunks, reaching up to 256 destinations
          gs.integers({ minValue: 0, maxValue: 3000 }).map((length) =>
            Array.from({ length }, (_, i) => ({
              data: Uint8Array.of(i % 256),
            })),
          ),
        ),
        "chunks",
      );
      const destinations = tc.draw(destinationCounts, "destinations");
      const options = drawStreamOptions(tc);
      const decodeStrings = tc.draw(
        gs.optional(gs.booleans()),
        "decodeStrings",
      );
      const defaultEncoding = tc.draw(
        gs.optional(encodings),
        "defaultEncoding",
      );
      const destinationHighWaterMark = tc.draw(
        highWaterMarks,
        "destinationHighWaterMark",
      );
      const destinationDecodeStrings = tc.draw(
        gs.optional(gs.booleans()),
        "destinationDecodeStrings",
      );
      const write = tc.draw(delayPatterns, "write");

      // what the stream's write is given: a string arrives as it is only
      // when the stream doesn't decode strings
      const idOf = (data: Uint8Array | string) =>
        typeof data === "string"
          ? `s${data.length % destinations}`
          : data.length === 0
            ? "empty"
            : `b${data[0] % destinations}`;
      const received = new Map<string, Buffer[]>();

      const stream = createMultiDestinationStream<Uint8Array | string>({
        ...options,
        decodeStrings: decodeStrings ?? undefined,
        defaultEncoding: defaultEncoding ?? undefined,
        getDestinationId: idOf,
        createNewDestination(_chunk, id) {
          const forId: Buffer[] = [];
          received.set(id, forId);
          const wait = cycle(write);
          return new Writable({
            highWaterMark: destinationHighWaterMark,
            decodeStrings: destinationDecodeStrings ?? undefined,
            write(chunk: Buffer | string, encoding, callback) {
              forId.push(
                typeof chunk === "string"
                  ? Buffer.from(chunk, encoding)
                  : chunk,
              );
              wait(callback);
            },
          });
        },
      });

      await withDeadline(
        writeAll(stream, chunks, (item) => {
          const chunk = item as ByteChunk;
          if ("data" in chunk) {
            return stream.write(chunk.data);
          }
          return chunk.encoding
            ? stream.write(chunk.text, chunk.encoding)
            : stream.write(chunk.text);
        }),
        20_000,
      );

      const model = new Map<string, Buffer>();
      for (const chunk of chunks) {
        let given: Uint8Array | string;
        let bytes: Buffer;
        if ("data" in chunk) {
          given = chunk.data;
          bytes = Buffer.from(chunk.data);
        } else {
          const encoding = chunk.encoding ?? defaultEncoding ?? "utf8";
          bytes = Buffer.from(chunk.text, encoding);
          given = decodeStrings === false ? chunk.text : bytes;
        }
        const id = idOf(given);
        model.set(id, Buffer.concat([model.get(id) ?? Buffer.alloc(0), bytes]));
      }

      tc.eventValue("destinations", received.size);
      tc.eventValue(
        "bytes",
        [...model.values()].reduce((sum, bytes) => sum + bytes.length, 0),
      );
      if (chunks.some((chunk) => "text" in chunk && chunk.encoding)) {
        tc.event("a string with an encoding");
      }
      if (decodeStrings === false && chunks.some((chunk) => "text" in chunk)) {
        tc.event("a string the stream didn't decode");
      }
      if (destinationDecodeStrings === false) {
        tc.event("a destination that doesn't decode strings");
      }

      expect(
        new Map([...received].map(([id, forId]) => [id, Buffer.concat(forId)])),
      ).toEqual(model);
    }));

  test("object-mode input reaches byte-mode destinations as bytes, and anything else fails", () =>
    hegel.testAsync(async (tc) => {
      const takes = gs.oneOf<unknown>(
        gs.text(),
        gs.binary(),
        gs.integers(),
        gs.floats(),
        gs.bigIntegers(),
        gs.booleans(),
      );
      const refuses = gs.oneOf<unknown>(
        gs.just({}),
        gs.arrays(gs.integers(), { maxSize: 3 }),
        gs.just(new Map()),
        gs.just(Object.create(null) as object),
        gs.just(undefined),
        gs.just(Symbol("chunk")),
        gs.just(() => 0),
        gs.just(new Date(0)),
        gs.just(new Uint16Array([1])),
      );
      const mix = tc.draw(gs.sampledFrom(["takes", "mixed"]), "mix");
      // each value written with an encoding or without one
      const writes = tc.draw(
        gs.arrays(
          gs.tuples(
            mix === "takes" ? takes : gs.oneOf(takes, refuses),
            gs.optional(encodings),
          ),
        ),
        "writes",
      );
      const values = writes.map(([value]) => value);
      const defaultEncoding = tc.draw(
        gs.optional(encodings),
        "defaultEncoding",
      );
      const destinationDefaultEncoding = tc.draw(
        gs.optional(encodings),
        "destinationDefaultEncoding",
      );
      const write = tc.draw(delayPatterns, "write");

      const kindOf = (value: unknown) =>
        value instanceof Uint8Array ? "bytes" : typeof value;
      const isTaken = (value: unknown) =>
        typeof value === "string" ||
        value instanceof Uint8Array ||
        typeof value === "number" ||
        typeof value === "bigint" ||
        typeof value === "boolean";
      // Node hands an object-mode stream the encoding a value was written
      // with, or none, whatever its defaultEncoding. A string, and the text
      // of a number, bigint or boolean, goes on with that encoding, or with
      // none, so the destination's own default applies.
      const bytesOf = (value: unknown, encoding: BufferEncoding | null) => {
        const text = encoding ?? destinationDefaultEncoding ?? "utf8";
        return typeof value === "string"
          ? Buffer.from(value, text)
          : value instanceof Uint8Array
            ? Buffer.from(value)
            : Buffer.from(String(value as number), text);
      };

      const received = new Map<string, Buffer[]>();
      const stream = createMultiDestinationStream<unknown>({
        writableObjectMode: true,
        defaultEncoding: defaultEncoding ?? undefined,
        getDestinationId: kindOf,
        createNewDestination(_value, id) {
          const forId: Buffer[] = [];
          received.set(id, forId);
          const wait = cycle(write);
          return new Writable({
            defaultEncoding: destinationDefaultEncoding ?? undefined,
            write(chunk: Buffer, _encoding, callback) {
              forId.push(chunk);
              wait(callback);
            },
          });
        },
      });

      const run = writeAll(stream, writes, (item) => {
        const [value, encoding] = item as [unknown, BufferEncoding | null];
        return encoding ? stream.write(value, encoding) : stream.write(value);
      });
      const refused = values.findIndex((value) => !isTaken(value));

      const model = new Map<string, Buffer>();
      for (const [value, encoding] of refused === -1
        ? writes
        : writes.slice(0, refused)) {
        const id = kindOf(value);
        model.set(
          id,
          Buffer.concat([
            model.get(id) ?? Buffer.alloc(0),
            bytesOf(value, encoding),
          ]),
        );
      }
      const got = () =>
        new Map([...received].map(([id, forId]) => [id, Buffer.concat(forId)]));

      tc.event(refused === -1 ? "every value taken" : "a value refused");
      if (
        writes.some(
          ([value, encoding]) =>
            typeof value !== "string" &&
            !(value instanceof Uint8Array) &&
            encoding,
        )
      ) {
        tc.event("a number, bigint or boolean with an encoding");
      }
      if (refused === -1) {
        await withDeadline(run);
        expect(got()).toEqual(model);
        return;
      }

      // the stream refuses the value and routes nothing after it; the
      // destinations are destroyed, so each holds a prefix of its bytes
      await expect(withDeadline(run)).rejects.toThrow(
        /^A byte-mode destination takes /,
      );
      for (const [id, bytes] of got()) {
        const expected = model.get(id) ?? Buffer.alloc(0);
        check(
          expected.subarray(0, bytes.length).equals(bytes),
          () =>
            `${show(id)} received ${show(bytes)}, not a prefix of ${show(expected)}`,
        );
      }
    }));
});

function sortById(summaries: Summary[]): Summary[] {
  return [...summaries].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}
