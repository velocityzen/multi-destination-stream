import { pipeline } from "node:stream/promises";
import { Writable, PipelineOptions } from "node:stream";
import { isIterable, isNodeStream } from "./helpers.js";

type Pipeline = Parameters<typeof pipeline>;

export async function pipelineWithOutput<O>(
  ...streams: Pipeline
): Promise<O[]> {
  const output: O[] = [];
  const outputCollectorStream = new Writable({
    objectMode: true,
    write(data: O, _encoding, callback) {
      output.push(data);
      callback();
    },
  });

  const more: (Writable | PipelineOptions)[] = [outputCollectorStream];

  const lastArg = streams[streams.length - 1];
  if (
    typeof lastArg === "object" &&
    !isNodeStream(lastArg) &&
    !isIterable(lastArg)
  ) {
    more.push(streams.pop() as PipelineOptions);
  }

  await pipeline(...streams, ...more);

  return output;
}
