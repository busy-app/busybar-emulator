// An app's requests to the network, against a server of this test's own: what the firmware's lib/fetch does and the
// emulator's client (packages/server/http-client.mjs) repeats — HTTP/1.0 (HTTP/1.1 from 1.5.1), the firmware's
// headers, no redirects, the body as it comes (a chunked body without its framing from 1.5.1), "Inactivity timeout"
// after 5 s without body data, "Incomplete response body".
//
//   node emulator/test/fetch.mjs [--firmware 1.3.1]  in the emulator's runtime (the firmware's own, as for the server)
//   node emulator/test/fetch.mjs --bar [10.0.4.20]   the same app on a bar, which must reach this computer
//   node emulator/test/fetch.mjs --bar --record      the same, and the bar's answers saved to
//                                                     test/fetch/bar-<firmware>.json: the odd URLs, and each case's
//                                                     outcome with what the server received (EMU-351)
//   ... --online                                      also the URL with a name in capitals, to a public echo service
//                                                     (httpbin.org); always on a bar
//
// What is compared with a bar. Most checks are the firmware's rules (lib/fetch), checked in the runtime here and on a
// bar with --bar; a gate run has no bar. The odd URLs (a space, Cyrillic, `..`, a fragment, a quote, a query with no
// path) are compared with the bar's recorded answers, test/fetch/bar-<firmware>.json, when there is one: what the
// server received (the request line and the Host header) or the error, byte for byte. Without a recording they are
// checked against what the firmware's source says (FIRMWARE_URLS below, written by the source of 1.3.1), and the line
// says so. Every firmware the emulator has must have a recording: 1.4.1 (495af1db, FW-1243) percent-encodes the URL,
// cuts the fragment off, sends "/?x=1" for a URL without a path, refuses user:password@ and sends a name in small
// letters, none of which FIRMWARE_URLS says.
//
// A firmware without a recording of its own may be compared with another's, changed as its source says (LENT): 1.5.1
// with 1.4.1's, the request line HTTP/1.1 (190b7e43, FW-1283), until EMU-372 records a BUSY Bar on 1.5.1. The line
// says so.
//
// A recording with `cases` (EMU-351) is also the reference for the cases themselves: each one's outcome (status and
// text, or the error), what the server received for it byte for byte (the computer's address and port put back as
// {host}:{port}), and its time within CASE_MS_TOLERANCE where the time is the point (stall, slow, stream).
//
// --bar may name an emulator that plays a BUSY Bar (the BUSY Bar session's trial run, bar-session/run.mjs): an address on the
// loopback. The server then listens on the loopback, on EMU_FETCH_PORT when it is set (the port the emulator was
// started to let apps reach, --allow-local), and the app is given another loopback address, as below.
//
// On a bar the app is installed, run and removed; its results come back through its localStorage, and the server
// listens on this computer's address on the bar's network. In the emulator the server listens on the loopback only
// (nothing reachable from the network, no firewall question on Windows). "localhost" and 127.0.0.1 in an app are the
// bar itself (packages/server/runtime.mjs), so the app is given another loopback address: 127.0.0.2 where the system
// answers on all of 127.0.0.0/8 (Windows, Linux); on macOS, where only 127.0.0.1 is set up, 0.0.0.0, which macOS
// delivers to 127.0.0.1. An app may not reach this computer unless its port is allowed (local-access.mjs, as
// --allow-local does): the test allows its server's port, and port 1 for the closed port the client must meet.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";

import { commandLine } from "../packages/server/arguments.mjs";
import { loadFirmware } from "../packages/server/firmware.mjs";
import { probeSource } from "../packages/server/bar-speed.mjs";
import { speaksHttp11 } from "../packages/server/http-client.mjs";
import { createLocalAccess } from "../packages/server/local-access.mjs";
import { AppRuntime } from "../packages/server/runtime.mjs";
import { recordingsRoot, totals } from "./own-emulator.mjs";
import { targz } from "./package.mjs";

const args = process.argv.slice(2);
await commandLine(process.argv, { values: ["--firmware"], optional: ["--bar"], flags: ["--record", "--online"] });
// --bar takes the word after it as the bar's address unless that is another option (arguments.mjs).
const barWord = args[args.indexOf("--bar") + 1];
const bar = args.includes("--bar") ? (barWord !== undefined && !barWord.startsWith("-") ? barWord : "10.0.4.20") : null;
const firmware = loadFirmware(args.includes("--firmware") ? args[args.indexOf("--firmware") + 1] : process.env.EMU_FIRMWARE);
const record = args.includes("--record");
if (record && !bar) throw new Error("--record records a bar: give --bar too");
const online = Boolean(bar) || args.includes("--online");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/** A loopback address other than 127.0.0.1 that an app can be given, and where to listen for it. */
async function loopback() {
  for (const [listen, ask] of [["127.0.0.2", "127.0.0.2"], ["127.0.0.1", "0.0.0.0"]]) {
    const probe = net.createServer((socket) => socket.destroy());
    const port = await new Promise((resolve) => probe.once("error", () => resolve(null)).listen(0, listen, () => resolve(probe.address().port)));
    const reached =
      port !== null &&
      (await new Promise((resolve) => {
        const socket = net.connect({ host: ask, port }, () => (socket.destroy(), resolve(true)));
        socket.once("error", () => resolve(false));
      }));
    await new Promise((resolve) => (port === null ? resolve() : probe.close(resolve)));
    if (reached) return { listen, ask };
  }
  throw new Error("no loopback address for the app's requests: neither 127.0.0.2 nor 0.0.0.0 reaches this computer");
}

let listen;
let address;
// An emulator that plays a BUSY Bar answers on this computer's loopback.
const barIsLocal = Boolean(bar) && /^(127\.|localhost\b|\[::1\])/.test(bar);
if (bar && !barIsLocal) {
  // This computer's address on the bar's network.
  const addresses = Object.values(os.networkInterfaces()).flat().filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
  address = addresses.find((a) => a.split(".").slice(0, 3).join(".") === bar.split(".").slice(0, 3).join("."));
  if (!address) throw new Error(`this computer has no address on the network of the bar ${bar}`);
  // On that address only, not on every network the computer is on.
  listen = address;
} else {
  ({ listen, ask: address } = await loopback());
}

const seen = {};
const CHUNKED = "5\r\nhello\r\n7;x=1\r\n, world\r\n0\r\nX-Trailer: 1\r\n\r\n";
// The firmware's lib/fetch speaks HTTP/1.1 and reads a chunked body from API 27.16.0 (1.5.1); before it HTTP/1.0.
const http11 = speaksHttp11(firmware.apiVersion);
// A raw server: the test needs the request as it was sent and answers a Node http server would not give.
const server = net.createServer((socket) => {
  let text = "";
  socket.on("error", () => {});
  socket.on("data", (d) => {
    text += d.toString("latin1");
    if (!text.includes("\r\n\r\n")) return;
    const path = text.split(" ")[1];
    // By method too: the GET and the POST to /ok race each other, and either may come last.
    seen[path] = text;
    seen[`${text.split(" ")[0]} ${path}`] = text;
    const reply = (head, body = "") => socket.write(`HTTP/1.1 ${head}\r\n\r\n${body}`);
    // The odd URLs: what came, the request line and the Host header, as the body (latin1 both ways: bytes as sent).
    // "/" and "/?...": a URL without a path goes out as "/" (1.3.1) or "/?x=1" (1.4.1).
    if (path.startsWith("/u/") || path === "/" || path.startsWith("/?")) {
      const echo = Buffer.from(text.split("\r\n").slice(0, 2).join("\n"), "latin1");
      return socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${echo.length}\r\n\r\n`), echo]));
    }
    if (path === "/ok") return socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello`);
    // A chunked body, with an extension and a trailer: from 1.5.1 the app gets "hello, world", before it the framing.
    if (path === "/chunked") return socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n${CHUNKED}`);
    // A header with nothing after its colon, as api.coinbase.com sends access-control-expose-headers (issue 1).
    if (path === "/empty-header") return socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Empty:\r\nContent-Length: 2\r\n\r\nhi`);
    if (path === "/redirect") return socket.end(`HTTP/1.1 302 Found\r\nLocation: /ok\r\nContent-Length: 0\r\n\r\n`);
    if (path === "/short") return socket.end(`HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello`);
    // No Content-Length: the body ends when the connection does. A piece a second, as a streamed answer comes.
    if (path === "/stream") {
      reply("200 OK\r\nContent-Type: text/plain");
      let n = 0;
      const tick = setInterval(() => {
        socket.write(`piece${n++};`);
        if (n === 7) {
          clearInterval(tick);
          socket.end();
        }
      }, 1000);
      return;
    }
    // The head at once, the body never.
    if (path === "/stall") return reply("200 OK\r\nContent-Length: 5");
    // Thinks for 7 s before the first byte.
    if (path === "/slow") return setTimeout(() => socket.end(`HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nlate`), 7000);
    socket.end(`HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n`);
  });
});
await new Promise((r) => server.listen(barIsLocal && process.env.EMU_FETCH_PORT ? Number(process.env.EMU_FETCH_PORT) : 0, listen, r));
const base = `http://${address}:${server.address().port}`;

// The odd URLs: {host} is this computer's address the app is given, {port} the server's port. The server answers with
// the request line and the Host header it received.
// Cyrillic letters by their code points: the public tree carries no Cyrillic text (npm run check:export).
const cyrillic = (...codes) => String.fromCodePoint(...codes);
const URLS = {
  "url-space": "http://{host}:{port}/u/a b",
  "url-cyrillic-path": `http://{host}:{port}/u/${cyrillic(0x43f, 0x443, 0x442, 0x44c)}`,
  "url-cyrillic-query": `http://{host}:{port}/u/q?city=${cyrillic(0x41c, 0x43e, 0x441, 0x43a, 0x432, 0x430)}`,
  "url-encoded": "http://{host}:{port}/u/%D0%BF?city=%D0%9C&x=a%20b",
  "url-dots": "http://{host}:{port}/u/a/../b/./c",
  "url-dots-encoded": "http://{host}:{port}/u/a/%2e%2e/b",
  "url-fragment": "http://{host}:{port}/u/f?x=1#part",
  "url-quote": "http://{host}:{port}/u/q?name='x'",
  "url-no-path": "http://{host}:{port}?x=1",
  "url-userinfo": "http://user:pw@{host}:{port}/u/userinfo",
  "url-scheme-capitals": "HTTP://{host}:{port}/u/scheme",
};
// A name in capitals needs a name, so a public echo service; what it saw of the Host header and the path comes back.
// (Only the name: the service refuses a raw `..` or `#` in the path.)
const ONLINE_URL = "http://HTTPBIN.ORG/anything/name-in-capitals";
// What the firmware's source says (busybar-firmware applications/services/js_runner/js_fetch.c: a URL with a character
// outside RFC 3986 is "Invalid URL"; lib/fetch/fetch.c and mongoose's src/url.c: the rest goes out as written).
const FIRMWARE_URLS = {
  "url-space": { error: "Invalid URL" },
  "url-cyrillic-path": { error: "Invalid URL" },
  "url-cyrillic-query": { error: "Invalid URL" },
  "url-encoded": { status: 200, text: "GET /u/%D0%BF?city=%D0%9C&x=a%20b HTTP/1.0\nHost: {host}" },
  "url-dots": { status: 200, text: "GET /u/a/../b/./c HTTP/1.0\nHost: {host}" },
  "url-dots-encoded": { status: 200, text: "GET /u/a/%2e%2e/b HTTP/1.0\nHost: {host}" },
  "url-fragment": { status: 200, text: "GET /u/f?x=1#part HTTP/1.0\nHost: {host}" },
  "url-quote": { status: 200, text: "GET /u/q?name='x' HTTP/1.0\nHost: {host}" },
  "url-no-path": { status: 200, text: "GET / HTTP/1.0\nHost: {host}" },
  "url-userinfo": { status: 200, text: "GET /u/userinfo HTTP/1.0\nHost: {host}" },
  "url-scheme-capitals": { status: 200, text: "GET /u/scheme HTTP/1.0\nHost: {host}" },
  "url-name-capitals": { status: 200, host: "HTTPBIN.ORG", url: "http://HTTPBIN.ORG/anything/name-in-capitals" },
};
// A firmware compared with another's recording until it has its own: which, why, and how its source changes the answers.
const LENT = {
  "1.5.1": {
    from: "1.4.1",
    // The URL is read as in 1.4.1: js_fetch_request.c, lib/toolbox/url.c and mongoose's src/url.c did not change.
    why: "1.4.1's recorded answer with HTTP/1.1 in the request line (190b7e43); 1.5.1's own is EMU-372's",
    answer: (value) => (typeof value?.text === "string" ? { ...value, text: value.text.replace(/ HTTP\/1\.0\n/, " HTTP/1.1\n") } : value),
    received: (text) => text.replace(/^(\S+ \S+) HTTP\/1\.0\r\n/, "$1 HTTP/1.1\r\n"),
  },
};
const serverPort = server.address().port;
// A value with this computer's address and the server's port put back as {host} and {port}: the same on a bar and here.
const general = (value) => JSON.parse(JSON.stringify(value).replaceAll(`${address}:${serverPort}`, "{host}:{port}").replaceAll(address, "{host}"));

const SCRIPT = `
const base = ${JSON.stringify(base)};
const t0 = Date.now();
const all = [];
const report = (name, value) => {
  all.push({ name, ms: Date.now() - t0, value });
  console.log(JSON.stringify(all[all.length - 1]));
  localStorage.setItem("fetch", JSON.stringify(all));
};
const run = (name, path, init, read) =>
  fetch(base + path, init)
    .then((r) => (read ? read(r) : r.text().then((text) => ({ status: r.status, text }))))
    .then((value) => report(name, value), (e) => report(name, { error: String(e && e.message !== undefined ? e.message : e) }));
run("ok", "/ok");
run("chunked", "/chunked");
run("post", "/ok", { method: "POST", headers: { "X-Test": "1" }, body: "abc" });
run("redirect", "/redirect", undefined, (r) => r.text().then((text) => ({ status: r.status, location: r.headers.get("location"), text })));
run("short", "/short");
run("stall", "/stall");
run("slow", "/slow");
// The pieces of a streamed body, with the time each came.
run("stream", "/stream", undefined, (r) => {
  const reader = r.body.getReader();
  const times = [];
  let text = "";
  const pump = () =>
    reader.read().then((part) => {
      if (part.done) return { status: r.status, pieces: times.length, firstMs: times[0], lastMs: times[times.length - 1], text };
      times.push(Date.now() - t0);
      // The runtime has no TextDecoder.
      for (let i = 0; i < part.value.length; i++) text += String.fromCharCode(part.value[i]);
      return pump();
    });
  return pump();
});
fetch("http://${address}:1/").then(() => report("refused", "answered"), (e) => report("refused", { error: String(e && e.message !== undefined ? e.message : e) }));
// The odd URLs, one after another (the "/" of the one without a path is the server's only "/").
const urls = ${JSON.stringify(Object.entries(URLS).map(([name, url]) => [name, url.replaceAll("{host}", address).replaceAll("{port}", String(serverPort))]))};
const odd = (i) => {
  if (i >= urls.length) return;
  const [name, url] = urls[i];
  // The runtime throws on some URLs before fetch returns a promise.
  let p;
  try {
    p = fetch(url);
  } catch (e) {
    p = Promise.reject(e);
  }
  p.then((r) => r.text().then((text) => ({ status: r.status, text })))
    .then((value) => report(name, value), (e) => report(name, { error: String(e && e.message !== undefined ? e.message : e) }))
    .then(() => odd(i + 1));
};
odd(0);
${online ? `fetch(${JSON.stringify(ONLINE_URL)}).then((r) => r.json().then((j) => ({ status: r.status, host: j.headers && j.headers.Host, url: j.url })))
  .then((value) => report("url-name-capitals", value), (e) => report("url-name-capitals", { error: String(e && e.message !== undefined ? e.message : e) }));` : ""}
`;

const APP = "app.probe.fetch";
const COUNT = 9 + Object.keys(URLS).length + (online ? 1 : 0);
const results = {};
if (bar) {
  const api = async (method, path, body) => {
    const res = await fetch(`http://${bar}/api/${path}`, { method, body });
    return { status: res.status, text: await res.text() };
  };
  const manifest = { format_version: 1, id: APP, name: "Fetch probe", version: "0.1.0", api_version: "27.14.0", description: "Checks how fetch behaves", debug: true };
  const staged = JSON.parse((await api("POST", "apps/stage", targz({ [`${APP}/appmeta/manifest.json`]: JSON.stringify(manifest), [`${APP}/scripts/main.js`]: SCRIPT }))).text);
  if (!staged.install_key) throw new Error(`stage: ${JSON.stringify(staged)}`);
  await api("POST", "apps/quit");
  const installed = await api("POST", `apps/install?install_key=${staged.install_key}`);
  if (installed.status !== 200) throw new Error(`install: ${installed.text}`);
  await sleep(500);
  const storage = `/ext/apps_data/jsrunner/${APP}.localstorage.json`;
  await api("DELETE", `storage/remove?path=${storage}`);
  const launched = await api("POST", `apps/launch?app_id=${APP}`);
  if (launched.status !== 200) throw new Error(`launch: ${launched.text}`);
  for (let i = 0; i < 30 && Object.keys(results).length < COUNT; i++) {
    await sleep(1000);
    const file = await api("GET", `storage/read?path=${storage}`);
    if (file.status !== 200) continue;
    for (const one of JSON.parse(JSON.parse(file.text).data?.fetch ?? "[]")) results[one.name] = one;
  }
  await api("POST", "apps/quit");
  await api("DELETE", `apps?app_id=${APP}`);
  await api("DELETE", `storage/remove?path=${storage}`);
} else {
  await new Promise((resolve, reject) => {
    const store = {};
    const runtime = new AppRuntime({
      firmware,
      appId: APP,
      heapKib: 128,
      entry: "/test.js",
      readFile: (p) => (p === "/test.js" ? new TextEncoder().encode(SCRIPT) : store[p] ?? null),
      writeFile: (p, bytes) => ((store[p] = bytes), true),
      localApi: async () => ({ status: 404, headers: [], body: new Uint8Array() }),
      localAccess: createLocalAccess({ allow: [server.address().port, 1] }),
      onConsole: (severity, text) => {
        try {
          const one = JSON.parse(text);
          results[one.name] = one;
        } catch {
          console.log(`app ${severity}: ${text}`);
        }
      },
      onLog: (level, tag, text) => level <= 2 && console.log(`[${tag}] ${text}`),
      onExit: (reason) => (reason === "finished" ? resolve() : reject(new Error(reason))),
    });
    runtime.start().catch(reject);
    setTimeout(() => reject(new Error("the app did not finish in 30 s")), 30000).unref();
  });
}
// A response header with an empty value (busy-app/busybar-emulator#1). Firmware 1.3.1's lib/http/http_headers.c
// rejects the value, js_headers_alloc() fails ("Error parsing headers") and the app crashes instead of getting a
// rejected fetch (busy-app/busybar-firmware#1154). bcf04fed "[FW-1287] Handle HTTP headers with empty value (#1156)",
// in 1.4.1, reads it as "". In a run of its own, since on 1.3.1 it ends the app. A firmware not in this table fails
// the check until its line is written from its source.
const EMPTY_HEADER = { "1.3.1": "fatal", "1.4.1": "answered", "1.5.1": "answered" };
let emptyHeader;
if (!bar) {
  const lines = [];
  const ended = await new Promise((resolve) => {
    const runtime = new AppRuntime({
      firmware,
      appId: APP,
      heapKib: 64,
      entry: "/empty.js",
      readFile: (p) => (p === "/empty.js" ? new TextEncoder().encode(`fetch(${JSON.stringify(base + "/empty-header")}).then((r) => r.text().then((t) => console.log("answered " + r.status + " " + JSON.stringify(r.headers.get("x-empty")) + " " + t)), (e) => console.log("rejected " + String(e && e.message !== undefined ? e.message : e)));`) : null),
      writeFile: () => false,
      localApi: async () => ({ status: 404, headers: [], body: new Uint8Array() }),
      localAccess: createLocalAccess({ allow: [server.address().port] }),
      onConsole: (severity, text) => lines.push(text),
      onLog: () => {},
      onExit: resolve,
    });
    runtime.start().catch((e) => resolve(`start failed: ${e.message}`));
    setTimeout(() => resolve("still running after 15 s"), 15000).unref();
  });
  emptyHeader = { ended, lines };
}
server.close();

console.log(bar ? `fetch on the bar ${bar}, server ${base}` : `fetch in the emulator's runtime, server ${base}`);
let failed = 0;
let passed = 0;
const check = (name, ok, what) => {
  if (!ok) failed++;
  else passed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}: ${what}${ok ? "" : `   got ${JSON.stringify(results[name])}`}`);
};
const r = results;
const plain = seen["GET /ok"] ?? "";
const request = seen["POST /ok"] ?? "";
check("ok", r.ok?.value?.status === 200 && r.ok.value.text === "hello", "a plain answer");
const version = http11 ? "HTTP/1.1" : "HTTP/1.0";
check("ok", plain.startsWith(`GET /ok ${version}\r\n`) && /\r\nConnection: close\r\n/.test(plain) && /\r\nUser-Agent: Mozilla\/5\.0 /.test(plain) && !/accept-encoding/i.test(plain), `${version} with the firmware's headers, no Accept-Encoding`);
// By the firmware's source (lib/fetch/fetch.c): not yet compared with a BUSY Bar (EMU-372 for 1.5.1).
check("chunked", r.chunked?.value?.status === 200 && r.chunked.value.text === (http11 ? "hello, world" : CHUNKED), http11 ? "a chunked body reaches the app without its framing (fetch_chunked.c)" : "a chunked body reaches the app as it came, framing and all (no Transfer-Encoding before 1.5.1)");
check("post", r.post?.value?.status === 200 && /\r\nContent-length: 3\r\n/.test(request) && /\r\nX-Test: 1\r\n/i.test(request) && /\r\nX-busybar-fetch: js\r\n/i.test(request) && request.endsWith("\r\n\r\nabc"), "a POST carries its body, the app's header and the firmware's mark");
check("redirect", r.redirect?.value?.status === 302 && r.redirect.value.location === "/ok", "a redirect is not followed");
check("short", r.short?.value?.error !== undefined, "a body shorter than Content-Length is an error");
check("stall", r.stall?.value?.error !== undefined && r.stall.ms >= 4900 && r.stall.ms < 7500, "5 s without body data end the request");
check("slow", r.slow?.value?.error !== undefined && r.slow.ms >= 4900 && r.slow.ms < 7500, "a server that thinks for 7 s times out at 5 s");
check("stream", r.stream?.value?.pieces >= 6 && r.stream.value.lastMs - r.stream.value.firstMs > 4500 && r.stream.value.text.endsWith("piece6;"), "a streamed body comes piece by piece, past 5 s in all");
check("refused", r.refused?.value?.error !== undefined, "a closed port is an error");
// The odd URLs: against the bar's recording for this firmware if there is one, else against the firmware's source.
const recordFile = join(recordingsRoot(), "fetch", `bar-${firmware.name}.json`);
const lent = !bar && !existsSync(recordFile) ? LENT[firmware.name] : undefined;
const lentFile = lent ? join(recordingsRoot(), "fetch", `bar-${lent.from}.json`) : null;
const recording = !bar && existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : lentFile && existsSync(lentFile) ? JSON.parse(readFileSync(lentFile, "utf8")) : null;
const want = recording?.urls ? (lent ? Object.fromEntries(Object.entries(recording.urls).map(([name, value]) => [name, lent.answer(value)])) : recording.urls) : FIRMWARE_URLS;
const against = bar ? "the firmware's source, on the bar" : lent && recording ? `${lent.why}` : recording ? `the bar's recorded answer (${recording.source.bar})` : "the firmware's source (no recording of a bar for this firmware)";
for (const name of Object.keys(URLS)) {
  const got = r[name] ? general(r[name].value) : undefined;
  // Recording a bar, its answers are what is recorded, not checked: the source's table is 1.3.1's (FIRMWARE_URLS).
  if (record) {
    console.log(`  rec  ${name}: ${JSON.stringify(got)}`);
    continue;
  }
  const ok = JSON.stringify(got) === JSON.stringify(want[name]);
  check(name, ok, `${JSON.stringify(URLS[name])} as ${against}${ok ? "" : `; wanted ${JSON.stringify(want[name])}`}`);
}
// The cases against the bar's recorded outcomes (EMU-351), when the recording has them.
const CASES = ["ok", "post", "redirect", "short", "stall", "slow", "stream", "refused"];
// What the server received for each case, by the key `seen` has it under.
const RECEIVED = { ok: "GET /ok", post: "POST /ok", redirect: "/redirect", short: "/short", stall: "/stall", slow: "/slow", stream: "/stream" };
// The times that are the point of a case: how far the emulator's may be from the bar's, ms. The bar's clock and the
// computer's, a request over USB and one on the loopback, the bar's slower JS: a second covers them and still tells
// 5 s from 7.
const CASE_MS_TOLERANCE = 1000;
const timeOf = (name, one) => (name === "stream" ? (one?.value?.lastMs ?? NaN) - (one?.value?.firstMs ?? NaN) : one?.ms);
const outcome = (name, one) => {
  if (!one) return null;
  const value = general(one.value);
  if (name === "stream" && value && typeof value === "object") {
    delete value.firstMs;
    delete value.lastMs;
  }
  return value;
};
// A lent recording's too, with what its server received sent as the borrowing firmware sends it (lent.received). A
// recording without cases (1.4.1's: recorded before EMU-351) compares none, and says so.
if (lent && !recording?.cases) console.log(`  (the cases' outcomes, what the server received and their times: no recording of ${lent.from} has them, and none of ${firmware.name} yet, EMU-372)`);
if (recording?.cases) {
  for (const name of CASES) {
    const want = recording.cases[name];
    if (!want) continue;
    const got = outcome(name, r[name]);
    const same = JSON.stringify(got) === JSON.stringify(want.value);
    check(name, same, `the outcome as the BUSY Bar's recording${same ? "" : `; wanted ${JSON.stringify(want.value)}`}`);
    if (want.received !== undefined) {
      const received = seen[RECEIVED[name]] === undefined ? null : general(seen[RECEIVED[name]]);
      const wanted = lent && typeof want.received === "string" ? lent.received(want.received) : want.received;
      const alike = received === wanted;
      check(name, alike, `the server received what it received from the BUSY Bar${lent ? ` (${lent.from}'s, ${lent.why})` : ""}${alike ? "" : `; BUSY Bar ${JSON.stringify(wanted)}, emulator ${JSON.stringify(received)}`}`);
    }
    if (["stall", "slow", "stream"].includes(name)) {
      const apart = Math.abs(timeOf(name, r[name]) - want.ms);
      check(name, apart <= CASE_MS_TOLERANCE, `${Math.round(timeOf(name, r[name]))} ms, the BUSY Bar ${want.ms} ms (within ${CASE_MS_TOLERANCE})`);
    }
  }
}
if (online && record) {
  console.log(`  rec  url-name-capitals: ${JSON.stringify(r["url-name-capitals"]?.value)}`);
} else if (online) {
  const ok = JSON.stringify(r["url-name-capitals"]?.value) === JSON.stringify(want["url-name-capitals"]);
  check("url-name-capitals", ok, `${JSON.stringify(ONLINE_URL)} as ${against}${ok ? "" : `; wanted ${JSON.stringify(want["url-name-capitals"])}`}`);
} else {
  console.log("  (not run) url-name-capitals: a name in capitals needs a public echo service; --online runs it");
}
if (record) {
  const fw = JSON.parse(await (await fetch(`http://${bar}/api/status/firmware`)).text());
  const urls = Object.fromEntries(Object.keys(URLS).map((name) => [name, r[name] ? general(r[name].value) : null]));
  if (r["url-name-capitals"]) urls["url-name-capitals"] = r["url-name-capitals"].value;
  // Each case's outcome, what the server received for it and its time (EMU-351).
  const cases = Object.fromEntries(
    CASES.filter((name) => r[name]).map((name) => [name, { value: outcome(name, r[name]), ms: Math.round(timeOf(name, r[name])), ...(RECEIVED[name] ? { received: seen[RECEIVED[name]] === undefined ? null : general(seen[RECEIVED[name]]) } : {}) }]),
  );
  const dir = join(recordingsRoot(), "fetch");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `bar-${fw.version}.json`);
  writeFileSync(file, JSON.stringify({ source: probeSource(fw), urls, cases }, null, 2) + "\n");
  console.log(`recorded: ${file}`);
}
// Without Wi-Fi (the device window's switch) a request to the network fails; only the emulator is asked.
if (!bar) {
  let offline;
  await new Promise((resolve) => {
    const runtime = new AppRuntime({
      firmware,
      appId: APP,
      heapKib: 64,
      entry: "/offline.js",
      readFile: (p) => (p === "/offline.js" ? new TextEncoder().encode(`fetch(${JSON.stringify(base + "/ok")}).then(() => console.log("answered"), (e) => console.log(String(e && e.message !== undefined ? e.message : e)));`) : null),
      writeFile: () => false,
      localApi: async () => ({ status: 404, headers: [], body: new Uint8Array() }),
      online: () => false,
      onConsole: (severity, text) => (offline = text),
      onLog: () => {},
      onExit: resolve,
    });
    runtime.start();
  });
  results.offline = { name: "offline", value: offline };
  check("offline", offline === "Failed to connect to server", "without Wi-Fi a request to the network fails");
}
if (emptyHeader) {
  results["empty-header"] = { name: "empty-header", value: emptyHeader };
  const want = EMPTY_HEADER[firmware.name];
  const got = emptyHeader.ended === "finished" && emptyHeader.lines.join("\n") === 'answered 200 "" hi' ? "answered" : /^fatal/.test(emptyHeader.ended) && emptyHeader.lines.length === 0 ? "fatal" : "other";
  check("empty-header", want !== undefined && got === want, want === undefined ? `no line in EMPTY_HEADER for firmware ${firmware.name}` : want === "answered" ? "a header with an empty value is read as \"\"" : "a header with an empty value crashes the app, as on a BUSY Bar with this firmware");
}
console.log(failed ? `${failed} checks failed` : "all checks passed");
console.log(Object.values(results).map((x) => `    ${x.name} ${x.ms} ms ${JSON.stringify(x.value)}`).join("\n"));
totals({ pass: passed, fail: failed });
process.exit(process.exitCode);
