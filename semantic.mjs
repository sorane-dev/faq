export const embeddingModel = "@cf/google/embeddinggemma-2";
export const rerankerModel = "@cf/baai/bge-reranker-base";
export const dimensions = 256;

export function passage(record, length, separator = " ") {
  return [record.question, record.detail || "", Array.from(record.answer).slice(0, length).join("")].join(separator);
}

export function documentInput(record) {
  return "title: " + record.question + " | text: " +
    [record.detail, Array.from(record.answer).slice(0, 180).join("")].filter(Boolean).join(" ");
}

export function decodeEmbedding(base64) {
  const bytes = Uint8Array.fromBase64(base64);
  if (bytes.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) {
    throw new Error("Unexpected embedding dimensions");
  }
  const vector = new Float32Array(bytes.buffer);
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("Invalid embedding");
  return vector.map((value) => value / norm);
}
