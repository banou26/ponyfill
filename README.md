# @banou/ponyfill

Ponyfills for the places browsers disagree, with the measurement behind each one.

```ts
import { storage } from '@banou/ponyfill'

const { usage, quota } = await storage.estimate()
```

## Why this is a package and not a file in an app

**It is a ponyfill, never a polyfill.** Nothing here writes to a global. You import the wrapped API
and call the same method names the platform uses, so a call site reads the same as the native one and
`grep` can still find every place that needed the workaround. A method of an object you already hold
is a function of the same name that takes that object first, exported from its module's own entry
rather than the root, since the root holds the platform's global names: `createWritable(datagrams)`
from `@banou/ponyfill/webtransport`. An attribute the engines name or treat differently is set through `set`
and the platform's name, object first: `setOutgoingMaxBufferedDatagrams(datagrams, 256)` for
`datagrams.outgoingMaxBufferedDatagrams = 256`, so a case-insensitive `grep` for the attribute finds it.

Patching `navigator.storage` would change what every other script on the page sees, including code
that was correct against the real behaviour, and it would hide the difference at exactly the call
sites that most need to show it.

**Every workaround carries its measurement.** What was measured, on what, and when. A workaround with
no measurement behind it is a guess that outlives the bug it was written for, and there is no way to
tell the two apart later.

## What is in it

### `storage`

The same method names as `navigator.storage`, fixing two things.

**`usage` can be six orders of magnitude short.** Measured on Chrome 151: an origin holding a
verified 1,783,407,077 bytes reported `usage: 1,813,502` with `usageDetails.fileSystem: 752`. 752
bytes against 1.78 GB. Anything sizing a write from that decides everything fits, then fails with
`QuotaExceededError` at the real limit. `storage.estimate()` walks the origin and reports the larger
of the two, keeping the parts the browser counts correctly (IndexedDB, caches) rather than replacing
them. With thousands of files a walk takes a second or so, so what it found stands for 100 times as long
as it took: asking often costs at most 1% of a core, and few files are walked every time.

**`quota` means a different thing on each engine.** Measured 2026-09-03, one machine with 2.7 TiB
free, one origin, three 512 MiB sparse writes per engine, same page and same code:

| engine | quota at rest | after 1.615 GB written | `quota - usage` |
| --- | --- | --- | --- |
| Chromium 152 | 10,737,491,968 | rose by exactly what was written | 10,737,418,240 every time, moved **0 bytes** |
| Firefox | 10,737,418,240 | unmoved | fell 536,870,912 per write |

Both cap at 10 GiB; they cap **different quantities**. Chromium's quota is a floating ceiling
(`usage + headroom`), so the headroom is a constant and can never shrink. Firefox's is a fixed
ceiling, so writing consumes it.

Neither is a bug: the Storage Standard calls quota "a conservative estimate" and never says how to
compute it. But it means this very common line is dead on one engine and live on the other:

```ts
if (quota - usage < someFloor) { /* ... */ }   // can never be true on Chromium
```

That is not hypothetical. It is why four of ripple's storage eviction tests sat failing for months:
they filled the origin to provoke that condition, and 3.5 GB of padding left the free figure
identical to the byte.

**The behaviour picked is Firefox's: a ceiling does not rise because you put something under it.**
`quota` is reported as the lowest the platform has stated for this origin, which needs no probe and
no user agent sniffing, and invents nothing: the platform really did say the origin could hold that
much. Two ordinary things are broken by the rising version, and both were seen in ripple:
`usage / quota` as a gauge never fills, and `quota - usage < floor` never fires, so nothing can
detect pressure at all.

The cost is deliberate and in the safe direction. On Chromium, once bytes are written the reported
headroom is smaller than what could really be written, so a caller reclaims cache slightly early.
Cache is the thing that can be fetched again; a caller that never reclaims because it never sees
pressure is the failure this replaces. The ceiling still follows the platform DOWNWARD, and is never
reported below the bytes already held, so `quota - usage` reaches zero and never goes negative.

The ceiling is held per realm and in memory, and it **lets go when the origin's persistence changes**.
A granted `persist()` moved the reported quota from 12 GB to 3.97 TB on Firefox (measured
2026-09-01), so the figure learned before that is worse than useless afterwards. The release is keyed
on the state rather than on the call, because `persist()` only exists on the main thread: a worker
that latched the old ceiling and could never call it would go on deciding what to delete from a
number that no longer exists.

### `permissions`

`query()` has four ways of behaving and only one of them is an answer: the engine may have no
Permissions API, may reject a name it does not implement, may **throw synchronously** for one (which
a `.catch` on the returned promise never sees), or may answer a real state.

All three non-answers collapse to `'prompt'`. Not `'denied'`, because an engine that cannot be asked
has not refused anything, and treating silence as refusal costs the person a control that might have
worked.

### `locks`

The same method names as `navigator.locks`, for tabs that take turns at a row of `localStorage`: the next one reads what
the one before it wrote.

```ts
import { locks } from '@banou/ponyfill'

await locks.request('count', () => { localStorage.setItem('count', String(Number(localStorage.getItem('count')) + 1)) })
```

Measured 2027-01-01, headless on Linux. Two tabs in processes of their own add one to a row at the same moments, every
12 ms, each in its turn. How many of 3,200 additions are gone, first with nothing else to do, then with busy tabs on a
busy machine:

| | Firefox 153 | WebKit 26.5 | Chromium 151 |
| --- | --- | --- | --- |
| `navigator.locks.request` | **41** and **258** | **201** and **415** | **243** and **270** |
| this one | 0 and 0 | 0 and 0 | **8** and **77** |

Each process has a copy of `localStorage`, and a change comes to the others by a way of its own, which the lock can
overtake. The next tab then works on the old row and writes the change away. HTML promises nothing else: "authors are
encouraged to assume that there is no locking mechanism".

**The pick is a turn that lasts up to a millisecond longer.** In Firefox it ends in a later task, since a change leaves
as the task that made it ends, and the lock that is let go in that task leaves before it. Elsewhere it begins and ends
with a question to the browser about its caches: in WebKit one process answers it and hands the changes on, one thing
after the other. Where that has no answer within a second, the turn goes on without one. In Chromium none of eight
things that a page can ask or send waits for a change, from a write to IndexedDB to the answer of the other tab.

What it does not promise: that Chromium loses nothing. What must not be lost there belongs in IndexedDB, whose
transactions come one after the other. Two things closed it, 0 of 6,400 each, and cost too much to be done for
everybody: 10 ms of `setTimeout` in the turn, which are a second and more in a tab that nobody sees, and a frame of the
page's own that hears the `storage` event of a row written for it, before and after the work. To wait for
`navigator.locks.query()` instead helps in Firefox as well, but in a frame on another website it rejects with a
`SecurityError`, and so does the turn once its work is done, 1,600 of 1,600.

### `showOpenFilePicker`, `showDirectoryPicker`, `showSaveFilePicker`

Measured 2026-09-03 across Chromium 149, Firefox 151 and WebKit 26:

| | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| the three pickers | present | **absent** | **absent** |
| `FileSystemHandle` and friends as globals | present | present | **absent** |
| `<input>.webkitdirectory` and its `cancel` event | yes | yes | yes |
| an object holding its methods as own properties, cloned | `DataCloneError` | `DataCloneError` | `DataCloneError` |
| the same object with its methods on a prototype | clones, silently | clones, silently | clones, silently |
| `<input webkitdirectory>` file order, same tree | `a`, `sub/b` | `sub/b`, `a` | `sub/b`, `a` |

**An iPhone or iPad gets no list of kinds, whatever `types` says.** Measured 2026-12-23 with Safari in the
iPhone 17 simulator (iOS 26.5), by the `accept` of the `<input>`:

| `accept` | what a person can choose |
| --- | --- |
| `text/plain,.srt,.vtt,.ass,.ssa` | neither `.srt` nor `.ass` |
| `.mkv,.mp4` | no `.mkv` |
| `.srt` alone | everything |
| none | everything |

As soon as iOS knows one entry, it greys out every file whose kind it does not know, the listed ones too, and
its picker cannot be switched to all files. A caller has to look at what it gets, as everywhere else. Several files
chosen at once also arrive in no order at all there, neither by name nor by the taps (5 of 5 times).

**Reading always works, and always answers handles.** Where the platform has a picker it is used and
its handles come back untouched. Where it does not, an `<input type="file">` is opened and what comes
back is wrapped in the same shape, so a caller has one call and one return type instead of a
`FileSystemFileHandle | File` union threaded through everything downstream.

**Writing is refused rather than faked.** `showSaveFilePicker` has no fallback, `showDirectoryPicker`
refuses `mode: 'readwrite'` where there is no native picker, and a wrapped handle's
`createWritable()` throws. There is no way to write to a chosen location without the platform's
picker.

**Refusals happen before the gesture is spent**, and are named `NotAllowedError` so a caller can tell
them from the `AbortError` the platform throws when the person cancels. A caller has one transient
activation, and a picker that rejects at call time has already spent part of it.

**A second call beside an open picker chose nothing, so it is answered as a cancel.** The specification lets it
wait for the first one. Chromium refuses it with a `NotAllowedError` ("File picker already active."), measured
2026-12-26 with Chromium 160 on Linux and Windows 11. A double click on a button is enough, and Windows can take
seconds to show its first picker.

**A picked file is opened anew each time in Safari,** also one in a picked folder, as the platform's handles do. So a
film that is still being downloaded can be read on. There and in Chromium the `File` of an input cannot be read any
more once its file has changed on the disk, and only Safari has a way back. So where a read fails, ask the handle for
its file again. In Firefox the `File` reads on, but its `size` and `slice()` end where the file ended when it was
picked, and an iPhone hands over a copy, which stays as it was. Measured 2026-12-26 with WebKit 26.5, Safari 27.2 (iOS
26.5 and 27.2), Chromium 151 and Firefox 153.

**A wrapped handle cannot be persisted, and says so loudly.** This is the one difference that cannot
be absorbed, so what is picked is how it fails. A native handle survives `structuredClone` and comes
back out of IndexedDB still usable; a wrapper around a `File` cannot, because a snapshot is not an
entry on a disk. Left as an ordinary object it would clone *successfully* and come back with its
prototype gone and every method with it, failing after a reload with nothing pointing at the pick. So
every wrapped handle carries its methods as own properties, which makes the store throw
`DataCloneError` at the moment of the mistake: one `.catch` where it matters instead of a capability
probe at every call site.

**That applies to `postMessage` too, which is the part that surprises people.** Structured clone is
also how a message reaches a worker, so a wrapped handle cannot cross that boundary either. Resolve
it to the `File` behind it first:

```ts
const handle = (await showOpenFilePicker())[0]
const canBeReopened = (() => { try { structuredClone(handle); return true } catch { return false } })()
worker.postMessage({ file: canBeReopened ? handle : await handle.getFile() })
```

That `try` is also the honest way to ask whether a pick survives a reload, with no new API and no
user agent sniffing: it is the same operation an IndexedDB `put` performs. Found the hard way in
ripple, where posting the wrapper published a torrent that then never reached one per cent, with
nothing reporting a fault.

### `getAsFileSystemHandle`

`DataTransferItem.getAsFileSystemHandle()`, taking the item as its first argument, from
`@banou/ponyfill/file-system` only, so a file or folder dropped on a page is a handle in every
browser.

```ts
import { getAsFileSystemHandle } from '@banou/ponyfill/file-system'

zone.addEventListener('drop', async (event) => {
  event.preventDefault()
  const handles = await Promise.all([...event.dataTransfer.items].map(getAsFileSystemHandle))
})
```

Measured 2026-12-23 (Playwright's Chromium 151, Firefox 153 and WebKit 26.5): only Chromium has it.
All three have the older `webkitGetAsEntry()`, which can list a dropped folder.

**The platform's handle comes back untouched where there is one.** Anywhere else the item is wrapped
like a pick where there is no picker: the handle reads the same, and it can be neither written nor
stored. The names in a folder are read before the promise resolves, and a folder further down that
cannot be read is empty. Dragged text answers `null`, as on the platform.

As with the platform's, ask for every item during the `drop` event, before the first `await`.

### `entries`

`FileSystemDirectoryHandle.entries()`, taking the directory as its first argument, from `@banou/ponyfill/file-system`
only, listing what somebody put there and none of the files that Chromium writes beside one that is being saved.

```ts
import { entries } from '@banou/ponyfill/file-system'

for await (const [name, handle] of entries(await navigator.storage.getDirectory())) console.log(name, handle.kind)
```

Measured 2027-01-01, headless on Linux. Two tabs in processes of their own: one saves `note.json` in OPFS with
`createWritable()`, the other lists the folder. What lies there beside `note.json`:

| | Chromium 151 | Firefox 153 |
| --- | --- | --- |
| while two saves of it are open | **`note.json.crswap`, `note.json.1.crswap`** | nothing |
| while it is saved without a pause, in 300 listings | **`note.json.crswap`, 221 times** | nothing |
| once the browser was killed during a save, and started again | **`note.json.crswap`** | nothing |

It holds what was written so far, and goes as the save ends. In the specification such a file is no entry of the folder.
Playwright's WebKit has no OPFS on Linux, so it was not measured.

**The pick is no name that ends in `.crswap`**, in any engine. What that loses: a file of your own with such a name, and
what a killed browser left behind, which still takes its room.

### `write`

`FileSystemSyncAccessHandle.write()`, taking the handle as its first argument, from
`@banou/ponyfill/file-system` only, throwing `QuotaExceededError` on every engine when the quota
refuses the write.

```ts
import { write } from '@banou/ponyfill/file-system'

write(handle, bytes, { at: offset })
```

Measured 2026-10-19, headless, a dedicated worker writing into OPFS: on Firefox inside a frame held to
its fixed 10 GiB group limit, on Chrome in a profile held to a 1 GiB tmpfs.

| | Firefox 151, Firefox 157 | Chrome 155 |
| --- | --- | --- |
| a write with no room left for any of it | returns 0, throws nothing | throws a `QuotaExceededError` instance, writes nothing |
| 200 MiB into about 75 MiB of room | returns 78,643,200, throws nothing | not measured |

The specification (whatwg/fs `7df1158`, 2026-10-08) throws `QuotaExceededError` before writing
anything when the write would exceed the quota, and returns a short count only for a write that failed
part way for some other reason. So code that checks only for the throw reads Firefox's refusal as
success. Found in ripple, whose engine took a refused write for a retryable one and retried it for
three seconds before stopping the torrent anyway.

**A short count throws `QuotaExceededError`**, built from the platform's `QuotaExceededError` class where
there is one, as Chrome's is. Bytes a partial write put down stay written and charged, and the
specification's other short count is reported the same way, since either way the write did not land.

### `truncate`

`FileSystemSyncAccessHandle.truncate()`, taking the handle as its first argument, from
`@banou/ponyfill/file-system` only, throwing `QuotaExceededError` when the file length does not fit in
the storage quota.

```ts
import { truncate } from '@banou/ponyfill/file-system'

truncate(handle, bytes)
```

Measured 2026-12-31, headless Firefox 159.0 on macOS, a dedicated worker truncating an OPFS file in a
fresh persistent profile, without and with `navigator.storage.persist()` granted on the page:

| | no `persist()` grant | `persist()` granted |
| --- | --- | --- |
| quota | 10,737,418,240 | 247,166,183,424 |
| `truncate(1_048_576)` | returns, size 1,048,576 | returns, size 1,048,576 |
| `truncate(14_393_009_905)` | throws XPCOM exception `NS_ERROR_FILE_NO_DEVICE_SPACE` with empty message, result `0x80520010`, neither `Error` nor `DOMException` | returns, size 14,393,009,905 |

The large length is sparse and left storage usage at 491,520 bytes. A worker has no
`navigator.storage.persist()`. The refusal is an XPCOM exception rather than a `DOMException`, so code
that catches `QuotaExceededError` treats it as an unexpected error. **Only
`NS_ERROR_FILE_NO_DEVICE_SPACE` becomes `QuotaExceededError`**, built from the platform's class where
there is one. All other errors pass through untouched. `truncate` sets a file's length; it does not
replace `write`, whose short count handling stays separate.

### `createSyncAccessHandle`

`FileSystemFileHandle.createSyncAccessHandle()`, taking the file handle as its first argument, from
`@banou/ponyfill/file-system` only, with a promise that settles on every engine.

```ts
import { createSyncAccessHandle } from '@banou/ponyfill/file-system'

const access = await createSyncAccessHandle(await dir.getFileHandle(name, { create: true }))
```

Measured 2026-11-14, a dedicated worker asking for sync access handles in OPFS, a collection forced
between the ask and its answer:

| | Chrome 156.0.8078.47, new headless mode | chrome-headless-shell 156 |
| --- | --- | --- |
| the file handle referenced by nothing but the call | 182 of 200 asks never settled | 0 of 50 |
| the file handle held in a variable | 0 of 100 | not measured |
| the ask followed by `.finally(() => file)` | 0 of 100 | not measured |

Chromium holds the file handle weakly while it checks storage access, so a handle collected in that
window takes the answer with it: the promise neither resolves nor rejects, and no lock is taken. A
minifier makes this easy to reach, since `const file = await dir.getFileHandle(name)` followed by
`await file.createSyncAccessHandle()` ships as one expression with the handle as a temporary, which
V8 does not keep alive across the `await`. Here the promise's own reaction holds the handle until the
ask settles. Firefox and WebKit were not measured.

### `createWritable`

`WebTransportDatagramDuplexStream.createWritable()`, taking the duplex as its first argument, from
`@banou/ponyfill/webtransport` only. Not from the root: `FileSystemFileHandle.createWritable` has the
same name.

```ts
import { createWritable } from '@banou/ponyfill/webtransport'

const writer = createWritable(webtransport.datagrams).getWriter()
```

Measured 2026-10-10, headless, on the duplex prototype in a page and in both kinds of worker, then on a
real `new WebTransport(url).datagrams`:

| | Chromium 149, Chrome 153 | Firefox 151 | Firefox 157 | WebKit 26.0 (Playwright) |
| --- | --- | --- | --- | --- |
| `createWritable()` | absent | absent | present | present |
| `writable` | present | present | present | **absent**, so `writable.getWriter()` throws |

The same day, a real webvpn relay counted what each engine sent through both calls, in a page and in
both workers: 3 of 3 every time on Chromium 149, Chrome 153, Firefox 151 and Firefox 157. Playwright's
WebKit never opened a QUIC session to it on either call, so on WebKit the shape is measured and the
traffic is not, and Safari itself was not run. MDN's compat data (mdn/browser-compat-data `87af662`,
2026-08-26) agrees with the table: `createWritable` from Firefox 155 and Safari 26.4, `writable` never
in Safari. TypeScript's DOM types still declare only
`writable`, which is how the old call compiles everywhere and throws on Safari. fkn.app's WebVPN client
made that call, so every Safari dial failed its WebTransport setup and fell back to the WebSocket.

The native method is used wherever it exists, and the duplex's `writable` otherwise. **The fallback
refuses what it cannot do, at the call**, with `NotSupportedError`: a second writable from the same
duplex, since there is only one stream and two callers would share it, and a `sendGroup` or non-zero
`sendOrder`, since that stream has no priority of its own.

**Firefox 155 and later take the native method**, since they have both: a stream of their own rather
than the shared `writable`. On Firefox 157 a 2000 datagram burst from a shared worker showed no loss
against `writable` in one run (1995 against 1970; Firefox 151 gave 1972 and 2000 on the same `writable`
path).

Two differences the fallback cannot refuse at the call: on a closed or failed transport it returns the
`writable` as it is where the native method throws `InvalidStateError`, since the duplex cannot see
the transport's state, and the stream it returns has no `sendGroup` or `sendOrder` attribute to set
later (the return type does not declare one either).

### `setOutgoingMaxBufferedDatagrams`

`datagrams.outgoingMaxBufferedDatagrams = value`, under whichever name the engine has, from
`@banou/ponyfill/webtransport`. The spec renamed `outgoingHighWaterMark` to it (w3c/webtransport
`5e10b91e`, 2026-02-25): how many datagrams may wait in the sink before a write stops resolving at once.

```ts
import { setOutgoingMaxBufferedDatagrams } from '@banou/ponyfill/webtransport'

setOutgoingMaxBufferedDatagrams(webtransport.datagrams, 256)
```

Measured 2026-10-11, headless, in a page and a shared worker: 2,000 datagrams of 1,009 bytes from a
`createWritable` writer, each write awaited, counted at a local webvpn relay. "Busy" adds a chain of
1 ms tasks on the same event loop.

| | Chromium 149 | Chrome 153 | Firefox 151, 157 | WebKit (Playwright build 2311) |
| --- | --- | --- | --- | --- |
| `outgoingHighWaterMark` | 1 | 1, one field with the new name | 5 | 1 |
| `outgoingMaxBufferedDatagrams` | absent | 1 | absent | absent |
| busy, 2,000 writes at the default / at 256 | 2.0 s / 32 to 39 ms | 2.0 s / 36 to 40 ms | 2.0 s at both | first write pending after 2 s at both |

Chrome 153 files a deprecation report for the old name and none for the new. Firefox never passes the
value to its sink, and Safari 26.4's network process ignores it. WebKit main renamed it (`2db431710a`)
and acts on the new name only (`fc590f3281`), read in source and not run; MDN's compat data has the new
name from Chrome 151 and Safari Technology Preview, which removed the old one.

**The new name wherever the duplex has it, the old one otherwise, never both**: on Chrome 153 they are
one field and the old one files the report. A duplex with neither is refused with `NotSupportedError`,
since the write would only add a plain property. Through this function the busy run took 34 to 41 ms on
Chromium 149 and Chrome 153, 2,000 of 2,000 arrived, and Chrome 153 filed no report.

### `cancel`

`reader.cancel(reason)` for a stream of a WebTransport session, with the reader as its first argument, from
`@banou/ponyfill/webtransport`. The rest of the stream is dropped, and the session gets the stream's place back.

```ts
import { cancel } from '@banou/ponyfill/webtransport'

await cancel(reader)
```

A session holds only so many streams at once, 100 in Chromium and Firefox. Firefox forgets a cancelled stream at once
(bug 1986138), so an end of the server's that is on its way then is never read, and the place is gone until the session
closes. Measured 2026-12-27, headless, through a local webvpn relay: 1,000 sockets, ten at a time, each cancelled as the
server's own end was on its way, then as many new ones as the session took.

| | Firefox 157 | Chromium 156 | WebKit (macOS 27.2) |
| --- | --- | --- | --- |
| room for new streams after native cancels | **92 of 97** | none lost in 5,000 | none lost in 300 |
| after reads to the end | 97 of 97 | not run | none lost in 300 |

**Firefox reads the stream to its end and drops what comes, every other engine cancels.** The promise settles only at
that end there, and the server is not told to stop, so a caller that wants it to says so in its own protocol.

**Call it as soon as the rest of a stream is not wanted.** Chromium (156 and 159, and the source of 162) keeps a stream
that the server resets until the session closes, about 5 KB of the page's memory each, and lets go of one that was
cancelled before the reset came. Nothing frees it afterwards.

### `ready`

`transport.ready` of a new session, from `@banou/ponyfill/webtransport`. It takes the function that makes the session, since a
dial that the browser never sends is made again.

```ts
import { ready } from '@banou/ponyfill/webtransport'

const transport = await ready(async () => {
  const transport = new WebTransport(url, { serverCertificateHashes })
  await transport.ready
  return transport
}, (late) => late.close())
```

Firefox now and then opens the connection and never sends the request for the session on it, so `ready` stays pending for
good. Measured 2026-12-28, Firefox 162.0.2 on Linux and a server on the same computer, read from the packets with the browser's
keys: **3 of 150 dials**, each with the connection and the settings of both sides through within 2 ms. A dial that was heard was
answered in 5 to 111 ms, once in 1.6 s.

**In Firefox a second dial begins beside the first after half a second, and a third after one.** The first that comes to
something counts, a refusal too, and the second argument gets each session that comes through later. Firefox says nothing of a
closed port, so there it is for the caller to give up.

**Only for a server on the same computer or network, and never while Firefox may be asking the person for it.** Since version 160
Firefox holds such a dial of a public page until the person allows it. A second one puts a new question in the place of that one, and
the first dial is refused. Measured 2026-12-28 in a client that dialled everything this way: a session failed after 0.6 s where one dial
had waited, and a page that soon tried again never got its yes. Further away nothing was lost in 600 dials, and each further one
only takes a place at the server. Firefox 137 to 163 have the fault, and 164 no more on a desktop (bug 2098957).

**Every other engine dials once.** Chromium holds a dial back for 10 ms, doubled by each one of the page that failed in the last
five minutes, a minute at most. Measured in Chromium 151 with a server that opened after 48 s: reached 2 s later, and with the
further dials not within 200 s.

### `createMediaElementSource`

`AudioContext.createMediaElementSource()`, taking the context as its first argument, from
`@banou/ponyfill/web-audio` only, refused where a routed element stops sounding the way it does
unrouted.

```ts
import { createMediaElementSource } from '@banou/ponyfill/web-audio'

const source = createMediaElementSource(context, video)
```

Measured 2026-10-11, a `<video>` playing a tone through MSE into an `AnalyserNode`, headless and
muted:

| | Chromium 153 | Firefox 151 | WebKit 26.5 (GTK) |
| --- | --- | --- | --- |
| the element's audio reaches the graph | yes | yes | yes |
| its `volume` at 0.5, 0.25 and 0.1 | -6, -12 and -20 dB | the same | ignored |
| its `muted` | silence | silence | ignored |

Safari in the iPhone 17 simulator (iOS 26.5, 2026-12-23): the graph gets silence from a `<video>` fed by
`ManagedMediaSource`, and the full level through `muted` from one that plays a file.

**WebKit is refused with a `NotSupportedError`, before the element is touched**, because routing
cannot be undone: Chromium and WebKit refuse a second source for one element, and Chromium stops a
playing element whose context is closed. It is told apart by `navigator.vendor`, which every WebKit
port answers as `Apple Computer, Inc.`; no probe can stand in for it, since the only way to learn how
a routed element behaves is to route it.

### `postMessage`

`Window.postMessage()`, taking the target window as its first argument, from
`@banou/ponyfill/web-messaging` only, so the message carries the sender's window as its `source` on
every engine, wherever the call sits.

```ts
import { postMessage } from '@banou/ponyfill/web-messaging'

iframe.addEventListener('load', () => postMessage(iframe.contentWindow!, { type: 'ask' }, location.origin))
```

Measured 2026-10-26, headless, a page framing one document on its own origin and one on another, the
calls in a module (strict code) and made from a callback the browser itself calls: `setTimeout`, a
`MessagePort`'s `onmessage`, a promise reaction, an iframe's `load` listener. What the receiver read
as `event.source`, page to frame and frame to page alike:

| how the sender calls `target.postMessage(message, origin)` | Chromium 155, Firefox 157 | WebKit 26.4, 26.5 (Playwright) |
| --- | --- | --- |
| a tail call: `() => target.postMessage(...)`, `() => target?.postMessage(...)`, `return target.postMessage(...)` | the sender | **the receiver's own window** |
| the same, to a target on another origin | the sender | the sender |
| a tail call of a helper that tail-calls it | the sender | **the receiver** |
| a statement: `{ target.postMessage(...) }`, `void target.postMessage(...)`, or a statement calling a helper that tail-calls it | the sender | the sender |
| `return target.postMessage(...)` in an async function, before any `await` / after one | the sender | the sender / **the receiver** |
| a tail call in sloppy code, or from the listener of an event a script dispatched | the sender | the sender |
| this function, in any of the positions above | the sender | the sender |

JavaScriptCore runs proper tail calls in strict code, so a tail call takes the caller's frame off the
stack before the platform reads it for the incumbent realm. With no frame of the sender's left, WebKit
lands on the realm of the `postMessage` function itself: the target's for a target on the same
origin, the caller's for one on another, since a cross-origin window hands out its methods in the
caller's realm. A receiver checking `event.source` against the window it expects then drops the
message. Found in stub, whose watch page told its own embed the page was fullscreen from a
`fullscreenchange` listener written `() => iframe.contentWindow?.postMessage(...)`, which the embed
never heard.

**The call is a statement inside this function**, so its frame is on the stack when the platform
reads it, however the caller reaches the function, tail call included. Nothing is detected and every
engine runs the same line.

### `RTCPeerConnection`

The platform's class under its own name, from the root or from `@banou/ponyfill/webrtc`: a subclass whose
constructor is not refused for connections the page has already closed and dropped, as far as a garbage collection
gives their slots back.

```ts
import { RTCPeerConnection } from '@banou/ponyfill'

const connection = new RTCPeerConnection({ iceServers })
```

Measured 2026-11-13 on one Linux machine, headless, a fresh profile per run: Chrome 156.0.8078.47 (the same on
Chromium 156.0.8078.4), Firefox 157.0, and WebKit 26.5 in Playwright's image. A page constructs connections, each
with one data channel, and keeps no reference to one it has closed:

| | Chrome 156 | Firefox 157 | WebKit 26.5 (Playwright) |
| --- | --- | --- | --- |
| closed at once, in one loop | the 501st throws `UnknownError` | 1,500 made, none refused | 1,500 made, none refused |
| closed at once, one every 10 ms | the 501st, after 5.2 s | 1,200 made, none refused (one every 5 ms) | not measured |
| open 2 s each, one every 6 ms, 313 open at a time | the 501st, after 3.2 s | not measured | not measured |
| open 20 s each, one every 400 ms, 50 open at a time, the page allocating as an app does | the 528th, after 211 s | not measured | not measured |
| all kept open | the 501st | 1,500 made, none refused | 1,500 made, none refused |

Chromium counts a connection against 500 per renderer process when it is constructed and gives the slot back when
the object is destroyed (`rtc_peer_connection.cc` at 156.0.8078.47). `close()` frees nothing: the slot comes back at
a full garbage collection, which an idle page may not run for minutes. So a page that makes many short connections,
as a WebRTC swarm does with its offers, is refused with 50 open.

What brings the slots back at the refusal, within the same task, on Chrome 156:

| | a blank page | a page holding 376 MiB of objects |
| --- | --- | --- |
| 512 buffers of 1 MiB, dropped | the next construction works; in one loop the 1,001st is refused | refused, also after 4,096 buffers |
| 64 buffers of 1 MiB, dropped every 200 constructions | 1,500 made 20 ms apart; the 501st refused in one loop, or 10 ms apart on an idle page | the 528th refused 20 ms apart; 800 made 400 ms apart |
| buffers of 1 MiB kept until a construction works | 32 to 464 MiB | 352 MiB, then 1.1 to 2.5 GiB, more each round |
| one `new ArrayBuffer(2 ** 35 - 1)` | every closed connection's slot back, in 6 to 34 ms | the same, in 386 to 437 ms |

The first three lean on V8's allocation limits, which grow with the heap. The last does not: V8 takes a length up to
32 GiB - 1, Chromium's allocator refuses one over 16 GiB - 2 MiB before it reserves anything, and V8 answers a
refused backing store with full collections before it throws `RangeError` (read at V8 15.6.75). The time follows
the heap: 60 ms with 51 MiB of objects, 150 ms with 126 MiB, 1.3 to 2.1 s with 1.25 GiB.

**The native constructor runs first; on `UnknownError`, one `ArrayBuffer` of 32 GiB - 1 is asked for and, once that
is refused, the native constructor runs once more.** An engine that grants the buffer has collected nothing, so the
refusal is thrown as it came. No count, no timer and no engine check, so where nothing is refused (Firefox, WebKit)
the native constructor is all that runs. The buffer's length is read and the answer used, because a bundler drops an
allocation nobody reads: this package's own build did.

**A handled refusal costs that pause, and two things more**, because V8 runs the collection as its last resort
before an out-of-memory error. Measured on Chrome 156:

- **With DevTools open, the page stops at each one.** With the debugger attached, every handled refusal pauses the
  page in this constructor (reason `OOM`, the pause before a potential out-of-memory crash) until it is resumed: 3
  pauses for the 3 refusals of 1,600 constructions in 4 of 4 runs, none with the platform's class, none with the
  debugger off.
- **A page above 95% of its JS heap limit can be ended.** There, collections run back to back count as ineffective,
  and V8 ends the page at the fourth in a row. With the limit lowered to 512 MiB and 491 MiB of objects held, one
  loop of connections closed at once ended the page at its third refusal in 7 of 7 runs, where the platform's class
  throws at the 501st and the page lives. With a task between constructions no page ended in 6 runs, and with 471 MiB
  held one loop made 2,600.

**A page that really holds 500 connections still gets the platform's error**, thrown as it came. A connection holds
its slot while it is open and while the page still references it, and in these cases as well, measured on Chrome 156:

| a connection | keeps its slot |
| --- | --- |
| dropped without `close()` | through the collection: the 501st is refused, in one loop and 10 ms apart |
| closed while its own `createOffer()` or `setLocalDescription()` is pending | until a task has run: in one loop the 501st is refused, with a task between constructions 1,500 were made |
| closed in the one task between Chromium scheduling a state change event and dispatching it | while its frame lives, as read: the scheduled `icegatheringstatechange` or `connectionstatechange` holds the connection, `close()` leaves it scheduled, and its dispatch then returns before it (`rtc_peer_connection.cc` at 156.0.8078.47) |

That last one, measured. A lone connection closed after its `setLocalDescription(offer)` resolved kept its slot 9.5 s
later in 0 of 40 when closed in the same task, 40 and 36 of 40 one task later, 36 of 40 a `setTimeout` of 0 ms later,
1 of 40 two tasks later, and none 3 tasks or 1 ms later, or closed inside its `icegatheringstatechange` handler.
Made by a child frame's own class and closed one task later, 39 and 40 of 40 kept theirs, and 0 of 40 once that
frame was removed. Between two ends in one page, an answerer closed in the task that ended its signalling, candidates still passing: 30
and 36 of 40, and with both ends closed then, 10 and 33 of 80 connections after 5 minutes with a collection every
20 s; closed 5 ms later, none.

**At times the collection gives no slot back** although every connection was closed and dropped, and the next ones
give none either. The cause was not found. The platform's class to its refusal, then 1,500 through this one closed at
once in one loop: the retry was refused in 7 of 826 runs where the page had a subclass of its own in the platform
class's place, and in 0 of 60 where it had none. Connections open 2 s each met it in 2 of 16 runs on a busy machine.
In three such pages, two more buffer requests over 2 s freed nothing, and one collection asked for through the
debugger protocol (`HeapProfiler.collectGarbage`) then freed all 500. With V8's heap limit lowered to 512 MiB and
376 MiB of objects held it was 10 of 356 runs, one still refused 21 s and four requests later, and 0 of 31 with
Chrome's own limit. So a page treats a refused construction as one to make again later.

Not measured: Safari, Chromium on Android, and a 32 bit Chromium, where V8's longest buffer is 2 ** 31 - 1 bytes, so
nothing is collected and the refusal stands.

Where the context has no `RTCPeerConnection` (a worker, node) a construction throws `NotSupportedError`.

### `MediaSource`

The platform's class under its own name, from the root or from `@banou/ponyfill/media-source`, falling
back to `ManagedMediaSource` where `MediaSource` is absent (iPhone WebKit since iOS 17.1).

```ts
import { MediaSource } from '@banou/ponyfill'

if (MediaSource.isTypeSupported(mime)) {
  const source = new MediaSource()
}
```

Measured 2026-11-25 across Chrome 156, Firefox 157, and WebKit 26.5 in Playwright's container
(`https://rig.test/` origin):

| | Chrome 156 | Firefox 157 | WebKit 26.5 (Playwright) |
| --- | --- | --- | --- |
| `MediaSource` | present | present | present |
| `ManagedMediaSource` | absent | absent | present |
| `MediaSource.canConstructInDedicatedWorker` | `true` | absent | absent |
| `URL.createObjectURL(source)` opens `sourceopen` | yes | yes | yes (HTTPS origin) |

Measured 2026-12-23 with Safari in the simulators of Xcode 26.6, which decode with the Mac's hardware and have
no small memory:

| | iPhone 17 (iOS 26.5) | iPad A16 (iPadOS 26.5) |
| --- | --- | --- |
| `MediaSource` | **absent** | present |
| `ManagedMediaSource` | present | present |
| in a dedicated worker | `ManagedMediaSource` with its `handle`, `canConstructInDedicatedWorker` `true` | not measured |

`'streaming' in source` tells a caller that a `ManagedMediaSource` was constructed. What it does on the iPhone:

- **Attaching needs `video.disableRemotePlayback = true`** (or a secondary AirPlay `<source>`) before the source is
  assigned. Without it `sourceopen` never comes, by `src` as by `srcObject`, and there is no error.
- The start: `sourceopen` with `streaming` already `true`, `startstreaming`, the first append, `durationchange`,
  `loadedmetadata`, `updateend`. With every append `bufferedchange` comes before `updateend`. After the end one more
  `startstreaming` can come.
- `endstreaming` comes 30 to 32 s ahead of the playhead and `startstreaming` again at about 10 s. Appending on in
  spite of it (12 Mb/s) went to 68 s and 103 MB, and then threw `QuotaExceededError`.
- **It removes ranges behind the playhead by itself, and only `bufferedchange` tells, without an `updateend`:** 10.6 s
  after the page was hidden, and on a memory warning while playing.
- `isTypeSupported` in mp4 is `true` for avc1 with High and High 10, hvc1 with 8 and 10 bits, hev1, av01, dvh1.05,
  mp4v.20.9, mp4a.40.2 and .5, fLaC, ac-3, ec-3 and alac, and `false` for vp09, opus, flac in small letters, mp3,
  dtsc and every video/webm. `decodingInfo` says no to av01. **Both say yes to H.264 High 10, which then fails**
  with `MediaError` 3, `Media failed to decode`.
- **The turn in the head of a film is ignored** (the matrix in `tkhd`, as a phone held upright writes it). The same
  film is 1280x720 through a `ManagedMediaSource` and 720x1280 from its own file. WebKit 26.5 on a Mac does the same
  with `MediaSource`.

**In WebKit, a yes to AV1 is checked first.** WebKit answers `isTypeSupported` and `canPlayType` for what it can read, so
it says yes to AV1 on a machine that cannot decode it, and then no picture comes and no error: a stream stays at
`readyState` 1. Only `decodingInfo` tells the truth, and not at once. Measured 2026-12-25, two seconds of AV1 in an mp4:

| | AV1 decoder | `isTypeSupported` | `decodingInfo` | pictures |
| --- | --- | --- | --- | --- |
| Safari 27.2 and WebKit 26.5, macOS 26.7, M1 (virtual) | no | **`true`** | no | 0 of 60 |
| Safari on an iPhone 17 (iOS 26.5, simulator) | no | **`true`** | no | 0 of 60 |
| Safari on an iPad A16 (iPadOS 26.5, simulator) | no | `false` | no | - |
| WebKit 26.5, macOS 27.2, M6 | yes | `true` | yes | 60 of 60 |

So where `ManagedMediaSource` exists, which is WebKit alone, `decodingInfo` is asked once as the module loads, and
`isTypeSupported` says no to AV1 until it said yes. That took 1 to 8 ms, and 0.2 s where nothing had asked it before. It is
not asked about anything else: it says no to `video/webm; codecs="vp9"`, which plays.

Reads `globalThis.MediaSource ?? globalThis.ManagedMediaSource` dynamically on each call so test
stubs and runtime codec filters still apply. Where neither global exists, `isTypeSupported()` returns
`false` and `new MediaSource()` throws `NotSupportedError`. Because resolution is dynamic,
`MediaSource.prototype` is not the native prototype and subclassing `MediaSource` does not attach
subclass methods.

### `isUnheard`, `addBlackPicture`

In Firefox, a player drawing its own pictures can lose its playback clock on a computer with no sound
output. The video element receives only audio, so Firefox stops it with `OnMediaSinkAudioError`.
With a video track alongside the audio, the clock runs in silence.

```ts
import { addBlackPicture, isUnheard } from '@banou/ponyfill/black-picture'

// On a fresh, open MediaSource after isUnheard(previousError), if the player draws its own pictures.
const picture = addBlackPicture(source)
await Promise.all([appendAudioHeader(), picture.start()])
await Promise.all([appendAudio(segment), picture.cover(segment.start, segment.end)])
```

The player decides when to retry. `isUnheard(error)` returns false for an empty message or a different failure.
Add the track before appending any media. Give `cover` the start and end in seconds on the playback timeline,
including after seeks. It queues appends and skips ranges already covered. Wait for the last append before
`source.endOfStream()`. The track is black, 16 by 16 pixels, VP8 in WebM, with four frames per second.

Measured 2026-12-27 with two seconds of Opus audio. Firefox 153 with `media.cubeb.force_null_context`
failed on audio alone and reached the end with the extra track. Chromium 151 and WebKit 26.5 reached the
end either way. The track needs `video/webm; codecs="vp8"` and covers up to 0xffffffff milliseconds.

### `play`

`HTMLMediaElement.play()`, taking the media element first, from `@banou/ponyfill/media-source` only,
nudging a WebKit media clock that freezes after an initial seek overlaps buffered startup.

```ts
import { play } from '@banou/ponyfill/media-source'

await play(video)
```

Measured 2026-12-14 on macOS (`banou-mac`), headless and muted (`https://rig.test/` origin),
appending an init chunk and first 2 s fMP4 segment, calling `play()` and seeking while remaining
segments and `endOfStream()` append (Playwright macOS Firefox Nightly failed headless launch and was
not measured):

| case | Chromium 151 | WebKit 26.5 |
| --- | --- | --- |
| ordinary A/V HLS (`elst`, `0.267s`, `0.4s`, `2.0s`) | `0/24` stalled | `17/36` stalled (`readyState` 4) |
| ordinary A/V fMP4 without `elst` (`0.4s`, `2.0s`) | not measured | `14/24` stalled |
| video-only H.264 Main (`tiles.mp4`, `0.267s`, `0.4s`, `2.0s`) | `0/24` stalled | `19/36` stalled |
| video-only zero-start no-B-frames (`0.4s`, `2.0s`) | not measured | `17/24` stalled |
| `ManagedMediaSource` (`srcObject`, `tiles.mp4`, `0.4s`) | absent | `5/12` stalled (`7/12` in recovery run) |
| awaiting `seeked` before `play()` (`tiles.mp4`, `0.4s`) | `0/12` stalled | `0/12` stalled |
| with `play(video)` (`av-mse-sample`, `ManagedMediaSource`, `tiles.mp4`) | `18/18` pass (`0` post-resolve `seeking`) | `18/18` + `8/8` + `24/24` pass (`16` nudged on `tiles.mp4`, `0` post-resolve `seeking`) |

**Calls `media.play()` synchronously and keeps the resolve timing untouched.** Once `play()` resolves,
it checks `currentTime` at 150 ms and 300 ms if `readyState >= 3`, `!paused`, `!seeking`, `!ended`,
`playbackRate >= 0.25`, the document is visible, the source is unchanged, and `buffered` holds media
ahead. When the clock has not moved by 5 ms, a single `playbackRate = 0` then restore nudges the
pipeline without dispatching `seeking`. Pause, seek, abort, emptied, error, ended, or another
`play(media)` cancels the check at once.

Measured 2026-12-23 with Safari in the iPhone 17 simulator (iOS 26.5): the clock never froze there, with a jump
right before `play()` or without one (0 of 24). And this is when a `play()` with sound may start, unless
[`setMuted`](#setmuted) was called for the element, for which any press on the page counts:

- An element that was loaded or played inside a tap may start on its own later: 9 s after it, with another film, and
  moved within the page. One made outside a tap is refused with `NotAllowedError`.
- After the `ended` of an element that may, a new element may as well, if its source, `load()` or `play()` comes
  within 1 s (45 changes of film, no exception).

### `setMuted`

`HTMLMediaElement.muted`, set through a function that takes the element first, from `@banou/ponyfill/media-element` only, so
that in Safari too one press anywhere on the page lets scripts turn sound on.

```ts
import { setMuted } from '@banou/ponyfill/media-element'

const video = document.createElement('video')
setMuted(video, true)  // as the video is made: from here on a press counts for it
// later, in a script, with no press of its own
setMuted(video, false)
```

Measured 2026-12-26 with real presses: Safari 27.2 on a Mac, and in the simulator on an iPhone 17 (iOS 26.5 and 27.2) and an
iPad A16 (iPadOS 27.2), which all did the same. Chromium 151 and Firefox 153 had the rule for sound that people's browsers
have. A script turns on the sound of a silent video, 7 s after a press elsewhere on the page:

| the video | Safari | Safari with `setMuted` | Chromium, Firefox |
| --- | --- | --- | --- |
| played at the press | pauses | plays on | plays on |
| was empty then, and was filled and started later | pauses | plays on | plays on |
| was paused, and is started with sound | `NotAllowedError` | plays | plays |
| was made 1.3 s after the press | plays on | plays on | plays on |
| was made 7 s after the press | pauses | pauses | plays on |
| nobody pressed | pauses | pauses | pauses |

No error tells of the pause, only its event. So an app with two videos that hands the sound from one to the other sees the
second one stop. WebKit wants a press for the very element: that it is made, played or loaded, or its `muted` or `autoplay`
changed, within 5 s after one. From then on it never asks again.

**In WebKit the first call has the next press on the page, or one that is still fresh, count for that element.** Then `play()`
is called on one that plays, and on any other `muted` is turned over and back, which sends two `volumechange`. One with the
`autoplay` attribute has that turned over and back instead, since a change of `muted` would start it. Everywhere else only
`muted` is set. After that press `video.muted = false` works as well as `setMuted`.

- **Make the video before the press that should count for it.** One made long after the last press waits for another.
- A press inside a frame counts for the page in Chrome and Firefox. Here it does not, since the page does not see it.
- A silent video with `autoplay` that waits on an iPhone until it is in view no longer waits after that press (by WebKit's source).

### `borrowPress`

Let a video keep playing with sound in a Document Picture-in-Picture window. Call this in the opener,
once per video, before or after moving the video into the window. Keep the cleanup function for teardown.

```ts
import { borrowPress } from '@banou/ponyfill/media-element'

const detach = borrowPress(video)
// Keep using video.play(), video.muted and video.volume as usual.
pipWindow.addEventListener('pagehide', detach, { once: true })
```

Measured 2026-12-27 in fresh Chromium 151 and Firefox 153 windows with MediaSource videos. The click
that opens the window counts in the tab. The window itself has no activation yet.

| In the floating window before a click | Browser alone | With `borrowPress` |
| --- | --- | --- |
| Start a video with sound | `NotAllowedError` | plays |
| Unmute a playing video | pauses | plays on |
| Change the volume while playing | pauses | plays on |

For just that call the video goes back to the tab and returns to its place synchronously, even if
the call throws. The move can be observed by a DOM observer. After a press in the floating window
the video stays there. This applies only to the opener's own Document Picture-in-Picture window.

The helper leaves the video's own overrides alone. Repeated calls on the same video return the same
cleanup function. In a browser without this API (WebKit 26.5) both setup and cleanup do nothing.

### `requestFullscreen`, `exitFullscreen`, `fullscreenEnabled`, `fullscreenElement`

`Element.requestFullscreen()`, `Document.exitFullscreen()`, and state helpers, taking the target
document or element first, from `@banou/ponyfill/fullscreen` only, falling back to WebKit's `<video>`
presentation and fullscreen APIs where `document.fullscreenEnabled` is `false` (iPhone iOS Safari).

```ts
import {
  exitFullscreen,
  fullscreenElement,
  fullscreenEnabled,
  requestFullscreen,
} from '@banou/ponyfill/fullscreen'

if (fullscreenEnabled(document, element)) {
  await requestFullscreen(element)
}
const current = fullscreenElement(document, element)
await exitFullscreen(document, element)
```

Measured 2026-11-26, headless, across Chrome 156, Firefox 157, and WebKit 26.5 in Playwright's
container (`<video playsinline muted>`):

| | Chrome 156 | Firefox 157 | WebKit 26.5 (Playwright) |
| --- | --- | --- | --- |
| `document.fullscreenEnabled` | `true` | `true` | `true` |
| `Element.prototype.requestFullscreen` | present | present | present |
| `video.webkitSetPresentationMode` | absent | absent | absent |
| `video.webkitEnterFullscreen` / `webkitExitFullscreen` | absent | absent | present |
| `video.webkitDisplayingFullscreen` / `webkitSupportsFullscreen` | absent | absent | `false` before metadata, `true` support after |

Measured 2026-12-23 with Safari in the simulators of Xcode 26.6:

| | iPhone 17 (iOS 26.5) | iPad A16 (iPadOS 26.5) |
| --- | --- | --- |
| `document.fullscreenEnabled`, `webkitFullscreenEnabled` | absent | `true` |
| `Element.prototype.requestFullscreen` | absent | present |
| `video.webkitEnterFullscreen` | present | not measured |
| `document.pictureInPictureEnabled` | `false` (a real iPhone may differ) | `true` |

- On the iPhone only the `<video>` is shown, without the page around it. The lines of a text track made with
  `addTextTrack` come along, a CSS transform does not, and full screen ends when the element leaves the page.
- `webkitSupportsFullscreen` is `false` there until the metadata has come. Entering and leaving:
  `webkitpresentationmodechanged`, `webkitbeginfullscreen`, `webkitpresentationmodechanged`, `webkitendfullscreen`.
- On the iPad, Safari lays two buttons of its own over the page after a touch, at 20,32 and 80,32, each 60x47 px.
- `requestPictureInPicture()` opens only inside the tap itself. After waiting for another video's `loadedmetadata` it
  is a `NotAllowedError`.

Measured 2026-12-25 with Safari in the simulators of Xcode 26.5 and 27.2: Apple's own player, which an iPhone opens
for every video in full screen and an iPad for `video.requestFullscreen()`, pauses a playing video as it is closed.
The `pause` came, in ms from `webkitendfullscreen`:

| Closed by | iPhone 17 (iOS 26.5) | iPhone 17 (iOS 27.2) | iPad A16 (iPadOS 27.2) |
| --- | --- | --- | --- |
| its X | -28 to -1 | -4 to 0 | -1 to 0 |
| its X, if the video is started again at once | and 554 to 673 | and 591 to 781 | and 619 to 674 |
| a swipe | 299 to 397 | 372 to 540 | 403 to 624 |
| the page | 455 to 546 | 534 to 638, once 2788 | 548 to 826 |

So after `requestFullscreen(video)` a video that plays as this player is closed plays on in the page, as it does
everywhere else: 18 times of 18 after the X, 9 of 9 after a swipe, 6 of 6 when the page closed it. It stays paused
when it was paused in there or has ended, when the page pauses it before or in its own `webkitendfullscreen` listener,
when its tab was left (which closes the player too), and when it may play only in that player (an iPhone's `<video>`
without `playsinline`), since `play()` would open it again.

A video in picture in picture is not in full screen, although `webkitDisplayingFullscreen` is `true` there too (iPadOS
27.2, 2026-12-25), so `fullscreenElement` and `exitFullscreen` leave out what `webkitPresentationMode` calls that.

When `document.fullscreenEnabled || document.webkitFullscreenEnabled` is true, `requestFullscreen`
calls `element.requestFullscreen` (or `webkitRequestFullscreen`) synchronously and falls back to the
video APIs if that rejects or throws on a `<video>`; non-video elements without document fullscreen
reject with `NotSupportedError`. `fullscreenEnabled(doc, element?)` checks document fullscreen support
or whether `element` itself supports WebKit video fullscreen without probing an offscreen `<video>`.
`fullscreenElement(doc, fallbackElement?)` and `exitFullscreen(doc, fallbackElement?)` resolve and exit
active element fullscreen first, then WebKit video presentation or displaying fullscreen (including
an untracked `fallbackElement` inside a shadow root) before calling `doc.exitFullscreen()`, which would
otherwise reject when `document.fullscreenElement` is `null`.

### `showModal`

`showModal(dialog)` from `@banou/ponyfill/dialog` starts in the first control also where a part of the dialog scrolls.

What has the focus once a dialog is open that holds a heading and a part with `overflow-y: auto`, measured 2026-12-26
with Playwright's Chromium 151, Firefox 153 and WebKit 26.5 on macOS (Chromium 145 and 160 as 151):

| the part holds | and | Chromium | Firefox, WebKit |
| --- | --- | --- | --- |
| a form | fits | its first field | its first field |
| a form | scrolls | **the part** | its first field |
| text, with a button after the part | fits | the button | the button |
| text, with a button after the part | scrolls | **the part** | the button |
| text, and there is no control | scrolls | the part | the dialog |

So the same form takes what a person types in a high window and drops it in a low one. Chromium and WebKit also start
in what has `tabindex="-1"`, such as a heading, where Firefox goes on to the first control, as the specification says.

The pick is the first control that Tab reaches, in all three. An element with `autofocus` keeps the focus everywhere,
and where nothing in the dialog can take it, it stays where the browser put it. The part scrolls to that control, as in
Firefox and WebKit: a long text with a link at its end opens at its end, unless the part has `tabindex="-1" autofocus`.

### `onmousedown`

What a browser does by itself when somebody presses a button, a checkbox or a link: it gives it the focus. The handler
of that event for an element and all that stands in it, from `@banou/ponyfill/focus` only, for Safari on a Mac.

```ts
import { onmousedown } from '@banou/ponyfill/focus'

element.addEventListener('mousedown', onmousedown)
```

What has the focus after a press on something in an element with `tabindex="0"`, measured 2026-12-26 on macOS with
Playwright's Chromium 151 and 159, Firefox 153 and 159, and WebKit 26.5 and 27.2:

| pressed | Chromium, Firefox | WebKit |
| --- | --- | --- |
| `<button>`, `<a href>`, a checkbox, a radio button, a button, slider or file made with `<input>` | it | **the element around** |
| the words of a `<label>` for one of these | what they are for | **the element around** |
| any of these with a `tabindex` of its own | it | it |
| every other `<input>`, `<textarea>`, `<select>`, `<summary>` | it | it |

So what stands around, such as a text with a block of buttons in it, hears the keys that follow, and takes the press for
one of its own. On Linux Playwright's WebKit does as the other two, so a test there does not show it. An iPhone was not
measured.

**The pick is what Chromium and Firefox do.** WebKit wants the `tabindex` said out loud, so while somebody presses, the
control has the `0` that it has anyway, and WebKit does the rest: no ring shows, the page does not scroll, and where
another handler calls `preventDefault()` nothing gets the focus. The attribute goes with the end of the press, since
Safari would stop at the control with Tab otherwise, which is a setting of the person. In every other browser it does
nothing.

### `getActiveElement`

`document.activeElement`, taking the document as its first argument, from `@banou/ponyfill/focus` only, which names the
frame that has the keyboard, in Firefox too.

```ts
import { getActiveElement } from '@banou/ponyfill/focus'

const holder = getActiveElement(document)
```

A page holds two frames, `app` and `panel`. In each stand a field and two frames more, and each of the pages is a
website of its own. What the outer page names as active, measured 2027-01-01 with real presses on Linux, in Firefox 153
and 161 and in Chrome 158, when somebody goes

| from | to | Chrome | Firefox |
| --- | --- | --- | --- |
| the page itself | anything in `app` | `app` | `app` |
| a frame in `app` | the other one, or the field of `app` | `app` | **`<body>`** |
| anything in `app` | anything in `panel` | `panel` | `panel` |

Firefox goes on naming `<body>` until the keyboard leaves `app`, with `document.hasFocus()` true and without an event, so
it looks as if somebody had pressed beside everything. A card that gives the keyboard back when it closes then gives it
to nobody.

**The pick is the frame, as in Chrome.** Between the `blur` of the window and its next `focus`, `<body>` means the frame
that Firefox named last. That one is looked for each 100 ms, in Firefox alone and only while the page itself does not
have the keyboard. So it is known from the first call on: call it once as you make the frame, before somebody is in it.

What that loses: where the focus moves into another frame and within those 100 ms on inside of it, the answer is the frame
before. So it is for somebody who leaves `panel` by a press in a frame of `app`, if `app` takes the keyboard itself within
about 20 ms of it: `panel` was still named in 3 of 12 such presses in Firefox 161.

### `passFocus`

For a page that shows one frame and takes no keys itself, such as one between an app and a widget of another website: the
focus that this page gets goes on to its frame, for as long as the page stands. From `@banou/ponyfill/focus` only. It
returns what ends that.

```ts
import { passFocus } from '@banou/ponyfill/focus'

const stop = passFocus(window, frame)
```

`focus()` of the page around ends in the page between, and the keys are heard there and not in the frame. What becomes of
it once the page between gives it to the frame, measured 2026-12-31 and 2027-01-01 on Linux, headless, with Chromium 151,
Mozilla's Firefox 161 and Playwright's WebKit 26.5:

| when | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| in the `focus` event | **comes back, 72 of 72** | arrives | **comes back, 72 of 72** |
| a task later | arrives | **leaves the frame again, 15 of 60** | arrives |
| 50 ms later | arrives | arrives | arrives |
| again, while the frame still counts as focused | **stays there, every second time** | arrives | **stays there, every second time** |
| while the frame is empty | **ends in the page at the top, 68 of 68** | arrives | arrives |
| a second after the last press, below another website | arrives | arrives | **stays there until something is pressed there** |

Firefox brings `contentWindow.focus()` of another process in two messages, less than 10 ms apart, and the second takes
the focus out of the frame with no event. If the page around gives it before the page between has loaded, that one has it
with no `focus` event, in all three.

**The pick is 50 ms later, if the page between still has it then**, so a page around that takes it back at once keeps it.
In Firefox 10 ms were enough, 60 of 60, and the rest is for a slower machine. An empty frame gets it once its page is
there. What the page has at the call goes on too, and a key that comes there sends it on again, since that is the press
WebKit waits for. Tab stops where it did.

What that loses: a key within those 50 ms is heard in the page between, and so is the one that WebKit waits for. In
Firefox a page of another process that takes the focus and gives it back in one and the same task brings it there with no
event, 9 of 16, and there too the first key brings it on. A page around that takes the focus back 45 to 55 ms after it gave
it can lose it to the frame, in Chromium 17 of 60 and in Firefox 10 of 60, in WebKit none of 60. A frame whose `sandbox`
lacks `allow-same-origin` does not say that it is empty, and in Chromium loses the focus as above.

### `match`

`cache.match()`, taking the cache as its first argument, from `@banou/ponyfill/cache` only, for a service worker that
answers a page with what it finds.

```ts
import { match } from '@banou/ponyfill/cache'

const answer = async (request: Request) => await match(await caches.open('files'), request) ?? fetch(request)
addEventListener('fetch', event => event.respondWith(answer(event.request)))
```

Chromium can lose such an answer on its way, and the page's request ends with `net::ERR_ABORTED`. Measured 2027-01-01,
headless on Linux: six pages at a time load 40 scripts each, while four more go away in the middle of loading. How many
lost a script in Chromium 151:

| the worker looks up | `gc()` in it every 5 ms | every 100 ms | never |
| --- | --- | --- | --- |
| the address that the page asked for | **80 of 305** | **46 of 305** | **2 of 305** |
| the same one with a `#` at its end | 0 of 450 | | |

`caches.match(path, { cacheName })` loses them as well, 11 of 205 with `gc()` every 5 ms, and 0 of 205 with the `#`.
Chrome 158 does it too, 16 of 270 and 0 of 180. The page of fkn.app lost some in 5 of 402 starts there, with nobody
calling `gc()`. It takes several pages at a time: of 240 that loaded alone none lost any. Chromium reads a file ahead where
a worker looks up the very address that a page waits for, and a collection can end that reading. To hold on to the `Cache`
or to the answer does not prevent it.

**The pick is the same address with a `#` at its end**, in every engine. No cache compares that part, so what is found is
the same, and Chromium hands it over whole. The page of fkn.app started as fast: 170 ms in the middle, both ways, of 240
starts each.

### `put`

`cache.put()`, taking the cache as its first argument, from `@banou/ponyfill/cache` only, throwing `QuotaExceededError` on
every engine when there is no room for the whole body.

```ts
import { put } from '@banou/ponyfill/cache'

const kept = await put(cache, url, await fetch(url)).then(() => true, () => false)
```

Measured 2027-01-01, headless on Linux, on a site whose storage is full but for the room named here. What `cache.put()` says
of a body, and what `cache.match()` finds afterwards:

| room | the body | Firefox 153 | Chromium 151 |
| --- | --- | --- | --- |
| none | 1,000 to 60,000 bytes | **resolves**, 59 of 60, and keeps an **empty** answer | `QuotaExceededError`, nothing |
| none | 65,536 bytes and more | `NS_ERROR_FILE_NO_DEVICE_SPACE`, nothing | `QuotaExceededError`, nothing |
| 40,000 bytes | 60,000 bytes | **resolves**, 3 of 3, and keeps an **empty** answer | `QuotaExceededError`, nothing |
| 100,000 bytes | 130,000 bytes | **resolves**, 3 of 3, and keeps the **first 65,536 bytes** | `QuotaExceededError`, nothing |

Firefox writes 65,536 bytes at a time and the rest as it closes the file, and does not look at whether that last part found
room. What it kept stays when there is room again, and a service worker that answers from its cache then serves an empty
script for good: fkn.app showed an empty page on 13 of 16 starts after a release, and on 6 of 6 once there was room. A body
that is cut on its way is refused by both. Without any room Firefox refuses a `cache.delete()` too, with the same error, and
does it 200 ms later, 5 of 5.

**The pick is to read back what is kept.** Where it is shorter than what came, it is deleted, and so is what lay there
before, and the call throws the platform's own `QuotaExceededError`, as it does for Firefox's own name of it. The delete is
asked for again for a second, and its error is the one that is thrown when it never comes. Every other error passes through
untouched. What it costs: the body is read twice more. An answer that says nothing of its body, as one of `no-cors`, is not
checked. While it is read back, another `cache.match()` can still find the short one.

What it cannot prevent: Firefox goes back to an older state of its store where it is closed with little room, and a short
answer that was taken out lies there again. With about 100 KB of room 29 of 62 closings left fkn.app an empty page. A worker
that starts a page from its cache therefore counts an empty file as a missing one: then it was 0 of 56.

### `add`, `addAll`

`cache.add()` and `cache.addAll()`, taking the cache as their first argument, from `@banou/ponyfill/cache` only, keeping
every file whole or none of them, and throwing `QuotaExceededError` on every engine when there is no room for all.

```ts
import { addAll } from '@banou/ponyfill/cache'

addEventListener('install', event => event.waitUntil(caches.open(VERSION).then(cache => addAll(cache, FILES))))
```

Measured 2027-01-01, headless on Linux, on a site whose storage is full but for the room named here, with files of
3,000, 8,000, 15,000, 30,000 and 60,000 bytes. What `cache.addAll()` says of them, 10 times each, and what
`cache.match()` finds afterwards:

| room | Firefox 153 | Chromium 151 |
| --- | --- | --- |
| none | **resolves**, and keeps the first one and four **empty** ones | `QuotaExceededError`, nothing |
| 70,000 bytes | **resolves**, and keeps four and an **empty** one | `QuotaExceededError`, nothing |

For the reason that `put` has above. An app that fills its cache for a start without a network then starts with empty
files. Playwright's WebKit 26.5 took 4.7 GB and refused nothing, so what it does without room was not seen.

**The pick is all or nothing**, as in Chromium and in the specification. In Firefox the files are fetched here, and once
all have come whole, they are kept with `put`, one after the other. Where one finds no room, all are taken out again.
Every other engine gets the list as it is, and so does Firefox where the platform always refuses it: another method than
`GET`, another scheme than HTTP, or one file twice.

What that loses in Firefox: what lay there before goes as well where there is no room, and another `cache.match()` can
find some of the files while the rest is on its way in. 100 files of 20,000 bytes took 632 ms instead of 145.

### `convertToBlob`

`OffscreenCanvas.convertToBlob()`, taking the canvas as its first argument, from `@banou/ponyfill/canvas` only, which
keeps a photo small where the browser writes no WebP.

```ts
import { convertToBlob } from '@banou/ponyfill/canvas'

const blob = await convertToBlob(canvas, { type: 'image/webp', quality: 0.75 })
```

Three photos, 512 pixels on the longer side, asked for as above, measured 2026-12-26 on macOS with Playwright's Chromium
151, Firefox 153 and WebKit 26.5, and with the engine of Safari 27.2:

| photo | Chromium | Firefox | WebKit, Safari | their JPEG |
| --- | --- | --- | --- | --- |
| kodim05 | 41 KB | 40 KB | **a PNG of 408 KB** | 88 KB |
| kodim19 | 22 KB | 22 KB | **a PNG of 349 KB** | 57 KB |
| kodim23 | 13 KB | 13 KB | **a PNG of 327 KB** | 41 KB |

What a browser cannot write becomes a PNG, as the specification says. Nothing fails, and only the `type` of the answer
tells.

The pick is a JPEG of the same `quality`. It stays the PNG where a JPEG would lose what the WebP keeps: when any pixel is
see-through, and without a `quality` under 1, since Chromium and Firefox write a WebP that loses nothing for 1 (for none,
Chromium does too). So store it under the `type` of the answer, never under the one you asked for. The JPEG is in sRGB,
whatever the canvas is.

### `requestVideoFrameCallback`

`HTMLVideoElement.requestVideoFrameCallback()`, taking the video as its first argument, from
`@banou/ponyfill/video-rvfc` only, which also reports the picture a pause leaves on screen.
`cancelVideoFrameCallback(video, handle)` comes with it.

```ts
import { requestVideoFrameCallback } from '@banou/ponyfill/video-rvfc'

requestVideoFrameCallback(video, (now, { mediaTime }) => { /* ... */ })
```

Measured 2026-12-23 on macOS, headless and muted (Playwright's Firefox 153, Chromium 151 and WebKit
26.5), with a film whose pictures show their own number. How many pictures the last callback was
behind the one on screen after a pause:

| | Firefox | Chromium | WebKit |
| --- | --- | --- | --- |
| paused | 1, in 6 of 8 pauses | never | never |
| paused after the page was busy for 120 ms | 3 or 4, in all 8 | never | never |
| the callback asked for at the pause, 0.3 s after the last | 7 or 8, in all 6 | 6 or 7, in all 6 | 6 or 7, in all 6 |
| with the ponyfill | never | never | only the row above, as before |

The specification calls a waiting callback whenever a picture was shown since the last call, whether the
video still plays or not. A step to the next picture counts on that: from one picture too early it goes to
the one already on screen.

**On `pause` the waiting callbacks get the picture on screen, when it was not the last one reported.**
Firefox counts the pictures it has shown, and that count names it. On a busy computer the count or a report
comes late, so what most of the last ten reports say is taken, and a second look 100 ms after the pause can
bring one more callback. The time of a picture that was not reported is worked out from the others, so over a
gap in the film it is off. In Chromium the picture says its own time through a `VideoFrame`, so a video from
another origin without CORS stays as it is there. Its other metadata is that of the last report.

### `AbortSignal`

**In Safari a cancellation or deadline can miss a download or leave an event listener attached.** WebKit can collect
the signal returned by `AbortSignal.any()` while an operation still depends on it. Import the ponyfill when the caller
hands off the response or leaves the listener on a longer-lived target.

```ts
import { AbortSignal } from '@banou/ponyfill'

const response = await fetch(url, { signal: AbortSignal.any([cancel, AbortSignal.timeout(20_000)]) })
target.addEventListener('change', onChange, { signal: AbortSignal.any([cancel, done]) })
```

**Downloads.** Measured 2026-12-23 with Chromium 145, Firefox 146,
WebKit 26.0 and the WebKit of Safari 27.2, in a page and in a worker: a `fetch()` whose body still runs, started
by a function that has handed the response on.

| the signal | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| a controller's own, or `AbortSignal.timeout()` | stops it | stops it | stops it |
| `AbortSignal.any([cancel, AbortSignal.timeout(20_000)])` | stops it | stops it | goes on, and neither the cancel nor the deadline arrives |

**Event listeners.** On 2026-12-27, after garbage collection, listeners registered with the browser's own
`AbortSignal.any()` still fired after cancellation or timeout in Playwright's WebKit 26.5 and the engine of Safari
27.2. With the published 0.0.21, all 20 listeners fired before the abort and none afterwards in each case.
Chromium 151 and Firefox 153 removed all 20 with either implementation. A controller's own signal or a timeout
used directly worked in every engine.

**In WebKit `any()` adds a listener that does nothing,** which keeps the signal for as long as one of its
sources can abort. So a signal joined with one that lives as long as the page stays that long too, unless a
timeout is among them. Everything else is the platform's own class, `instanceof` included.

### `FinalizationRegistry`

The platform's own class, whose callbacks wait while the browser keeps the page for Back, so that Back brings it as it was
left.

```ts
import { FinalizationRegistry } from '@banou/ponyfill'

const registry = new FinalizationRegistry<() => void>(release => release())
registry.register(response, () => controller.abort())
```

**Chromium throws a stored page out as soon as script would run in it, and the callback of a registry is script, also one that
does nothing.** Back then loads the page anew, and what was on it is gone. The DevTools protocol names the reason
`JavaScriptExecution`, and nothing says whose script it was.

Measured 2027-01-01, headless on Linux, Chrome 158. A page registers 100 objects that nothing holds, goes to another page and
back, and the garbage is collected in between. How often of 10 Back brought it out of the store:

| the registry | |
| --- | --- |
| none | 10 |
| the platform's own | **0** |
| this one | 10 |

Nobody has to force the collection where a page leaves much behind: an app with a website in its frame, whose library cleans up
after each call, was thrown out 10 of 10 times on Chromium 151, and came back 12 of 12 with this registry in that library.

**The pick is a callback that runs later.** As the page goes away, its targets are taken out of the platform's registry, and
they are put back as it is shown again. The callback of one that went meanwhile runs after the next collection. In a worker
and in Node.js this is the platform's own.

What it does not promise is that Back keeps the page. Every registry on it has to be one of these, those of its libraries too,
and a browser has other reasons. Firefox and Safari were not measured, since Playwright's keep no page for Back.

### `fetch`

**In Safari a page that asks for a part of a file can get all of it.** Measured 2026-12-25, in a page and in a worker: a
request with a `Range` to another server, which redirects it. What comes depends on the page's service worker.

| the service worker | Chromium 159 | Firefox 159 | Safari 27.2 on a Mac, 26.5 and 27.2 on an iPhone (simulator) |
| --- | --- | --- | --- |
| none, or without a `fetch` handler | the part | the part | the part |
| has one, which does not answer this request | the part | the part | **the whole file, status 200** |
| has one, which answers with `fetch(event.request)` | the part | not measured | the part |

After a redirect WebKit puts back the headers it has saved, and on this way it has saved none. So a download that was cut
off begins again from its start. By its source it is so since Safari 13.1, and
[a repair is proposed](https://github.com/WebKit/WebKit/pull/86348).

```ts
import { fetch } from '@banou/ponyfill'

const rest = await fetch(url, { headers: { range: `bytes=${have}-` } })
```

**Where the answer shows that the range was lost, it is dropped and the final address is asked,** with the same headers
(without `Authorization` where the first and the final address are on different servers). If that one refuses, since it works
only once, the first address is asked again, and the whole file is the answer, as it is without this package. Only a
redirected 200 to a GET with a `Range` leads to that, and only in WebKit. Everything else is the platform's own call.

- **All other headers get lost in the same place,** an `Authorization` or the type of a POST among them, and no answer shows
  it. `XMLHttpRequest` loses them as well. Where they matter, ask the final address yourself.
- An app that reads many parts of one file asks the first answer's `url` for the others, so that only the first one takes
  three requests. That `url` is the final address, though the part says `redirected: false`, since it came without a redirect.
- A `<video>` plays and jumps as it should: it asks the final address by itself.
- **With a service worker of its own, an app can prevent most of this from Safari 27 on:** a static route, set in the
  `install` event, takes requests to other servers past the worker. Those that the app's own server sends on to another one
  still lose their headers, and Safari 26.5 does not know such routes.

  ```js
  event.addRoutes?.([{ condition: { not: { urlPattern: `${location.origin}/*` } }, source: 'network' }])
  ```

### `mapAsync`, `onSubmittedWorkDone`

`GPUBuffer.mapAsync()` and `GPUQueue.onSubmittedWorkDone()`, answered as soon as the graphics card is done,
from `@banou/ponyfill/webgpu`. A buffer does not say which device it belongs to, so its queue comes second.

```ts
import { mapAsync, onSubmittedWorkDone } from '@banou/ponyfill/webgpu'

await mapAsync(buffer, device.queue, GPUMapMode.READ)
await onSubmittedWorkDone(device.queue)
```

Measured 2026-12-25: milliseconds from a submission until its result is mapped, without and with the
ponyfill, in turns within one page, for three questions that keep a card busy for ever longer.

| | tiny | longer | long |
| --- | --- | --- | --- |
| Firefox 161, Linux, Radeon 890M | **100**, 2 | **101**, 35 | **303**, 190 |
| Firefox 153, macOS | **104**, 2 | **102**, 22 | **208**, 120 |
| Firefox 164 (Nightly), macOS | 0, 0 | 15, 15 | 113, 113 |
| Chrome 158, Linux, Radeon 890M | 3.2, 2.2 | 28, 28 | 164, 165 |
| Chromium 151, macOS | 0.4, 0.4 | 8, 8 | 71, 71 |
| WebKit 26.5, macOS | 0, 0 | 16, 16 | 114, 114 |

Firefox up to 163 looks whether the card is done when something is submitted, and otherwise ten times a
second. Firefox 164 waits on a thread of its own instead (bug 1870699). Chromium looks when a message for the
card arrives, 2 ms after the last one, and then every millisecond. Windows and phones were not measured.

**While an answer is awaited, the browser is made to look:** a millisecond after the latest wait began, and then
each time after another tenth of the time waited, with one timer for all waits of a queue. In Firefox that takes
an empty submission. Elsewhere it is another `onSubmittedWorkDone()`, since in Chromium many empty submissions
behind a long job stop the graphics process of the whole browser until the job is done (from 64 on macOS, where
it was measured, and from 32 on Windows by its source).

Take both functions from here when the order of their answers matters: in WebKit the platform's own
`onSubmittedWorkDone()` can overtake this `mapAsync`.

### `open`

`window.open()`, whose window stays the opener's on a phone that has the opened website installed.

```ts
import { open } from '@banou/ponyfill'

button.addEventListener('click', () => { const popup = open('https://site.test/sign-in', '_blank', 'popup') })
```

**Chrome on Android hands such a window to the installed app, and the opener loses it.** Measured 2026-12-31 with
Chromium 160 on Android 16, real taps, a page that opens a window at an address of another website, which was opened
by its icon before where it is installed:

| the opened website on the phone | `window.open(url)` | this function |
| --- | --- | --- |
| not installed | stays in Chrome, messages go both ways | the same |
| installed | **the app gets the address and Chrome closes the window: `closed` is `true`, no message ever comes** | stays in Chrome, messages go both ways |
| installed, and the page that opens it is that website itself | stays in Chrome, messages go both ways | the same |
| installed, and the caller runs inside the installed app | opens in that app, messages go both ways | the same |

It takes no switch in the phone's settings. Chrome 133 did this only where "Open supported links" was on for the app,
or on Android 11 and older, which have no such switch.

**On Chromium on Android the window opens blank and a form in it sends it on,** in the same press: Chrome hands no form
to an app. Every other browser gets the platform's own call, and so does a window opened with `noopener` or
`noreferrer`, which has no opener to lose. What to know:

- **A page with a `form-action` policy has to name the opened website in it, and each one it redirects to.** Where the
  form is refused, by that policy or by the sandbox of a frame without `allow-forms`, the window still gets there, but on
  such a phone it goes to the app.
- The opened page reads no `document.referrer`.
- The query is written anew as a form writes it: `+` for a space, CR LF for a line break, and a bare `?` where there was
  none.
- An address that answers with a redirect into the installed website still goes to the app.
- The window shows a blank page until the address answers.

Up to 0.0.24 the window got its address by `location.href`. Chrome keeps no such window since version 150.

## Measured, with nothing here to wrap it yet

With Safari in the iPhone 17 simulator (iOS 26.5), 2026-12-23:

- `video.volume = 0.3` reads 0.3 until the next task and 1 from then on, without a `volumechange`: only the phone's own
  buttons set the volume. `muted` works. A check that reads the volume back at once takes it for one that can be set.
- `navigator.locks.request()` in a `SharedWorker` that a frame of another site has started ends the whole page (5 of 5).
  In a dedicated worker, or in a frame of the same site, it works.
- An element that a script has focused matches `:focus-visible`, also when a finger came last.
- In a private tab `navigator.storage.getDirectory()` rejects with an `UnknownError`, while IndexedDB opens.

With Playwright's Chromium 151 and Firefox 153 on Linux, 2027-01-01:

- A `File` from OPFS that another tab saved over since it was opened can no longer be read, 40 of 40 in both, as the File API
  asks. Chromium says `NotReadableError`, and `NotFoundError` for one that was removed. Firefox says `AbortError` for both. A
  read that has begun goes on with the old content.

With Playwright's WebKit on macOS 27.2, 2026-12-25:

- A worker that posts itself the next message at the end of each one gets no timer at all until it stops: 2 beats of a
  `setInterval` of 50 ms in 2 s of such steps, and 41 or more in Chromium and Firefox. Ten times a second such a loop has
  to wait for a `setTimeout` of 0 instead. `scheduler.postTask` is no way out: it holds timers back in Firefox, and
  WebKit has none.

## Adding to it

If you hit something that behaves differently between engines, or differently from its own
specification, it goes here rather than into the app that found it. State what you measured, on what,
and when, and pin it with a test that fails when the workaround is removed.
