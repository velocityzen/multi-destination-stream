// Loads the built package the way a consumer would: through the exports map,
// with Node's own ESM and CommonJS loaders, and runs a pipeline through each.
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";

const require = createRequire(import.meta.url);

const esm = await import("multi-destination-stream");
const cjs = require("multi-destination-stream");

for (const [name, build] of [
  ["import", esm],
  ["require", cjs],
]) {
  for (const exported of [
    "createMultiDestinationStream",
    "pipelineWithOutput",
  ]) {
    if (typeof build[exported] !== "function") {
      throw new Error(`${name}("multi-destination-stream") has no ${exported}`);
    }
  }

  const received = new Map();
  const stream = build.createMultiDestinationStream({
    objectMode: true,
    getDestinationId: (n) => String(n % 2),
    createNewDestination: (_n, id) => {
      const chunks = [];
      received.set(id, chunks);
      return new Writable({
        objectMode: true,
        write(chunk, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      });
    },
  });

  await build.pipelineWithOutput(Readable.from([1, 2, 3, 4]), stream);

  const result = JSON.stringify(Object.fromEntries(received));
  if (result !== '{"0":[2,4],"1":[1,3]}') {
    throw new Error(`${name}: unexpected routing ${result}`);
  }
}

console.log("loaded multi-destination-stream with import and require");
