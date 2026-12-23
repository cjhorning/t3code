// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process";
import * as FS from "node:fs";
import * as Module from "node:module";
import * as OS from "node:os";
import * as P from "node:path";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { expect, it } from "vite-plus/test";
import { out, sleep, freePort } from "./e2eSrv.ts";
import * as D from "./e2eDesk.ts";

const target = P.join(import.meta.dirname, "resourceTelemetry/windowsFixedDrives.ts");
const dist = P.join(D.server, "dist"), dists = { base: P.join(D.server, "dist-base"), head: P.join(D.server, "dist-head") };

async function resources(home, origin, times, gap) {
  const issued = D.deskCli(home, ["auth", "session", "issue", "--token-only"]); if (issued.status !== 0) throw new Error(issued.stderr);
  const ticket = (await (await fetch(`${origin}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${issued.stdout.trim()}` } })).json()).ticket;
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const protocol = yield* Layer.build(RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(`${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`)),
      Layer.provide(RpcSerialization.layerJson), Layer.provide(NodeWS.layerWebSocketConstructor)));
    const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    const seen = [];
    for (let i = 0; i < times; i++) { const r = yield* rpc["server.getHostResources"]({}).pipe(Effect.timeout("6 seconds")); seen.push((r.disks ?? []).map((d) => `${d.mount ?? d.path ?? ""}${d.label ? ` (${d.label})` : ""}`)); if (i < times - 1) yield* Effect.sleep(gap); }
    return seen;
  })));
}

// The desktop's backend process as the app starts it: Electron in node mode on the built bin.mjs.
async function backend(label, delay) {
  const root = FS.mkdtempSync(P.join(OS.tmpdir(), "e2e-drv-")), home = P.join(root, "home"); FS.mkdirSync(home);
  const port = await freePort(); let text = "";
  const c = CP.spawn(D.electronExe(), [P.join(dists[label], "bin.mjs"), "--base-dir", home, "--host", "127.0.0.1", "--port", String(port), "--no-browser"], { env: D.cleanEnv({ ELECTRON_RUN_AS_NODE: "1", ...(delay ? { E2E_KOFFI_DELAY: String(delay) } : {}) }), cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  c.stdout.on("data", (d) => (text += d)); c.stderr.on("data", (d) => (text += d));
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) { if (c.exitCode !== null || i > 240) throw new Error(`no server ${text.slice(-1500)}`); try { if ((await fetch(`${origin}/.well-known/t3/environment`)).ok) break; } catch {} await sleep(250); }
  let disks, error;
  try { disks = await Promise.race([resources(home, origin, 2, delay ? "5 seconds" : "500 millis"), new Promise((_, no) => c.once("exit", () => no(new Error("server exited"))))]); } catch (e) { error = String(e.message ?? e).slice(0, 120); }
  await sleep(500);
  const alive = c.exitCode === null;
  const r = { delay: delay ?? 0, alive, exit: c.exitCode, fatal: text.match(/FATAL ERROR[^\n]*/)?.[0] ?? null, disks, error };
  if (alive) { const gone = new Promise((r) => c.once("exit", r)); CP.spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]); await gone; }
  return r;
}

it("a slow koffi start does not take the Windows server down", async () => {
  D.os();
  const head = FS.readFileSync(target);
  FS.copyFileSync(`${target}.base`, target); D.build("base"); FS.cpSync(dist, dists.base, { recursive: true });
  FS.writeFileSync(target, head); D.build("head"); FS.cpSync(dist, dists.head, { recursive: true });
  // Stand-in for a slow first load (scanner, cold disk): koffi's own entry waits before it loads its native part. Workers only.
  const koffi = Module.createRequire(P.join(D.server, "package.json")).resolve("koffi"); const src = FS.readFileSync(koffi, "utf8");
  const wait = "if (!require('node:worker_threads').isMainThread && process.env.E2E_KOFFI_DELAY) { const e = Date.now() + Number(process.env.E2E_KOFFI_DELAY); while (Date.now() < e); }\n";
  FS.rmSync(koffi); FS.writeFileSync(koffi, src.startsWith("#!") ? src.replace("\n", `\n${wait}`) : wait + src); out(`koffi entry ${P.basename(koffi)}`);
  const probe = P.join(import.meta.dirname, "e2eProbe.ts"), srcs = { base: `${target}.base`, head: target };
  // base next to head as its own module, so both can run at the same time
  const baseTs = P.join(P.dirname(target), "windowsFixedDrivesBase.ts"); FS.copyFileSync(srcs.base, baseTs);
  const once = (label, delay, exe) => new Promise((res) => { let t = ""; const c = CP.spawn(exe, [probe, label === "base" ? baseTs : target], { env: D.cleanEnv({ ELECTRON_RUN_AS_NODE: "1", E2E_KOFFI_DELAY: String(delay) }), stdio: ["ignore", "pipe", "pipe"] }); c.stdout.on("data", (d) => (t += d)); c.stderr.on("data", (d) => (t += d)); c.once("exit", (code) => res({ delay, code, ok: t.includes("PROBE"), timedOut: t.includes("PROBE null"), fatal: t.match(/FATAL ERROR[^\n]*/)?.[0] ?? null, tail: t.slice(-300) })); });
  const pool = async (jobs, n) => { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) { const k = i++; out[k] = await jobs[k](); } })); return out; };
  const crashes = {};
  for (const [name, exe] of [["electron", D.electronExe()], ["node", process.execPath]]) {
    const jobs = []; for (let r = 0; r < 4; r++) for (let d = 1960; d <= 1999; d += 1) for (const l of ["base", "head"]) jobs.push(async () => ({ l, ...(await once(l, d, exe)) }));
    const all = await pool(jobs, 4);
    for (const l of ["base", "head"]) { const a = all.filter((x) => x.l === l), bad = a.filter((x) => x.code !== 0); crashes[`${name}-${l}`] = bad; out(`${name} ${l}: ${a.length} lookups, ${a.filter((x) => x.timedOut).length} timed out, ${bad.length} crashed at ${JSON.stringify(bad.map((x) => x.delay))} codes ${JSON.stringify([...new Set(bad.map((x) => x.code))])} ${bad[0]?.fatal ?? ""} ${bad[0] ? JSON.stringify(bad[0].tail) : ""}`); }
  }
  const hot = [...new Set(crashes["electron-base"].map((x) => x.delay))]; const from = hot.length ? Math.min(...hot) - 3 : 1976;
  const jobs = []; for (let r = 0; r < 2; r++) for (let d = from; d < from + 16; d++) for (const l of ["base", "head"]) jobs.push(async () => ({ l, ...(await backend(l, d)) }));
  const srv = await pool(jobs, 4);
  for (const l of ["base", "head"]) { const a = srv.filter((x) => x.l === l), bad = a.filter((x) => !x.alive); out(`server ${l}: ${a.length} servers, ${bad.length} died at ${JSON.stringify(bad.map((x) => x.delay))} exit ${JSON.stringify([...new Set(bad.map((x) => x.exit))])} ${bad[0]?.fatal ?? ""}; disks found by the rest ${a.filter((x) => x.alive && x.disks?.at(-1)?.length).length}`); }
  expect(crashes["electron-head"].length + crashes["node-head"].length).toBe(0); expect(srv.filter((x) => x.l === "head" && !x.alive).length).toBe(0);
}, 2_300_000);
const png = D.png;
