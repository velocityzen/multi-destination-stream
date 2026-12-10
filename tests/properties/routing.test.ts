import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "../../lib/index.js";
import {
  type Chunk,
  type Early,
  type Kind,
  type Plan,
  type Record,
  type Summary,
  buildDestination,
  byId,
  check,
  create,
  drawChunks,
  drawIdPool,
  drawPlan,
  highWaterMarks,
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
        const kinds: Kind[] =
          consume === "pipeline"
            ? ["writable"]
            : ["writable", "echo", "summary", "early"];
        const plans = new Map<string, Plan>(
          pool.map((id) => [id, drawPlan(tc, kinds)]),
        );
        const highWaterMark = tc.draw(highWaterMarks, "highWaterMark");

        const records = new Map<string, Record>();
        const created: Array<[Chunk, string]> = [];

        const stream = createMultiDestinationStream<Chunk, unknown>({
          objectMode: true,
          highWaterMark,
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
            ? await withDeadline(pipeline(Readable.from(chunks), stream)).then(
                () => [],
              )
            : await withDeadline(
                pipelineWithOutput<unknown>(Readable.from(chunks), stream),
              );

        // every destination had finished when the pipeline resolved, and
        // never held more than its highWaterMark
        for (const record of records.values()) {
          check(
            record.destination.writableFinished,
            () => `${show(record.id)} hadn't finished`,
          );
          const limit = record.destination.writableHighWaterMark;
          check(
            record.peakBuffered <= limit,
            () =>
              `${show(record.id)} held ${record.peakBuffered} chunks, over its highWaterMark of ${limit}`,
          );
        }

        const model = byId(chunks);

        // one destination per id, created with its first chunk, in order
        expect(created).toEqual(
          [...model].map(([id, forId]) => [forId[0], id]),
        );

        // each destination got exactly its chunks, in order
        expect(
          new Map([...records].map(([id, r]) => [id, r.received])),
        ).toEqual(model);

        // the output: every echoed chunk once, in order per destination,
        // and one summary per summary destination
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
          [...model].filter(([id]) => plans.get(id)?.kind === "echo"),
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

// Property 2 of MM-1263: in byte mode, any bytes routed by their first byte
// reach their destination byte for byte, whatever the high-water marks.

describe("byte mode", () => {
  test("bytes arrive byte for byte", () =>
    hegel.testAsync(async (tc) => {
      const chunks = tc.draw(
        gs.arrays(gs.binary({ minSize: 1, maxSize: 24 }), { maxSize: 30 }),
        "chunks",
      );
      const destinations = tc.draw(
        gs.integers({ minValue: 1, maxValue: 4 }),
        "destinations",
      );
      const highWaterMark = tc.draw(
        gs.oneOf(
          gs.just(undefined),
          gs.integers({ minValue: 1, maxValue: 64 }),
        ),
        "highWaterMark",
      );
      const destinationHighWaterMark = tc.draw(
        gs.oneOf(
          gs.just(undefined),
          gs.integers({ minValue: 1, maxValue: 64 }),
        ),
        "destinationHighWaterMark",
      );

      const idOf = (chunk: Uint8Array) => String(chunk[0] % destinations);
      const received = new Map<string, Buffer[]>();

      const stream = createMultiDestinationStream<Uint8Array>({
        highWaterMark,
        getDestinationId: idOf,
        createNewDestination(_chunk, id) {
          const forId: Buffer[] = [];
          received.set(id, forId);
          return new Writable({
            highWaterMark: destinationHighWaterMark,
            write(chunk: Buffer, _encoding, callback) {
              forId.push(chunk);
              setImmediate(callback);
            },
          });
        },
      });

      // written one by one, so the chunk boundaries the ids depend on hold
      await withDeadline(
        pipeline(async function* () {
          yield* chunks;
        }, stream),
      );

      const model = new Map<string, Buffer>();
      for (const chunk of chunks) {
        const id = idOf(chunk);
        model.set(id, Buffer.concat([model.get(id) ?? Buffer.alloc(0), chunk]));
      }

      expect(
        new Map([...received].map(([id, forId]) => [id, Buffer.concat(forId)])),
      ).toEqual(model);
    }));
});

function sortById(summaries: Summary[]): Summary[] {
  return [...summaries].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}
