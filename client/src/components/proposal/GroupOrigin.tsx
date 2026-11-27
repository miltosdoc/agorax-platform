/**
 * "From the group …" — shown on a proposal a thematic group sent to its
 * community, with the endorsement count and any minority opinions, so the
 * community sees the disagreement as well as the majority.
 */

import { useEffect, useState } from 'react';
import { Link } from 'wouter';
import { Users } from 'lucide-react';
import { api } from '@/lib/api';
import { useTranslation } from '@/hooks/use-translation';

interface Origin {
  communityId: number;
  group: { id: number; name: string; emoji: string | null };
  postId: number;
  tally: { eligible: number; yes: number; no: number; abstain: number };
  threshold: number;
  minority: Array<{ name: string; note: string }>;
}

export function GroupOrigin({ proposalId }: { proposalId: number }) {
  const { t } = useTranslation();
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    api.get(`/api/proposals/${proposalId}/group-origin`)
      .then((res) => setOrigin(res.data as Origin | null))
      .catch(() => setOrigin(null));
  }, [proposalId]);

  if (!origin) return null;
  const { group, tally } = origin;
  return (
    <div className="mb-6 rounded-2xl border border-kyanos/25 bg-kyanos-wash p-4 text-sm" data-testid="proposal-group-origin">
      <div className="flex flex-wrap items-center gap-2">
        <Users className="h-4 w-4 text-kyanos" />
        <span className="text-ink">
          {t('groups.origin').replace('{group}', `${group.emoji ? `${group.emoji} ` : ''}${group.name}`)}
        </span>
        <span className="text-ink-soft">
          {t('groups.origin_tally').replace('{yes}', String(tally.yes)).replace('{eligible}', String(tally.eligible))}
        </span>
        <Link href={`/communities/${origin.communityId}?tab=groups&group=${group.id}&post=${origin.postId}`}
          className="font-medium text-kyanos hover:underline">
          {t('groups.origin_discussion')}
        </Link>
      </div>
      {origin.minority.length > 0 && (
        <div className="mt-2">
          <button type="button" className="text-xs font-medium text-ink-soft hover:text-ink" onClick={() => setOpen((v) => !v)}>
            {t('groups.origin_minority').replace('{n}', String(origin.minority.length))}
          </button>
          {open && (
            <div className="mt-2 space-y-2">
              {origin.minority.map((m, i) => (
                <blockquote key={i} className="border-l-2 border-rose-400 pl-3">
                  <p className="whitespace-pre-wrap text-ink">{m.note}</p>
                  <footer className="mt-1 text-xs text-ink-soft">— {m.name}</footer>
                </blockquote>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
