package main

import (
	"fmt"
	"net/http"

	"go.bytecodealliance.org/wasi/wasihttp"
)

func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		// Starts a goroutine, which TinyGo's `-scheduler=none` doesn't allow.
		done := make(chan string)
		go func() { done <- "from a goroutine" }()
		fmt.Fprint(w, <-done)
	})
}

func main() {}
