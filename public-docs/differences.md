# How the emulator differs from a BUSY Bar

A BUSY Bar sits on your network; the emulator runs on the computer where you work, next to your own services. Where
that matters for safety, the emulator is stricter than a BUSY Bar. This page first lists what your app meets
differently, then the differences for safety, then the others we know of. The list is not complete: a BUSY Bar has the
final word, so run your app on one before you rely on a detail.

## Your app: known differences

The emulator runs the BUSY Bar's own firmware for the JavaScript runtime, the displays, fonts, animations and the
system screens, and its tests compare it with recordings made on a BUSY Bar: frames, animations in time, API answers,
requests to the network, an app's files, speed. Where an app still meets something else in the emulator, it is here,
with the reason.

| | A BUSY Bar | The emulator | Why |
|---|---|---|---|
| An app's write that `/api/storage` refuses, with a body (a path outside `/ext/data`, such as the app's own `/ext/user_assets/<id>/` on firmware 1.4.1) | Answers `400`, and the app's `fetch` may never complete; the app's next requests then do not go out. | Answers `400`, the `fetch` ends with `"Incomplete response body"`, and the log says why the write was refused and that a BUSY Bar may hang here. | A fault of the firmware, seen on a BUSY Bar with a build of 1.4.1 made from the firmware's source. Repeated, it would leave your app stuck with no hint, and the path has to change either way. |
| An app that uses busy-lib's `BusyBar` client and reads a large HTTPS response | Seen on 1.4.1: the app's requests to its own API took over 3 s, busy-lib's timeout fired, and the log showed `TypeError: Expected a function`. | The same app ran without these errors. | Being looked into. Until then, try such an app on a BUSY Bar, or call the API with `fetch` itself. |
| Requests from your computer (a script that draws, `busy-cli`, `curl`) | Each answer takes the BUSY Bar's time, longer over Wi-Fi than over USB. | Answered at your computer's speed. | The speed model is for apps running on the BUSY Bar; the link from a computer to a BUSY Bar is not modelled. |
| How fast your app runs | Its own speed. | A model fitted to one BUSY Bar on USB, for each firmware ([below](#other-differences-we-know-of)). | An app's time is counted from the work it does, not from your computer's speed. |
| A large response to an app | The firmware holds the body in its memory until the app takes it; when that memory is full, the app ends. | The same, with room for about 1 MiB. The log names the response. | 1 MiB is an estimate from the BUSY Bar's memory, not yet measured. |
| HTTPS | A handshake of about 1.4 s, then the body at the speed of the BUSY Bar's Wi-Fi. | The handshake's time, then the body at your computer's speed ([below](#other-differences-we-know-of)). | The handshake was measured on 1.3.1; the download is not modelled. |
| A button held down | `press`, then `long`, then `repeat` while it is held, then `release`. | The same events at the times the firmware's code gives (a step of 150 ms). Back and Start held together for 2 s restart the emulated BUSY Bar. | Taken from the firmware's code, not yet measured on a BUSY Bar; the 2 s is the emulator's choice. |
| A file in your app's package with a name outside ASCII or longer than 100 characters | Not yet checked. The archive keeps such a name in a PAX header, which the firmware's code skips, so the file may land under another name. | Skips the PAX header as the firmware's code does and unpacks the file under the name in the archive's ordinary field, cut or in another encoding. | Not yet measured on a BUSY Bar. Until then, give your app's files ASCII names under 100 characters. |
| JavaScript that never returns | Holds the app until a long Back. | Stopped after 2 s of your computer's time ([below](#other-differences-we-know-of)). | The app's JavaScript shares a thread with the emulator. |
| An empty `.snd` file played | By the firmware's code the file stays open, and a write to it is refused until another sound plays. | Plays nothing and is not held open. | Not yet measured on a BUSY Bar. |
| The status lights at automatic brightness | Follow a light sensor. | Half brightness. | The emulator has no light sensor. |

These parts are taken from the firmware's code but not yet compared with a BUSY Bar, so a difference there is
possible: a sound that plays (start, replacement, stop), an app's own PNG pictures and text beyond ASCII, held buttons,
what a BUSY Bar shows when an app throws after it starts or runs out of memory, timers, `localStorage`, `console`, and
the status lights. On firmware 1.3.1, an app's requests to the network and its files are compared with 1.3.1's code,
not with a BUSY Bar on 1.3.1. If your app behaves differently on a BUSY Bar,
[open an issue](https://github.com/busy-app/busybar-emulator/issues) with what the app does and what each one showed.

## Who may call the emulator

| | A BUSY Bar | The emulator |
|---|---|---|
| Web pages of other sites | Any page may call the BUSY Bar's API and read the answers: every answer carries `Access-Control-Allow-Origin: *`. | Refused with `403`. Only the emulator's own pages (its local web, its window) may call it. |
| A page of your own, of an origin you trust | — | The desktop app has no setting that lets a page in. Let a program on your computer make the request for the page (your dev server, a script): a request without an `Origin` header is answered. The server started from the emulator's source (`node packages/server/index.mjs`) takes `--allow-origin <origin>` (for example `--allow-origin http://localhost:3000`), once for each origin; that page then gets the same CORS headers a BUSY Bar gives. |
| A page with `Origin: null` (a sandboxed frame, a file opened from disk) | Answered. | Refused with `403`. Let a program on your computer make the request, or serve the page from a web address and name its origin with `--allow-origin` to the server started from its source. |
| A request under another name than `127.0.0.1` or `localhost` | Answered: a BUSY Bar does not look at `Host`. | Refused with `403`. This stops a site from reaching the emulator through a name of its own made to point at your computer (DNS rebinding). |
| `localhost` and `127.0.0.1` | The same BUSY Bar. | The same emulator, but a page loaded from one is another origin for the other, as in any browser. Call the address the page came from. |
| Programs without `Origin`: `busy-cli`, `curl`, scripts, agents | Answered. | Answered. They get no CORS headers, which they do not need. |

The same rules apply to the state stream, `ws://…/api/status/ws`.

No page of another origin may embed what the emulated BUSY Bar's address gives, either: every answer carries
`Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff` and `frame-ancestors 'self'`. So
another page cannot show the local web in a frame, or load a file of the BUSY Bar's storage as a script, a picture or a
style. A BUSY Bar allows all of these. This also holds for a page named with `--allow-origin`: it reads the API with
`fetch`, but cannot put `<img src="http://127.0.0.1:8640/api/screen">` on itself; draw what `fetch` brings instead.

## What an app on the BUSY Bar may reach

On a BUSY Bar, `localhost` is the BUSY Bar itself: an app reaches its BUSY Bar's API as `http://localhost/api/...`, and any other port
of `localhost` has nothing behind it. In the emulator the same address would be the computer you work on, with your
databases, dev servers and the emulator's own management address. So the emulator keeps an app away from your
computer: from its loopback and from its other network addresses.

| | A BUSY Bar | The emulator |
|---|---|---|
| `http://localhost/api/...`, `http://127.0.0.1/api/...` | The BUSY Bar's API. | The emulated BUSY Bar's API. |
| Another port of `localhost`, `127.0.0.1`, the rest of `127.0.0.0/8`, `0.0.0.0` or `[::1]` | The BUSY Bar itself, where nothing listens: the request fails with `socket error`. | Fails the same way, with `socket error`, and nothing reaches your computer. The app's console says why and how to allow the port. |
| `*.localhost`, `localhost.`, numeric spellings such as `2130706433` or `127.1`, a name that resolves to the loopback | By the firmware's code, the BUSY Bar sends such a name to DNS (it knows only `localhost` and dotted addresses itself); what then happens depends on the network. | Refused at once with `socket error`, as above. |
| Your computer's own network addresses: its address on your home network, its IPv6 addresses, a VPN's (such as Tailscale), the BUSY Bar's USB network, its name on your router's DNS | A BUSY Bar on the same network may reach a service that listens on all of your computer's interfaces (`app.listen(3000)` without a host, a port Docker publishes), if your computer's firewall lets it in. | Refused with `socket error` unless the port is allowed. From inside your computer no firewall stands between the emulator and your services, so to let these addresses through would open to every app what a BUSY Bar could reach only through the firewall. The addresses are read again at every request. |
| A port you allowed | — | Reached, on the loopback and on your computer's own addresses. Run `busy-emulator allow-local <port>` while the emulator runs (below), or start the server from the emulator's source with `--allow-local <port>` (once for each port). A web page cannot allow a port, not even the emulator's own window. |
| The emulated BUSY Bar's address (8640 by default) and its management address | — | Refused always, allowed or not. |
| Any other address: the internet, other computers on your network | Reached. | Reached. |

To allow a port while the emulator runs, as with the desktop app, which starts the emulator itself, use the
emulator's command line. The app's console names the command when the emulator refuses a request:

```sh
busy-emulator allow-local 3000            # apps may reach port 3000 of this computer until the emulator quits
busy-emulator allow-local --remove 3000   # not any more
busy-emulator allow-local                 # the ports allowed now
```

The command line is at `~/.busy-emulator/bin/busy-emulator` on macOS and
`%LOCALAPPDATA%\busy-emulator\bin\busy-emulator.exe` on Windows. It sends the server's key to the emulator's
[management address](#the-management-address). A program of your own can do the same with `POST`, `DELETE` or
`GET /_emu/local-ports?port=<port>` and the header `Authorization: Bearer <key>`.

A name is resolved once, and the request goes to exactly the address that was checked, so a name that answers with
another address the second time (DNS rebinding) does not get through. The BUSY Bar's error text for these requests is
taken from its firmware's code (lwIP answers a closed port of the BUSY Bar with a reset, mongoose reports `socket error`).
It has not been checked on a BUSY Bar.

## The management address

Besides the BUSY Bar's address, the emulator listens on a second port of `127.0.0.1`, the management address, for things a
BUSY Bar does not have. It answers only programs that send the server's key, `Authorization: Bearer <key>`. The emulator
makes a new key every time it starts and writes it to the file `key` in its data folder, readable by your user
only; it is never printed. `run/server.lock` in the data folder names the address, and a server started from the
source prints it in its second line.

## What the log says of an app's mistakes

The emulator notes some mistakes of an app in its log (`busy-emulator logs`) that a BUSY Bar keeps to itself. The lines begin with `emulator:`; the app sees nothing of them and runs on as it would on a BUSY Bar.

- The emulator shows unhandled promise rejections in the log, with the reason and where it came from; the BUSY Bar does not.
- The emulator shows refused API calls of the app in the log, with the BUSY Bar's error text; the BUSY Bar does not. busy-lib turns such an answer into `TypeError: Expected a function`, because the BUSY Bar's runtime has no `Response.clone()`.
- The emulator notes the app's requests to the network that the BUSY Bar handles in a way the app may not expect, with the address and what to change: a redirect, which the BUSY Bar does not follow; a request that failed, with what its error means (`"Inactivity timeout"`, `"Failed to establish TLS connection"`); a response that stopped in its middle, where a reader gets `{ done: true, value: <the error> }` and not an error; a crash from running out of memory soon after a large response, with the response's size; and `TextDecoder` or `TextEncoder`, which the BUSY Bar's JavaScript does not have. The BUSY Bar says none of this.
- `busy-emulator press` on the emulated BUSY Bar while it is powered off answers `bar_off`; `--power-on` turns it on, as a button does on a BUSY Bar.

## Other differences we know of

- **Three firmwares, every way.** On a BUSY Bar, the firmware changes with an update. The emulator has 1.5.1, 1.4.1
  and 1.3.1 and switches between them in any direction while it runs. Your apps stay, as after an update
  ([firmwares](README.md#firmwares)).
- **1.5.1 is not yet compared with a BUSY Bar of its own.** Its screens, its API answers and its speed are compared
  with a BUSY Bar on 1.4.1 where 1.5.1 did not change them, and the rest is read from its code: HTTP/1.1 and chunked
  answers in `fetch`, the 409 of a screen clear while the BUSY timer runs, the new screens for an app's errors. The
  power-on animation, which 1.5.1 retuned for the front display's gamma, is a blank screen in the emulator on every
  firmware.
- **One set of system pictures for all firmwares.** Read through `/api/storage`, the power-on animation's file
  (`/ext/apps_assets/power_on/animations/front_power_on_72x16.anim`) is 1.5.1's on 1.4.1 and 1.3.1 too.
- **The BUSY Bar's speed is a model.** Your app's JavaScript takes the time it would take on a BUSY Bar. The time is
  counted from the work the app does (the instructions it runs, the memory it takes), not from your computer's speed.
  Each firmware has its own rates, measured on the same BUSY Bar on USB: 1.3.1 on 9 November 2026, 1.4.1 on 16
  November 2026; 1.5.1, whose JavaScript runtime is that of 1.4.1, takes 1.4.1's rates until it is measured. On 1.4.1 a step of JavaScript took 1.5 % less, building a string the same, a draw of a short text the
  same, and a draw of a full 72x16 frame 13 % less (39.5 ms against 45.3 ms): its API costs less per byte of the request.
  The model also has a fitted term for what a frame of an animating app takes beyond its JavaScript and its draw,
  12.5 ms on 1.3.1 and 25 ms on 1.4.1: the app's JavaScript right after a draw's answer is held back by up to that
  much. Its cause is not established: the BUSY Bar redrawing its display at a higher priority than the app's JavaScript
  is one candidate, but the firmwares redraw the same way and the term doubled. 1.4.1's rates are fitted to one run. An app runs at the rates of the firmware the emulator runs at that moment. The time a
  request to the internet takes was measured on 1.3.1 only.
- **When the computer is very busy.** The emulated BUSY Bar keeps time with your computer's clock. When something holds
  up the emulator (a computer under heavy load, a laptop waking from sleep, a debugger), the BUSY Bar catches up on at
  most half a second at once. After a longer hold-up its clock jumps with the computer's: the firmware's ticks and
  animation frames of that time are skipped, and a periodic timer, the firmware's or your app's, fires once for all
  the periods it missed and goes on from then. A BUSY Bar is never held up like that. Record clips when the computer is
  not busy.
- **A loop that never returns.** On a BUSY Bar an app's JavaScript has a thread of its own: a loop such as
  `for (;;) {}` or `while (!ready) {}` holds the app, the screen stays as it was, and a long Back stops it. In the
  emulator the app's JavaScript shares a thread with the emulator itself, so after 2 s of your computer's time
  without returning the app is stopped, as a long Back stops it, and the log says why; buttons pressed meanwhile are
  dropped. 2 s here is minutes on a BUSY Bar, so no app that works on a BUSY Bar is stopped. The same goes for a chain of
  promises that never ends, such as a `.then()` that starts the next one at once: it holds the app's JavaScript on a
  BUSY Bar too. Wait with `setTimeout` instead.
- **A BUSY Bar fresh out of the box at every start.** The apps you installed, their settings and their data stay from one
  start of the emulator to the next. The BUSY Bar's own settings (volume, name, time zone) do not.
- **HTTPS.** The emulator checks a server's certificate against the BUSY Bar's own list of certificate authorities, the
  one in its firmware (Mozilla's, October 2026), not your computer's or Node's. Its TLS library is not the BUSY Bar's
  (OpenSSL, not mbedTLS), so a server that offers only what mbedTLS lacks could work here and fail on a BUSY Bar; we know
  of none. An https answer comes no sooner than the BUSY Bar's 1.4 s handshake allows, but the body then arrives at your
  computer's speed: a large body takes longer to download on a BUSY Bar, and that time is not modelled.
- **Requests with the BUSY Bar's own key.** A BUSY Bar signs some requests to BUSY's apps API with a key of its own; the
  emulator has none. It answers the weather forecast itself, from a saved answer, and sends any other such request
  without the key: [what goes out](network-and-disk.md#what-goes-out).
- **The status lights.** The two LEDs beside Start / Pause light when the firmware lights them: the BUSY timer, the
  brightness settings, pairing, and your app's `POST /api/display/draw` with `led_notification_color` (three blinks
  at full brightness, then dark). Their brightness follows the BUSY Bar's brightness setting; at automatic, which follows
  a light sensor on a BUSY Bar, the emulator takes half.
- **No `10.0.4.20`.** A BUSY Bar on USB answers at `http://10.0.4.20`; the emulated BUSY Bar answers at the address
  `busy-emulator status` prints, `http://127.0.0.1:8640` unless the port is taken. Use that address where the guides
  say `10.0.4.20` (`busy-cli ... --addr 127.0.0.1:8640`); the APPS screen with no apps shows it too. The HTTP API
  documentation is at `/docs/` of it, as on a real BUSY Bar: `http://127.0.0.1:8640/docs/`, with Try it out against
  the emulated BUSY Bar.
- **Only in the emulator.** `busy-emulator time advance` lets time pass at once, `record` makes clips, and the log
  says more of an app's mistakes (above). A BUSY Bar has none of these.
