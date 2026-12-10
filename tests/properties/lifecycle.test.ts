import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Duplex, Transform, Writable } from "node:stream";
import { describe, test } from "vitest";
import { createMultiDestinationStream } from "../../lib/index.js";
import {
  type Chunk,
  byId,
  check,
  drawIdPool,
  show,
  tick,
  withDeadline,
} from "./support.js";

// Property 5 of MM-1263: writes, ends, destroys, turns of the event loop, and
// destinations whose creation the test settles by hand, in any order. Every
// destination receives a prefix of its id's chunks, in order, and all of them
// when the stream finishes; nothing is written to a destination once the
// stream is destroyed; a destroyed stream has no live destination; each id
// gets at most one destination; the stream emits at most one error; and it
// always settles, leaving every destination finished or destroyed.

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

interface State {
  pool: string[];
  stream: Duplex;
  pending: Pending[];
  destinations: Map<string, Destination>;
  creates: string[];
  written: Chunk[];
  errors: Error[];
  output: unknown[];
  violations: string[];
}

function newDestination(
  state: State,
  id: string,
  kind: "writable" | "echo",
): Writable | Duplex {
  const received: Chunk[] = [];
  const record = (chunk: Chunk) => {
    if (state.stream.destroyed) {
      state.violations.push(
        `${show(id)} got chunk ${chunk.seq} after the stream was destroyed`,
      );
    }
    received.push(chunk);
  };

  const destination =
    kind === "writable"
      ? new Writable({
          objectMode: true,
          write(chunk: Chunk, _encoding, callback) {
            record(chunk);
            callback();
          },
        })
      : new Transform({
          objectMode: true,
          transform(chunk: Chunk, _encoding, callback) {
            record(chunk);
            callback(null, chunk);
          },
        });

  state.destinations.set(id, { id, destination, received });
  return destination;
}

const machine: hegel.stateful.StateMachine<State> = {
  rules: {
    write: {
      weight: 4,
      apply: (tc: hegel.TestCase, state: State) => {
        tc.assume(!state.stream.writableEnded && !state.stream.destroyed);
        const id = tc.draw(gs.sampledFrom(state.pool), "id");
        const chunk = { id, seq: state.written.length };
        state.written.push(chunk);
        state.stream.write(chunk);
      },
    },
    settle: {
      weight: 3,
      apply: async (tc: hegel.TestCase, state: State) => {
        tc.assume(state.pending.length > 0);
        const index = tc.draw(
          gs.integers({ minValue: 0, maxValue: state.pending.length - 1 }),
          "index",
        );
        const outcome = tc.draw(
          gs.sampledFrom(["writable", "echo", "reject"] as const),
          "outcome",
        );
        const [pending] = state.pending.splice(index, 1) as [Pending];

        if (outcome === "reject") {
          pending.reject(new Error(`no destination for ${show(pending.id)}`));
        } else {
          pending.resolve(newDestination(state, pending.id, outcome));
        }
        await tick();
      },
    },
    end: (tc, state) => {
      tc.assume(!state.stream.writableEnded && !state.stream.destroyed);
      state.stream.end();
    },
    destroy: (tc, state) => {
      tc.assume(!state.stream.destroyed);
      const withError = tc.draw(gs.booleans(), "withError");
      state.stream.destroy(withError ? new Error("destroyed") : undefined);
    },
    wait: async (tc) => {
      await tick(tc.draw(gs.integers({ minValue: 1, maxValue: 3 }), "turns"));
    },
  },
  invariants: {
    noWritesAfterDestroy: {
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

describe("lifecycle", () => {
  test("any order of writes, ends, destroys and creations", () =>
    hegel.testAsync(async (tc) => {
      const state: State = {
        pool: drawIdPool(tc, 4),
        stream: undefined as unknown as Duplex,
        pending: [],
        destinations: new Map(),
        creates: [],
        written: [],
        errors: [],
        output: [],
        violations: [],
      };

      state.stream = createMultiDestinationStream<Chunk, unknown>({
        objectMode: true,
        highWaterMark: 2,
        getDestinationId: (chunk) => chunk.id,
        createNewDestination(_chunk, id) {
          state.creates.push(id);
          return new Promise((resolve, reject) => {
            state.pending.push({ id, resolve, reject });
          });
        },
      });
      state.stream.on("error", (error) => state.errors.push(error));
      state.stream.on("data", (chunk) => state.output.push(chunk));
      const closed = new Promise<void>((resolve) => {
        state.stream.on("close", resolve);
      });

      await hegel.stateful.runAsync(tc, machine, state, { stepCount: 30 });

      // let it settle: end the input and create every destination it waits for
      if (!state.stream.destroyed && !state.stream.writableEnded) {
        state.stream.end();
      }
      const settle = async () => {
        while (!state.stream.closed) {
          for (const pending of state.pending.splice(0)) {
            pending.resolve(newDestination(state, pending.id, "writable"));
          }
          await tick();
        }
      };
      await withDeadline(Promise.all([settle(), closed]));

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
      checkPrefixes(state, finishedCleanly);
      if (finishedCleanly) {
        const echoed = state.written.filter((chunk) => {
          const record = state.destinations.get(chunk.id);
          return record?.destination instanceof Transform;
        });
        check(
          state.output.length === echoed.length,
          () =>
            `output ${show(state.output)}, expected the echoes ${show(echoed)}`,
        );
      }
    }));
});
