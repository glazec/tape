import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { anchoredPrompt, basePrompt, getFollowupEvalScope, refinedPrompt } from "./followup-eval-prompts";

const segmentSchema = z.object({
  id: z.string(),
  speaker: z.string().nullable(),
  startMs: z.number(),
  text: z.string(),
});
const entry = z.strictObject({
  speaker: z.string().trim().min(1),
  topic: z.string().trim().min(1),
  statement: z.string().trim().min(1),
  evidence: z.array(z.strictObject({
    segmentId: z.string(),
    quote: z.string().trim().min(1),
  })).min(1).max(3),
});
const schema = z.strictObject({
  ongoingProjects: z.array(entry).max(5),
  interests: z.array(entry).max(5),
  preferences: z.array(entry).max(5),
  trust: z.array(entry.extend({ suggestion: z.string().trim().min(1) })).max(5),
});
const referenceEntry = entry.extend({
  evidence: z.array(z.strictObject({ segmentId: z.string() })).min(1).max(3),
});
const referenceSchema = z.strictObject({
  ongoingProjects: z.array(referenceEntry).max(5),
  interests: z.array(referenceEntry).max(5),
  preferences: z.array(referenceEntry).max(5),
  trust: z.array(referenceEntry.extend({ suggestion: z.string().trim().min(1) })).max(5),
});
const contextSchema = z.strictObject({
  participantCount: z.number().int().positive().optional(),
  labeledSpeakers: z.array(z.string().trim().min(1)).optional(),
});
const model = "openai/gpt-6-luna";
const prompts = { base: basePrompt, refined: refinedPrompt, anchored: anchoredPrompt };

async function main() {
  const [variant, path, contextPath] = process.argv.slice(2);
  if ((variant !== "base" && variant !== "refined" && variant !== "anchored") || !path) {
    throw new Error("Usage: node --import=tsx scripts/eval-meeting-followup.ts <base|refined|anchored> <transcript.jsonl> [context.json]");
  }
  const source = readFileSync(path, "utf8").trim().split("\n")
    .map(line => segmentSchema.parse(JSON.parse(line)));
  const context = contextPath ? contextSchema.parse(JSON.parse(readFileSync(contextPath, "utf8"))) : undefined;
  const { participantCount, labeledSpeakers, allowPersonalSections } = getFollowupEvalScope(source, context);
  const resultSections = { ongoingProjects: [], interests: [], preferences: [], trust: [] };
  const report = { case: basename(path), variant, model, segments: source.length, participantCount, allowPersonalSections };
  if (!labeledSpeakers.size) {
    console.log(JSON.stringify({ ...report, skipped: "No labeled speakers", errors: [], result: resultSections }, null, 2));
    return;
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is required");
  const compact = source.map((segment, index) => {
    const speaker = segment.speaker?.trim();
    return {
      ...segment,
      speaker: speaker && labeledSpeakers.has(speaker) ? speaker : null,
      id: String(index + 1),
    };
  });
  const lookup = new Map(compact.map((segment, index) => [segment.id, source[index]]));
  const startedAt = Date.now();
  const variantSchema = variant === "anchored" ? referenceSchema : schema;
  const outputSchema = allowPersonalSections ? variantSchema : variantSchema.pick({ ongoingProjects: true, interests: true });
  const instructions = [
    prompts[variant],
    "Only attribute entries to non-null speaker labels in the transcript. Do not infer identities for null labels.",
    ...(allowPersonalSections ? [] : ["This meeting has more than five participants. Return only ongoingProjects and interests. Omit preferences and trust, and do not put those profiles in either remaining list."]),
  ].join("\n\n");
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: instructions }, { role: "user", content: JSON.stringify(compact) }],
      reasoning: { effort: "low" },
      max_tokens: 10000,
      provider: { require_parameters: true },
      response_format: { type: "json_schema", json_schema: { name: "followup_eval", strict: true, schema: z.toJSONSchema(outputSchema) } },
    }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}`);
  const envelope = await response.json();
  const choice = envelope.choices?.[0];
  if (choice?.finish_reason !== "stop" || !choice?.message?.content) {
    throw new Error(`Incomplete output: ${choice?.finish_reason ?? "missing choice"}`);
  }
  const raw = outputSchema.parse(JSON.parse(choice.message.content));
  const errors: Array<{ section: string; topic: string; problem: string }> = [];
  const normalize = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
  const evaluatedSections = Object.entries(raw).map(([section, entries]) => {
    const evaluatedEntries = entries.flatMap(item => {
      if (!labeledSpeakers.has(item.speaker) || lookup.get(item.evidence[0].segmentId)?.speaker?.trim() !== item.speaker) {
        errors.push({ section, topic: item.topic, problem: "First citation speaker does not match" });
        return [];
      }
      const evidence = item.evidence.map(ref => {
        const segment = lookup.get(ref.segmentId);
        const quote = "quote" in ref ? String(ref.quote) : segment?.text ?? "";
        if (!segment || !normalize(segment.text).includes(normalize(quote))) {
          errors.push({ section, topic: item.topic, problem: "Citation is not an exact source quote" });
        }
        return { segmentId: segment?.id ?? ref.segmentId, quote };
      });
      return [{ ...item, evidence }];
    });
    return [section, evaluatedEntries] as const;
  });
  const result = { ...resultSections, ...Object.fromEntries(evaluatedSections) };
  console.log(JSON.stringify({ ...report, latencyMs: Date.now() - startedAt, cost: envelope.usage?.cost, errors, result }, null, 2));
  if (errors.length) process.exitCode = 1;
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
