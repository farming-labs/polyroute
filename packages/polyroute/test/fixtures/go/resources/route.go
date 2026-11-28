package main

import (
	"fmt"
	"net/http"
	"runtime"

	types "go.bytecodealliance.org/wasi/imports/wasi_http_0_2_8_types"
	"go.bytecodealliance.org/wasi/wasihttp"
)

// Each request handles 64 owned resources one way, collects garbage, and
// answers with the handle of a new resource. Handles are reused once dropped,
// so the answer stays small only while every resource is dropped exactly once.
func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		for range 64 {
			fields := types.MakeFields()
			switch r.URL.Query().Get("op") {
			case "drop":
				fields.Drop()
				fields.Drop()
			case "restore":
				fields.SetHandle(fields.TakeHandle())
			case "transfer":
				types.FieldsFromOwnHandle(fields.TakeHandle()).Drop()
			case "transfer-forget":
				types.FieldsFromOwnHandle(fields.TakeHandle())
			case "borrow":
				types.FieldsFromBorrowHandle(fields.Handle())
				fields.Drop()
			}
		}
		runtime.GC()
		for range 16 {
			runtime.Gosched()
		}
		probe := types.MakeFields()
		fmt.Fprint(w, probe.Handle())
		probe.Drop()
	})
}

func main() {}
