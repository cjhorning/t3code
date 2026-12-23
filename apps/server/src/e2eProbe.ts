// @ts-nocheck -- throwaway e2e proof
import * as Url from "node:url"; import * as Effect from "effect/Effect";
const m = await import(Url.pathToFileURL(process.argv[2]).href);
const r = await Effect.runPromise(m.readWindowsFixedDrivesNative());
await new Promise((r) => setTimeout(r, 700)); console.log("PROBE " + JSON.stringify(r));
