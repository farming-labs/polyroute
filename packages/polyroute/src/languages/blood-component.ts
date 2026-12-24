import { componentEmbed, componentNew } from "@bytecodealliance/jco-transpile/wasm-tools";

// Blood links a core module, and its `extern service` names an import only by
// symbol, so every import arrives as `env.<symbol>`. The component model finds an
// interface's functions by module and field name. These tables map one to the
// other, and `linkBloodModule` rewrites the names. The signatures are already the
// canonical ABI's: see `blood/entry/entry.blood`.

/** The version of the WIT in `wit/deps`, which names the interfaces a component imports. */
const WASI = "0.2.12";
const TYPES = `wasi:http/types@${WASI}`;
const STREAMS = `wasi:io/streams@${WASI}`;

const IMPORTS: Readonly<Record<string, readonly [module: string, name: string]>> = {
  polyroute_request_method: [TYPES, "[method]incoming-request.method"],
  polyroute_request_path_with_query: [TYPES, "[method]incoming-request.path-with-query"],
  polyroute_request_headers: [TYPES, "[method]incoming-request.headers"],
  polyroute_request_consume: [TYPES, "[method]incoming-request.consume"],
  polyroute_request_drop: [TYPES, "[resource-drop]incoming-request"],
  polyroute_fields_get: [TYPES, "[method]fields.get"],
  polyroute_fields_entries: [TYPES, "[method]fields.entries"],
  polyroute_fields_new: [TYPES, "[constructor]fields"],
  polyroute_fields_append: [TYPES, "[method]fields.append"],
  polyroute_fields_from_list: [TYPES, "[static]fields.from-list"],
  polyroute_fields_drop: [TYPES, "[resource-drop]fields"],
  polyroute_incoming_body_stream: [TYPES, "[method]incoming-body.stream"],
  polyroute_incoming_body_drop: [TYPES, "[resource-drop]incoming-body"],
  polyroute_response_new: [TYPES, "[constructor]outgoing-response"],
  polyroute_response_set_status_code: [TYPES, "[method]outgoing-response.set-status-code"],
  polyroute_response_body: [TYPES, "[method]outgoing-response.body"],
  polyroute_response_drop: [TYPES, "[resource-drop]outgoing-response"],
  polyroute_response_outparam_set: [TYPES, "[static]response-outparam.set"],
  polyroute_outgoing_body_write: [TYPES, "[method]outgoing-body.write"],
  polyroute_outgoing_body_finish: [TYPES, "[static]outgoing-body.finish"],
  polyroute_input_stream_blocking_read: [STREAMS, "[method]input-stream.blocking-read"],
  polyroute_input_stream_drop: [STREAMS, "[resource-drop]input-stream"],
  polyroute_output_stream_check_write: [STREAMS, "[method]output-stream.check-write"],
  polyroute_output_stream_write: [STREAMS, "[method]output-stream.write"],
  polyroute_output_stream_blocking_write_and_flush: [
    STREAMS,
    "[method]output-stream.blocking-write-and-flush",
  ],
  polyroute_output_stream_blocking_flush: [STREAMS, "[method]output-stream.blocking-flush"],
  polyroute_output_stream_subscribe: [STREAMS, "[method]output-stream.subscribe"],
  polyroute_output_stream_drop: [STREAMS, "[resource-drop]output-stream"],
  polyroute_pollable_block: [`wasi:io/poll@${WASI}`, "[method]pollable.block"],
  polyroute_pollable_drop: [`wasi:io/poll@${WASI}`, "[resource-drop]pollable"],
  polyroute_error_drop: [`wasi:io/error@${WASI}`, "[resource-drop]error"],
  polyroute_get_stdout: [`wasi:cli/stdout@${WASI}`, "get-stdout"],
  polyroute_get_stderr: [`wasi:cli/stderr@${WASI}`, "get-stderr"],
};

const EXPORTS: Readonly<Record<string, string>> = {
  memory: "memory",
  polyroute_handle: `wasi:http/incoming-handler@${WASI}#handle`,
  polyroute_realloc: "cabi_realloc",
  // Runs when the component is instantiated.
  __wasm_call_ctors: "_initialize",
};

const PREAMBLE = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const IMPORT_SECTION = 2;
const EXPORT_SECTION = 7;

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

class Reader {
  offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.bytes.length;
  }

  byte(): number {
    const byte = this.bytes[this.offset++];
    if (byte === undefined) throw new Error("The module ends in the middle of a section.");
    return byte;
  }

  u32(): number {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("The module has an integer that's too long.");
  }

  take(length: number): Uint8Array {
    const end = this.offset + length;
    if (end > this.bytes.length) throw new Error("The module ends in the middle of a section.");
    const bytes = this.bytes.subarray(this.offset, end);
    this.offset = end;
    return bytes;
  }

  name(): string {
    return decoder.decode(this.take(this.u32()));
  }
}

class Writer {
  readonly bytes: number[] = [];

  byte(value: number): void {
    this.bytes.push(value);
  }

  u32(value: number): void {
    let rest = value;
    do {
      const low = rest % 128;
      rest = Math.floor(rest / 128);
      this.bytes.push(rest === 0 ? low : low | 0x80);
    } while (rest !== 0);
  }

  append(bytes: Iterable<number>): void {
    for (const byte of bytes) this.bytes.push(byte);
  }

  name(value: string): void {
    const encoded = encoder.encode(value);
    this.u32(encoded.length);
    this.append(encoded);
  }
}

/**
 * Renames a Blood module's imports and exports to the ones `wit-component`
 * looks for, and leaves out the exports a component has no use for. Throws for
 * an import that isn't polyroute's.
 */
export function linkBloodModule(module: Uint8Array): Uint8Array {
  if (PREAMBLE.some((byte, index) => module[index] !== byte)) {
    throw new Error("It isn't a core WebAssembly module.");
  }
  const reader = new Reader(module);
  const parts: Uint8Array[] = [reader.take(PREAMBLE.length)];
  while (!reader.done) {
    const start = reader.offset;
    const id = reader.byte();
    const body = reader.take(reader.u32());
    const section =
      id === IMPORT_SECTION
        ? renameImports(body)
        : id === EXPORT_SECTION
          ? renameExports(body)
          : undefined;
    if (section === undefined) {
      parts.push(module.subarray(start, reader.offset));
      continue;
    }
    const writer = new Writer();
    writer.byte(id);
    writer.u32(section.length);
    writer.append(section);
    parts.push(Uint8Array.from(writer.bytes));
  }
  return Buffer.concat(parts);
}

function renameImports(section: Uint8Array): number[] {
  const reader = new Reader(section);
  const writer = new Writer();
  const count = reader.u32();
  writer.u32(count);
  const unknown: string[] = [];
  for (let index = 0; index < count; index++) {
    const module = reader.name();
    const name = reader.name();
    const target = module === "env" && Object.hasOwn(IMPORTS, name) ? IMPORTS[name] : undefined;
    const kind = reader.byte();
    if (target === undefined || kind !== 0x00) {
      unknown.push(`\`${name}\``);
      // Only a function's descriptor is a lone index, so there's no reading on past the others.
      if (kind !== 0x00) break;
    }
    writer.name(target?.[0] ?? module);
    writer.name(target?.[1] ?? name);
    writer.byte(kind);
    writer.u32(reader.u32());
  }
  if (unknown.length > 0) {
    throw new Error(
      `It imports ${unknown.join(", ")}, which nothing provides. A route can't call C functions or the operating system.`,
    );
  }
  return writer.bytes;
}

function renameExports(section: Uint8Array): number[] {
  const reader = new Reader(section);
  const entries = new Writer();
  const count = reader.u32();
  let kept = 0;
  for (let index = 0; index < count; index++) {
    const name = reader.name();
    const kind = reader.byte();
    const item = reader.u32();
    const target = Object.hasOwn(EXPORTS, name) ? EXPORTS[name] : undefined;
    if (target === undefined) continue;
    kept++;
    entries.name(target);
    entries.byte(kind);
    entries.u32(item);
  }
  const writer = new Writer();
  writer.u32(kept);
  writer.append(entries.bytes);
  return writer.bytes;
}

/** Wraps a Blood core module as a component for `world`, with the `wasm-tools` jco ships. */
export async function createBloodComponent(
  module: Uint8Array,
  witDir: string,
  world: string,
): Promise<Uint8Array> {
  const embedded = await componentEmbed({
    binary: linkBloodModule(module),
    witPath: process.platform === "win32" ? `//?/${witDir}` : witDir,
    world,
  });
  return componentNew(embedded, []);
}
