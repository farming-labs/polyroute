package main

import (
	"fmt"
	"io"
	"net/http"
	"strconv"

	"go.bytecodealliance.org/wasi/wasihttp"
)

func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.URL.Query().Has("silent") {
			// Sets a header and returns without writing anything.
			w.Header().Set("x-served-by", "go")
			return
		}
		if r.URL.Query().Has("panic") {
			w.Header().Set("x-served-by", "go")
			panic("the handler panicked")
		}
		if r.URL.Query().Has("reuse") {
			// Each write reuses the memory the one before it wrote from.
			line := make([]byte, 0, 32)
			for index := range 3 {
				line = fmt.Appendf(line[:0], "write %d\n", index)
				w.Write(line)
			}
			return
		}
		if query := r.URL.Query(); query.Has("pieces") {
			// Writes `pieces` pieces of `size` bytes, then one of `tail` bytes,
			// all from one buffer. Byte i of the body is i % 251.
			pieces, _ := strconv.Atoi(query.Get("pieces"))
			size, _ := strconv.Atoi(query.Get("size"))
			tail, _ := strconv.Atoi(query.Get("tail"))
			buffer := make([]byte, max(size, tail))
			offset := 0
			write := func(length int) {
				for index := range length {
					buffer[index] = byte((offset + index) % 251)
				}
				offset += length
				w.Write(buffer[:length])
			}
			for range pieces {
				write(size)
			}
			if tail > 0 {
				write(tail)
			}
			return
		}
		greeting := r.Header.Get("x-greeting")
		if greeting == "" {
			greeting = "none"
		}
		w.Header().Set("content-type", "text/plain; charset=utf-8")
		w.Header().Set("x-served-by", "go")
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
		}
		fmt.Fprintf(w, "method=%s\npath=%s\ngreeting=%s\n%s\nbody=%s\n",
			r.Method, r.URL.RequestURI(), greeting, greet(), body)
	})
}

func main() {}
