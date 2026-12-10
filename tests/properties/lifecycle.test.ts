import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Duplex, Transform, Writable } from "node:stream";
import { describe, test } from "vitest";
import { createMultiDestinationStream } from "../../lib/index.js";
import {
  type Chunk,
  type Delay,
  byId,
  check,
  cycle,
  delayPatterns,
  drawIdPool,
  drawStreamOptions,
  highWaterMarks,
  show,
  tick,
  withDeadline,
} from "./support.js";

// Property 5 of MM-1263: writes (including after the input ended or the
// stream was destroyed), ends, destroys of the stream and of its destinations,
// waits, and creations that return, throw, or wait for the test to settle
// them, in any order. Every destination receives a prefix of its id's chunks,
// in order, and all of them when the stream finishes; nothing written after
// end() or destroy reaches a destination; nothing is written to a destination
// once the stream is destroyed; a destroyed stream has no live destination;
// each id gets at most one destination; the stream emits at most one error; a
// destination destroyed from outside fails the stream; and the stream always
// settles, leaving every destination finished or destroyed.

type DestinationKind = "writable" | "writev" | "echo";

interface Destination {
  id: string;
  destination: Writable | Duplex;
  received: Chunk[];
}

interface Pending {
  id: string;
  resolve: (destination: Writable | Duplex) => void;
  reject: (error: Error) => void;
}

/** How createNewDestination answers for an id. */
type Creation = "pending" | "sync" | "throws" | "syncThenable";

interface IdPlan {
  creation: Creation;
  kind: DestinationKind;
  write: Delay[];
  copies: number;
  highWaterMark: number | undefined;
}

interface State {
  pool: string[];
  // this test case's policy: how often a pending creation is rejected, and
  // whether writes go on after end() or destroy
  rejectRate: number;
  lateWrites: boolean;
  plans: Map<string, IdPlan>;
  stream: Duplex;
  pending: Pending[];
  destinations: Map<string, Destination>;
  creates: string[];
  seq: number;
  written: Chunk[];
  late: Set<number>;
  errors: Error[];
  output: unknown[];
  violations: string[];
  // set when a destination was destroyed from outside while the stream was
  // still running
  brokenFromOutside: boolean;
}

function newDestination(
  state: State,
  id: string,
  kind: DestinationKind,
): Writable | Duplex {
  const plan = state.plans.get(id);
  const wait = cycle(plan?.write ?? ["sync"]);
  const copies = plan?.copies ?? 1;
  const options = { objectMode: true, highWaterMark: plan?.highWaterMark };
  const received: Chunk[] = [];
  const record = (chunk: Chunk) => {
    if (state.stream.destroyed) {
      state.violations.push(
        `${show(id)} got chunk ${chunk.seq} after the stream was destroyed`,
      );
    }
    if (state.late.has(chunk.seq)) {
      state.violations.push(
        `${show(id)} got chunk ${chunk.seq}, written after end() or destroy`,
      );
    }
    received.push(chunk);
  };

  let destination: Writable | Duplex;
  switch (kind) {
    case "writable":
      destination = new Writable({
        ...options,
        write(chunk: Chunk, _encoding, callback) {
          record(chunk);
          wait(callback);
        },
      });
      break;
    case "writev":
      destination = new Writable({
        ...options,
        writev(chunks: Array<{ chunk: Chunk }>, callback) {
          for (const { chunk } of chunks) {
            record(chunk);
          }
          wait(callback);
        },
      });
      break;
    case "echo":
      destination = new Transform({
        ...options,
        transform(chunk: Chunk, _encoding, callback) {
          record(chunk);
          wait(() => {
            for (let copy = 0; copy < copies; copy += 1) {
              this.push(chunk);
            }
            callback();
          });
        },
      });
      break;
  }

  state.destinations.set(id, { id, destination, received });
  return destination;
}

const kinds = gs.sampledFrom<DestinationKind>(["writable", "writev", "echo"]);

const machine: hegel.stateful.StateMachine<State> = {
  rules: {
    write: {
      weight: 12,
      apply: (tc: hegel.TestCase, state: State) => {
        const over = state.stream.writableEnded || state.stream.destroyed;
        tc.assume(state.lateWrites || !over);
        const id = tc.draw(gs.sampledFrom(state.pool), "id");
        const chunk = { id, seq: state.seq };
        state.seq += 1;
        if (state.stream.writableEnded || state.stream.destroyed) {
          state.late.add(chunk.seq);
        } else {
          state.written.push(chunk);
        }
        state.stream.write(chunk);
      },
    },
    settle: {
      weight: 6,
      apply: async (tc: hegel.TestCase, state: State) => {
        tc.assume(state.pending.length > 0);
        const index = tc.draw(
          gs.integers({ minValue: 0, maxValue: state.pending.length - 1 }),
          "index",
        );
        const outcome = tc.draw(gs.weightedBooleans(state.rejectRate), "reject")
          ? "reject"
          : tc.draw(kinds, "outcome");
        const [pending] = state.pending.splice(index, 1) as [Pending];

        if (outcome === "reject") {
          pending.reject(new Error(`no destination for ${show(pending.id)}`));
        } else {
          pending.resolve(newDestination(state, pending.id, outcome));
        }
        await tick();
      },
    },
    end: (_tc, state) => {
      state.stream.end();
    },
    destroy: (tc, state) => {
      const withError = tc.draw(gs.booleans(), "withError");
      state.stream.destroy(withError ? new Error("destroyed") : undefined);
    },
    destroyDestination: (tc, state) => {
      const live = [...state.destinations.values()].filter(
        ({ destination }) => !destination.destroyed,
      );
      tc.assume(live.length > 0);
      const { destination } = tc.draw(gs.sampledFrom(live), "destination");
      const withError = tc.draw(gs.booleans(), "withError");
      // Node's finished() judges a destroyed destination when it closes, by
      // when writes in flight before the destroy may have completed
      if (
        !state.stream.destroyed &&
        !state.stream.writableFinished &&
        !destination.writableFinished
      ) {
        destination.once("close", () => {
          if (withError || !countsAsDone(destination)) {
            state.brokenFromOutside = true;
          }
        });
      }
      destination.destroy(
        withError ? new Error("destination destroyed") : undefined,
      );
    },
    wait: async (tc) => {
      const turns = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }), "turns");
      if (tc.draw(gs.booleans(), "timer")) {
        await new Promise((resolve) => setTimeout(resolve, turns));
      } else {
        await tick(turns);
      }
    },
  },
  invariants: {
    noBadWrites: {
      alwaysCheck: true,
      check: (_tc, state) => {
        check(state.violations.length === 0, () => state.violations.join("; "));
      },
    },
    destroyedHasNoLiveDestination: {
      alwaysCheck: true,
      check: (_tc, state) => {
        if (!state.stream.destroyed) {
          return;
        }
        for (const { id, destination } of state.destinations.values()) {
          check(
            destination.destroyed,
            () => `${show(id)} is live after the stream was destroyed`,
          );
        }
      },
    },
    oneDestinationPerId: (_tc, state) => {
      check(
        new Set(state.creates).size === state.creates.length,
        () => `created twice: ${show(state.creates)}`,
      );
    },
    atMostOneError: {
      alwaysCheck: true,
      check: (_tc, state) => {
        check(
          state.errors.length <= 1,
          () => `errors: ${show(state.errors.map((e) => e.message))}`,
        );
      },
    },
    prefixes: (_tc, state) => {
      checkPrefixes(state, false);
    },
  },
};

function checkPrefixes(state: State, complete: boolean) {
  const model = byId(state.written);
  for (const { id, received } of state.destinations.values()) {
    const expected = model.get(id) ?? [];
    const seqs = received.map((chunk) => chunk.seq);
    const prefix = expected.slice(0, complete ? undefined : seqs.length);
    check(
      show(seqs) === show(prefix.map((chunk) => chunk.seq)),
      () =>
        `${show(id)} received ${show(seqs)}, expected ${
          complete ? "" : "a prefix of "
        }${show(expected.map((chunk) => chunk.seq))}`,
    );
  }
}

const idCreations = gs.sampledFrom<Creation>([
  "pending",
  "sync",
  "syncThenable",
]);

/** How often a creation fails: never, now and then, or often. */
const failureRates = gs.sampledFrom([0, 0.1, 0.5]);

describe("lifecycle", () => {
  test("any order of writes, ends, destroys and creations", () =>
    hegel.testAsync(async (tc) => {
      const pool = drawIdPool(tc);
      const throwRate = tc.draw(failureRates, "throwRate");
      const rejectRate = tc.draw(failureRates, "rejectRate");
      const lateWrites = tc.draw(gs.booleans(), "lateWrites");
      const plans = new Map<string, IdPlan>(
        pool.map((id) => [
          id,
          {
            creation: tc.draw(gs.weightedBooleans(throwRate), "throws")
              ? "throws"
              : tc.draw(idCreations, "creation"),
            kind: tc.draw(kinds, "kind"),
            write: tc.draw(delayPatterns, "write"),
            copies: tc.draw(
              gs.integers({ minValue: 0, maxValue: 3 }),
              "copies",
            ),
            highWaterMark: tc.draw(highWaterMarks, "destinationHighWaterMark"),
          },
        ]),
      );
      const options = drawStreamOptions(tc);
      const readOutput = tc.draw(
        gs.sampledFrom(["as it comes", "at the end"]),
        "readOutput",
      );

      const state: State = {
        pool,
        rejectRate,
        lateWrites,
        plans,
        stream: undefined as unknown as Duplex,
        pending: [],
        destinations: new Map(),
        creates: [],
        seq: 0,
        written: [],
        late: new Set(),
        errors: [],
        output: [],
        violations: [],
        brokenFromOutside: false,
      };

      state.stream = createMultiDestinationStream<Chunk, unknown>({
        ...options,
        objectMode: true,
        getDestinationId: (chunk) => chunk.id,
        createNewDestination(_chunk, id) {
          state.creates.push(id);
          const plan = plans.get(id);
          switch (plan?.creation) {
            case "sync":
              return newDestination(state, id, plan.kind);
            case "throws":
              throw new Error(`can't create ${show(id)}`);
            case "syncThenable":
              return {
                then(onFulfilled) {
                  onFulfilled?.(newDestination(state, id, plan.kind));
                  return undefined as unknown as PromiseLike<never>;
                },
              };
            default:
              return new Promise((resolve, reject) => {
                state.pending.push({ id, resolve, reject });
              });
          }
        },
      });
      state.stream.on("error", (error) => state.errors.push(error));
      const read = () => {
        state.stream.on("data", (chunk) => state.output.push(chunk));
      };
      if (readOutput === "as it comes") {
        read();
      }
      const closed = new Promise<void>((resolve) => {
        state.stream.on("close", resolve);
      });

      await hegel.stateful.runAsync(tc, machine, state, { stepCount: 100 });

      // let it settle: read the output, end the input, and create every
      // destination it waits for
      if (readOutput === "at the end") {
        read();
      }
      if (!state.stream.destroyed && !state.stream.writableEnded) {
        state.stream.end();
      }
      const settle = async () => {
        while (!state.stream.closed && !isDone(state.stream)) {
          for (const pending of state.pending.splice(0)) {
            pending.resolve(newDestination(state, pending.id, "writable"));
          }
          // with autoDestroy off, a stream Node errors (a write after end)
          // waits for its user to destroy it
          if (state.stream.errored && !state.stream.destroyed) {
            state.stream.destroy();
          }
          await tick();
        }
      };
      await withDeadline(
        (async () => {
          await settle();
          // 'close' follows a destroy, and a finish only with autoDestroy;
          // with emitClose off there is none
          const closes =
            state.stream.destroyed || options.autoDestroy !== false;
          if (closes && options.emitClose !== false) {
            await closed;
          }
        })(),
        10_000,
      );

      check(state.violations.length === 0, () => state.violations.join("; "));
      check(state.errors.length <= 1, () => show(state.errors));
      for (const { id, destination } of state.destinations.values()) {
        check(
          destination.writableFinished || destination.destroyed,
          () => `${show(id)} was left open`,
        );
      }

      const finishedCleanly =
        state.errors.length === 0 && state.stream.writableFinished;
      tc.event(finishedCleanly ? "finished cleanly" : "failed or destroyed");
      if (state.late.size > 0) {
        tc.event("a write after end() or destroy");
      }
      if (state.brokenFromOutside) {
        tc.event("a destination destroyed from outside");
      }
      tc.eventValue("destinations", state.destinations.size);
      tc.eventValue("chunks", state.written.length);
      check(
        !(finishedCleanly && state.brokenFromOutside),
        () => "finished cleanly although a destination was destroyed",
      );
      checkPrefixes(state, finishedCleanly);
      // a destroy() before the output was read to its end discards what the
      // stream had buffered, as it does for any stream
      const outputEnded = finishedCleanly && state.stream.readableEnded;
      if (finishedCleanly && !outputEnded) {
        tc.event("finished, then destroyed before the output ended");
      }
      if (outputEnded) {
        const echoed = state.written.flatMap((chunk) => {
          const record = state.destinations.get(chunk.id);
          if (!(record?.destination instanceof Transform)) {
            return [];
          }
          const copies = plans.get(chunk.id)?.copies ?? 1;
          return Array.from({ length: copies }, () => chunk);
        });
        check(
          show(sortBySeq(state.output)) === show(echoed),
          () =>
            `output ${show(state.output)}, expected the echoes ${show(echoed)}`,
        );
      }
    }));
});

/** Whether both sides of `stream` are done: finished and ended, or destroyed. */
/**
 * Whether Node's finished() and pipeline() take a destination destroyed
 * without an error as done when it closes: its writable side once ended with
 * nothing left to write, even with its final() still running, and its
 * readable side, if it has one, once ended with nothing left to read.
 */
function countsAsDone(destination: Writable | Duplex): boolean {
  const writableDone =
    destination.writableFinished ||
    (destination.writableEnded && destination.writableLength === 0);
  if (!(destination instanceof Transform)) {
    return writableDone;
  }

  // Node has no public flag for push(null) called but 'end' not yet emitted
  const { _readableState: readableState } = destination as unknown as {
    _readableState: { ended: boolean };
  };
  return (
    writableDone &&
    (destination.readableEnded ||
      (readableState.ended && destination.readableLength === 0))
  );
}

function isDone(stream: Duplex): boolean {
  return stream.destroyed || (stream.writableFinished && stream.readableEnded);
}

function sortBySeq(output: unknown[]): Chunk[] {
  return [...(output as Chunk[])].sort((a, b) => a.seq - b.seq);
}
