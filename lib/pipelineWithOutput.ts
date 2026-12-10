import {
  type PipelineOptions,
  type PipelineSource,
  type PipelineTransform,
  Writable,
} from "node:stream";
import { pipeline } from "node:stream/promises";

import { isPlainObject } from "./helpers.js";

/**
 * A stage after the source: a Duplex or Transform stream, an async generator
 * function, or a web `TransformStream`.
 */
export type PipelineStage =
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  PipelineTransform<any, any> | TransformStream;

/**
 * Works as `pipeline` from `node:stream/promises`, and resolves with every
 * chunk the last stage outputs, in order.
 */
export function pipelineWithOutput<O>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  source: PipelineSource<any>,
  ...stages: PipelineStage[]
): Promise<O[]>;
export function pipelineWithOutput<O>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  source: PipelineSource<any>,
  ...stagesAndOptions: [...PipelineStage[], PipelineOptions]
): Promise<O[]>;
export async function pipelineWithOutput<O>(...args: unknown[]): Promise<O[]> {
  const output: O[] = [];
  const collector = new Writable({
    objectMode: true,
    write(data: O, _encoding, callback) {
      output.push(data);
      callback();
    },
  });

  const last = args.at(-1);
  const streams = isPlainObject(last)
    ? [...args.slice(0, -1), collector, last]
    : [...args, collector];

  await (pipeline as (...streams: unknown[]) => Promise<void>)(...streams);

  return output;
}
