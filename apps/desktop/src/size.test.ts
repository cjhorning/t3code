import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "vite-plus/test";

const T0 = Date.now();
const log = (...a: unknown[]) =>
  console.log(`[e2e +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async <A>(what: string, read: () => A | undefined | Promise<A | undefined>, ms = 60_000): Promise<A> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(read).catch(() => undefined);
    if (v !== undefined && v !== false) return v as A;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const freePort = () => new Promise<number>((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
const BIN = path.resolve("src/bin.ts");
const cleanEnv = (extra: Record<string, string>) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(T3CODE_|VITEST|VITE_|NODE_OPTIONS|NODE_ENV|GITHUB_|ACTIONS_)/.test(k)) e[k] = v;
  return { ...e, T3CODE_TELEMETRY_ENABLED: "false", T3CODE_NO_BROWSER: "true", ...extra };
};
const cli = (home: string, args: string[], timeout = 90_000) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const c = spawn(process.execPath, [BIN, ...args, "--base-dir", home], { env: cleanEnv({}), windowsHide: true });
  let out = "", err = "";
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
  const t = setTimeout(() => c.kill(), timeout);
  c.once("close", (code) => { clearTimeout(t); resolve({ code, out, err }); });
});
const startServer = async (home: string, cwd: string, port: number, extra: Record<string, string> = {}) => {
  const c = spawn(process.execPath, [BIN, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", home], { cwd, windowsHide: true, env: cleanEnv({ T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true", ...extra }) });
  const o = { text: "" };
  c.stdout.on("data", (d) => (o.text += d)); c.stderr.on("data", (d) => (o.text += d));
  await until("server to answer", async () => (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).ok || undefined, 90_000)
    .catch((e) => { log("server output", o.text.slice(-3000)); throw e; });
  return { child: c, o };
};
const kill = (c: ChildProcess) => { if (c.pid && c.exitCode === null) spawnSync("taskkill", ["/F", "/T", "/PID", String(c.pid)]); };
import { createRequire } from "node:module";
import { chromium, type Browser, type Page } from "playwright-core";
const ROOT = path.resolve("../..");
const DESK = process.cwd();
const emit = (name: string, buf: Buffer) => {
  const b = buf.toString("base64");
  const n = Math.ceil(b.length / 6000);
  for (let i = 0; i < n; i++) console.log(`@@IMG ${name} ${i + 1}/${n} ${b.slice(i * 6000, (i + 1) * 6000)}`);
};
const ps = (cmd: string, timeout = 60_000) => spawnSync("pwsh", ["-NoProfile", "-Command", cmd], { timeout }).stdout?.toString().trim() ?? "";
const screen = (name: string) => {
  const f = path.join(os.tmpdir(), `${name}.jpg`);
  ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save('${f}',[Drawing.Imaging.ImageFormat]::Jpeg)`);
  if (fs.existsSync(f)) emit(name, fs.readFileSync(f)); else log("no screen capture", name);
};
const build = (env: Record<string, string>) => {
  const t = Date.now();
  const r = spawnSync("vp", ["run", "build:desktop:bundle"], { cwd: ROOT, shell: true, env: { ...process.env, NODE_ENV: "", VITEST: "", ...env }, maxBuffer: 1 << 28, timeout: 500_000 });
  log("build", env, "exit", r.status, `${Date.now() - t}ms`);
  if (r.status !== 0) log(r.stdout.toString().slice(-2500), r.stderr.toString().slice(-1500));
};
const FIX = path.join(ROOT, "scripts/fixtures/desktop-launch/statev2.sqlite");
const profile = (name: string, o: { fixture?: boolean; client?: object; desktop?: object }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `e2e-${name}-`)), ud = path.join(dir, "t3", "userdata");
  fs.mkdirSync(ud, { recursive: true });
  for (const d of ["roaming", "local"]) fs.mkdirSync(path.join(dir, d));
  if (o.fixture) fs.copyFileSync(FIX, path.join(ud, "statev2.sqlite"));
  if (o.client) fs.writeFileSync(path.join(ud, "client-settings.json"), JSON.stringify(o.client));
  if (o.desktop) fs.writeFileSync(path.join(ud, "desktop-settings.json"), JSON.stringify(o.desktop));
  return dir;
};
const electronExe = createRequire(path.join(DESK, "package.json"))("electron") as unknown as string;
const launch = async (dir: string, more: string[] = [], exe?: string) => {
  const c = spawn(exe ?? electronExe, [...(exe ? [] : ["dist-electron/main.cjs"]), "--no-sandbox", "--remote-debugging-port=0", ...more], { cwd: exe ? path.dirname(exe) : DESK, env: cleanEnv({ T3CODE_HOME: path.join(dir, "t3"), APPDATA: path.join(dir, "roaming"), LOCALAPPDATA: path.join(dir, "local"), T3CODE_DISABLE_AUTO_UPDATE: "true" }) });
  const t = Date.now(); let err = "";
  c.stderr.on("data", (d) => (err += d)); c.stdout.on("data", (d) => (err += d));
  const ws = await until("DevTools", () => /DevTools listening on (ws:\/\/\S+)/.exec(err)?.[1], 60_000).catch((e) => { log(err.slice(-2000)); throw e; });
  return { c, t, ws, err: () => err };
};
const firstPage = async (b: Browser) => until("a window", () => b.contexts()[0]?.pages()[0], 90_000);
import { DatabaseSync } from "node:sqlite";
// One PowerShell process sends real Windows input: keys through keybd_event, clicks through mouse_event.
const input = () => {
  const f = path.join(os.tmpdir(), "e2e-input.ps1");
  fs.writeFileSync(f, `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class U { [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r); public struct R { public int L, T, Ri, B; } }
'@
[void][U]::SetProcessDPIAware()
$z=[UIntPtr]::Zero
function E($k) { if ((0x21..0x2E) -contains $k) { 1 } else { 0 } }
[Console]::Out.WriteLine('ready')
while ($null -ne ($l = [Console]::In.ReadLine())) { $a = $l.Split(' ')
  switch ($a[0]) {
    'key' { $ks = $a[1].Split('+') | % { [Convert]::ToByte($_,16) }; foreach ($k in $ks) { [U]::keybd_event($k,0,(E $k),$z); Start-Sleep -Milliseconds 15 }; Start-Sleep -Milliseconds 40; [array]::Reverse($ks); foreach ($k in $ks) { [U]::keybd_event($k,0,(2 -bor (E $k)),$z) } }
    'hold' { $k=[Convert]::ToByte($a[1],16); for ($i=0;$i -lt [int]$a[2];$i++) { [U]::keybd_event($k,0,0,$z); Start-Sleep -Milliseconds 35 }; [U]::keybd_event($k,0,2,$z) }
    'click' { [void][U]::SetCursorPos([int]$a[1],[int]$a[2]); Start-Sleep -Milliseconds 60; [U]::mouse_event(2,0,0,0,$z); Start-Sleep -Milliseconds 40; [U]::mouse_event(4,0,0,0,$z) }
    'move' { [void][U]::SetCursorPos([int]$a[1],[int]$a[2]) }
  }
  $h=[U]::GetForegroundWindow(); $r=New-Object U+R; [void][U]::GetWindowRect($h,[ref]$r); [uint32]$p=0
  [Console]::Out.WriteLine("ok $($r.L) $($r.T) $($r.Ri) $($r.B) caption=$(([U]::GetWindowLong($h,-16) -band 0xC00000) -ne 0)")
}`);
  const c = spawn("pwsh", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f], { stdio: ["pipe", "pipe", "inherit"] });
  let buf = ""; const waits: ((s: string) => void)[] = []; const got: string[] = [];
  c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); const w = waits.shift(); if (w) w(l); else got.push(l); } });
  const line = () => new Promise<string>((r) => { const g = got.shift(); if (g !== undefined) r(g); else waits.push(r); });
  return { ready: line, send: async (s: string) => { c.stdin.write(s + "\n"); return line(); }, stop: () => { c.stdin.end(); c.kill(); } };
};
// Screen position of an element's centre (or an offset in it) in the app window.
const at = async (page: Page, sel: string, fx = 0.5, fy = 0.5) => {
  const b = await page.locator(sel).first().boundingBox(); if (!b) throw new Error(`no box for ${sel}`);
  const w: any = await page.evaluate(`({ x: screenX, y: screenY, ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight, d: devicePixelRatio })`);
  const side = Math.max(0, (w.ow - w.iw) / 2); const top = Math.max(0, w.oh - w.ih - side);
  return `${Math.round((w.x + side + b.x + b.width * fx) * w.d)} ${Math.round((w.y + top + b.y + b.height * fy) * w.d)}`;
};
const writeJson = (dir: string, name: string, v: unknown) => fs.writeFileSync(path.join(dir, "t3", "userdata", name), JSON.stringify(v));
const LABEL = "base"; const SRV = path.resolve("../server"); const AGENT = path.join(DESK, "src", "e2eAgent.mjs");
const ACP = { providerInstances: { e2e: { driver: "acpRegistry", displayName: "E2E", enabled: true, config: { source: "local", commandPath: process.execPath, commandArgs: [AGENT] } } } };
const deskCli = (dir: string, args: string[]) => { const r = spawnSync(process.execPath, [path.join(SRV, "src/bin.ts"), ...args, "--base-dir", path.join(dir, "t3")], { env: cleanEnv({}), cwd: dir, encoding: "utf8", timeout: 90_000 }); return r; };
const speech = (file: string, text: string) => log("speech file", ps(`Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono); $s.SetOutputToWaveFile('${file}',$f); $b=New-Object System.Speech.Synthesis.PromptBuilder; $b.AppendBreak([TimeSpan]::FromMilliseconds(600)); $b.AppendText('${text}'); $b.AppendBreak([TimeSpan]::FromSeconds(12)); $s.Speak($b); $v=$s.Voice.Name; $s.Dispose(); "$v $((Get-Item '${file}').Length)"`));
const MIC = (wav: string) => ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`];
const dbRows = (dir: string, q: string, ...a: any[]) => { const ud = path.join(dir, "t3", "userdata"); const f = fs.readdirSync(ud).filter((x) => /^state.*\.sqlite$/.test(x)).sort().at(-1)!; const d = new DatabaseSync(path.join(ud, f), { readOnly: true }); try { return d.prepare(q).all(...a) as any[]; } finally { d.close(); } };
const openThreads = async (dir: string, page: Page, titles: string[]) => {
  const proj = path.join(dir, "proj"); fs.mkdirSync(proj, { recursive: true }); await until("the app's server", () => fs.existsSync(path.join(dir, "t3", "userdata", "server-runtime.json")) || undefined); await sleep(1500); let r = deskCli(dir, ["project", "add", proj]); if (r.status) throw new Error(r.stdout + r.stderr);
  for (const t of titles) { for (let i = 0; ; i++) { r = deskCli(dir, ["thread", "start", proj, "hello", "--title", t, "--provider", "e2e", "--model", "reply-1", "--wait", "--json"]); if (r.status === 0) break; if (i > 15) throw new Error(r.stdout + r.stderr); await sleep(1000); } }
  await page.locator("li[data-thread-item]", { hasText: titles[0]! }).first().waitFor({ timeout: 30_000 });
};
const COMPOSER = '[contenteditable="true"]';
it("a full disk on the Windows desktop", { timeout: 1_500_000 }, async () => {
  log("os", os.version(), os.release()); const wav = path.join(os.tmpdir(), "say.wav"); speech(wav, "This is a voice note for the agent"); build({});
  const dir = profile(`disk-${LABEL}`, { client: { onboardingCompletedAt: new Date().toISOString() } }); writeJson(dir, "settings.json", ACP);
  // a real, tiny NTFS volume mounted where the server keeps attachments
  const att = path.join(dir, "t3", "userdata", "attachments"), vhd = path.join(dir, "small.vhdx"), script = path.join(dir, "dp.txt"); fs.mkdirSync(att); fs.writeFileSync(script, `create vdisk file="${vhd}" maximum=48 type=fixed\r\nselect vdisk file="${vhd}"\r\nattach vdisk\r\ncreate partition primary\r\nformat fs=ntfs quick\r\nassign mount="${att}"\r\n`);
  const dp = spawnSync("diskpart", ["/s", script], { encoding: "utf8", timeout: 90_000 }); log("diskpart", dp.status, dp.stdout.replace(/\s+/g, " ").slice(-260));
  const fill = () => { let n = 0; for (const size of [1 << 20, 1 << 16, 4096]) for (let i = 0; i < 4000; i++) { const f = path.join(att, `fill-${n}.bin`); try { fs.writeFileSync(f, Buffer.alloc(size, 1)); n++; } catch (e) { log("fill stopped at", size, (e as NodeJS.ErrnoException).code); fs.rmSync(f, { force: true }); break; } } }; const free = () => { for (const f of fs.readdirSync(att)) if (f.startsWith("fill-")) fs.rmSync(path.join(att, f), { force: true }); };
  const a = await launch(dir, MIC(wav)); const b = await chromium.connectOverCDP(a.ws); const page = await firstPage(b); try {
    const seen: string[] = []; page.on("response", (r) => { if (r.url().includes("/api/attachments/upload/") && r.request().method() !== "OPTIONS") seen.push(`${r.request().method()} ${r.status()}`); }); await openThreads(dir, page, ["Alpha"]);
    await page.evaluate(`location.hash = "#/settings/voice"`); const sw = page.getByRole("switch", { name: "Raw audio" }); await sw.waitFor({ timeout: 20_000 }); if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click(); await sleep(500); await page.locator("li[data-thread-item]", { hasText: "Alpha" }).first().click().catch(async () => { await page.goBack(); await sleep(800); await page.locator("li[data-thread-item]", { hasText: "Alpha" }).first().click(); }); await sleep(1500);
    const rec = page.getByRole("button", { name: "Record audio" }), stop = page.getByRole("button", { name: "Stop voice input" }); const box = page.locator(COMPOSER).first(); await box.waitFor();
    const look = async (name: string) => { const s: any = await page.evaluate(`({ alerts: [...document.querySelectorAll('[role="alert"],[data-slot="alert"]')].map((e) => e.innerText.replace(/\\s+/g, " ").trim()).filter(Boolean), chips: [...document.querySelectorAll("button,[data-slot]")].map((e) => (e.getAttribute("aria-label") ?? e.innerText ?? "").replace(/\\s+/g, " ").trim()).filter((t) => /\\.(webm|wav|m4a|ogg|txt|mp4)/i.test(t) && t.length < 260) })`); s.chips = [...new Set(s.chips)].slice(0, 5); log(`<${LABEL}> ${name}: uploads=${JSON.stringify(seen.splice(0))} ${JSON.stringify(s)}`); emit(`${LABEL}-${name}`, await page.screenshot()); return s; };
    const record = async () => { await rec.first().click(); await stop.first().waitFor({ timeout: 20_000 }); await sleep(3500); await box.focus(); await page.keyboard.press("Enter"); await sleep(5000); };
    const messages = () => dbRows(dir, "SELECT payload_json FROM orchestration_v2_projection_messages ORDER BY rowid").map((x) => JSON.parse(x.payload_json)).map((m) => `${m.role}:${(m.attachments ?? []).map((x: any) => `${x.type}/${x.mimeType}/${x.sizeBytes}`).join("+") || String(m.text).slice(0, 20)}`);
    const retry = async (name: string) => { const chip = page.getByRole("button", { name: /retry|\.(webm|wav|m4a|ogg|txt)/i }); log("chip candidates", await chip.evaluateAll((es: any[]) => es.map((e) => e.getAttribute("aria-label") ?? e.innerText).slice(0, 6))); await chip.first().click(); await sleep(3500); await look(`${name}-retried`); const send = page.locator('button[type="submit"]').last(); if (await send.count() && await send.isEnabled()) await send.click(); await sleep(4000); await look(`${name}-sent`); log(`<${LABEL}> messages`, messages()); };
    const step = async (name: string, f: () => Promise<void>) => { try { await f(); } catch (e) { log(`<${LABEL}> ${name} ERROR`, String(e).slice(0, 600)); emit(`${LABEL}-${name}-error`, await page.screenshot()); } };
    page.on("requestfailed", (r) => { if (r.url().includes("/api/attachments/upload/")) seen.push(`no answer (${r.failure()?.errorText})`); });
    const chipText = () => page.getByRole("button", { name: /^Retry upload for/ }).first().getAttribute("aria-label", { timeout: 6000 }).catch(() => "no failed chip");
    const clear = async () => { await box.click(); await page.keyboard.press("Control+A"); await page.keyboard.press("Delete"); await sleep(400); };
    fill(); await step("sizes", async () => { for (const kb of [20, 100, 300, 1000, 3000, 10000]) { const got: Record<string, number> = {}; for (let i = 0; i < 6; i++) { seen.splice(0); await page.locator('input[type="file"]').first().setInputFiles({ name: `n${kb}-${i}.txt`, mimeType: "text/plain", buffer: Buffer.alloc(kb * 1000, 65) }); const t = await chipText(); await sleep(150); const k = `${seen.join("+")} => ${t.replace(/^Retry upload for \S+ /, "")}`; got[k] = (got[k] ?? 0) + 1; await clear(); } log(`<${LABEL}> full disk, ${kb} KB x6: ${JSON.stringify(got)}`); } });
    await step("long-voice", async () => { seen.splice(0); await rec.first().click(); await stop.first().waitFor({ timeout: 20_000 }); await sleep(40_000); await box.focus(); await page.keyboard.press("Enter"); await sleep(6000); await look("long-voice"); });
    free(); await step("free", async () => { await clear(); seen.splice(0); await page.locator('input[type="file"]').first().setInputFiles({ name: "ok.txt", mimeType: "text/plain", buffer: Buffer.alloc(3_000_000, 65) }); await sleep(2500); log(`<${LABEL}> free disk, 3000 KB: ${seen.join("+")}`); });
  } catch (e) { log(`<${LABEL}> ERROR`, String((e as Error).stack).slice(0, 1200), a.err().slice(-600)); emit(`${LABEL}-error`, await page.screenshot().catch(() => Buffer.alloc(0))); }
  finally { await b.close().catch(() => {}); kill(a.c); await sleep(1000); fs.writeFileSync(script, `select vdisk file="${vhd}"\r\ndetach vdisk\r\n`); spawnSync("diskpart", ["/s", script], { timeout: 60_000 }); }
});
