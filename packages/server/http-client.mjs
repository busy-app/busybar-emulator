// An app's request to the network, made the way the firmware's lib/fetch makes it (lib/fetch/fetch.c), so that an
// app meets the same limits here as on a bar:
//
//   - HTTP/1.0 with "Connection: close" and the firmware's own headers (Host, User-Agent, Accept), then the app's;
//     no Accept-Encoding, so servers do not compress. From API 27.16.0 (firmware 1.5.1) HTTP/1.1 with the same
//     headers, and the body read as lib/fetch reads it there (http11 below);
//   - the URL is read as mongoose reads it (firmwareUrl): the path, the query and a fragment go out as the app wrote
//     them, the name in the Host header as written, nothing normalised;
//   - redirects are not followed: the app gets the 301 or 302 itself;
//   - the response head goes to the app as the server sent it, the body in the pieces it arrives in;
//   - 5 seconds without body data, counted from the start of the request, end it with "Inactivity timeout" — a server
//     that thinks longer than that before its first byte of body fails on a bar;
//   - a body shorter than its Content-Length is "Incomplete response body";
//   - this computer — its loopback and its own network addresses — is not the app's (local-access.mjs, ADR-0012
//     section 5): a request to it fails as a bar's request to a port of its own where nothing listens does, "socket
//     error", unless its port was allowed. The name is resolved once, before the connection, and the connection goes
//     to exactly the addresses checked.
//
//   - certificates are checked against the certificate authorities the bar trusts, its firmware's own list
//     (BAR_CA_FILE), not Node's or the system's: a site whose chain ends at a root the bar does not have fails here
//     as there, "Failed to establish TLS connection".
//
// From API 27.16.0 (1.5.1: 190b7e43, FW-1283, "Support HTTP/1.1"; lib/fetch/fetch.c and fetch_chunked.c), as its
// source says, not yet checked on a bar (EMU-372):
//   - the request line says HTTP/1.1;
//   - a body in "Transfer-Encoding: chunked" reaches the app without its framing, by fetch_chunked.c's rules (a chunk
//     extension is skipped up to its CR, trailers are not read); a broken framing is "Chunked transfer error", a
//     connection closed before the last chunk "Incomplete response body". Before 1.5.1 the app got the framing as it
//     came, as part of the body;
//   - any other Transfer-Encoding is "Unsupported Transfer-Encoding", after the head;
//   - a HEAD request and a 204 or 304 have no body, whatever their Content-Length says;
//   - a 1xx answer is "Unsupported informational response", without its head;
//   - a connection that ends before a whole head is "Invalid or missing response header", as is a head mongoose's
//     mg_http_parse() refuses (mongooseHead below: Content-Length together with Transfer-Encoding, mongoose 7.23,
//     FW-1227; a header named twice; a Content-Length that is not a number; a space before a header's colon; a first
//     line without a status). The head may end at "\n\n" too, as mongoose reads it.
//
// Checked against a bar on 1.3.1 with emulator/test/fetch.mjs --bar: the same outcomes and error texts (a closed port
// is "socket error" there). Not the same: the bar's TLS is mbedTLS, this is OpenSSL (cipher suites, TLS versions and
// chain building may differ); the texts of name-resolution and TLS errors are not compared.
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";

import { createLocalAccess, destination, pinnedLookup, REFUSED_ERROR } from "./local-access.mjs";

export const INACTIVITY_TIMEOUT_MS = 5000; // FETCH_INACTIVITY_TIMEOUT_MS
/**
 * The certificate authorities the bar trusts: the firmware's assets/shared/ca/cacert.pem (ca_storage.c reads it,
 * mongoose_tls.c gives it to mbedTLS), Mozilla's roots as curl extracts them, as of 20 Oct 2026; the same file (git
 * blob c5818b24) in 1.3.1, 1.4.1 and 1.5.1. Copied byte for byte; a newer firmware with another list needs a new copy.
 */
export const BAR_CA_FILE = new URL("./bar-ca-certificates.txt", import.meta.url);
let barCa = null;
/** The bar's certificate authorities, read once. */
export function barCertificates() {
  barCa ??= readFileSync(BAR_CA_FILE, "utf8");
  return barCa;
}
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36"; // FETCH_USER_AGENT

/** The first API whose lib/fetch speaks HTTP/1.1 and reads a chunked body (1.5.1, 190b7e43, FW-1283). */
export const HTTP_1_1_FROM_API = "27.16.0";

/** Whether the firmware of API version `api` speaks HTTP/1.1 (HTTP_1_1_FROM_API); false without one. */
export function speaksHttp11(api) {
  if (typeof api !== "string" || !/^\d+\.\d+\.\d+$/.test(api)) return false;
  const [a, b] = [api, HTTP_1_1_FROM_API].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/**
 * A response head as mongoose 7.23's mg_http_parse() reads it (src/http.c: mg_http_get_request_len, the request line,
 * mg_http_parse_headers, mg_to_size_t), which lib/fetch of 1.5.1 meets in its MG_EV_HTTP_HDRS: -1 when mongoose refuses
 * it (the connection closes, and lib/fetch says "Invalid or missing response header"), 0 while it is not whole, else
 * { length, status, header(name) } with the head's length in bytes, the status as atoi() reads it and the first value
 * of a header, any letter case, or undefined.
 *   - The head ends at a blank line, "\n\n" or "\n\r\n"; a control byte other than tab, CR and LF before that refuses it.
 *   - The first line: two words and the rest; the first starts "HTTP/" (any case), or the rest is "HTTP/d.d" as in a
 *     request's line; the second must be there.
 *   - A header: a name of printable characters up to the colon, nothing else before it (a space before the colon
 *     refuses the head); the value without the spaces and tabs around it. 30 headers at most are read
 *     (MG_MAX_HTTP_HEADERS); Content-Length, Transfer-Encoding, Authorization, Cookie or Connection twice refuses it.
 *   - Content-Length and Transfer-Encoding together refuse it; Content-Length must be digits only, between spaces or
 *     tabs (no sign, nothing else), and fit in the bar's 32-bit size_t together with the head (mg_to_size_t, then the
 *     overflow check on head + body). Its value is the body's length (`bodyLength`), but for a request's line or a
 *     204 without a length (SIZE_MAX is none), which have no body.
 *   - The status word is cut at its first "?" (mongoose takes the rest for a query): "?200" leaves it empty and
 *     refuses the head; the code is atoi of the word from its start, as mg_http_status reads it.
 * @param {Uint8Array} b
 */
export function mongooseHead(b) {
  let length = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if (!(c === 0x0a || c === 0x0d || c === 0x09 || c >= 0x20)) return -1;
    if ((i > 0 && c === 0x0a && b[i - 1] === 0x0a) || (i > 3 && c === 0x0a && b[i - 1] === 0x0d && b[i - 2] === 0x0a)) {
      length = i + 1;
      break;
    }
  }
  if (!length) return 0;
  const end = length;
  const vcb = (c) => (c & 0xc0) === 0x80;
  // The length of the character at `s` that mongoose takes into a word: printable ASCII or valid UTF-8; 0 otherwise.
  const clen = (s) => {
    const c = b[s];
    const n = end - s;
    if (c > 0x20 && c <= 0x7e) return 1;
    if ((c & 0xe0) === 0xc0 && n > 1 && vcb(b[s + 1])) return 2;
    if ((c & 0xf0) === 0xe0 && n > 2 && vcb(b[s + 1]) && vcb(b[s + 2])) return 3;
    if ((c & 0xf8) === 0xf0 && n > 3 && vcb(b[s + 1]) && vcb(b[s + 2]) && vcb(b[s + 3])) return 4;
    return 0;
  };
  const text = (from, to) => Buffer.from(b.subarray(from, to)).toString("latin1");
  // To the end of the line: [value's end, next line's start], or null for a stray CR.
  const skiptorn = (s) => {
    const from = s;
    while (s < end && b[s] !== 0x0a && b[s] !== 0x0d) s++;
    const to = s;
    if (s >= end || (b[s] === 0x0d && b[s + 1] !== 0x0a)) return null;
    if (b[s] === 0x0d) s++;
    if (s >= end || b[s++] !== 0x0a) return null;
    return [from, to, s];
  };
  let s = 0;
  let n;
  const methodFrom = s;
  while (s < end && (n = clen(s)) > 0) s += n;
  const method = text(methodFrom, s);
  while (s < end && b[s] === 0x20) s++;
  const uriFrom = s;
  while (s < end && (n = clen(s)) > 0) s += n;
  const uri = text(uriFrom, s);
  while (s < end && b[s] === 0x20) s++;
  const proto = skiptorn(s);
  if (!proto) return 0; // mongoose: false, "not whole yet"; the connection's end says the rest
  s = proto[2];
  const isResponse = method.length > 5 && method.slice(0, 5).toUpperCase() === "HTTP/";
  const protoText = text(proto[0], proto[1]);
  if (!isResponse && !(protoText.length > 5 && protoText.slice(0, 5).toUpperCase() === "HTTP/")) return -1;
  // A request's line where the answer's should be: mongoose reads it as a request, whose version must be HTTP/d.d.
  if (!isResponse && protoText.length > 0 && !/^HTTP\/\d\.\d$/i.test(protoText)) return -1;
  // mongoose cuts the second word at its first "?" before it checks that the word is there.
  const qs = uri.indexOf("?");
  if (!method.length || !(qs < 0 ? uri.length : qs)) return -1;
  const headers = [];
  const counted = { "content-length": 0, "transfer-encoding": 0, authorization: 0, cookie: 0, connection: 0 };
  for (let i = 0; i < 30; i++) {
    if (s >= end) return -1;
    if (b[s] === 0x0a || (b[s] === 0x0d && b[s + 1] === 0x0a)) break;
    const keyFrom = s;
    while (s < end && b[s] !== 0x3a && (n = clen(s)) > 0) s += n;
    if (s === keyFrom) return -1;
    if (s >= end || clen(s) === 0) return -1;
    const key = text(keyFrom, s);
    if (b[s++] !== 0x3a) return -1;
    while (s < end && (b[s] === 0x20 || b[s] === 0x09)) s++;
    const value = skiptorn(s);
    if (!value) return -1;
    let [from, to] = value;
    while (to > from && (b[to - 1] === 0x20 || b[to - 1] === 0x09)) to--;
    s = value[2];
    const lower = key.toLowerCase();
    if (lower in counted && ++counted[lower] > 1) return -1;
    headers.push([lower, text(from, to)]);
  }
  const header = (name) => headers.find(([key]) => key === name.toLowerCase())?.[1];
  const cl = header("Content-Length");
  if (cl !== undefined && header("Transfer-Encoding") !== undefined) return -1;
  if (cl !== undefined && !/^[ \t]*\d+[ \t]*$/.test(cl)) return -1;
  // body.len and message.len as mg_http_parse sets them, in the bar's 32-bit size_t: a Content-Length past SIZE_MAX
  // overflows mg_to_size_t; SIZE_MAX itself is "no length" (~0), as is no Content-Length.
  const SIZE_MAX = 0xffffffffn;
  let bodyLen = SIZE_MAX;
  let messageLen = SIZE_MAX;
  if (cl !== undefined) {
    bodyLen = BigInt(cl.trim());
    if (bodyLen > SIZE_MAX) return -1;
    messageLen = (BigInt(length) + bodyLen) & SIZE_MAX;
  }
  // No length: a request's line has no body, nor has a 204 (the second word, cut at "?", is "204" in any case).
  const word = qs < 0 ? uri : uri.slice(0, qs);
  if (bodyLen === SIZE_MAX && (!isResponse || word.toLowerCase() === "204")) {
    bodyLen = 0n;
    messageLen = BigInt(length);
  }
  // Head + body wrapped around: mongoose's overflow check.
  if (messageLen < BigInt(length)) return -1;
  const status = Number(/^[ \t\n\v\f\r]*([+-]?\d+)/.exec(uri)?.[1] ?? 0);
  return { length, status, header, bodyLength: bodyLen === SIZE_MAX ? null : Number(bodyLen) };
}

/**
 * A chunked body's reader, as lib/fetch/fetch_chunked.c reads it: byte by byte, the size in hex, anything after it up
 * to the CR taken for an extension, CR LF after each chunk; the last chunk (size 0) ends the body and the trailer that
 * follows is not read. `push` takes the bytes as they come and returns true once the body is over: whole, or broken
 * (then onError was called once).
 * @param {(data: Uint8Array) => void} onData the body's bytes, without the framing
 * @param {() => void} onError the framing is broken
 */
export function chunkedReader(onData, onError) {
  const MAX = 0xffffffffffffffffn; // the chunk size is a uint64_t
  let state = "size-head";
  let size = 0n;
  const hex = (c) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
  const broken = () => {
    state = "error";
    onError();
  };
  return {
    push(bytes) {
      let i = 0;
      while (i < bytes.length && state !== "trailer" && state !== "error") {
        const c = bytes[i];
        if (state === "chunk") {
          const n = Number(size < BigInt(bytes.length - i) ? size : BigInt(bytes.length - i));
          onData(bytes.subarray(i, i + n));
          size -= BigInt(n);
          i += n;
          if (size === 0n) state = "chunk-cr";
          continue;
        }
        i++;
        if (state === "size-head") {
          if (!hex(c)) broken();
          else {
            size = BigInt(parseInt(String.fromCharCode(c), 16));
            state = "size-tail";
          }
        } else if (state === "size-tail") {
          if (hex(c)) {
            if (size > MAX / 16n) broken();
            else size = size * 16n + BigInt(parseInt(String.fromCharCode(c), 16));
          } else state = c === 0x0d ? "size-lf" : "ext"; // no semicolon needed for an extension
        } else if (state === "ext") {
          if (c === 0x0d) state = "size-lf";
        } else if (state === "size-lf") {
          if (c !== 0x0a) broken();
          else state = size === 0n ? "trailer" : "chunk";
        } else if (state === "chunk-cr") {
          if (c !== 0x0d) broken();
          else state = "chunk-lf";
        } else if (state === "chunk-lf") {
          if (c !== 0x0a) broken();
          else state = "size-head";
        }
      }
      return state === "trailer" || state === "error";
    },
    /** The last chunk came (fetch_chunked_is_complete). */
    get complete() {
      return state === "trailer";
    },
  };
}

/**
 * The URL as the firmware reads it: mongoose's urlparse(), mg_url_host(), mg_url_uri(), mg_url_port() and
 * mg_url_is_ssl() (lib/mongoose/mongoose.c, "src/url.c"), which lib/fetch uses for the connection, the request line
 * and the Host header. Nothing is normalised, unlike a WHATWG URL: the path goes out as the app wrote it, with `..`
 * and `.` segments and a `#fragment`; the name keeps its case; the scheme is matched in lower case only ("HTTPS://" is
 * not TLS, and without a port of its own goes to port 0); a query with no path before it is not sent (the path is
 * "/"). js_fetch.c has refused before this any URL with a character outside RFC 3986 (a space, Cyrillic, a quote):
 * "Invalid URL", in the emulator too, since that code runs in the runtime.
 * @param {string} url
 * @returns {{ host: string, port: number, uri: string, secure: boolean }} `host` as the Host header has it (an IPv6
 *   address in its brackets); `port` 0 to 65535, as the firmware's unsigned short
 */
export function firmwareUrl(url) {
  const u = { user: 0, pass: 0, host: 0, port: 0, uri: 0 };
  let i = 0;
  for (; i < url.length; i++) {
    const c = url[i];
    if (c === "/" && i > 0 && u.host === 0 && url[i - 1] === "/") {
      u.host = i + 1;
      u.port = 0;
    } else if (c === "]") {
      u.port = 0; // IPv6 URLs, like http://[::1]/bar
    } else if (c === ":" && u.port === 0 && u.uri === 0) {
      u.port = i + 1;
    } else if (c === "@" && u.user === 0 && u.pass === 0 && u.uri === 0) {
      u.user = u.host;
      u.pass = u.port;
      u.host = i + 1;
      u.port = 0;
    } else if (c === "/" && u.host && u.uri === 0) {
      u.uri = i;
    }
  }
  const end = i;
  const hostLength = u.port ? u.port - u.host - 1 : u.uri ? u.uri - u.host : end - u.host;
  let port = 0;
  if (url.startsWith("http:") || url.startsWith("ws:")) port = 80;
  if (url.startsWith("wss:") || url.startsWith("https:")) port = 443;
  if (url.startsWith("mqtt:")) port = 1883;
  if (url.startsWith("mqtts:")) port = 8883;
  if (u.port) {
    // atoi(), then the cast to unsigned short.
    const m = /^[ \t\n\v\f\r]*([+-]?\d+)/.exec(url.slice(u.port));
    port = ((m ? Number(m[1]) : 0) % 65536 + 65536) % 65536;
  }
  return {
    host: url.slice(u.host, u.host + Math.max(0, hostLength)),
    port,
    uri: u.uri ? url.slice(u.uri) : "/",
    secure: ["wss:", "https:", "mqtts:", "ssl:", "tls:", "tcps:"].some((scheme) => url.startsWith(scheme)),
  };
}

/**
 * Where the firmware connects for a host: mongoose's mg_aton() first (an empty host is 0.0.0.0, "localhost" in any
 * case 127.0.0.1, four decimal numbers an IPv4 address, leading zeros and all, an IPv6 address), else the name, which
 * the bar asks its DNS server for. A name a DNS server cannot know (a character no name has, a last label that is a
 * number, as in "127.1" or "0x7f000001") is null: not found there. The system's resolver would read those as
 * addresses instead, differently on each system.
 * @param {string} host the host as firmwareUrl gives it, an IPv6 address without its brackets
 * @returns {string | null} an IP address or a name to resolve
 */
export function firmwareAddress(host) {
  if (host === "") return "0.0.0.0";
  if (host.toLowerCase() === "localhost") return "127.0.0.1";
  const four = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (four) {
    const parts = four.slice(1).map(Number);
    return parts.every((n) => n <= 255) ? parts.join(".") : null;
  }
  if (net.isIPv6(host)) return host;
  if (!/^[A-Za-z0-9_.-]+$/.test(host)) return null;
  const last = host.replace(/\.$/, "").split(".").pop();
  return /^(\d+|0x[0-9a-f]*)$/i.test(last) ? null : host;
}

/**
 * @param {object} o
 * @param {string} o.url
 * @param {string} o.method
 * @param {string[]} o.headers the app's header lines, "Name: value"
 * @param {Uint8Array | null} o.body
 * @param {(head: Uint8Array) => void} o.onHead the response head, with the empty line that ends it
 * @param {(chunk: Uint8Array) => void} o.onData
 * @param {(message: string) => void} o.onError at most once, before onEnd
 * @param {(ok: boolean) => void} o.onEnd once
 * @param {ReturnType<typeof createLocalAccess>} [o.access] the ports of this computer the app may reach; none by default
 * @param {(refusal: { why: string, port: number, address: string }) => void} [o.onRefused] a request to this
 *   computer was refused (before onError): `why` is "not-allowed", or "bar" or "control" for the emulator's own address
 * @param {(hostname: string) => Promise<{ address: string, family: number }[]>} [o.lookup] the resolver (tests)
 * @param {string | string[]} [o.ca] the certificate authorities to trust: the bar's (barCertificates) unless a test
 *   gives its own
 * @param {string} [o.api] the API version of the firmware whose lib/fetch the request follows: from HTTP_1_1_FROM_API
 *   on, HTTP/1.1 and its body rules (speaksHttp11); before it, and without one, HTTP/1.0
 * @returns {(() => void) & { pause: () => void, resume: () => void }} stops the request: no more callbacks. Its
 *   `pause` stops reading the connection until `resume`, as the bar's fetch thread stops while the app's queue is full
 *   (MAX_FETCH_MESSAGES): no data comes meanwhile, and the inactivity timeout does not run, since that thread is not
 *   there to count it.
 */
export function request({ url, method, headers, body, onHead, onData, onError, onEnd, access = createLocalAccess(), onRefused = () => {}, lookup, ca, api }) {
  const u = firmwareUrl(url);
  const http11 = speaksHttp11(api);
  const { secure, port } = u;
  // The name as the URL has it, for the connection and the TLS server name; an IPv6 address without its brackets.
  const hostname = u.host.startsWith("[") && u.host.endsWith("]") ? u.host.slice(1, -1) : u.host;
  let failed = false;
  let done = false;
  let head = null; // the head's bytes until it is complete, then true
  let pending = Buffer.alloc(0);
  let expected = null; // Content-Length, if the server gave one; 0 for a response without a body (HTTP/1.1)
  let received = 0;
  let chunked = null; // the chunked body's reader (HTTP/1.1)
  let connected = false;
  let timer = null;
  let paused = false;

  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket?.destroy();
    onEnd(!failed);
  };
  const fail = (message) => {
    if (done || failed) return;
    failed = true;
    onError(message);
    finish();
  };
  const alive = () => {
    clearTimeout(timer);
    if (!paused) timer = setTimeout(() => fail("Inactivity timeout"), INACTIVITY_TIMEOUT_MS);
  };

  let socket = null;
  alive();
  const refuse = (refusal) => {
    if (done || failed) return;
    onRefused(refusal);
    fail(REFUSED_ERROR);
  };
  // Where the connection may go, decided once; then the connection, to exactly there.
  const address = firmwareAddress(hostname);
  const where = address !== null ? destination({ hostname: address, port, access, lookup }) : Promise.reject(Object.assign(new Error(`no name "${hostname}"`), { code: "ENOTFOUND" }));
  where.then(
    (where) => {
      if (done) return;
      if (where.refused) return refuse(where.refused);
      // Port 0 (a scheme in capitals, a port that is not a number): nothing to connect to.
      if (!port) return fail("socket error");
      const options = { host: where.host, port, ...(where.addresses ? { lookup: pinnedLookup(where.addresses) } : {}) };
      open(net.connect(options));
    },
    // A name that does not resolve, as the socket's own lookup failed before.
    (e) => fail(e?.code === "ENOTFOUND" || e?.code === "EAI_AGAIN" ? "Failed to connect to server" : "socket error"),
  );

  /**
   * The request on a socket that is connecting to an address already checked. The address it did connect to is
   * checked again before anything is sent on it — before the TLS hello too: TLS starts on the connected socket.
   */
  function open(raw) {
    socket = raw;
    if (paused) raw.pause();
    raw.once("connect", () => {
      if (done) return;
      connected = true;
      const why = access.isThisComputer(raw.remoteAddress ?? "") ? access.refusal(port) : null;
      if (why) return refuse({ why, port, address: raw.remoteAddress });
      if (!secure) return;
      // From here on the TLS socket is the request's: what happens to the connection comes through it.
      raw.removeListener("error", onSocketError).removeListener("close", onSocketClose).removeListener("data", onSocketData);
      // `host`: the certificate is checked against the URL's name or IP address (without it Node takes "localhost").
      socket = tls.connect({ socket: raw, host: net.isIP(address) ? address : hostname, servername: net.isIP(address) ? undefined : hostname, ca: ca ?? barCertificates() });
      if (paused) socket.pause();
      wire(socket);
    });
    wire(raw);
  }

  function wire(s) {
    // The request goes out once the connection is the app's: on the TLS socket when it is secure, on the plain one
    // after its address was checked.
    if (secure === (s instanceof tls.TLSSocket)) s.once(secure ? "secureConnect" : "connect", send);
    s.on("data", onSocketData);
    s.on("error", onSocketError);
    s.on("close", onSocketClose);
  }

  function send() {
    if (done) return;
    const lines = [
      `${method} ${u.uri} ${http11 ? "HTTP/1.1" : "HTTP/1.0"}`,
      `Host: ${u.host}`,
      `User-Agent: ${USER_AGENT}`,
      "Accept: */*",
      "Connection: close",
      ...(body?.length ? [`Content-length: ${body.length}`] : []),
      ...headers,
    ];
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (body?.length) socket.write(body);
  }

  function data(chunk) {
    if (!chunk.length) return;
    // Only body data counts as activity (with HTTP/1.1, the chunks' framing too: fetch_read_event).
    alive();
    if (chunked) {
      if (chunked.push(chunk)) finish();
      return;
    }
    received += chunk.length;
    onData(chunk);
    // fetch_is_rx_complete: the body is in, the connection is not waited for.
    if (expected !== null && received >= expected) finish();
  }

  /**
   * How an HTTP/1.1 response's body is framed (fetch.c, fetch_http_hdrs_event and fetch_setup_body_framing), once
   * mongoose took the head (`parsed`, mongooseHead): false when the response ends here, with its error or without a
   * body.
   */
  function framing(headBytes, parsed) {
    const { status } = parsed;
    if (status >= 100 && status <= 199) {
      fail("Unsupported informational response");
      return false;
    }
    onHead(headBytes);
    if (done) return false;
    const encoding = parsed.header("Transfer-Encoding");
    if (method === "HEAD" || status === 204 || status === 304) expected = 0;
    // fetch frames the body by mongoose's body.len (null: up to the connection's end), not by the header itself.
    else if (encoding === undefined) expected = parsed.bodyLength;
    else if (encoding.toLowerCase() === "chunked")
      chunked = chunkedReader(
        (bytes) => {
          received += bytes.length;
          onData(bytes);
        },
        () => fail("Chunked transfer error"),
      );
    else {
      fail("Unsupported Transfer-Encoding");
      return false;
    }
    if (expected === 0) {
      finish();
      return false;
    }
    return true;
  }

  function onSocketData(chunk) {
    if (done) return;
    if (head === true) return data(chunk);
    pending = Buffer.concat([pending, chunk]);
    if (http11) {
      // mongoose's reading of the head: refused, the connection is closed and lib/fetch names it.
      const parsed = mongooseHead(pending);
      if (parsed === -1) return fail("Invalid or missing response header");
      if (parsed === 0) return;
      head = true;
      if (framing(pending.subarray(0, parsed.length), parsed)) data(pending.subarray(parsed.length));
      return;
    }
    const end = pending.indexOf("\r\n\r\n");
    if (end < 0) return;
    const headBytes = pending.subarray(0, end + 4);
    const rest = pending.subarray(end + 4);
    head = true;
    const length = /^content-length:\s*(\d+)\s*$/im.exec(headBytes.toString("latin1"));
    if (length) expected = Number(length[1]);
    onHead(headBytes);
    if (expected === 0) return finish();
    data(rest);
  }

  function onSocketError(e) {
    if (head !== true && (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN")) return fail("Failed to connect to server");
    // A connection reset is the end of the connection to mongoose, not an error (sock.c, MG_SOCK_RESET): with
    // HTTP/1.1 lib/fetch then says what is missing, as for a connection that closed.
    if (http11 && connected && (e.code === "ECONNRESET" || e.code === "EPIPE") && !(secure && head !== true && !socket.authorized)) return onSocketClose();
    if (e.code === "ETIMEDOUT") return fail("Connection timeout");
    if (secure && head !== true && !socket.authorized) return fail("Failed to establish TLS connection");
    fail("socket error");
  }

  function onSocketClose() {
    if (done) return;
    if (head !== true) return fail(http11 && connected ? "Invalid or missing response header" : "socket error");
    if (expected !== null && received < expected) return fail("Incomplete response body");
    if (chunked && !chunked.complete) return fail("Incomplete response body");
    finish();
  }

  const stop = () => {
    done = true;
    clearTimeout(timer);
    socket?.destroy();
  };
  stop.pause = () => {
    if (done || paused) return;
    paused = true;
    clearTimeout(timer);
    socket?.pause();
  };
  stop.resume = () => {
    if (done || !paused) return;
    paused = false;
    alive();
    socket?.resume();
  };
  return stop;
}
