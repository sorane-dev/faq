export const embeddingModel = "@cf/google/embeddinggemma-2";
export const rerankerModel = "@cf/baai/bge-reranker-base";
export const dimensions = 256;

function contactHours(record) {
  return record.contact?.hours ? "受付時間 " + Array.from(record.contact.hours).slice(0, 100).join("") : "";
}

export function passage(record, length, separator = " ") {
  const fields = [record.question, record.detail || "", Array.from(record.answer).slice(0, length).join("")];
  const hours = contactHours(record);
  if (hours) fields.push(hours);
  return fields.join(separator);
}

export function documentInput(record) {
  return "title: " + record.question + " | text: " +
    [record.detail, Array.from(record.answer).slice(0, 180).join(""), contactHours(record)].filter(Boolean).join(" ");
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
