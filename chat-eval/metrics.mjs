export function percentile(values, p) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const clamped = Math.max(0, Math.min(100, p));
  const idx = Math.ceil((clamped / 100) * nums.length) - 1;
  return nums[Math.max(0, idx)];
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function ratio(count, total) {
  return total > 0 ? round(count / total) : 0;
}

function normalizeId(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function computeLatencyMetrics(rows) {
  const latencies = rows.map((row) => row.latencyMs);
  return {
    count: rows.length,
    p50Ms: round(percentile(latencies, 50), 1),
    p95Ms: round(percentile(latencies, 95), 1),
    maxMs: latencies.length ? round(Math.max(...latencies), 1) : 0,
  };
}

export function computeFaqMetrics(rows) {
  const answerRows = rows.filter((row) => row.category === "answer");
  const outsideRows = rows.filter((row) => row.category === "outside");
  const unanswerableRows = rows.filter((row) => row.category === "unanswerable");

  let hitAt1 = 0;
  let hitAt3 = 0;
  let hitAt5 = 0;
  let mrrSum = 0;
  let strictPoolHit = 0;
  let zeroResults = 0;

  for (const row of answerRows) {
    const expected = new Set((row.expected ?? []).map(normalizeId));
    const top5 = (row.results ?? []).slice(0, 5).map(normalizeId);
    const strictPool = (row.strictPool ?? []).map(normalizeId);

    if (top5.length === 0) zeroResults += 1;
    const rankIdx = top5.findIndex((id) => expected.has(id));
    if (rankIdx !== -1) {
      if (rankIdx < 1) hitAt1 += 1;
      if (rankIdx < 3) hitAt3 += 1;
      if (rankIdx < 5) hitAt5 += 1;
      mrrSum += 1 / (rankIdx + 1);
    }
    if (strictPool.some((id) => expected.has(id))) {
      strictPoolHit += 1;
    }
  }

  const outsideFp = outsideRows.filter((row) => (row.results ?? []).length > 0).length;
  const unanswerableWithCandidates = unanswerableRows.filter((row) => (row.results ?? []).length > 0).length;

  return {
    answer: {
      total: answerRows.length,
      hitAt1,
      hitAt1Rate: ratio(hitAt1, answerRows.length),
      hitAt3,
      hitAt3Rate: ratio(hitAt3, answerRows.length),
      hitAt5,
      hitAt5Rate: ratio(hitAt5, answerRows.length),
      mrrAt5: answerRows.length ? round(mrrSum / answerRows.length) : 0,
      strictPoolHit,
      strictPoolHitRate: ratio(strictPoolHit, answerRows.length),
      zeroResults,
      zeroResultRate: ratio(zeroResults, answerRows.length),
    },
    outside: {
      total: outsideRows.length,
      falsePositives: outsideFp,
      falsePositiveRate: ratio(outsideFp, outsideRows.length),
    },
    unanswerable: {
      total: unanswerableRows.length,
      withCandidates: unanswerableWithCandidates,
      candidateRate: ratio(unanswerableWithCandidates, unanswerableRows.length),
    },
    latency: computeLatencyMetrics(rows),
  };
}

export function computeContactMetrics(rows) {
  const withExpected = rows.filter((row) => (row.expectedContacts ?? []).length > 0);
  const missing = rows.filter((row) => (row.expectedContacts ?? []).length === 0);

  let hitAt1 = 0;
  let recallAt3 = 0;
  let zeroContacts = 0;
  let contactRoutingTriggered = 0;
  let p1Hits = 0;
  let p1Total = 0;
  let p3Hits = 0;
  let p3Total = 0;

  for (const row of withExpected) {
    const expected = new Set((row.expectedContacts ?? []).map(normalizeId));
    const surfaced = (row.surfacedContacts ?? []).slice(0, 3).map(normalizeId);
    if (row.contactRoutingTriggered) contactRoutingTriggered += 1;
    if (surfaced.length === 0) {
      zeroContacts += 1;
      continue;
    }
    p1Total += 1;
    if (expected.has(surfaced[0])) {
      hitAt1 += 1;
      p1Hits += 1;
    }
    const hits = surfaced.filter((id) => expected.has(id)).length;
    p3Total += surfaced.length;
    p3Hits += hits;
    if (hits > 0) recallAt3 += 1;
  }

  const missingFp = missing.filter((row) => (row.surfacedContacts ?? []).length > 0).length;

  return {
    withExpected: {
      total: withExpected.length,
      hitAt1,
      hitAt1Rate: ratio(hitAt1, withExpected.length),
      recallAt3,
      recallAt3Rate: ratio(recallAt3, withExpected.length),
      precisionAt1: ratio(p1Hits, p1Total),
      precisionAt3: ratio(p3Hits, p3Total),
      zeroContacts,
      zeroContactRate: ratio(zeroContacts, withExpected.length),
      contactRoutingTriggered,
    },
    missing: {
      total: missing.length,
      falsePositives: missingFp,
      falsePositiveRate: ratio(missingFp, missing.length),
    },
    latency: computeLatencyMetrics(rows),
  };
}

export function computeChatSuiteMetrics(rows) {
  let faqTotal = 0;
  let faqHitAt3 = 0;
  let contactTotal = 0;
  let contactHitAt3 = 0;
  let negativeTotal = 0;
  let negativeFp = 0;

  for (const row of rows) {
    const expectedFaqs = new Set((row.expectedFaqs ?? []).map(normalizeId));
    const expectedContacts = new Set((row.expectedContacts ?? []).map(normalizeId));
    const topFaqs = (row.results ?? []).slice(0, 3).map(normalizeId);
    const topContacts = (row.surfacedContacts ?? []).slice(0, 3).map(normalizeId);

    if (expectedFaqs.size > 0) {
      faqTotal += 1;
      if (topFaqs.some((id) => expectedFaqs.has(id))) faqHitAt3 += 1;
    }
    if (expectedContacts.size > 0) {
      contactTotal += 1;
      if (topContacts.some((id) => expectedContacts.has(id))) contactHitAt3 += 1;
    }
    if (expectedFaqs.size === 0 && expectedContacts.size === 0) {
      negativeTotal += 1;
      if ((row.results ?? []).length > 0 || (row.surfacedContacts ?? []).length > 0) negativeFp += 1;
    }
  }

  return {
    total: rows.length,
    faq: { total: faqTotal, hitAt3: faqHitAt3, hitAt3Rate: ratio(faqHitAt3, faqTotal) },
    contact: { total: contactTotal, hitAt3: contactHitAt3, hitAt3Rate: ratio(contactHitAt3, contactTotal) },
    negative: { total: negativeTotal, falsePositives: negativeFp, falsePositiveRate: ratio(negativeFp, negativeTotal) },
    latency: computeLatencyMetrics(rows),
  };
}

const COMPARED_PATHS = [
  ["faq.answer.hitAt1Rate", (s) => s?.faq?.answer?.hitAt1Rate],
  ["faq.answer.hitAt3Rate", (s) => s?.faq?.answer?.hitAt3Rate],
  ["faq.answer.hitAt5Rate", (s) => s?.faq?.answer?.hitAt5Rate],
  ["faq.answer.mrrAt5", (s) => s?.faq?.answer?.mrrAt5],
  ["faq.answer.strictPoolHitRate", (s) => s?.faq?.answer?.strictPoolHitRate],
  ["faq.answer.zeroResultRate", (s) => s?.faq?.answer?.zeroResultRate],
  ["faq.outside.falsePositiveRate", (s) => s?.faq?.outside?.falsePositiveRate],
  ["contact.withExpected.hitAt1Rate", (s) => s?.contact?.withExpected?.hitAt1Rate],
  ["contact.withExpected.recallAt3Rate", (s) => s?.contact?.withExpected?.recallAt3Rate],
  ["contact.withExpected.precisionAt3", (s) => s?.contact?.withExpected?.precisionAt3],
  ["contact.missing.falsePositiveRate", (s) => s?.contact?.missing?.falsePositiveRate],
];

export function compareSummaries(current, baseline) {
  if (!baseline) return null;
  const deltas = {};
  for (const [key, getter] of COMPARED_PATHS) {
    const cur = getter(current);
    const base = getter(baseline);
    if (typeof cur === "number" && typeof base === "number") {
      deltas[key] = { current: cur, baseline: base, delta: round(cur - base) };
    }
  }
  return deltas;
}

export function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function formatDelta(diff, key, isPercent = true) {
  const item = diff?.[key];
  if (!item) return "";
  const sign = item.delta > 0 ? "+" : "";
  return isPercent ? ` (${sign}${(item.delta * 100).toFixed(1)}pt)` : ` (${sign}${item.delta.toFixed(4)})`;
}

export function formatMarkdownReport(report, diff = null) {
  const { meta, summary, failures = {} } = report;
  const faq = summary.faq;
  const contact = summary.contact;
  const chat = summary.chat;

  const lines = [
    `# Chat Pipeline Evaluation (${meta.mode}, split=${meta.split})`,
    "",
    `- Corpus: \`${meta.corpus?.checkedAt ?? "unknown"}\` (version \`${meta.corpus?.version ?? "unknown"}\`)`,
    `- Profile: \`${meta.profile?.id ?? "local"}\``,
    "",
    "## FAQ Retrieval",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Hit@1 (${faq.answer.hitAt1}/${faq.answer.total}) | ${pct(faq.answer.hitAt1Rate)}${formatDelta(diff, "faq.answer.hitAt1Rate")} |`,
    `| Hit@3 (${faq.answer.hitAt3}/${faq.answer.total}) | ${pct(faq.answer.hitAt3Rate)}${formatDelta(diff, "faq.answer.hitAt3Rate")} |`,
    `| Hit@5 (${faq.answer.hitAt5}/${faq.answer.total}) | ${pct(faq.answer.hitAt5Rate)}${formatDelta(diff, "faq.answer.hitAt5Rate")} |`,
    `| MRR@5 | ${faq.answer.mrrAt5.toFixed(4)}${formatDelta(diff, "faq.answer.mrrAt5", false)} |`,
    `| StrictPool Hit (${faq.answer.strictPoolHit}/${faq.answer.total}) | ${pct(faq.answer.strictPoolHitRate)}${formatDelta(diff, "faq.answer.strictPoolHitRate")} |`,
    `| Zero-Result Rate (${faq.answer.zeroResults}/${faq.answer.total}) | ${pct(faq.answer.zeroResultRate)}${formatDelta(diff, "faq.answer.zeroResultRate")} |`,
    `| Outside FP Rate (${faq.outside.falsePositives}/${faq.outside.total}) | ${pct(faq.outside.falsePositiveRate)}${formatDelta(diff, "faq.outside.falsePositiveRate")} |`,
    `| Unanswerable w/ Candidates (${faq.unanswerable.withCandidates}/${faq.unanswerable.total}) | ${pct(faq.unanswerable.candidateRate)} |`,
    `| Latency p50 / p95 | ${faq.latency.p50Ms}ms / ${faq.latency.p95Ms}ms |`,
    "",
    "## Automatic Contact Surfacing",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Contact Hit@1 (${contact.withExpected.hitAt1}/${contact.withExpected.total}) | ${pct(contact.withExpected.hitAt1Rate)}${formatDelta(diff, "contact.withExpected.hitAt1Rate")} |`,
    `| Contact Recall@3 (${contact.withExpected.recallAt3}/${contact.withExpected.total}) | ${pct(contact.withExpected.recallAt3Rate)}${formatDelta(diff, "contact.withExpected.recallAt3Rate")} |`,
    `| Contact Precision@1 | ${pct(contact.withExpected.precisionAt1)} |`,
    `| Contact Precision@3 | ${pct(contact.withExpected.precisionAt3)}${formatDelta(diff, "contact.withExpected.precisionAt3")} |`,
    `| Local-Office Guard FP (${contact.missing.falsePositives}/${contact.missing.total}) | ${pct(contact.missing.falsePositiveRate)}${formatDelta(diff, "contact.missing.falsePositiveRate")} |`,
    `| Contact-Routing Triggered | ${contact.withExpected.contactRoutingTriggered}/${contact.withExpected.total} |`,
    `| Latency p50 / p95 | ${contact.latency.p50Ms}ms / ${contact.latency.p95Ms}ms |`,
    "",
    "## Chat-Specific Cases",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| FAQ Hit@3 (${chat.faq.hitAt3}/${chat.faq.total}) | ${pct(chat.faq.hitAt3Rate)} |`,
    `| Contact Hit@3 (${chat.contact.hitAt3}/${chat.contact.total}) | ${pct(chat.contact.hitAt3Rate)} |`,
    `| Negative / Guard FP (${chat.negative.falsePositives}/${chat.negative.total}) | ${pct(chat.negative.falsePositiveRate)} |`,
    `| Latency p50 / p95 | ${chat.latency.p50Ms}ms / ${chat.latency.p95Ms}ms |`,
  ];

  const topFaqMisses = (failures.faqMisses ?? []).slice(0, 5);
  const topContactMisses = (failures.contactMisses ?? []).slice(0, 5);
  const topGuardFps = (failures.guardFalsePositives ?? []).slice(0, 5);

  if (topFaqMisses.length || topContactMisses.length || topGuardFps.length) {
    lines.push("", "## Sample Failures");
    for (const item of topFaqMisses) {
      lines.push(`- [FAQ miss] ${item.id}: expected \`${item.expected.join(",")}\`, got \`${item.results.slice(0, 3).join(",") || "none"}\``);
    }
    for (const item of topContactMisses) {
      lines.push(`- [Contact miss] ${item.query}: expected \`${item.expectedContacts.join(",")}\`, got \`${item.surfacedContacts.join(",") || "none"}\``);
    }
    for (const item of topGuardFps) {
      lines.push(`- [Guard FP] ${item.query}: surfaced \`${item.surfacedContacts.join(",")}\``);
    }
  }

  return `${lines.join("\n")}\n`;
}
