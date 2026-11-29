package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"runtime"

	types "go.bytecodealliance.org/wasi/imports/wasi_http_0_2_8_types"
	"go.bytecodealliance.org/wasi/wasihttp"
)

var (
	requests int
	// kept points into memory the host filled during the first request's
	// fields.entries call. want is a copy, so the route can tell whether that
	// memory was freed and reused.
	kept     []byte
	keptName string
	want     []byte
)

// Each request reads its body, keeps nothing from it, collects garbage, and
// answers with the request count, the live heap, and whether the bytes kept
// from the first request are still intact.
func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if kept == nil {
			value := make([]byte, 256)
			for index := range value {
				value[index] = 'a' + body[index]%26
			}
			fields := types.MakeFields()
			if fields.Append("x-kept", value).IsErr() {
				panic("fields.append refused the value")
			}
			entries := fields.Entries()
			fields.Drop()
			kept, keptName, want = entries[0].F1, entries[0].F0, bytes.Clone(entries[0].F1)
		}
		runtime.GC()
		var stats runtime.MemStats
		runtime.ReadMemStats(&stats)
		intact := keptName == "x-kept" && bytes.Equal(kept, want)
		fmt.Fprintf(w, `{"requests":%d,"heap":%d,"bytes":%d,"intact":%t}`, requests, stats.HeapAlloc, len(body), intact)
	})
}

func main() {}
