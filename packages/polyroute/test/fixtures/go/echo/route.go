package main

import (
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.bytecodealliance.org/wasi/wasihttp"
)

func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.URL.Query().Has("fields") {
			// What net/http's server fills in: the URL holds only the request
			// target, and ContentLength comes from Content-Length.
			fmt.Fprintf(w, "url=%s scheme=%q urlhost=%q host=%s length=%d body=%s",
				r.URL, r.URL.Scheme, r.URL.Host, r.Host, r.ContentLength, body)
			return
		}
		if r.URL.Query().Has("serve") {
			// Answers HEAD with the length of the body it doesn't send, and
			// handles ranges and conditional requests.
			http.ServeContent(w, r, "hello.txt", time.Unix(1700000000, 0), strings.NewReader("hello world"))
			return
		}
		if r.URL.Query().Has("silent") {
			// Sets a header and returns without writing anything.
			w.Header().Set("x-served-by", "go")
			return
		}
		if r.URL.Query().Has("refused") {
			// The host can't send a hop-by-hop header.
			w.Header().Set("Connection", "close")
			w.Write([]byte("ok"))
			return
		}
		if code, err := strconv.Atoi(r.URL.Query().Get("status")); err == nil {
			// net/http sends any status from 100 to 999.
			w.WriteHeader(code)
			w.Write([]byte("ok"))
			return
		}
		if code, err := strconv.Atoi(r.URL.Query().Get("informational")); err == nil {
			// net/http sends a 1xx status other than 101 as an informational
			// response and keeps going, with the header map as it is.
			w.Header().Set("link", "</a.css>; rel=preload")
			w.WriteHeader(code)
			if r.URL.Query().Has("then") {
				w.WriteHeader(http.StatusCreated)
			}
			w.Write([]byte("ok"))
			return
		}
		if kind := r.URL.Query().Get("sniff"); kind != "" {
			// net/http sniffs a content type from the first bytes of the body
			// when the handler sets none.
			switch kind {
			case "html":
				w.Write([]byte("<"))
				w.Write([]byte("!doctype html><p>hi"))
			case "png":
				w.Write(append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 70000)...))
			case "set":
				w.Header().Set("content-type", "application/x-custom")
				w.Write([]byte("<html>"))
			case "suppressed":
				w.Header()["Content-Type"] = nil
				w.Write([]byte("<html>"))
			case "encoded":
				w.Header().Set("content-encoding", "identity")
				w.Write([]byte("<html>"))
			case "no-content":
				w.WriteHeader(http.StatusNoContent)
			case "empty":
				w.WriteHeader(http.StatusAccepted)
			case "snapshot":
				w.Header().Set("x-before", "1")
				w.WriteHeader(http.StatusCreated)
				w.Header().Set("x-after", "1")
				w.Header().Set("content-type", "text/csv")
				w.Write([]byte("a,b"))
			}
			return
		}
		if r.URL.Query().Has("late") {
			// net/http sends the headers as they were at the first write, and
			// ignores a header set afterward that isn't a declared trailer.
			w.Header().Set("x-early", "kept")
			w.Write([]byte("early="))
			w.Header().Set("x-late", "1")
			w.Write([]byte(w.Header().Get("x-early")))
			return
		}
		if r.URL.Query().Has("trailer") {
			w.Header().Set("trailer", "x-checksum")
			w.Write([]byte("ok"))
			w.Header().Set("x-checksum", "abc")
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
