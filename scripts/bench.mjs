// Throughput benchmarks against the built package: `npm run bench` builds it
// first. Each case routes n chunks from a source through a pipeline. A group's
// first case is its baseline, a hand-written router over the same
// destinations, and the table shows each case's median time and allocation
// per chunk, and its time relative to that baseline.
//
//   npm run bench -- [--filter <regex>] [--quick] [--save <file>] [--compare <file>]
//
// --filter   only cases whose "group / name" matches
// --quick    fewer samples, for a fast look
// --save     write the results as JSON
// --compare  show each case's change against results saved earlier
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import {
  PassThrough,
  Readable,
  Transform,
  Writable,
  finished,
} from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "multi-destination-stream";

const { values: args } = parseArgs({
  options: {
    filter: { type: "string" },
    quick: { type: "boolean", default: false },
    save: { type: "string" },
    compare: { type: "string" },
  },
});

// ---------------------------------------------------------------------------
// destinations

// takes each chunk at once
const syncWritable = (objectMode = true) =>
  new Writable({
    objectMode,
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

// takes each chunk on the next turn of the event loop, as I/O would
const immediateWritable = () =>
  new Writable({
    objectMode: true,
    write(_chunk, _encoding, callback) {
      setImmediate(callback);
    },
  });

// takes each chunk after a 1 ms timer
const timerWritable = () =>
  new Writable({
    objectMode: true,
    write(_chunk, _encoding, callback) {
      setTimeout(callback, 1);
    },
  });

const passThrough = () => new PassThrough({ objectMode: true });

const sink = () =>
  new Writable({
    objectMode: true,
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

// ---------------------------------------------------------------------------
// baselines

// What a user would write by hand: create a destination per id, accept the
// next chunk once the destination has processed this one, and finish once
// every destination has.
function handRouter(getId, create, objectMode = true) {
  const destinations = new Map();
  return new Writable({
    objectMode,
    write(chunk, encoding, callback) {
      const id = getId(chunk);
      let destination = destinations.get(id);
      if (!destination) {
        destination = create();
        destinations.set(id, destination);
      }
      destination.write(chunk, encoding, callback);
    },
    final(callback) {
      endAll(destinations, callback);
    },
  });
}

// The same, but accepting the next chunk as soon as the destination has
// buffered this one, and waiting for 'drain' when its buffer is full: the
// destinations work in parallel.
function handDrainRouter(getId, create, objectMode = true) {
  const destinations = new Map();
  return new Writable({
    objectMode,
    write(chunk, encoding, callback) {
      const id = getId(chunk);
      let destination = destinations.get(id);
      if (!destination) {
        destination = create();
        destinations.set(id, destination);
      }
      if (destination.write(chunk, encoding)) {
        callback();
      } else {
        destination.once("drain", callback);
      }
    },
    final(callback) {
      endAll(destinations, callback);
    },
  });
}

function endAll(destinations, callback) {
  let pending = destinations.size + 1;
  const done = (error) => {
    if (error) {
      pending = -1;
      callback(error);
    } else if (--pending === 0) {
      callback();
    }
  };
  for (const destination of destinations.values()) {
    finished(destination, { readable: false }, done);
    destination.end();
  }
  done();
}

const mds = (getId, create, options = {}) =>
  createMultiDestinationStream({
    objectMode: true,
    ...options,
    getDestinationId: getId,
    createNewDestination: () => create(),
  });

// ---------------------------------------------------------------------------
// cases

const N = 100_000;

const objects = (n, k) =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i % k}`, i }));
const byId = (chunk) => chunk.id;

const objects1 = objects(N, 1);
const objects10 = objects(N, 10);
const objects1000 = objects(N, 1_000);

const buffers = (n, size, k) =>
  Array.from({ length: n }, (_, i) => {
    const buffer = Buffer.alloc(size, i % 251);
    buffer[0] = i % k;
    return buffer;
  });
const byFirstByte = (chunk) => String(chunk[0]);

const small = buffers(N, 64, 10);
const BIG_N = 10_000;
const big = buffers(BIG_N, 16 * 1024, 10);

const strings = Array.from(
  { length: N },
  (_, i) => `${i % 10}:${"x".repeat(60)}`,
);
const byFirstChar = (chunk) => chunk[0];

const IMMEDIATE_N = 20_000;
const TIMER_N = 500;

const route = (chunks, router) => pipeline(Readable.from(chunks), router);

const routingGroup = (group, chunks, create, n = chunks.length) => ({
  group,
  n,
  cases: [
    ["hand-written router", () => route(chunks, handRouter(byId, create))],
    [
      "hand-written router, drain",
      () => route(chunks, handDrainRouter(byId, create)),
    ],
    ["createMultiDestinationStream", () => route(chunks, mds(byId, create))],
  ],
});

const groups = [
  routingGroup("objects to 1 sync Writable", objects1, syncWritable),
  routingGroup("objects to 10 sync Writables", objects10, syncWritable),
  routingGroup("objects to 1000 sync Writables", objects1000, syncWritable),
  routingGroup(
    "objects to 10 Writables taking a setImmediate each",
    objects10.slice(0, IMMEDIATE_N),
    immediateWritable,
  ),
  routingGroup(
    "objects to 10 Writables taking a 1 ms timer each",
    objects10.slice(0, TIMER_N),
    timerWritable,
  ),
  {
    group: "64 B Buffers to 10 byte-mode Writables",
    n: N,
    cases: [
      [
        "hand-written router",
        () =>
          route(
            small,
            handRouter(byFirstByte, () => syncWritable(false), false),
          ),
      ],
      [
        "createMultiDestinationStream",
        () =>
          route(
            small,
            mds(byFirstByte, () => syncWritable(false), { objectMode: false }),
          ),
      ],
    ],
  },
  {
    group: "16 KiB Buffers to 10 byte-mode Writables",
    n: BIG_N,
    cases: [
      [
        "hand-written router",
        () =>
          route(
            big,
            handRouter(byFirstByte, () => syncWritable(false), false),
          ),
      ],
      [
        "createMultiDestinationStream",
        () =>
          route(
            big,
            mds(byFirstByte, () => syncWritable(false), { objectMode: false }),
          ),
      ],
    ],
  },
  {
    group: "strings to 10 byte-mode Writables",
    n: N,
    cases: [
      [
        "hand-written router",
        () =>
          route(
            strings,
            handRouter(byFirstChar, () => syncWritable(false)),
          ),
      ],
      [
        "createMultiDestinationStream",
        () =>
          route(
            strings,
            mds(byFirstChar, () => syncWritable(false)),
          ),
      ],
    ],
  },
  {
    group: "objects through 10 PassThrough destinations",
    n: N,
    cases: [
      [
        "pipeline through 1 PassThrough",
        () => pipeline(Readable.from(objects10), passThrough(), sink()),
      ],
      [
        "createMultiDestinationStream",
        () =>
          pipeline(Readable.from(objects10), mds(byId, passThrough), sink()),
      ],
      [
        "createMultiDestinationStream, pipelineWithOutput",
        () =>
          pipelineWithOutput(Readable.from(objects10), mds(byId, passThrough)),
      ],
    ],
  },
  {
    group: "pipelineWithOutput through 1 Transform",
    n: N,
    cases: [
      [
        "pipeline to a collecting Writable",
        async () => {
          const out = [];
          await pipeline(
            Readable.from(objects10),
            passThrough(),
            new Writable({
              objectMode: true,
              write(chunk, _encoding, callback) {
                out.push(chunk);
                callback();
              },
            }),
          );
          return out;
        },
      ],
      [
        "pipelineWithOutput",
        () =>
          pipelineWithOutput(
            Readable.from(objects10),
            new Transform({
              objectMode: true,
              transform(chunk, _encoding, callback) {
                callback(null, chunk);
              },
            }),
          ),
      ],
    ],
  },
];

// ---------------------------------------------------------------------------
// harness

const gc = globalThis.gc ?? (() => {});
const allocated = () => getHeapStatistics().total_allocated_bytes;
const minSamples = args.quick ? 3 : 7;
const maxSamples = args.quick ? 5 : 40;
const sampleBudgetMs = args.quick ? 300 : 1_500;

function median(sorted) {
  return sorted[Math.floor(sorted.length / 2)];
}

async function measure(run, n) {
  // warm up until the JIT settles a little
  const warmupEnd = performance.now() + (args.quick ? 100 : 400);
  do {
    await run();
  } while (performance.now() < warmupEnd);

  const times = [];
  const bytes = [];
  const budgetEnd = performance.now() + sampleBudgetMs;
  while (
    times.length < minSamples ||
    (times.length < maxSamples && performance.now() < budgetEnd)
  ) {
    gc();
    const before = allocated();
    const start = performance.now();
    await run();
    times.push(((performance.now() - start) * 1e6) / n);
    bytes.push((allocated() - before) / n);
  }

  times.sort((a, b) => a - b);
  bytes.sort((a, b) => a - b);
  const q1 = times[Math.floor(times.length / 4)];
  const q3 = times[Math.floor((times.length * 3) / 4)];
  return {
    nsPerChunk: median(times),
    spread: (q3 - q1) / median(times),
    bytesPerChunk: median(bytes),
    samples: times.length,
  };
}

const filter = args.filter ? new RegExp(args.filter, "i") : undefined;
const previous = args.compare
  ? JSON.parse(readFileSync(args.compare, "utf8"))
  : {};
const results = {};

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

const load = loadavg()[0];
const cores = availableParallelism();
if (load > cores / 2) {
  console.log(
    `(load average ${load.toFixed(0)} on ${cores} cores: expect noisy numbers)`,
  );
}
if (!globalThis.gc) {
  console.log("(run with --expose-gc for steadier numbers)");
}

for (const { group, n, cases } of groups) {
  const matches = (name) => !filter || filter.test(`${group} / ${name}`);
  if (!cases.some(([name]) => matches(name))) {
    continue;
  }
  // the baseline always runs, so the ratios have something to compare with
  const selected = cases.filter(([name], i) => i === 0 || matches(name));

  console.log(`\n${group} (n = ${n.toLocaleString("en")})`);
  let baseline;
  for (const [name, run] of selected) {
    const r = await measure(run, n);
    const key = `${group} / ${name}`;
    results[key] = r;
    baseline ??= r.nsPerChunk;

    const before = previous[key];
    const change = before
      ? `  ${lpad(
          `${r.nsPerChunk >= before.nsPerChunk ? "+" : ""}${(
            ((r.nsPerChunk - before.nsPerChunk) / before.nsPerChunk) *
            100
          ).toFixed(0)}%`,
          5,
        )} vs saved`
      : "";
    console.log(
      `  ${pad(name, 50)} ${lpad(r.nsPerChunk.toFixed(0), 8)} ns/chunk ` +
        `${lpad(`±${(r.spread * 100).toFixed(0)}%`, 5)}  ` +
        `${lpad((r.nsPerChunk / baseline).toFixed(2), 6)}x  ` +
        `${lpad(Math.round(r.bytesPerChunk), 6)} B/chunk${change}`,
    );
  }
}

if (args.save) {
  writeFileSync(args.save, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nsaved to ${args.save}`);
}
