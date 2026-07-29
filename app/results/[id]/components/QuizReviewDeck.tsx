'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { groupQuestionsBySection } from '@/lib/player/quiz';
import type { QuizQuestion } from '@/lib/types';
import { CheckGlyph, CrossGlyph, QuizChoiceList } from './QuizCheckpointCard';
import type { PlaybackStatus, QuizAnswer } from './useQuizSession';

interface QuizReviewDeckProps {
  questions: QuizQuestion[];
  /** Re-answers made here; never the playback map (see useQuizSession). */
  deckAnswers: Map<number, QuizAnswer>;
  /** How each question went during playback — the badges. */
  playbackStatus: (questionIndex: number) => PlaybackStatus;
  playbackSummary: { answered: number; correct: number };
  onAnswer: (questionIndex: number, choiceIndex: number) => void;
  onClose: () => void;
  onReviewPart: (questionIndex: number) => void;
}

const BADGE_LABEL: Record<PlaybackStatus, string> = {
  correct: 'Answered correctly during playback',
  missed: 'Missed during playback',
  unanswered: 'Not answered',
};

/** The "not answered" badge glyph — neutral by design; nothing went wrong. */
function DotGlyph() {
  return (
    <svg aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="4" fill="currentColor" />
    </svg>
  );
}

function Badge({ status }: { status: PlaybackStatus }) {
  return (
    // Glyph and words together: the badge never depends on colour alone.
    <p className="flex items-center gap-2 text-xs text-muted">
      {status === 'correct' && <CheckGlyph />}
      {status === 'missed' && <CrossGlyph />}
      {status === 'unanswered' && <DotGlyph />}
      <span>{BADGE_LABEL[status]}</span>
    </p>
  );
}

/**
 * The end-of-video review deck: every question in the quiz, grouped by section,
 * each carrying how it went during playback and re-answerable on the spot.
 *
 * Like the checkpoint card it is a labelled region with managed focus, not a
 * dialog — but unlike the card, Escape does NOT dismiss it. The card interrupts
 * playback, so escaping it means "let me keep watching"; this deck arrives after
 * the video is over, interrupts nothing, and a stray Escape that silently threw
 * away a half-worked review would be a loss with no upside. The Close button is
 * the only way out.
 *
 * Mounted only while open, so the "which answer did I just give" announcement
 * state resets by unmounting rather than by effect.
 */
export default function QuizReviewDeck({
  questions,
  deckAnswers,
  playbackStatus,
  playbackSummary,
  onAnswer,
  onClose,
  onReviewPart,
}: QuizReviewDeckProps) {
  const deckRef = useRef<HTMLElement>(null);
  // The question whose result the single live region is currently announcing.
  const [announcedIndex, setAnnouncedIndex] = useState<number | null>(null);

  const groups = useMemo(() => groupQuestionsBySection(questions), [questions]);

  // Take focus when the deck appears so it is announced and Tab lands inside it.
  // Guarded exactly like the card's: the deck can also open while someone is
  // mid-word in the transcript search box, and it must not eat those keystrokes.
  useEffect(() => {
    const el = document.activeElement as HTMLElement | null;
    const typing =
      el != null && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
    if (!typing) deckRef.current?.focus();
  }, []);

  const announcedAnswer = announcedIndex == null ? undefined : deckAnswers.get(announcedIndex);
  const announcedQuestion = announcedIndex == null ? undefined : questions[announcedIndex];

  return (
    <section
      ref={deckRef}
      tabIndex={-1}
      aria-label="Quiz review"
      className="mt-4 rounded-xl border border-line bg-bg p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="font-display text-base font-semibold text-ink">Quiz review</h3>
          {playbackSummary.answered > 0 && (
            <p className="mt-1 text-sm text-muted">
              {playbackSummary.correct} of {playbackSummary.answered} answered correctly during
              playback
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close quiz review"
          className="-mr-1 -mt-1 grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted [transition-property:color,background-color,border-color] hover:text-accent-2"
        >
          <CrossGlyph className="h-4 w-4" />
        </button>
      </div>

      {/* One polite region for the whole deck rather than one per question: a
          dozen live regions on a page is a forest, and only the answer just
          given is news. Mounted with the deck and only then filled — a live
          region added already carrying its text is routinely dropped. */}
      <p role="status" className="sr-only">
        {announcedAnswer && announcedQuestion && (
          <>
            {announcedAnswer.correct ? 'Correct.' : 'Not quite.'} {announcedQuestion.explanation}
          </>
        )}
      </p>

      {groups.map((group) => (
        <div key={group.sectionTitle} className="mt-5">
          <p className="text-sm font-medium text-muted">{group.sectionTitle}</p>
          {group.questionIndices.map((questionIndex) => {
            const question = questions[questionIndex];
            const answered = deckAnswers.get(questionIndex);
            return (
              <div key={questionIndex} className="mt-4">
                <Badge status={playbackStatus(questionIndex)} />
                <h4 className="mt-1 font-display text-base font-semibold text-ink">
                  {question.question}
                </h4>
                <QuizChoiceList
                  question={question}
                  questionIndex={questionIndex}
                  answered={answered}
                  onAnswer={(qi, ci) => {
                    onAnswer(qi, ci);
                    setAnnouncedIndex(qi);
                  }}
                />
                {answered && (
                  <p className="mt-3 text-sm text-muted">
                    <span className="font-medium text-ink">
                      {answered.correct ? 'Correct.' : 'Not quite.'}
                    </span>{' '}
                    {question.explanation}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => onReviewPart(questionIndex)}
                  className="mt-3 inline-flex min-h-11 items-center rounded-xl border border-line px-5 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent"
                >
                  Review this part
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}
