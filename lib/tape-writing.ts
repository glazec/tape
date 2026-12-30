import { z } from "zod";

export const writingMarker = "Tape Writing v1";
export const writingWorkflow = `${writingMarker}
Resolve readlink -f /opt/tape-writing/current once. Pin that exact directory for every stage and agent. Read strategy-workflow.json and skills/strategy-research/SKILL.md there. Use the selected Atlas profile for scope. For general questions keep the answer brief and verify the calculation or direct evidence instead of adding investment sections. The two-sentence Tape preview serves as Quick Q&A.
Run this workflow even for short answers. Use tools.subagent.create on the shared device in separate sequential calls, fresh sessions each round. All agents must follow Tape privacy restrictions. Never self-approve.
1. Give a fresh independent reviewer the question, draft, source ledger and pinned skills/strategy-research-checker/SKILL.md. Require reasons for all five scores in rubric order, format pass, independent source checks (recompute for calculations), and no blocking issues. Apply strategy-workflow.json thresholds. Revise and recheck failures.
2. Read pinned skills/ai-checker/SKILL.md, apply its checklist throughout. Give a different fresh reviewer the approved and edited versions and that skill. Require a score out of 100, minor issue count and no blocking issues or changes to facts, reasoning, links or conclusion. Revise and recheck failures. Reopen research review if substance changes. Respect both review limits.
If unavailable, blocked or out of rounds, return [INCOMPLETE] and the unresolved issue. On success append one final plain line after the report, replacing placeholders with actual results. limits must be the JSON object from strategy-workflow.json. Use only verdicts for the accepted versions.
TAPE_REVIEW {"revision":"<40 lowercase hex>","limits":<object>,"scores":[<five integers>],"researchRound":<integer>,"writingRound":<integer>,"writingScore":<integer>,"minor":<integer>,"format":true,"verified":true,"blocking":0,"meaningPreserved":true}`;

const positive = z.number().int().positive();
const percent = positive.max(100);
const criterion = positive.max(5);
const count = z.number().int().nonnegative();
const receipt = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  limits: z.object({
    research: z.object({ max_reviews: positive, min_score_percent: percent, min_criterion_score: criterion }),
    writing: z.object({ max_reviews: positive, min_score: percent, max_minor_issues: count }),
  }),
  scores: z.array(criterion).length(5), researchRound: positive, writingRound: positive,
  writingScore: percent, minor: count, format: z.literal(true), verified: z.literal(true),
  blocking: z.literal(0), meaningPreserved: z.literal(true),
});

export function checkWritingReview(text: string, delegations: number) {
  const [body, line] = text.trim().split(/^TAPE_REVIEW /m);
  let passed = false;
  try {
    const result = receipt.parse(JSON.parse(line));
    const { research, writing } = result.limits;
    passed = delegations >= result.researchRound + result.writingRound &&
      result.researchRound <= research.max_reviews && result.writingRound <= writing.max_reviews &&
      result.scores.every(score => score >= research.min_criterion_score) &&
      result.scores.reduce((a, b) => a + b, 0) * 4 >= research.min_score_percent &&
      result.writingScore >= writing.min_score && result.minor <= writing.max_minor_issues;
  } catch {
    // Missing or malformed verdicts cannot authorize a completed report.
  }
  return passed || body.trimStart().startsWith("[INCOMPLETE]") ? body : "[INCOMPLETE]\n" + body;
}
