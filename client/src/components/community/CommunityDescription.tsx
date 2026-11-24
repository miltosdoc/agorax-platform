/**
 * A community's description in its header, laid out as written: paragraphs,
 * headings, "-" and numbered lists, **bold** (ReadableText). A long one is
 * shown folded, so the tabs below stay in view.
 */
import { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { ReadableText } from '@/components/proposal/ReadableText';
import { useTranslation } from '@/hooks/use-translation';

/** Longer than this (characters or lines) starts folded. */
const FOLD_CHARS = 420;
const FOLD_LINES = 6;

export function CommunityDescription({ text, className = '' }: { text: string; className?: string }) {
  const { t } = useTranslation();
  const long = text.length > FOLD_CHARS || text.split('\n').filter((l) => l.trim()).length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  const folded = long && !open;

  return (
    <div className={className} data-testid="community-description">
      <div className={folded ? 'relative max-h-40 overflow-hidden' : ''}>
        <ReadableText text={text} size="sm" idPrefix="community-description" className="[&>*:first-child]:mt-0" />
        {folded && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface to-transparent" aria-hidden="true" />}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="mt-1 inline-flex min-h-10 items-center gap-1 rounded-lg text-sm font-medium text-kyanos hover:underline"
        >
          {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          {t(open ? 'community.descriptionLess' : 'community.descriptionMore')}
        </button>
      )}
    </div>
  );
}
