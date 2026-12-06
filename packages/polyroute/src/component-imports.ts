// polyroute transpiles a route that sends requests with JSPI and other routes
// without it, so it needs a component's imports before it picks jco's options,
// and jco reports them only after a transpile. This reads the names a component
// imports from its binary instead: the entries of the import sections at its
// top level, in the component model's binary format. It returns `undefined` for
// anything it doesn't recognize, and polyroute then transpiles to find out.
// https://github.com/WebAssembly/component-model/blob/main/design/mvp/Binary.md

// The magic number, the version, and the layer that marks a component.
const PREAMBLE = [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];
const IMPORT_SECTION = 10;
const PLAIN_NAME = 0x00;
const CORE_SORT = 0x00;
const CORE_MODULE = 0x11;
const FUNC = 0x01;
const TYPE = 0x03;
const COMPONENT = 0x04;
const INSTANCE = 0x05;
const TYPE_EQ = 0x00;
const TYPE_SUB_RESOURCE = 0x01;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Reader {
  constructor(
    private readonly bytes: Uint8Array,
    public offset: number,
    public end: number,
  ) {}

  byte(): number | undefined {
    return this.offset < this.end ? this.bytes[this.offset++] : undefined;
  }

  u32(): number | undefined {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      if (byte === undefined) return undefined;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value <= 0xffff_ffff ? value : undefined;
    }
    return undefined;
  }

  name(): string | undefined {
    const length = this.u32();
    if (length === undefined || length > this.end - this.offset) return undefined;
    const start = this.offset;
    this.offset += length;
    try {
      return decoder.decode(this.bytes.subarray(start, this.offset));
    } catch {
      return undefined;
    }
  }
}

/** The names a component imports, or `undefined` when it can't tell. */
export function componentImports(bytes: Uint8Array): string[] | undefined {
  if (PREAMBLE.some((byte, index) => bytes[index] !== byte)) return undefined;
  const reader = new Reader(bytes, PREAMBLE.length, bytes.length);
  const names: string[] = [];
  while (reader.offset < bytes.length) {
    reader.end = bytes.length;
    const id = reader.byte();
    const size = reader.u32();
    if (id === undefined || size === undefined || size > bytes.length - reader.offset) {
      return undefined;
    }
    const next = reader.offset + size;
    if (id === IMPORT_SECTION) {
      reader.end = next;
      const count = reader.u32();
      if (count === undefined) return undefined;
      for (let index = 0; index < count; index++) {
        const name = reader.byte() === PLAIN_NAME ? reader.name() : undefined;
        if (name === undefined || !skipExternDesc(reader)) return undefined;
        names.push(name);
      }
      if (reader.offset !== next) return undefined;
    }
    reader.offset = next;
  }
  return names;
}

function skipExternDesc(reader: Reader): boolean {
  switch (reader.byte()) {
    case CORE_SORT:
      return reader.byte() === CORE_MODULE && reader.u32() !== undefined;
    case FUNC:
    case COMPONENT:
    case INSTANCE:
      return reader.u32() !== undefined;
    case TYPE: {
      const bound = reader.byte();
      if (bound === TYPE_SUB_RESOURCE) return true;
      return bound === TYPE_EQ && reader.u32() !== undefined;
    }
    default:
      // Values, and kinds added after this was written.
      return false;
  }
}
