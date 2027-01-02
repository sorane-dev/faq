import type { Element, Root } from "hast";

export function decodeHtmlBytes(bytes: Buffer | Uint8Array, contentType = ""): string {
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const preview = view.subarray(0, 4096).toString("latin1");
  const charset = `${contentType};${preview}`.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  return new TextDecoder(charset).decode(bytes);
}

export function* elements(node: Element | Root, filter?: string | ReadonlySet<string>): Generator<Element> {
  if (node.type === "element") {
    if (!filter || (typeof filter === "string" ? node.tagName === filter : filter.has(node.tagName))) {
      yield node;
    }
  }
  for (const child of node.children) {
    if (child.type === "element") yield* elements(child, filter);
  }
}

export function clean(value: string): string {
  return value.split("\n").map((line) => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
