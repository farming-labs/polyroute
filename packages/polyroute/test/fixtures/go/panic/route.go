package main

import (
	"net/http"

	"go.bytecodealliance.org/wasi/wasihttp"
)

func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("deep") {
			deep(10)
		}
		panic("fixture route panicked on purpose")
	})
}

// deep panics below enough frames that the stack trace is longer than the
// stderr a trap error keeps.
//
//go:noinline
func deep(depth int) {
	if depth == 0 {
		panic("fixture route panicked deep on purpose")
	}
	deep(depth - 1)
}

func main() {}
