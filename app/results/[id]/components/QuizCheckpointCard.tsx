'use client';

import { useEffect, useRef } from 'react';
import type { QuizCheckpoint } from '@/lib/player/quiz';
import type { QuizQuestion } from '@/lib/types';
import type { QuizAnswer } from './useQuizSession';

interface QuizCheckpointCardProps {
  checkpoint: QuizCheckpoint;
  /** The whole manifest's questions; `checkpoint.questionIndices` indexes into it. */
  questions: QuizQuestion[];
  answers: Map<number, QuizAnswer>;
  onAnswer: (questionIndex: number, choiceIndex: number) => void;
  /** Resume playback — the primary's "Continue" and the pre-answer "Skip" and Escape. */
  onContinue: () => void;
  onReviewPart: (questionIndex: number) => void;
  /**
   * Which of `checkpoint.questionIndices` is showing. Owned by useQuizSession
   * rather than this component: the card renders in one of two slots chosen by
   * viewport, and a resize across that boundary unmounts and remounts it. Local
   * state would reset to 0 on that remount even though the checkpoint is still
   * the same one — lifting it is what lets the surviving question show.
   */
  step: number;
  /** Advance to the next question within the checkpoint. */
  onAdvance: () => void;
}

interface QuizChoiceListProps {
  question: QuizQuestion;
  /** Index into the manifest's questions — what `onAnswer` is called with. */
  questionIndex: number;
  /** The recorded answer from the surface's own map, or undefined while unanswered. */
  answered: QuizAnswer | undefined;
  onAnswer: (questionIndex: number, choiceIndex: number) => void;
}

// `border` with no colour token on purpose: `stateClass` in QuizChoiceList always
// supplies one (`border-line` when there is no state to show), so a default here
// would only give two competing tokens in the same class list.
const CHOICE_BASE =
  'flex min-h-11 w-full items-center gap-3 rounded-lg border bg-surface px-4 py-3 text-left text-sm [transition-property:color,background-color,border-color]';

/** Shared with the review deck, hence the overridable colour. */
export function CheckGlyph({ className = 'h-4 w-4 shrink-0 text-accent' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 12.5l5 5L20 6.5" />
    </svg>
  );
}

/** Shared with the review deck (badges, and — uncoloured — its Close button). */
export function CrossGlyph({
  className = 'h-4 w-4 shrink-0 text-accent-2',
}: {
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/**
 * The four choices for one question, with their answered state. Shared verbatim
 * by the checkpoint card and the end-of-video review deck so the two surfaces
 * cannot drift: same geometry, same reveal rule, same screen-reader tails. The
 * `answered` map each surface passes is its own — a deck re-answer never touches
 * the playback attempt.
 */
export function QuizChoiceList({
  question,
  questionIndex,
  answered,
  onAnswer,
}: QuizChoiceListProps) {
  return (
    <ul className="mt-3 space-y-2">
      {question.choices.map((choice, i) => {
        const isChosen = answered?.chosen === i;
        const isCorrect = i === question.correctIndex;
        // The correct choice is revealed on a wrong answer, so the right
        // answer is never left as an exercise. Meaning is carried by the
        // glyph and the sr-only tail; the border only reinforces it.
        const revealCorrect = answered != null && !answered.correct && isCorrect;
        const stateClass =
          isChosen && answered?.correct
            ? 'border-accent'
            : isChosen
              ? 'border-accent-2'
              : revealCorrect
                ? 'border-accent'
                : 'border-line';
        return (
          <li key={i}>
            <button
              type="button"
              disabled={answered != null}
              onClick={() => onAnswer(questionIndex, i)}
              className={`${CHOICE_BASE} ${stateClass} ${answered == null ? 'hover:border-accent-2' : 'disabled:cursor-default'}`}
            >
              <span className="min-w-0 flex-1 text-ink">{choice}</span>
              {isChosen && !answered?.correct && (
                <>
                  <CrossGlyph />
                  <span className="sr-only">— your answer, incorrect</span>
                </>
              )}
              {(isChosen && answered?.correct) || revealCorrect ? (
                <>
                  <CheckGlyph />
                  <span className="sr-only">
                    {isChosen ? '— your answer, correct' : '— correct answer'}
                  </span>
                </>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The inline checkpoint card: one question at a time from the checkpoint's
 * 1–2 questions, with the video paused behind it.
 *
 * Deliberately NOT a dialog: there is no focus trap and no inert background,
 * because the native video controls (and the chapter rail) must stay reachable
 * — a student who wants to re-watch the section before answering should not
 * have to dismiss the card first. It is a labelled region with managed focus,
 * and Escape resumes, which is the part of dialog behaviour that is honest here.
 *
 * Mounted only while a checkpoint is active. `step` is owned by the session
 * (see the prop doc above) rather than reset by unmounting here, because the
 * card itself can remount mid-checkpoint when the layout moves it between slots.
 */
export default function QuizCheckpointCard({
  checkpoint,
  questions,
  answers,
  onAnswer,
  onContinue,
  onReviewPart,
  step,
  onAdvance,
}: QuizCheckpointCardProps) {
  const cardRef = useRef<HTMLElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  const questionIndex = checkpoint.questionIndices[step];
  const question = questions[questionIndex];
  const answered = question ? answers.get(questionIndex) : undefined;
  const isLast = step >= checkpoint.questionIndices.length - 1;

  // Take focus when the card appears and again when it swaps to the next
  // question, so the question is announced and Tab lands on the choices.
  // Guarded like JobCard's focus restore, but against the case that matters
  // here: the checkpoint interrupts unprompted, so it must not eat keystrokes
  // from someone mid-word in the transcript search box.
  useEffect(() => {
    const el = document.activeElement as HTMLElement | null;
    const typing =
      el != null && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
    if (!typing) cardRef.current?.focus();
  }, [step]);

  // Answering disables the choice that was just clicked, which blurs it to the
  // body; without this, Tab would resume from the top of the document.
  useEffect(() => {
    if (!answered) return;
    const el = document.activeElement;
    if (!el || el === document.body) primaryRef.current?.focus();
  }, [answered]);

  // Escape resumes from anywhere on the page. A document listener rather than a
  // handler on the card for the same reason as JobsRail's confirm: focus can
  // legitimately be outside this subtree (on the video's own controls) while
  // the card is up, and a local handler would simply stop receiving keys.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onContinue();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onContinue]);

  if (!question) return null;

  const primaryLabel = answered ? (isLast ? 'Continue' : 'Next question') : 'Skip';
  const onPrimary = answered && !isLast ? onAdvance : onContinue;

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      aria-label={`Checkpoint: ${checkpoint.sectionTitle}`}
      className="mt-4 rounded-xl border border-line bg-bg p-4 sm:p-5 lg:mt-0"
    >
      <p className="font-display text-sm text-muted">Checkpoint · {checkpoint.sectionTitle}</p>
      <h3 className="mt-1 font-display text-base font-semibold text-ink">{question.question}</h3>

      <QuizChoiceList
        question={question}
        questionIndex={questionIndex}
        answered={answered}
        onAnswer={onAnswer}
      />

      {/* Mounted with the card and only then filled: a live region added to the
          page already carrying its text is routinely dropped, so the element has
          to exist (clipped, empty) before the answer changes it. */}
      <p role="status" className={answered ? 'mt-3 text-sm text-muted' : 'sr-only'}>
        {answered && (
          <>
            <span className="font-medium text-ink">
              {answered.correct ? 'Correct.' : 'Not quite.'}
            </span>{' '}
            {question.explanation}
          </>
        )}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          ref={primaryRef}
          type="button"
          onClick={onPrimary}
          className={
            answered
              ? 'inline-flex min-h-11 items-center rounded-xl bg-accent px-5 text-sm font-medium text-bg [transition-property:color,background-color,border-color] hover:bg-ink'
              : 'inline-flex min-h-11 items-center rounded-xl border border-line px-5 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent'
          }
        >
          {primaryLabel}
        </button>
        {answered && !answered.correct && (
          <button
            type="button"
            onClick={() => onReviewPart(questionIndex)}
            className="inline-flex min-h-11 items-center rounded-xl border border-accent-2 px-5 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent"
          >
            Review this part
          </button>
        )}
      </div>
    </section>
  );
}
