# The learner does the work

## Why

The learner wants to produce the answer, not be handed it. Practice sessions already work that way: a
wrong answer gets the smallest nudge and the solution stays closed until the problem ends. Teaching
sessions do not:

- the quiz and explain cards show the correct answer after the first try, right or wrong;
- the prompt says to correct explicitly once an answer is in, and that most of what the learner reads
  between two checks is explanation;
- a check is refused unless teaching came first, so a lesson cannot open with a task.

**Done when** a wrong first answer in a teaching session shows neither the answer nor its reason, on
the card or in the tutor's reply, and a concept the learner has met before opens with a task.

## The rules (approved by the owner)

1. **Met before:** it starts with a task for the learner, not an explanation.
2. **New:** a general introduction (what it is, what it is for, how it fits with what the learner
   already has), one general example, then the learner does one.
3. **Wrong:** the tutor says what is right so far and asks one smaller question. The answer stays hidden.
4. **Still stuck after two or three tries, or "I don't know this well enough":** another way in with a
   different example, then a new task.
5. **The solution** of a task appears once the learner has solved it or asks for it.
6. **Answering** is mostly in the learner's own words or on the canvas. Multiple choice is rare.

This reverses part of the 2026-11-24 ruling ("taught too little"): explanations get shorter again, but
tasks replace them, not quizzes.

## Approaches

1. **Prompt and cards together (picked).** The card is what gives the answer away today, so a prompt
   change alone would not hold.
2. Prompt only. Smaller, but the card still shows the answer after one try.
3. One question that stays open for several tries, like a canvas task. The cleanest model, but it
   changes the recorded answer format and every reader of it. Too large for one step, and a follow-up
   question does the same job.

## Design

**Cards.** One rule for every answered question: the solution is *held* until the answer is right.

| Card | Shown at once | Held behind "Show answer" |
|---|---|---|
| Quiz, probe | verdict, the learner's own pick marked | the right option, the reason |
| Explain, recall | the learner's words | the committed answer, until a `grade` of `correct` |
| Exercise, assess, "I don't know" | verdict | the key, the reason (giving up already asks for it) |
| Canvas task closed without being right | the grade | the committed solution |

"Held" is derived from the record at read time. Opening a solution is a view state, not stored, and
neither "expand every Why" nor its shortcut opens one. Markdown export is unchanged: it is an archive.

**When a check may come.** The teach-first guard keeps its job for new material. It now lets a check
through without teaching when the learner has got every concept it is tagged with right before, and after a miss it
asks only for some visible reply, not for a full explanation.

**How a check arrives.** A check hides behind "Check your understanding" so that it does not interrupt
reading. With little to read before it (under 600 characters since the learner's last input) it arrives
open.

**Prompts.** The rules go into the teacher's teaching, prediction and question files, the prober's
feedback rule and the shared canvas file, and the sentences that say the opposite go. Tool descriptions
follow. The practice prompt gains the general introduction before a new concept's worked example.

**Grades find their question.** An answer in the learner's own words now carries its call id, so the tutor's
`grade` names the right question on the first try; the card opens on that grade.

**Evidence** is unchanged. A miss counts as a miss; solving it later in the session makes the concept
due in three days; leaving it unsolved brings it back first.

## Not in this change

Writing hints into the canvas, flashcards, a stored record of opened solutions, adapting to a learner
profile.

## Checks

- Card tests for each row of the table, and a click test for "Show answer".
- Guard tests: a met concept, a new concept, a check after a miss.
- Real model runs with a wrong answer: the reply must not contain the answer.
