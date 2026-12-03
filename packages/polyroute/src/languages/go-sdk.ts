import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { robustRename } from "../rename.js";
import { runTool } from "./process.js";

/** The Go SDK whose generated bindings polyroute patches while it builds a route. */
export const GO_SDK_MODULE = "go.bytecodealliance.org/wasi";

const CLEANUP_CALL = "runtime.AddCleanup(";

// The shape wit-bindgen 0.62 generates for every owned resource in
// `go.bytecodealliance.org/wasi`. Each owned wrapper registers a cleanup that
// drops its handle once the wrapper is collected, and nothing ever cancels it,
// not even an explicit `Drop`. Go keeps a cleanup as a record on the
// wrapper's memory span, and each new record walks the span's list, so a
// request that creates and drops a few dozen resources pays for every record
// left behind by the requests before it.
const RESOURCE = new RegExp(
  [
    String.raw`type (?<type>\w+) struct \{`,
    String.raw`	handle \*witRuntime\.Handle`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) TakeHandle\(\) int32 \{`,
    String.raw`	return self\.handle\.Take\(\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) SetHandle\(handle int32\) \{`,
    String.raw`	self\.handle\.Set\(handle\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) Handle\(\) int32 \{`,
    String.raw`	return self\.handle\.Use\(\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) Drop\(\) \{`,
    String.raw`	handle := self\.handle\.TakeOrNil\(\)`,
    String.raw`	if handle != 0 \{`,
    String.raw`		(?<drop>\w+)\(handle\)`,
    String.raw`	\}`,
    String.raw`\}`,
    ``,
    String.raw`func \k<type>FromOwnHandle\(handleValue int32\) \*\k<type> \{`,
    String.raw`	handle := witRuntime\.MakeHandle\(handleValue\)`,
    String.raw`	value := &\k<type>\{handle\}`,
    String.raw`	runtime\.AddCleanup\(value, func\(_ int\) \{`,
    String.raw`		handleValue := handle\.TakeOrNil\(\)`,
    String.raw`		if handleValue != 0 \{`,
    String.raw`			\k<drop>\(handleValue\)`,
    String.raw`		\}`,
    String.raw`	\}, 0\)`,
    String.raw`	return value`,
    String.raw`\}`,
    ``,
    String.raw`func \k<type>FromBorrowHandle\(handleValue int32\) \*\k<type> \{`,
    String.raw`	handle := witRuntime\.MakeHandle\(handleValue\)`,
    String.raw`	return &\k<type>\{handle\}`,
    String.raw`\}`,
    ``,
  ].join("\n"),
  "g",
);

// The replacement keeps every method's behavior and adds two things:
//
// - A wrapper stops its cleanup when `Drop` or `TakeHandle` gives up its
//   handle, and `SetHandle` registers a new one for an owned wrapper that gets
//   a handle back. So a wrapper that owns a handle always has exactly one
//   cleanup, and one that doesn't has none.
// - The cleanup is a plain function that receives the handle, instead of a
//   closure that captures it.
function cancellableResource(type: string, drop: string): string {
  const cleanup = `cleanup${type}`;
  return `type ${type} struct {
	handle  *witRuntime.Handle
	cleanup runtime.Cleanup
	owned   bool
}

func (self *${type}) TakeHandle() int32 {
	value := self.handle.Take()
	self.cleanup.Stop()
	self.cleanup = runtime.Cleanup{}
	runtime.KeepAlive(self)
	return value
}

func (self *${type}) SetHandle(handle int32) {
	self.handle.Set(handle)
	if self.owned {
		self.cleanup = runtime.AddCleanup(self, ${cleanup}, self.handle)
	}
}

func (self *${type}) Handle() int32 {
	return self.handle.Use()
}

func (self *${type}) Drop() {
	handle := self.handle.TakeOrNil()
	self.cleanup.Stop()
	self.cleanup = runtime.Cleanup{}
	runtime.KeepAlive(self)
	if handle != 0 {
		${drop}(handle)
	}
}

func ${cleanup}(handle *witRuntime.Handle) {
	handleValue := handle.TakeOrNil()
	if handleValue != 0 {
		${drop}(handleValue)
	}
}

func ${type}FromOwnHandle(handleValue int32) *${type} {
	handle := witRuntime.MakeHandle(handleValue)
	value := &${type}{handle: handle, owned: true}
	value.cleanup = runtime.AddCleanup(value, ${cleanup}, handle)
	return value
}

func ${type}FromBorrowHandle(handleValue int32) *${type} {
	handle := witRuntime.MakeHandle(handleValue)
	return &${type}{handle: handle}
}
`;
}

export interface CleanupRewrite {
  source: string;
  /** Cleanup registrations in the original source. */
  registrations: number;
  /** Resources rewritten. Equal to `registrations` when every one matched. */
  rewritten: number;
}

/** Rewrites the owned resources in one generated bindings file. */
export function cancelResourceCleanups(source: string): CleanupRewrite {
  const registrations = source.split(CLEANUP_CALL).length - 1;
  let rewritten = 0;
  const patched = source.replace(RESOURCE, (...match) => {
    const { type, drop } = match.at(-1) as { type: string; drop: string };
    rewritten++;
    return cancellableResource(type, drop);
  });
  return { source: patched, registrations, rewritten };
}

/** The module with the SDK's `cabi_realloc`, which polyroute patches along with the SDK. */
export const GO_SDK_RUNTIME_MODULE = "go.bytecodealliance.org/pkg";
/** The version `go.bytecodealliance.org/wasi` at `GO_WASI_VERSION` requires. */
export const GO_SDK_RUNTIME_VERSION = "v0.4.1";

// The bindings for synchronous WASIp2 imports. Each call finishes before it
// returns, so the host never keeps a pointer into the guest past the call.
// WASIp3's streams and futures keep buffers across calls, so they keep pins.
const SYNC_IMPORT_BINDINGS = /^imports\/\w+_0_2_8_\w+\/wit_bindings\.go$/;
const CALL_PINNER = "\tpinner := &runtime.Pinner{}\n\tdefer pinner.Unpin()\n";

export interface HoldRewrite {
  source: string;
  /** Bindings that now hold their buffers instead of pinning them. */
  calls: number;
  /** Uses of `pinner` the rewrite doesn't recognize. Zero when every one matched. */
  unmatched: number;
}

/**
 * Makes each binding in one file of synchronous imports hold the memory it
 * shares with the host instead of pinning it. Pinning a Go object adds a
 * record to its memory span, and unpinning removes it. Go's collector doesn't
 * move heap objects, so keeping a buffer reachable is enough to keep it where
 * the host reads or writes it. See ADR 0029.
 */
export function holdHostBuffers(source: string): HoldRewrite {
  const calls = source.split(CALL_PINNER).length - 1;
  let patched = source
    .replaceAll(CALL_PINNER, "\twitRuntime.EnterImport()\n\tdefer witRuntime.LeaveImport()\n")
    .replaceAll("witRuntime.Allocate(pinner, ", "witRuntime.AllocateHeld(")
    .replace(/\bpinner\.Pin\((\w+)\)/g, "witRuntime.Hold(unsafe.Pointer($1))");
  const unmatched = patched.match(/\bpinner\b/g)?.length ?? 0;
  if (!/\bruntime\./.test(patched)) patched = patched.replace('\t"runtime"\n', "");
  return { source: patched, calls, unmatched };
}

const RUNTIME_FILE = "wit/runtime/runtime.go";
const ALLOCATE_RAW = "func allocateRaw(size, align uintptr) unsafe.Pointer {";
const REALLOC_ALLOCATE = "\t\tpointer := Allocate(&pinner, newSize, align)\n";

const HELD_ALLOCATIONS = `// polyroute: the WASIp2 bindings hold the memory they share with the host
// while any binding is in progress, instead of pinning each buffer. A binding
// that has returned refers to its buffers through the strings and slices it
// lifted, which keep them alive like any Go value. A binding that's still
// lifting may be parked by the collector while another one runs, so nothing is
// let go until none is in progress.
var importsInFlight int
var held []unsafe.Pointer

func EnterImport() {
	importsInFlight++
}

func LeaveImport() {
	importsInFlight--
	if importsInFlight == 0 {
		clear(held)
		held = held[:0]
	}
}

func AllocateHeld(size, align uintptr) unsafe.Pointer {
	pointer := allocateRaw(size, align)
	if pointer != nil {
		held = append(held, pointer)
	}
	return pointer
}

func Hold(pointer unsafe.Pointer) {
	held = append(held, pointer)
}

`;

// The host only calls `cabi_realloc` while a binding is in progress, except
// to pass arguments to an export. No WASIp2 export polyroute uses takes any
// that need memory, but one that did would keep the stock pin.
const HELD_REALLOC = `		var pointer unsafe.Pointer
		if importsInFlight > 0 {
			pointer = AllocateHeld(newSize, align)
		} else {
			pointer = Allocate(&pinner, newSize, align)
		}
`;

/** Makes the runtime's `cabi_realloc` hold what it allocates during a binding. */
export function holdReallocations(source: string): string | undefined {
  if (source.split(ALLOCATE_RAW).length !== 2 || source.split(REALLOC_ALLOCATE).length !== 2) {
    return undefined;
  }
  return source
    .replace(ALLOCATE_RAW, `${HELD_ALLOCATIONS}${ALLOCATE_RAW}`)
    .replace(REALLOC_ALLOCATE, HELD_REALLOC);
}

// `wasiToHTTPRequest` opens every request's body before the handler runs, and
// the deferred `Close` finishes it and reads its trailers after the handler
// returns. That's six host calls and three resources for each `GET` whose
// handler never reads a body. Requests whose method usually has none get a
// reader that opens the body on its first `Read` instead. See ADR 0030.
const OPEN_ON_READ: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    ['import (\n\t"fmt"\n\t"net/http"\n', 'import (\n\t"fmt"\n\t"io"\n\t"net/http"\n'],
    [
      `	body, trailers, err := newIncomingBodyTrailer(ir)
	if err != nil {
		switch method {
		case http.MethodGet,
			http.MethodHead,
			http.MethodDelete,
			http.MethodConnect,
			http.MethodOptions,
			http.MethodTrace:
		default:
			return nil, fmt.Errorf("failed to consume incoming request: %w", err)
		}
	}
`,
      `	// polyroute: a request whose method usually has no body gets a reader
	// that opens the body on its first read.
	var body io.ReadCloser
	var trailers http.Header
	switch method {
	case http.MethodGet,
		http.MethodHead,
		http.MethodDelete,
		http.MethodConnect,
		http.MethodOptions,
		http.MethodTrace:
		trailers = http.Header{}
		body = &inputStreamReader{consumer: ir, trailers: trailers, unopened: true}
	default:
		body, trailers, err = newIncomingBodyTrailer(ir)
		if err != nil {
			return nil, fmt.Errorf("failed to consume incoming request: %w", err)
		}
	}
`,
    ],
  ],
  "wasihttp/streams_p2.go": [
    [
      "\ttrailers    http.Header\n\ttrailerOnce sync.Once\n}\n",
      `	trailers    http.Header
	trailerOnce sync.Once
	unopened    bool
}

// polyroute: opens the body of a reader made with \`unopened\` on its first read.
func (r *inputStreamReader) open() bool {
	r.unopened = false
	consumeResult := r.consumer.Consume()
	if consumeResult.IsErr() {
		return false
	}
	body := consumeResult.Ok()
	streamResult := body.Stream()
	if streamResult.IsErr() {
		body.Drop()
		return false
	}
	r.body = body
	r.stream = streamResult.Ok()
	return true
}
`,
    ],
    [
      "func (r *inputStreamReader) Close() error {\n\tr.trailerOnce.Do(r.parseTrailers)\n",
      `func (r *inputStreamReader) Close() error {
	// polyroute: a body that was never opened, or was read to the end, has
	// nothing left to release.
	if r.stream == nil && r.body == nil {
		r.unopened = false
		return nil
	}
	r.trailerOnce.Do(r.parseTrailers)
`,
    ],
    [
      "func (r *inputStreamReader) Read(p []byte) (n int, err error) {\n\tpollable := r.stream.Subscribe()\n",
      `func (r *inputStreamReader) Read(p []byte) (n int, err error) {
	if r.unopened && !r.open() {
		return 0, io.EOF
	}
	if r.stream == nil {
		return 0, io.EOF
	}
	pollable := r.stream.Subscribe()
`,
    ],
  ],
};

// The SDK sends each `Write` to a response's stream right away, in pieces of at
// most 4,096 bytes, each with `blocking-write-and-flush`. `html/template` and
// `fmt.Fprintf` write a page a few bytes at a time, so a template with a
// 100-row table made hundreds of host calls. Neither runtime sends a response
// before its handler returns, so the writer holds writes until they add up to
// 64 KiB, or the handler returns, and sends them with `write`, as much at a
// time as `check-write` allows. See ADR 0034. These edits use `io`, which the
// `OPEN_ON_READ` edits import, so they're applied after those.
const BATCH_RESPONSE_WRITES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    [
      "\tstream      *streams.OutputStream\n\n\theaderOnce sync.Once\n",
      "\tstream      *streams.OutputStream\n\t// polyroute: bytes written but not sent to the stream yet.\n\tpending     []byte\n\n\theaderOnce sync.Once\n",
    ],
    [
      "\tbody := outgoingBody{stream: row.stream}\n\treturn body.Write(buf)\n}\n",
      `	// polyroute: holds small writes until they add up to responseWriteBatch
	// bytes, or the response is closed.
	if len(row.pending) == 0 && len(buf) >= responseWriteBatch {
		return row.send(buf)
	}
	row.pending = append(row.pending, buf...)
	if len(row.pending) >= responseWriteBatch {
		if _, err := row.sendPending(); err != nil {
			return 0, err
		}
	}
	return len(buf), nil
}

// polyroute: neither runtime sends a response before its handler returns, so
// up to this many bytes can wait in the writer.
const responseWriteBatch = 64 << 10

// polyroute: sends the bytes the writer is holding.
func (row *responseOutparamWriter) sendPending() (int, error) {
	n, err := row.send(row.pending)
	row.pending = row.pending[:0]
	return n, err
}

// polyroute: writes p with \`write\`, as much at a time as \`check-write\`
// allows. A last piece of up to 4,096 bytes, which is all most responses are,
// goes in one \`blocking-write-and-flush\`, which takes that much without a
// \`check-write\`. So does a piece \`check-write\` has no room for.
func (row *responseOutparamWriter) send(p []byte) (int, error) {
	written := 0
	for written < len(p) {
		if len(p)-written <= 4096 {
			if result := row.stream.BlockingWriteAndFlush(p[written:]); result.IsErr() {
				return written, responseWriteError(result.Err())
			}
			return len(p), nil
		}
		budget := row.stream.CheckWrite()
		if budget.IsErr() {
			return written, responseWriteError(budget.Err())
		}
		n := int(min(budget.Ok(), uint64(len(p)-written)))
		var result witTypes.Result[witTypes.Unit, streams.StreamError]
		if n == 0 {
			n = 4096
			result = row.stream.BlockingWriteAndFlush(p[written : written+n])
		} else {
			result = row.stream.Write(p[written : written+n])
		}
		if result.IsErr() {
			return written, responseWriteError(result.Err())
		}
		written += n
	}
	return written, nil
}

// polyroute: the error \`outgoingBody.Write\` returns for the same failure.
func responseWriteError(err streams.StreamError) error {
	if err.Tag() == streams.StreamError_Closed {
		return io.EOF
	}
	return fmt.Errorf("failed to write to response body's stream: %s", err.LastOperationFailed().ToDebugString())
}
`,
    ],
    [
      "\trow.stream.BlockingFlush()\n\trow.stream.Drop()\n\trow.stream = nil\n",
      `	// polyroute: sends what the writer still holds. If that fails, the body
	// is left unfinished, so the host doesn't send it short.
	_, err := row.sendPending()
	row.stream.BlockingFlush()
	row.stream.Drop()
	row.stream = nil
	if err != nil {
		return err
	}
`,
    ],
  ],
};

// When a handler returns without calling `Write` or `WriteHeader`, the SDK
// never sets the response, so the host has nothing to send. `net/http`, and the
// SDK's own WASIp3 server, send the handler's status and headers with an empty
// body. The edit runs only when the handler returns: a handler that panics
// still sends nothing. See ADR 0035.
const RESPOND_ON_RETURN: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/server_p2.go": [
    [
      "\thandlerFn(httpRes, httpReq)\n}\n",
      `	handlerFn(httpRes, httpReq)
	// polyroute: sends the status and headers if the handler wrote nothing.
	httpRes.headerOnce.Do(httpRes.reconcile)
}
`,
    ],
  ],
};

// The SDK clears the handler's header map once it sends the headers, and
// sends anything set in it afterward as trailers, which polyroute refuses, so
// a middleware that sets a header after the handler wrote failed the request.
// Like `net/http`, the map stays as it was, a header set afterward is ignored,
// and only keys the `Trailer` header declared, or that start with
// `http.TrailerPrefix`, are trailers. A response without trailers no longer
// makes an empty fields resource either. See ADR 0036.
const IGNORE_LATE_HEADERS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    ['\t"net/http"\n\t"sync"\n', '\t"net/http"\n\t"strings"\n\t"sync"\n'],
    [
      "\tstatuscode int\n}\n",
      "\tstatuscode int\n\n\t// polyroute: the trailers the `Trailer` header declared.\n\ttrailers []string\n}\n",
    ],
    [
      `	for key, vals := range row.httpHeaders {
		if result := row.wasiHeaders.Set(key, httpconv.FieldValues(vals)); result.IsErr() {
			return fmt.Errorf("failed to set header %s: %v", key, result.Err())
		}
	}

	// NOTE(lxf): once headers are written we clear them out so they can emit http trailers
	row.httpHeaders = http.Header{}

	return nil
`,
      `	for key, vals := range row.httpHeaders {
		// polyroute: a key with net/http's TrailerPrefix is a trailer.
		if strings.HasPrefix(key, http.TrailerPrefix) {
			continue
		}
		if result := row.wasiHeaders.Set(key, httpconv.FieldValues(vals)); result.IsErr() {
			return fmt.Errorf("failed to set header %s: %v", key, result.Err())
		}
	}

	// polyroute: like net/http, the handler's header map stays as it is, and
	// the trailers are the keys \`Trailer\` declares, as of now.
	for _, value := range row.httpHeaders["Trailer"] {
		for _, key := range strings.Split(value, ",") {
			if key = strings.Trim(key, " \\t"); key != "" {
				row.trailers = append(row.trailers, http.CanonicalHeaderKey(key))
			}
		}
	}

	return nil
`,
    ],
    [
      `	maybeTrailers := witTypes.None[*types.Fields]()
	wasiTrailers := types.MakeFields()
	for key, vals := range row.httpHeaders {
		if result := wasiTrailers.Set(key, httpconv.FieldValues(vals)); result.IsErr() {
			return fmt.Errorf("failed to set trailer %s: %v", key, result.Err())
		}
	}
	if len(row.httpHeaders) > 0 {
		maybeTrailers = witTypes.Some(wasiTrailers)
	}
`,
      `	// polyroute: sends only the trailers net/http would, and makes no fields
	// for a response without any.
	maybeTrailers := witTypes.None[*types.Fields]()
	if trailers := row.finalTrailers(); len(trailers) > 0 {
		wasiTrailers := types.MakeFields()
		for key, vals := range trailers {
			if result := wasiTrailers.Set(key, httpconv.FieldValues(vals)); result.IsErr() {
				return fmt.Errorf("failed to set trailer %s: %v", key, result.Err())
			}
		}
		maybeTrailers = witTypes.Some(wasiTrailers)
	}
`,
    ],
    [
      "// newResponseOutparamWriter takes a [types.ResponseOutparam] representing\n",
      `// polyroute: the trailers net/http's finalTrailers would send: keys with
// TrailerPrefix, and the keys \`Trailer\` declared.
func (row *responseOutparamWriter) finalTrailers() http.Header {
	var trailers http.Header
	for key, vals := range row.httpHeaders {
		if name, found := strings.CutPrefix(key, http.TrailerPrefix); found {
			if trailers == nil {
				trailers = http.Header{}
			}
			trailers[name] = vals
		}
	}
	for _, key := range row.trailers {
		for _, val := range row.httpHeaders[key] {
			if trailers == nil {
				trailers = http.Header{}
			}
			trailers.Add(key, val)
		}
	}
	return trailers
}

// newResponseOutparamWriter takes a [types.ResponseOutparam] representing
`,
    ],
  ],
};

// The SDK sends the status and headers at the first `Write` or `WriteHeader`,
// before any of the body, so a handler that set no content type sent none.
// `net/http` sends them with the first bytes of the body, and sniffs a content
// type from those bytes. Neither runtime sends a response before its handler
// returns, so the writer can wait for them too: `WriteHeader` fixes the status
// and a copy of the headers, and `start` sends them, with a sniffed content
// type, before the first bytes or when the handler returns. These edits change
// code the `IGNORE_LATE_HEADERS` and `RESPOND_ON_RETURN` edits add, so they're
// applied after those. See ADR 0037.
const SNIFF_CONTENT_TYPE: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    [
      "\ttrailers []string\n}\n",
      "\ttrailers []string\n\n\t// polyroute: whether the status is fixed, and the headers as they were then.\n\twroteHeader bool\n\tsentHeader  http.Header\n}\n",
    ],
    [
      `	// NOTE(lxf): If this is the first write, make sure we set the headers/statuscode
	row.headerOnce.Do(row.reconcile)
	if row.headerErr != nil {
`,
      `	// polyroute: the first write fixes the status and headers, which go out
	// with the first bytes of the body.
	if !row.wroteHeader {
		row.WriteHeader(http.StatusOK)
	}
	if row.headerErr != nil {
`,
    ],
    [
      "func (row *responseOutparamWriter) send(p []byte) (int, error) {\n",
      "func (row *responseOutparamWriter) send(p []byte) (int, error) {\n\tif err := row.start(p); err != nil {\n\t\treturn 0, err\n\t}\n",
    ],
    [
      `	row.headerOnce.Do(func() {
		row.statuscode = statusCode
		row.reconcile()
	})
}
`,
      `	// polyroute: like net/http, the first call fixes the status and the
	// headers. If there's no content type to sniff, they're sent now, as
	// before. Otherwise start sends a copy with the first bytes of the body.
	if row.wroteHeader {
		return
	}
	row.wroteHeader = true
	row.statuscode = statusCode
	if !row.mightSniff() {
		row.sentHeader = row.httpHeaders
		row.headerOnce.Do(row.reconcile)
		return
	}
	row.sentHeader = row.httpHeaders.Clone()
}

// polyroute: whether net/http would sniff a content type for this response,
// given a body.
func (row *responseOutparamWriter) mightSniff() bool {
	_, haveType := row.httpHeaders["Content-Type"]
	return !haveType && bodyAllowedForStatus(row.statuscode) &&
		row.httpHeaders.Get("Content-Encoding") == "" && row.httpHeaders.Get("Transfer-Encoding") == ""
}

// polyroute: sends the status and headers, once. p is the start of the body.
// Like net/http, a handler that set no content type gets one sniffed from it.
func (row *responseOutparamWriter) start(p []byte) error {
	if !row.wroteHeader {
		row.WriteHeader(http.StatusOK)
	}
	row.headerOnce.Do(func() {
		// WriteHeader already sent the headers unless they might need this.
		if len(p) > 0 {
			row.sentHeader.Set("Content-Type", http.DetectContentType(p))
		}
		row.reconcile()
	})
	return row.headerErr
}

// polyroute: net/http's bodyAllowedForStatus.
func bodyAllowedForStatus(status int) bool {
	switch {
	case status >= 100 && status <= 199:
		return false
	case status == http.StatusNoContent, status == http.StatusNotModified:
		return false
	}
	return true
}
`,
    ],
    [
      "\tfor key, vals := range row.httpHeaders {\n\t\t// polyroute: a key with net/http's TrailerPrefix is a trailer.\n",
      "\tfor key, vals := range row.sentHeader {\n\t\t// polyroute: a key with net/http's TrailerPrefix is a trailer.\n",
    ],
    [
      '\tfor _, value := range row.httpHeaders["Trailer"] {\n',
      '\tfor _, value := range row.sentHeader["Trailer"] {\n',
    ],
  ],
  "wasihttp/server_p2.go": [
    [
      "\t// polyroute: sends the status and headers if the handler wrote nothing.\n\thttpRes.headerOnce.Do(httpRes.reconcile)\n",
      "\t// polyroute: sends the status and headers if the writer hasn't yet, with\n\t// the bytes it holds.\n\thttpRes.start(httpRes.pending)\n",
    ],
  ],
};

// `net/http` sends a 1xx status other than 101 as an informational response
// and keeps going: the handler still picks the final status. The SDK made it
// the final status, which both runtimes refuse, so a handler that sent
// `103 Early Hints` failed. Neither runtime can send an informational response,
// so the writer skips it. These edits change code the `SNIFF_CONTENT_TYPE`
// edits add, so they're applied after those. See ADR 0038.
const SKIP_INFORMATIONAL: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    [
      "\tif row.wroteHeader {\n\t\treturn\n\t}\n\trow.wroteHeader = true\n",
      "\t// polyroute: neither runtime can send an informational response, so\n\t// one is skipped, and the handler still picks the final status.\n\tif statusCode >= 100 && statusCode <= 199 && statusCode != http.StatusSwitchingProtocols {\n\t\treturn\n\t}\n\tif row.wroteHeader {\n\t\treturn\n\t}\n\trow.wroteHeader = true\n",
    ],
  ],
};

// The SDK builds a request's URL from its authority and path, so `r.URL`
// has a scheme and host, and leaves `ContentLength` at 0 even when the
// request says how long its body is. `net/http`'s server parses the URL from
// the request target alone, and takes `ContentLength` from `Content-Length`,
// or -1 when a request that can have a body doesn't say. The import edit
// expects the `strings` import `IGNORE_LATE_HEADERS` adds. See ADR 0039.
// The SDK also failed every request whose method it has no constant for,
// such as `PURGE` or a lowercase `patch`, where `net/http` hands the handler
// any method as it's spelled. See ADR 0046.
const REQUEST_FIELDS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    ['\t"net/http"\n\t"strings"\n', '\t"net/http"\n\t"strconv"\n\t"strings"\n'],
    [
      "\treq.Host = authority\n\treq.URL.Host = authority\n\treq.RequestURI = pathWithQuery\n",
      `	req.Host = authority
	req.RequestURI = pathWithQuery
	// polyroute: like net/http's server, the URL holds only the request
	// target, and ContentLength comes from Content-Length. A request that can
	// have a body but doesn't say how long it is gets -1, unknown.
	req.URL.Scheme = ""
	req.URL.Host = ""
	if length, err := strconv.ParseInt(req.Header.Get("Content-Length"), 10, 64); err == nil && length >= 0 {
		req.ContentLength = length
	} else {
		switch method {
		case http.MethodGet,
			http.MethodHead,
			http.MethodDelete,
			http.MethodConnect,
			http.MethodOptions,
			http.MethodTrace:
		default:
			req.ContentLength = -1
		}
	}
`,
    ],
    [
      "\tcase types.Method_Other:\n\t\tother := m.Other()\n\t\treturn other, fmt.Errorf(\"unknown http method '%s'\", other)\n",
      "\tcase types.Method_Other:\n\t\t// polyroute: like net/http's server, any method the host accepts\n\t\t// reaches the handler as it's spelled.\n\t\treturn m.Other(), nil\n",
    ],
  ],
};

// The SDK drops two errors a handler can't see. It ignores the result of
// setting the status, so a status the host refuses went out as 200. And when
// the host refuses a header, such as `Connection`, it returns the error from
// `Write`, which handlers rarely check, and never sends a response, so the
// request failed as if the handler hadn't responded. Like `net/http`,
// `WriteHeader` now panics for a code outside 100 to 999. A header the host
// refuses answers the request with an `internal-error` that names it. See
// ADR 0044.
const REFUSED_RESPONSES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "wasihttp/adapter_p2.go": [
    [
      "func (row *responseOutparamWriter) WriteHeader(statusCode int) {\n",
      `func (row *responseOutparamWriter) WriteHeader(statusCode int) {
	// polyroute: net/http's checkWriteHeaderCode.
	if statusCode < 100 || statusCode > 999 {
		panic(fmt.Sprintf("invalid WriteHeader code %v", statusCode))
	}
`,
    ],
    [
      '\t\t\treturn fmt.Errorf("failed to set header %s: %v", key, result.Err())\n',
      '\t\t\treturn fmt.Errorf("can\'t send the header %s: %s", key, headerErrorReason(result.Err()))\n',
    ],
    [
      "\tif row.headerErr = row.reconcileHeaders(); row.headerErr != nil {\n\t\treturn\n\t}\n",
      `	if row.headerErr = row.reconcileHeaders(); row.headerErr != nil {
		// polyroute: the response can't be sent, and handlers rarely check
		// the error Write returns, so the host gets it instead.
		message := witTypes.Some(row.headerErr.Error())
		result := witTypes.Err[*types.OutgoingResponse](types.MakeErrorCodeInternalError(message))
		types.ResponseOutparamSet(row.outparam, result)
		return
	}
`,
    ],
    [
      "// newResponseOutparamWriter takes a [types.ResponseOutparam] representing\n",
      `// polyroute: why the host refused a header.
func headerErrorReason(err types.HeaderError) string {
	switch err.Tag() {
	case types.HeaderError_InvalidSyntax:
		return "its name or value isn't valid"
	case types.HeaderError_Forbidden:
		return "routes can't set it"
	}
	return "it can't be set now"
}

// newResponseOutparamWriter takes a [types.ResponseOutparam] representing
`,
    ],
  ],
};

/**
 * Makes one of the SDK's `net/http` adapter files open a request body only when
 * the handler reads it. Returns `undefined` for a file the rewrite doesn't
 * cover, or one where any of its edits doesn't match exactly once.
 */
export function openRequestBodiesOnRead(name: string, source: string): string | undefined {
  return applyEdits(OPEN_ON_READ[name], source);
}

/**
 * Makes the SDK's `net/http` response writer send its writes in batches.
 * Returns `undefined` for a file the rewrite doesn't cover, or one where any
 * of its edits doesn't match exactly once.
 */
export function batchResponseWrites(name: string, source: string): string | undefined {
  return applyEdits(BATCH_RESPONSE_WRITES[name], source);
}

/**
 * Makes the SDK's `net/http` response writer send a response when the handler
 * returns without writing. Returns `undefined` for a file the rewrite doesn't
 * cover, or one where its edit doesn't match exactly once.
 */
export function respondOnReturn(name: string, source: string): string | undefined {
  return applyEdits(RESPOND_ON_RETURN[name], source);
}

/**
 * Makes the SDK's `net/http` response writer keep the handler's headers and
 * send only declared trailers. Returns `undefined` for a file the rewrite
 * doesn't cover, or one where any of its edits doesn't match exactly once.
 */
export function ignoreLateHeaders(name: string, source: string): string | undefined {
  return applyEdits(IGNORE_LATE_HEADERS[name], source);
}

/**
 * Makes the SDK's `net/http` response writer send the status and headers with
 * the first bytes of the body, and sniff a content type from them. Returns
 * `undefined` for a file the rewrite doesn't cover, or one where any of its
 * edits doesn't match exactly once.
 */
export function sniffContentType(name: string, source: string): string | undefined {
  return applyEdits(SNIFF_CONTENT_TYPE[name], source);
}

/**
 * Makes the SDK's `net/http` response writer skip an informational status.
 * Returns `undefined` for a file the rewrite doesn't cover, or one where its
 * edit doesn't match exactly once.
 */
export function skipInformational(name: string, source: string): string | undefined {
  return applyEdits(SKIP_INFORMATIONAL[name], source);
}

/**
 * Makes the SDK fill in a request's URL and `ContentLength` the way
 * `net/http`'s server does. Returns `undefined` for a file the rewrite doesn't
 * cover, or one where any of its edits doesn't match exactly once.
 */
export function fillRequestFields(name: string, source: string): string | undefined {
  return applyEdits(REQUEST_FIELDS[name], source);
}

/**
 * Makes the SDK's `net/http` response writer fail a response the host refuses
 * instead of sending another one. Returns `undefined` for a file the rewrite
 * doesn't cover, or one where any of its edits doesn't match exactly once.
 */
export function failRefusedResponses(name: string, source: string): string | undefined {
  return applyEdits(REFUSED_RESPONSES[name], source);
}

function applyEdits(
  edits: readonly (readonly [string, string])[] | undefined,
  source: string,
): string | undefined {
  if (edits === undefined) return undefined;
  let patched = source;
  for (const [from, to] of edits) {
    if (patched.split(from).length !== 2) return undefined;
    patched = patched.replace(from, () => to);
  }
  return patched;
}

/**
 * SHA-256 over the files of `go.bytecodealliance.org/wasi` at
 * `GO_WASI_VERSION` that the rewrites change, before and after them. Both are
 * taken over each file's slash-separated path in the module and its contents,
 * in path order. A module that doesn't hash to the first isn't patched, and a
 * rewrite that doesn't hash to the second isn't used.
 */
export const GO_SDK_BINDINGS_DIGEST =
  "7d4bdcd764d9e4b9aebafcbdf1276f27d927b9ac8daf57d2f1b82867aa802a66";
export const GO_SDK_PATCHED_DIGEST =
  "434876b2a466c422b42391dde3e96b5446a107c3e405be78f55aea3e286c354c";

/** The same pair for `wit/runtime/runtime.go` in `GO_SDK_RUNTIME_MODULE`. */
export const GO_SDK_RUNTIME_DIGEST =
  "64a5b9596b3dce88068e3b525808a455f993d9533fb33531dc4009521947dd37";
export const GO_SDK_RUNTIME_PATCHED_DIGEST =
  "13781ab34e099c5434eba1b9dc9c6a2824008dbea3106d111650a929e4da188a";
/** The patched runtime for a TinyGo build. See {@link rewriteGoRuntimeForTinyGo}. */
export const GO_SDK_RUNTIME_TINYGO_DIGEST =
  "feb1e7741ca53b68913f0630a3822df28ca4a45a1af53f55da304b900c18d3c3";

/** The compiler a Go route builds with. */
export type GoCompiler = "go" | "tinygo";

export function digestFiles(files: ReadonlyMap<string, string>): string {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    hash.update(name).update("\0").update(files.get(name)!).update("\0");
  }
  return hash.digest("hex");
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listFiles(path.join(dir, entry.name), name)));
    else if (entry.isFile()) files.push(name);
  }
  return files;
}

/**
 * Reads the module's bindings files that register cleanups or pin memory for
 * synchronous imports, and the `net/http` adapter files the edit tables cover,
 * and rewrites them.
 */
export async function rewriteGoSdk(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const original = new Map<string, string>();
  const patched = new Map<string, string>();
  for (const name of await listFiles(moduleDir)) {
    if (!name.endsWith(".go")) continue;
    const source = await readFile(path.join(moduleDir, ...name.split("/")), "utf8");
    const cleans = source.includes(CLEANUP_CALL);
    const pins = SYNC_IMPORT_BINDINGS.test(name) && /\bpinner\b/.test(source);
    const reads = Object.hasOwn(OPEN_ON_READ, name);
    const batches = Object.hasOwn(BATCH_RESPONSE_WRITES, name);
    const responds = Object.hasOwn(RESPOND_ON_RETURN, name);
    const lates = Object.hasOwn(IGNORE_LATE_HEADERS, name);
    const sniffs = Object.hasOwn(SNIFF_CONTENT_TYPE, name);
    const informs = Object.hasOwn(SKIP_INFORMATIONAL, name);
    const fills = Object.hasOwn(REQUEST_FIELDS, name);
    const refuses = Object.hasOwn(REFUSED_RESPONSES, name);
    const edits = reads || batches || responds || lates || sniffs || informs || fills || refuses;
    if (!cleans && !pins && !edits) continue;
    original.set(name, source);
    let rewritten = source;
    if (reads) {
      const rewrite = openRequestBodiesOnRead(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` reads request bodies in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (batches) {
      const rewrite = batchResponseWrites(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` writes responses in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (responds) {
      const rewrite = respondOnReturn(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` calls the handler in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (lates) {
      const rewrite = ignoreLateHeaders(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` sends headers and trailers in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (sniffs) {
      const rewrite = sniffContentType(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` sends the status and headers in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (informs) {
      const rewrite = skipInformational(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` sets the status in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (fills) {
      const rewrite = fillRequestFields(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` builds requests in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (refuses) {
      const rewrite = failRefusedResponses(name, rewritten);
      if (rewrite === undefined) {
        return {
          files: patched,
          reason: `\`${name}\` handles refused statuses and headers in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite;
    }
    if (cleans) {
      const rewrite = cancelResourceCleanups(rewritten);
      if (rewrite.rewritten !== rewrite.registrations) {
        return { files: patched, reason: `\`${name}\` has a cleanup the rewrite doesn't match` };
      }
      rewritten = rewrite.source;
    }
    if (pins) {
      const rewrite = holdHostBuffers(rewritten);
      if (rewrite.unmatched !== 0) {
        return {
          files: patched,
          reason: `\`${name}\` pins memory in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite.source;
    }
    patched.set(name, rewritten);
  }
  if (digestFiles(original) !== GO_SDK_BINDINGS_DIGEST) {
    return { files: patched, reason: "the module's bindings aren't the ones polyroute knows" };
  }
  if (digestFiles(patched) !== GO_SDK_PATCHED_DIGEST) {
    return { files: patched, reason: "the rewrite didn't produce the expected bindings" };
  }
  return { files: patched };
}

/** Reads the runtime module's `cabi_realloc` file and rewrites it. */
export async function rewriteGoRuntime(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const files = new Map<string, string>();
  const file = path.join(moduleDir, ...RUNTIME_FILE.split("/"));
  if (!existsSync(file)) return { files, reason: `the runtime module has no \`${RUNTIME_FILE}\`` };
  const source = await readFile(file, "utf8");
  if (digestFiles(new Map([[RUNTIME_FILE, source]])) !== GO_SDK_RUNTIME_DIGEST) {
    return { files, reason: "the runtime module isn't the one polyroute knows" };
  }
  const rewritten = holdReallocations(source);
  if (rewritten === undefined) return { files, reason: "the runtime rewrite doesn't match" };
  files.set(RUNTIME_FILE, rewritten);
  if (digestFiles(files) !== GO_SDK_RUNTIME_PATCHED_DIGEST) {
    return { files, reason: "the runtime rewrite didn't produce the expected file" };
  }
  return { files };
}

// Where the stock `cabi_realloc` begins. Everything from here to the end of
// the file is the export and the runtime internals only it links.
const REALLOC_SECTION =
  "// NB: `cabi_realloc` may be called before the Go runtime has been initialized,";

const TINYGO_REALLOC = `// polyroute: TinyGo's runtime exports \`cabi_realloc\` itself and keeps what it
// allocates until \`free\`, and it has no \`procPin\` for the stock export to
// link. Its collector doesn't move objects, so there's nothing to unpin.
func Unpin() {}
`;

/**
 * The same rewrite for a TinyGo build, without the module's `cabi_realloc`.
 * Both exports would land in the same module.
 */
export async function rewriteGoRuntimeForTinyGo(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const { files, reason } = await rewriteGoRuntime(moduleDir);
  if (reason !== undefined) return { files, reason };
  const [shared, realloc, ...rest] = files.get(RUNTIME_FILE)!.split(REALLOC_SECTION);
  if (shared === undefined || realloc === undefined || rest.length > 0) {
    return { files, reason: "the runtime rewrite for TinyGo doesn't match" };
  }
  files.set(RUNTIME_FILE, `${shared}${TINYGO_REALLOC}`);
  if (digestFiles(files) !== GO_SDK_RUNTIME_TINYGO_DIGEST) {
    return { files, reason: "the runtime rewrite for TinyGo didn't produce the expected file" };
  }
  return { files };
}

const COMPLETE = ".polyroute-complete";

/** Copies a directory tree, leaving every file writable. */
export async function copyModule(from: string, to: string): Promise<void> {
  for (const name of await listFiles(from)) {
    const target = path.join(to, ...name.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(from, ...name.split("/")), target);
    // The module cache is read-only, and the copy must stay removable.
    await chmod(target, 0o644);
  }
}

/**
 * Returns a patched copy of the SDK in `cacheDir`, writing it first if it
 * isn't there yet, or the reason it can't patch this module.
 */
export function preparePatchedGoSdk(
  moduleDir: string,
  cacheDir: string,
): Promise<{ dir: string } | { reason: string }> {
  const dir = path.join(cacheDir, "go", "sdk", GO_SDK_PATCHED_DIGEST.slice(0, 16));
  return preparePatchedModule(moduleDir, dir, rewriteGoSdk);
}

/** The same for the runtime module the SDK depends on. */
export function preparePatchedGoRuntime(
  moduleDir: string,
  cacheDir: string,
  compiler: GoCompiler = "go",
): Promise<{ dir: string } | { reason: string }> {
  const digest =
    compiler === "tinygo" ? GO_SDK_RUNTIME_TINYGO_DIGEST : GO_SDK_RUNTIME_PATCHED_DIGEST;
  const dir = path.join(cacheDir, "go", "runtime", digest.slice(0, 16));
  return preparePatchedModule(
    moduleDir,
    dir,
    compiler === "tinygo" ? rewriteGoRuntimeForTinyGo : rewriteGoRuntime,
  );
}

async function preparePatchedModule(
  moduleDir: string,
  dir: string,
  rewrite: (moduleDir: string) => Promise<{ files: Map<string, string>; reason?: string }>,
): Promise<{ dir: string } | { reason: string }> {
  if (existsSync(path.join(dir, COMPLETE))) return { dir };
  const { files, reason } = await rewrite(moduleDir);
  if (reason !== undefined) return { reason };
  await writeCacheDirectory(dir, async (staging) => {
    await copyModule(moduleDir, staging);
    for (const [name, source] of files) {
      await writeFile(path.join(staging, ...name.split("/")), source);
    }
  });
  return { dir };
}

/**
 * Writes a directory in polyroute's cache once, with `fill`, unless it's
 * already complete. Another build may write the same directory at once, so
 * each fills its own and moves it into place.
 */
export async function writeCacheDirectory(
  dir: string,
  fill: (staging: string) => Promise<void>,
): Promise<void> {
  if (existsSync(path.join(dir, COMPLETE))) return;
  const staging = `${dir}.${randomUUID()}`;
  try {
    await mkdir(staging, { recursive: true });
    await fill(staging);
    await writeFile(path.join(staging, COMPLETE), "");
    await mkdir(path.dirname(dir), { recursive: true });
    await robustRename(staging, dir).catch((error: NodeJS.ErrnoException) => {
      if (!existsSync(path.join(dir, COMPLETE))) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Whether `GOFLAGS` already chooses a go.mod, which the patch would override. */
export function goflagsSetModfile(goflags: string | undefined): boolean {
  return goflags !== undefined && /(?:^|\s)['"]?--?modfile(?:=|\s|['"]?$)/.test(goflags);
}

// Go splits GOFLAGS on spaces but honors single and double quotes.
export function appendGoflag(goflags: string | undefined, flag: string): string | undefined {
  let entry = flag;
  if (/[\s'"]/.test(flag)) {
    if (!flag.includes("'")) entry = `'${flag}'`;
    else if (!flag.includes('"')) entry = `"${flag}"`;
    else return undefined;
  }
  return goflags === undefined || goflags.trim() === "" ? entry : `${goflags} ${entry}`;
}

export type GoSdkPatch =
  | {
      patched: true;
      env: { GOFLAGS: string };
      /** The patched copy of the SDK the build uses. */
      sdkDir: string;
      dispose(): Promise<void>;
    }
  | { patched: false; reason: string };

export interface GoSdkPatchInput {
  /** The route's module root. */
  routeDir: string;
  /** Where the temporary go.mod goes. */
  workDir: string;
  /** polyroute's cache directory, which keeps the patched SDK. */
  cacheDir: string;
  /** The SDK version the patch is for. */
  version: string;
  /** The `TOOLCHAIN_MISSING` message for when `go` isn't on PATH. */
  missing: string;
  /** Defaults to the process's `GOFLAGS`. */
  goflags?: string | undefined;
  /** Defaults to `"go"`. A TinyGo build gets a runtime without `cabi_realloc`. */
  compiler?: GoCompiler | undefined;
}

interface GoModule {
  Version?: string;
  Dir?: string;
  Replace?: unknown;
}

async function findModule(
  routeDir: string,
  name: string,
  version: string,
  missing: string,
): Promise<{ dir: string } | { reason: string }> {
  const listed = await runTool("go", ["list", "-m", "-json", name], { cwd: routeDir, missing });
  if (listed.exitCode !== 0) return { reason: `the route doesn't use ${name}` };
  const module = JSON.parse(listed.stdout) as GoModule;
  if (module.Replace != null) return { reason: `go.mod replaces ${name}` };
  if (module.Version !== version || module.Dir === undefined) {
    return { reason: `the route uses ${name} ${module.Version}` };
  }
  return { dir: module.Dir };
}

/**
 * Builds the route against the patched SDK and its patched runtime module
 * through a copy of its go.mod that replaces both, passed with `-modfile`. The
 * route's own files aren't changed. The SDK's bindings call the patched
 * runtime, so both are patched or neither is. Anything other than the pinned
 * versions, used straight from the module cache, builds as is.
 */
export async function prepareGoSdkPatch({
  routeDir,
  workDir,
  cacheDir,
  version,
  missing,
  goflags = process.env.GOFLAGS,
  compiler = "go",
}: GoSdkPatchInput): Promise<GoSdkPatch> {
  if (goflagsSetModfile(goflags)) return { patched: false, reason: "GOFLAGS sets -modfile" };
  if (existsSync(path.join(routeDir, "vendor"))) {
    return { patched: false, reason: "the route vendors its modules" };
  }
  const sdkModule = await findModule(routeDir, GO_SDK_MODULE, version, missing);
  if ("reason" in sdkModule) return { patched: false, reason: sdkModule.reason };
  const runtimeModule = await findModule(
    routeDir,
    GO_SDK_RUNTIME_MODULE,
    GO_SDK_RUNTIME_VERSION,
    missing,
  );
  if ("reason" in runtimeModule) return { patched: false, reason: runtimeModule.reason };

  const sdk = await preparePatchedGoSdk(sdkModule.dir, cacheDir);
  if ("reason" in sdk) return { patched: false, reason: sdk.reason };
  const runtime = await preparePatchedGoRuntime(runtimeModule.dir, cacheDir, compiler);
  if ("reason" in runtime) return { patched: false, reason: runtime.reason };

  const modfile = path.join(workDir, `route-${randomUUID()}.mod`);
  const sumfile = `${modfile.slice(0, -".mod".length)}.sum`;
  const GOFLAGS = appendGoflag(goflags, `-modfile=${modfile}`);
  if (GOFLAGS === undefined)
    return { patched: false, reason: "the cache path has both quote marks" };
  const goMod = await readFile(path.join(routeDir, "go.mod"), "utf8");
  // A quoted path is valid go.mod syntax on every platform, Windows included.
  await writeFile(
    modfile,
    `${goMod.trimEnd()}\n\nreplace ${GO_SDK_MODULE} => ${JSON.stringify(sdk.dir)}\n\nreplace ${GO_SDK_RUNTIME_MODULE} => ${JSON.stringify(runtime.dir)}\n`,
  );
  const goSum = path.join(routeDir, "go.sum");
  if (existsSync(goSum)) await copyFile(goSum, sumfile);
  return {
    patched: true,
    env: { GOFLAGS },
    sdkDir: sdk.dir,
    dispose: async () => {
      await rm(modfile, { force: true });
      await rm(sumfile, { force: true });
    },
  };
}
