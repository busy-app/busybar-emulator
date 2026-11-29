// An app's request on firmware 1.5.1 (API 27.16.0): lib/fetch speaks HTTP/1.1 and reads the body by its framing
// (190b7e43, FW-1283; lib/fetch/fetch.c and fetch_chunked.c), and the emulator's client does the same
// (http-client.mjs). Before 1.5.1 the request is HTTP/1.0 and a chunked body reaches the app as it came. Written from
// the firmware's source; the BUSY Bar's own answers are EMU-372's recording.
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";

import { chunkedReader, HTTP_1_1_FROM_API, mongooseHead, request, speaksHttp11 } from "../http-client.mjs";
import { createLocalAccess } from "../local-access.mjs";

const API_151 = "27.16.0";
const API_141 = "27.15.0";

/**
 * One request to a server on 127.0.0.1 that answers `reply` (raw bytes, or a function of the socket) once the request's
 * head is in. What the server received, the head the app got, the body's bytes, the error and whether it ended well.
 */
async function exchange(reply, { api = API_151, method = "GET" } = {}) {
  let text = "";
  const server = net.createServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => {
      text += d.toString("latin1");
      if (!text.includes("\r\n\r\n")) return;
      if (typeof reply === "function") reply(s);
      else s.end(reply);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const got = { head: null, body: "", error: null, ok: null };
  await new Promise((resolve) => {
    request({
      url: `http://127.0.0.1:${port}/x`,
      method,
      headers: [],
      body: null,
      api,
      access: createLocalAccess({ allow: [port] }),
      onHead: (head) => (got.head = Buffer.from(head).toString("latin1")),
      onData: (chunk) => (got.body += Buffer.from(chunk).toString("latin1")),
      onError: (m) => (got.error = m),
      onEnd: (ok) => {
        got.ok = ok;
        resolve();
      },
    });
  });
  server.close();
  return { ...got, requestLine: text.split("\r\n")[0] };
}

test("HTTP/1.1 from API 27.16.0 on, HTTP/1.0 before it and without an API", () => {
  assert.equal(HTTP_1_1_FROM_API, API_151);
  assert.equal(speaksHttp11(API_151), true);
  assert.equal(speaksHttp11("27.17.0"), true);
  assert.equal(speaksHttp11("28.0.0"), true);
  assert.equal(speaksHttp11(API_141), false);
  assert.equal(speaksHttp11("27.14.0"), false);
  assert.equal(speaksHttp11(undefined), false);
  assert.equal(speaksHttp11("dev"), false);
});

test("the request line names the firmware's HTTP version; the headers are the same", async () => {
  const reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi";
  assert.equal((await exchange(reply)).requestLine, "GET /x HTTP/1.1");
  assert.equal((await exchange(reply, { api: API_141 })).requestLine, "GET /x HTTP/1.0");
});

test("a chunked body reaches the app without its framing; an extension and the trailer are passed over", async () => {
  const got = await exchange("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n7;name=v\r\n, world\r\n0\r\nX-Trailer: 1\r\n\r\n");
  assert.deepEqual([got.body, got.error, got.ok], ["hello, world", null, true]);
  assert.match(got.head, /^HTTP\/1\.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n$/);
});

test("chunks that come in pieces, a byte at a time", async () => {
  const body = "a\r\n0123456789\r\n3\r\nabc\r\n0\r\n\r\n";
  const got = await exchange((s) => {
    s.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n");
    let i = 0;
    const tick = setInterval(() => {
      if (i < body.length) s.write(body[i++]);
      else {
        clearInterval(tick);
        s.end();
      }
    }, 2);
  });
  assert.deepEqual([got.body, got.error, got.ok], ["0123456789abc", null, true]);
});

test("before 1.5.1 the chunked body reaches the app as it came, framing and all", async () => {
  const raw = "5\r\nhello\r\n0\r\n\r\n";
  const got = await exchange(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${raw}`, { api: API_141 });
  assert.deepEqual([got.body, got.error, got.ok], [raw, null, true]);
});

test("a broken chunk is \"Chunked transfer error\"; a connection that ends before the last chunk, \"Incomplete response body\"", async () => {
  const broken = await exchange("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhelloXX0\r\n\r\n");
  assert.deepEqual([broken.body, broken.error, broken.ok], ["hello", "Chunked transfer error", false]);
  const notHex = await exchange("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n");
  assert.deepEqual([notHex.error, notHex.ok], ["Chunked transfer error", false]);
  const cut = await exchange("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n");
  assert.deepEqual([cut.body, cut.error, cut.ok], ["hello", "Incomplete response body", false]);
});

test("a Transfer-Encoding other than chunked is refused after the head", async () => {
  const got = await exchange("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\nabc");
  assert.ok(got.head);
  assert.deepEqual([got.body, got.error, got.ok], ["", "Unsupported Transfer-Encoding", false]);
});

test("HEAD, 204 and 304 have no body, whatever their Content-Length", async () => {
  // The server keeps the connection open: the request ends with the head, as lib/fetch's does.
  const open = (head) => (s) => s.write(head);
  const viaHead = await exchange(open("HTTP/1.1 200 OK\r\nContent-Length: 1234\r\n\r\n"), { method: "HEAD" });
  assert.deepEqual([viaHead.body, viaHead.error, viaHead.ok], ["", null, true]);
  for (const status of ["204 No Content", "304 Not Modified"]) {
    const got = await exchange(open(`HTTP/1.1 ${status}\r\nContent-Length: 10\r\n\r\n`));
    assert.deepEqual([got.body, got.error, got.ok], ["", null, true], status);
  }
});

test("a 1xx answer is refused without its head", async () => {
  const got = await exchange("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi");
  assert.deepEqual([got.head, got.body, got.error, got.ok], [null, "", "Unsupported informational response", false]);
});

test("no whole head, or one mongoose refuses: \"Invalid or missing response header\"", async () => {
  const closed = await exchange((s) => s.end());
  assert.deepEqual([closed.head, closed.error, closed.ok], [null, "Invalid or missing response header", false]);
  const half = await exchange((s) => s.end("HTTP/1.1 200 OK\r\nContent-"));
  assert.deepEqual([half.head, half.error], [null, "Invalid or missing response header"]);
  const both = await exchange("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
  assert.deepEqual([both.head, both.error], [null, "Invalid or missing response header"]);
  const twice = await exchange("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nhi");
  assert.deepEqual([twice.head, twice.error], [null, "Invalid or missing response header"]);
  // Before 1.5.1 the emulator says what it said: the connection failed.
  assert.equal((await exchange((s) => s.end(), { api: API_141 })).error, "socket error");
});

test("Content-Length still ends the body without waiting for the connection", async () => {
  const got = await exchange((s) => s.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello"));
  assert.deepEqual([got.body, got.error, got.ok], ["hello", null, true]);
  const short = await exchange("HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello");
  assert.deepEqual([short.error, short.ok], ["Incomplete response body", false]);
});

test("chunkedReader: a size too large for 64 bits is broken; the body's pieces keep their order", () => {
  const pieces = [];
  let errors = 0;
  const reader = chunkedReader((b) => pieces.push(Buffer.from(b).toString("latin1")), () => errors++);
  assert.equal(reader.push(Buffer.from("3\r\nab")), false);
  assert.equal(reader.push(Buffer.from("c\r\n0\r")), false);
  assert.equal(reader.complete, false);
  // The last chunk's size line ends the body: the trailer and its empty line are not waited for.
  assert.equal(reader.push(Buffer.from("\n")), true);
  assert.deepEqual([pieces.join(""), errors, reader.complete], ["abc", 0, true]);
  const big = chunkedReader(() => {}, () => errors++);
  assert.equal(big.push(Buffer.from("10000000000000000\r\n")), true);
  assert.deepEqual([errors, big.complete], [1, false]);
});

test("the head as mongoose 7.23 reads it: what it refuses is \"Invalid or missing response header\"; a head may end at a bare blank line", async () => {
  const refused = [
    ["Content-Length with a sign", "HTTP/1.1 200 OK\r\nContent-Length: -2\r\n\r\nhi"],
    ["Content-Length empty", "HTTP/1.1 200 OK\r\nContent-Length:\r\n\r\nhi"],
    ["Content-Length not a number", "HTTP/1.1 200 OK\r\nContent-Length: 2x\r\n\r\nhi"],
    ["Content-Length too large", "HTTP/1.1 200 OK\r\nContent-Length: 99999999999999999999\r\n\r\nhi"],
    ["Content-Length past the bar's 32-bit size_t", "HTTP/1.1 200 OK\r\nContent-Length: 4294967296\r\n\r\nhi"],
    ["Content-Length that wraps around with the head", "HTTP/1.1 200 OK\r\nContent-Length: 4294967295\r\n\r\nhi"],
    ["a status word that starts with ?", "HTTP/1.1 ?200 OK\r\nContent-Length: 2\r\n\r\nhi"],
    ["a space before the colon", "HTTP/1.1 200 OK\r\nX-Test : 1\r\nContent-Length: 2\r\n\r\nhi"],
    ["no status", "HTTP/1.1\r\nContent-Length: 2\r\n\r\nhi"],
    ["a control byte in the head", "HTTP/1.1 200 OK\r\nX-Test: a\u0001b\r\nContent-Length: 2\r\n\r\nhi"],
    ["Connection twice", "HTTP/1.1 200 OK\r\nConnection: close\r\nConnection: close\r\nContent-Length: 2\r\n\r\nhi"],
  ];
  for (const [what, reply] of refused) {
    const got = await exchange(reply);
    assert.deepEqual([got.head, got.error, got.ok], [null, "Invalid or missing response header", false], what);
  }
  // Taken: spaces and tabs around a Content-Length, a header's name in any case, a blank line of LF alone.
  const spaced = await exchange("HTTP/1.1 200 OK\r\ncontent-LENGTH: \t2 \r\n\r\nhi");
  assert.deepEqual([spaced.body, spaced.error, spaced.ok], ["hi", null, true]);
  const bare = await exchange("HTTP/1.1 200 OK\nContent-Length: 2\n\nhi");
  assert.deepEqual([bare.head, bare.body, bare.error], ["HTTP/1.1 200 OK\nContent-Length: 2\n\n", "hi", null]);
  // A "?" later in the status word is a query to mongoose: the code is read up to it.
  const query = await exchange("HTTP/1.1 200?x OK\r\nContent-Length: 2\r\n\r\nhi");
  assert.deepEqual([query.body, query.error, query.ok], ["hi", null, true]);
  assert.equal(mongooseHead(Buffer.from("HTTP/1.1 2?00 OK\r\n\r\n")).status, 2);
  // The largest Content-Length the bar takes: head + body is SIZE_MAX exactly.
  const head = "HTTP/1.1 200 OK\r\nContent-Length: 4294967200\r\n\r\n";
  const edge = `HTTP/1.1 200 OK\r\nContent-Length: ${0xffffffff - head.length}\r\n\r\n`;
  assert.equal(mongooseHead(Buffer.from(edge)).length, edge.length);
  assert.equal(mongooseHead(Buffer.from(edge.replace(/\d+(?=\r\n\r\n)/, String(0xffffffff - head.length + 1)))), -1);
  // Content-Length SIZE_MAX is mongoose's "no length": a 204 (its word cut at "?") and a request's line have no body,
  // so the head is taken; on any other answer head + body wraps around and it is refused (above).
  for (const reply of ["HTTP/1.1 204 No Content\r\nContent-Length: 4294967295\r\n\r\n", "HTTP/1.1 204?x OK\r\nContent-Length: 4294967295\r\n\r\n"]) {
    const got = await exchange(reply);
    assert.deepEqual([got.body, got.error, got.ok], ["", null, true], reply);
  }
  assert.equal(mongooseHead(Buffer.from("FOO 200 HTTP/1.1\r\nContent-Length: 4294967295\r\n\r\n")).bodyLength, 0);
  // A request's line without a length has no body either; an answer without one is read to the connection's end.
  assert.equal(mongooseHead(Buffer.from("FOO 200 HTTP/1.1\r\n\r\n")).bodyLength, 0);
  assert.equal(mongooseHead(Buffer.from("HTTP/1.1 200 OK\r\n\r\n")).bodyLength, null);
  assert.equal(mongooseHead(Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\n")).bodyLength, 7);
  // Before 1.5.1 none of this is the emulator's to refuse: it said what it said.
  assert.equal((await exchange("HTTP/1.1 200 OK\r\nContent-Length: 2x\r\n\r\nhi", { api: API_141 })).error, null);
});
