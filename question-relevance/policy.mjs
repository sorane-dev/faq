export const questionThresholds = Object.freeze({ minCosine: 0.70, minReranker: 0.40, strongCosine: 0.78 });

export function acceptsQuestionScore(cosine, reranker, thresholds = questionThresholds, { crossLingual = false } = {}) {
  if (crossLingual) {
    return cosine >= thresholds.minCosine && reranker >= thresholds.minReranker;
  }
  return cosine >= thresholds.minCosine &&
    (reranker >= thresholds.minReranker || cosine >= thresholds.strongCosine);
}
