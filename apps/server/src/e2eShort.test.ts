// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as P from "node:path";
import { expect, it } from "vite-plus/test";
import { cli, out, sleep, startServer } from "./e2eSrv.ts";

const target = P.join(import.meta.dirname, "vcs/GitVcsDriver.ts");
const git = (cwd, ...a) => { const r = CP.spawnSync("git", a, { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stdout}${r.stderr}`); return r.stdout.trim(); };
const size = (d) => { let n = 0; try { for (const e of FS.readdirSync(d, { recursive: true, withFileTypes: true })) if (e.isFile()) try { n += FS.statSync(P.join(e.parentPath, e.name)).size; } catch {} } catch {} return Math.round(n / 1048576); };
const lfs = () => CP.spawnSync("tasklist", ["/FI", "IMAGENAME eq git-lfs.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes("git-lfs")).length;
const killLfs = () => CP.spawnSync("taskkill", ["/F", "/IM", "git-lfs.exe"]);

// Waits for git-lfs.exe to open its copy inside the capture's private folder, then stalls it the way
// a scanner or a slow disk does. With hold=true a second git-lfs.exe, outside git's process tree, reads that file.
const stall = (objects, hold) => {
  const ps = `
Add-Type -Namespace N -Name P -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);'
[Console]::WriteLine('ready')
while ($true) {
  $t = Get-ChildItem '${objects}\\tmp_objdir-t3-checkpoint-*\\lfs\\tmp\\*' -File -EA SilentlyContinue | Select-Object -First 1
  if ($t) {
    Get-Process git-lfs -EA SilentlyContinue | % { [void][N.P]::NtSuspendProcess($_.Handle) }
    if (${hold ? "$true" : "$false"}) {
      Start-Process cmd.exe -WindowStyle Hidden -WorkingDirectory '${P.dirname(P.dirname(objects))}' -ArgumentList ('/c git-lfs clean < "' + $t.FullName + '" > NUL')
      for ($i=0; $i -lt 100; $i++) { $g = @(Get-Process git-lfs -EA SilentlyContinue); if ($g.Count -gt 1) { break }; Start-Sleep -Milliseconds 20 }
      $g | % { [void][N.P]::NtSuspendProcess($_.Handle) }
    }
    [Console]::WriteLine('stalled ' + $t.FullName + ' git-lfs=' + @(Get-Process git-lfs -EA SilentlyContinue).Count)
    break
  }
  Start-Sleep -Milliseconds 20
}`;
  const f = P.join(FS.mkdtempSync(P.join(OS.tmpdir(), "e2e-ps-")), "stall.ps1"); FS.writeFileSync(f, ps);
  const c = CP.spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f], { stdio: ["ignore", "pipe", "inherit"] });
  let text = ""; c.stdout.on("data", (d) => (text += d));
  return { text: () => text, ready: async () => { while (!text.includes("ready")) await sleep(50); }, stop: () => c.kill() };
};

async function scenario(label) {
  const root = FS.mkdtempSync(P.join(OS.tmpdir(), "e2e-lfs-")), home = P.join(root, "home"), proj = P.join(root, "proj"), state = P.join(home, "userdata");
  FS.mkdirSync(state, { recursive: true }); FS.mkdirSync(proj);
  FS.writeFileSync(P.join(state, "settings.json"), JSON.stringify({ providerInstances: { e2e: { driver: "acpRegistry", displayName: "E2E", enabled: true, config: { source: "local", commandPath: process.execPath, commandArgs: [P.join(import.meta.dirname, "e2eAgent.mjs")] } } } }));
  git(proj, "init", "-q"); git(proj, "config", "user.email", "t@example.invalid"); git(proj, "config", "user.name", "T"); git(proj, "lfs", "install", "--local");
  FS.writeFileSync(P.join(proj, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n"); FS.writeFileSync(P.join(proj, "a.txt"), "one\n");
  git(proj, "add", "."); git(proj, "commit", "-qm", "first");
  const objects = P.join(proj, ".git", "objects"), dotgit = P.join(proj, ".git");
  const left = () => ({ dirs: FS.readdirSync(objects).filter((n) => n.startsWith("tmp_objdir-t3-checkpoint-")).map((n) => `${n.slice(25)}:${size(P.join(objects, n))}MB`), indexes: FS.readdirSync(dotgit).filter((n) => n.startsWith("t3-checkpoint-index-")).length });
  const refs = () => git(proj, "for-each-ref", "--format=%(refname)").split("\n").filter((r) => r.includes("t3")).length;
  const res = {};
  let srv = await startServer(home);
  const must = async (args) => { const r = await cli(home, args); if (r.code !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`); return r; };
  await must(["project", "add", proj]);
  let thread; for (let i = 0; ; i++) { const r = await cli(home, ["thread", "start", proj, "hello", "--title", "lfs", "--provider", "e2e", "--model", "reply-1", "--wait", "--json"]); if (r.code === 0) { thread = JSON.parse(r.stdout).threadId; break; } if (i > 20) throw new Error(r.stdout + r.stderr); await sleep(1000); }
  await sleep(3000);
  const turn = async (name, wait = 3000) => { const t = Date.now(); const r = await cli(home, ["thread", "send", thread, name, "--wait", "--json"], {}, 240_000); await sleep(wait); res[name] = { code: r.code, s: Math.round((Date.now() - t) / 1000), ...left(), gitLfs: lfs(), refs: refs() }; out(`${label} ${name}: ${JSON.stringify(res[name])}`); };
  out(`${label} first turn: ${JSON.stringify({ ...left(), refs: refs() })}`);
  try {
    // neighbor: an lfs file captured normally
    FS.writeFileSync(P.join(proj, "small.bin"), Buffer.alloc(4 << 20, 7)); FS.writeFileSync(P.join(proj, "a.txt"), "two\n");
    await turn("normal lfs turn");
    const fd = FS.openSync(P.join(proj, "big.bin"), "w"); const b = Buffer.alloc(16 << 20, 3); for (let i = 0; i < 96; i++) { b.writeUInt32LE(i, 0); FS.writeSync(fd, b); } FS.closeSync(fd);
    const s = stall(objects, true); await s.ready();
    const sent = cli(home, ["thread", "send", thread, "short lock", "--wait", "--json"], {}, 240_000);
    while (!s.text().includes("stalled")) await sleep(50);
    const n = lfs(); while (lfs() >= n) await sleep(20);
    const t = Date.now(); await sleep(250); killLfs(); const freed = Date.now() - t;
    await sleep(4000); FS.rmSync(P.join(proj, "big.bin"), { force: true });
    res.short = { ...left(), before: n, freedAfterMs: freed, warned: srv.text().includes("Could not remove private checkpoint objects") }; await sent;
    out(`${label} short lock: ${JSON.stringify(res.short)}`);
  } finally { killLfs(); await srv.stop(); }
  git(proj, "fsck", "--no-dangling");
  return res;
}

it("checkpoint folders with a real git-lfs handle on Windows", async () => {
  out(`os ${OS.version()} ${OS.release()} node ${process.version} ${CP.spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.trim()} ${CP.spawnSync("git", ["lfs", "version"], { encoding: "utf8" }).stdout.trim()}`);
  const head = FS.readFileSync(target);
  try { FS.copyFileSync(`${target}.base`, target); await scenario("base"); }
  catch (e) { out(`base run stopped: ${String(e.stack).slice(0, 1500)}`); }
  finally { FS.writeFileSync(target, head); }
  const h = await scenario("head");
  expect(h.short.dirs.filter((d) => !d.endsWith(":0MB"))).toEqual([]); expect(h.short.warned).toBe(false);
}, 900_000);
