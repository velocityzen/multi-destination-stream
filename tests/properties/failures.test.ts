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
  type Plan,
  type Record,
  after,
  buildDestination,
  byId,
  check,
  create,
  drawChunks,
  drawIdPool,
  drawPlan,
  show,
  tick,
  withDeadline,
} from "./support.js";

// Property 3 of MM-1263: one failure injected anywhere fails the pipeline
// with that error, within the deadline. Afterwards every destination the
// stream created is destroyed and the stream is destroyed. When the stream
// sees the failure itself (the source, getDestinationId, createNewDestination),
// no destination received a chunk from after it. A destination's own write or
// flush failure is seen only once the destination reports it, and destinations
// buffer chunks ahead (MM-1237), so later chunks may have reached them by then.

type Failure =
  | "source"
  | "getDestinationId"
  | "createRejects"
  | "createThrows"
  | "write"
  | "final";

/** The failures the stream sees before it routes the next chunk. */
const routingStops = new Set<Failure>([
  "source",
  "getDestinationId",
  "createRejects",
  "createThrows",
]);

const failures = gs.sampledFrom<Failure>([
  "source",
  "getDestinationId",
  "createRejects",
  "createThrows",
  "write",
  "final",
]);

describe("failures", () => {
  test("one failure fails the pipeline and destroys every destination", () =>
    hegel.testAsync(async (tc) => {
      const pool = drawIdPool(tc);
      const chunks = drawChunks(tc, pool, 30);
      tc.assume(chunks.length > 0);

      const failure = tc.draw(failures, "failure");
      const model = byId(chunks);
      const seen = [...model.keys()];

      // the chunk the failure happens at; create failures happen at an id's
      // first chunk, and a flush failure after every chunk
      let at: number;
      let failingId: string | undefined;
      switch (failure) {
        case "createRejects":
        case "createThrows": {
          failingId = tc.draw(gs.sampledFrom(seen), "failingId");
          at = model.get(failingId)?.[0]?.seq ?? 0;
          break;
        }
        case "final": {
          failingId = tc.draw(gs.sampledFrom(seen), "failingId");
          at = chunks.length;
          break;
        }
        default:
          at = tc.draw(
            gs.integers({ minValue: 0, maxValue: chunks.length - 1 }),
            "at",
          );
      }

      const plans = new Map<string, Plan>(
        pool.map((id) => [
          id,
          drawPlan(tc, ["writable", "echo", "summary", "early"]),
        ]),
      );
      const consume = tc.draw(
        gs.sampledFrom(["pipeline", "pipelineWithOutput"]),
        "consume",
      );
      // plain pipeline doesn't read the output, so it only gets Writables
      if (consume === "pipeline") {
        for (const plan of plans.values()) {
          plan.kind = "writable";
        }
      }

      const error = new Error(`injected ${failure} failure`);
      const records = new Map<string, Record>();

      const source =
        failure === "source"
          ? Readable.from(
              (function* () {
                yield* chunks.slice(0, at);
                throw error;
              })(),
            )
          : Readable.from(chunks);

      const stream = createMultiDestinationStream<Chunk, unknown>({
        objectMode: true,
        getDestinationId(chunk) {
          if (failure === "getDestinationId" && chunk.seq === at) {
            throw error;
          }
          return chunk.id;
        },
        createNewDestination(_chunk, id) {
          const plan = plans.get(id);
          if (!plan) {
            throw new Error(`no plan for ${show(id)}`);
          }

          if (id === failingId) {
            if (failure === "createThrows") {
              throw error;
            }
            if (failure === "createRejects") {
              return create(plan.creation, () => {
                throw error;
              });
            }
            if (failure === "final") {
              return create(plan.creation, () =>
                failingFinal(id, plan, records, error),
              );
            }
          }

          const destination = buildDestination(id, plan, records);
          if (failure === "write") {
            failWriteAt(destination, at, error);
          }
          return create(plan.creation, () => destination);
        },
      });

      const run: Promise<unknown> =
        consume === "pipeline"
          ? pipeline(source, stream)
          : pipelineWithOutput(source, stream);

      await expect(withDeadline(run)).rejects.toBe(error);
      await tick(2);

      check(stream.destroyed, () => "the stream wasn't destroyed");
      for (const record of records.values()) {
        check(
          record.destination.destroyed,
          () => `${show(record.id)} wasn't destroyed`,
        );
        if (!routingStops.has(failure)) {
          continue;
        }
        for (const chunk of record.received) {
          check(
            chunk.seq <= at,
            () =>
              `${show(record.id)} received chunk ${chunk.seq} after the failure at ${at}`,
          );
        }
      }
    }));
});

/** Makes `destination` fail the write of chunk `at`. */
function failWriteAt(destination: Writable, at: number, error: Error): void {
  const write = destination._write.bind(destination);
  destination._write = (chunk: Chunk, encoding, callback) => {
    if (chunk.seq === at) {
      callback(error);
      return;
    }
    write(chunk, encoding, callback);
  };
}

/** A recording Writable whose flush fails with `error`. */
function failingFinal(
  id: string,
  plan: Plan,
  records: Map<string, Record>,
  error: Error,
): Writable {
  const received: Chunk[] = [];
  const destination = new Writable({
    objectMode: true,
    highWaterMark: plan.highWaterMark,
    write(chunk: Chunk, _encoding, callback) {
      received.push(chunk);
      after(plan.write, callback);
    },
    final(callback) {
      after(plan.final, () => {
        callback(error);
      });
    },
  });
  records.set(id, { id, received, destination, peakBuffered: 0 });
  return destination;
}
