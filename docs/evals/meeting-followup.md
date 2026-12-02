# Meeting followup prompt evaluation

The three variants extracted ongoing projects, public interests, personal preferences, and suggestions for working together from the same three Tape transcripts using `openai/gpt-6-luna`. Each variant ran once per transcript. The baseline was a short experimental prompt with these four sections. The deployed followup prompt was outside this comparison.

The refined prompt defines an ongoing project as active work worth revisiting, explicitly includes hiring, and distinguishes search owners from people providing referrals. It looks for preferences in choices, habits, dislikes, working methods, and qualities the participant values. It pairs relationship advice with a specific observation. The segment ID variant applies those criteria and retrieves verbatim evidence from the transcript after generation.

## Cases and results

| Meeting | Segments | Baseline blind score | Refined blind score | Segment ID blind score |
| --- | ---: | ---: | ---: | ---: |
| [IOSG Weekly Team Meeting](https://tape.inevitable.tech/meetings/d97d7ae2-69ff-4fda-883b-80a766bea388) | 155 | 4/10 | 7/10 | 6/10 |
| [Jame <> YP](https://tape.inevitable.tech/meetings/3cf5e67f-0b9e-45dc-809f-130466815107) | 619 | 3/10 | 5/10 | 7/10 |
| [YiPing and Ayman](https://tape.inevitable.tech/meetings/a5689d96-5437-4741-a9b3-95fc28b19c79) | 1,431 | 6/10 | 6/10 | 7/10 |

Reviewers independently rated speaker attribution, evidence support, section fit, relevance to a conversation one month later, and coverage from 0 to 2. Incorrect speaker or invented material facts were hard failures in the review. Automated checks counted citations with a mismatched first speaker or nonverbatim text. One entry can trigger multiple checks.

| Variant | Automated evidence and speaker violations | Meetings passing automated checks |
| --- | ---: | ---: |
| Baseline | 17 | 0/3 |
| Refined | 13 | 0/3 |
| Segment ID | 1 | 2/3 |

All nine calls completed and reported a total provider cost of $0.03730. The segment ID version is the leading candidate for further testing. The refined version scored higher on the team meeting, where it retained more of the project context.

## Failure cases to keep in the next eval

- **Project ownership after a correction.** In Jame <> YP, the baseline and refined versions put the client platform build under Dai. At 16:47 he clarifies that his friend is doing the build, and at 16:56 he describes his own AI role. The segment ID version includes the distinction. When an earlier claim and later clarification conflict, cite the deliverable and the update in ownership.
- **Correct quote with an incorrect first speaker.** In the Ayman meeting, the segment ID variant cited Ayman inviting YP to try the product before citing YP's acceptance. The reviewer found the exchange consistent, but the output violated the first-citation requirement. The owner’s own statement should anchor the entry. A counterpart’s turn can provide context when clearly attributed. The reviewer also flagged another passage as a possible diarization swap based on the conversation.
- **Coverage and section matching.** The segment ID version missed the December 8 compute dinner in the team meeting at 38:08 and concrete product trial and introduction offers toward the close of the Ayman meeting. Some trust suggestions repeated items already covered as project updates. Quote fidelity alone gives no coverage guarantee.
- **Speaker diarization.** The Ariel pilot had speaker labeling errors. The corrected transcript attributes the Marketing Manager search to YP and the offer to help find people to Ariel. This pilot is excluded from the three scored cases. Speaker ownership is a general check across topics.

## Reproduction

Pass a private local JSONL transcript in chronological order with `id`, `speaker`, `startMs` in milliseconds, and `text` per line. Run each of `base`, `refined`, and `anchored` as the first argument. Keep transcripts and full model outputs outside the repository.

```sh
node --env-file=.env.local --import=tsx scripts/eval-meeting-followup.ts anchored /path/to/transcript.jsonl
```

The runner emits validated JSON with citations restored to the original segment IDs, checks, latency, and provider cost when reported. It exits nonzero on a failed check. No live meeting state was written. No production prompt change was made.

## Participant rules

The current runner requests personal preferences and trust advice only for meetings with five or fewer people. The model schema omits both fields for larger meetings. The output retains empty arrays for downstream readers. All four sections require a labeled speaker as the subject of each entry. A name supplied by the meeting bot qualifies the same way as a manual name. Generic labels cannot own entries, and a transcript with no labeled speakers skips the provider call.

For controlled evaluation, pass an optional third argument containing a JSON object with `participantCount` and/or `labeledSpeakers`. Use actual attendance for the count and current transcript labels for the names. If absent, the runner estimates attendance from distinct nonempty transcript labels and excludes recognized placeholder and organization labels from personal attribution. Fragmented diarization can overestimate attendance. The historical comparison above predates these gates.
