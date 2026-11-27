/**
 * Tools for a group to show what it thinks.
 *
 * StanceBar — where members stand on a topic (agree / disagree / unsure),
 * visible to everyone, so a group sees its own opinion before anyone calls a
 * vote.
 *
 * EndorsementPanel — «Να πάει στην κοινότητα;». A group topic reaches the
 * whole community only once 50%+1 of the group's members (counted when the
 * vote opened) say yes. Those who vote no may attach a minority opinion,
 * which travels with the proposal.
 */

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Progress } from '@/components/ui/progress';
import { useToast } from '@/hooks/use-toast';
import { useTranslation } from '@/hooks/use-translation';
import { api } from '@/lib/api';
import { CheckCircle2, Lightbulb, Users, Vote, XCircle } from 'lucide-react';

export type TopicStance = 'agree' | 'disagree' | 'unsure';
export type StanceTally = Record<TopicStance, number>;

export function StanceBar({ communityId, postId, stances, yourStance, canTake, onChange }: {
  communityId: number;
  postId: number;
  stances: StanceTally;
  yourStance: TopicStance | null;
  canTake: boolean;
  onChange?: () => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [state, setState] = useState({ stances, yourStance });
  useEffect(() => setState({ stances, yourStance }), [stances, yourStance]);

  const total = state.stances.agree + state.stances.disagree + state.stances.unsure;
  const pct = (n: number) => (total ? (n / total) * 100 : 0);

  async function take(stance: TopicStance) {
    try {
      const res = await api.put(`/api/communities/${communityId}/posts/${postId}/stance`, { stance });
      setState(res.data as { stances: StanceTally; yourStance: TopicStance | null });
      onChange?.();
    } catch (e: any) {
      toast({ title: e?.message || t('common.unknown_error'), variant: 'destructive' });
    }
  }

  const options: Array<{ key: TopicStance; color: string; active: string }> = [
    { key: 'agree', color: 'bg-emerald-500', active: 'border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' },
    { key: 'disagree', color: 'bg-rose-500', active: 'border-rose-500 bg-rose-50 text-rose-800 dark:bg-rose-950 dark:text-rose-200' },
    { key: 'unsure', color: 'bg-amber-400', active: 'border-amber-500 bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200' },
  ];

  return (
    <div className="space-y-2 rounded-xl border border-line p-3" data-testid="stance-bar">
      <div className="flex items-center justify-between text-xs text-ink-soft">
        <span className="font-medium text-ink">{t('groups.stance_title')}</span>
        <span>{total === 1 ? t('groups.stance_one') : t('groups.stance_n').replace('{n}', String(total))}</span>
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-line" aria-hidden>
        {options.map((o) => <span key={o.key} className={o.color} style={{ width: `${pct(state.stances[o.key])}%` }} />)}
      </div>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            disabled={!canTake}
            onClick={() => take(o.key)}
            aria-pressed={state.yourStance === o.key}
            className={`min-h-9 rounded-full border px-3 text-sm transition-colors disabled:cursor-default disabled:opacity-70 ${
              state.yourStance === o.key ? o.active : 'border-line text-ink-soft hover:border-ink-faint'
            }`}
          >
            {t(`groups.stance_${o.key}`)} · {state.stances[o.key]}
          </button>
        ))}
      </div>
    </div>
  );
}

interface EndorsementView {
  id: number;
  status: 'open' | 'passed' | 'failed' | 'withdrawn';
  openedBy: number;
  openedAt: string;
  closesAt: string;
  settledAt: string | null;
  tally: { eligible: number; yes: number; no: number; abstain: number };
  threshold: number;
  you: { eligible: boolean; choice: 'yes' | 'no' | 'abstain' | null; note: string | null } | null;
  minority: Array<{ userId: number; name: string; note: string }>;
}

interface EndorsementState {
  endorsement: EndorsementView | null;
  canOpen: boolean;
  canWithdraw: boolean;
  canPromote: boolean;
}

export function EndorsementPanel({ communityId, postId, onPromote, onChange }: {
  communityId: number;
  postId: number;
  onPromote: () => void;
  onChange?: () => void;
}) {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const [state, setState] = useState<EndorsementState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);

  const base = `/api/communities/${communityId}/posts/${postId}/endorsement`;
  const load = useCallback(async () => {
    try {
      const res = await api.get(base);
      const data = res.data as EndorsementState;
      setState(data);
      setNote(data.endorsement?.you?.note ?? '');
    } catch { setState(null); }
  }, [base]);
  useEffect(() => { void load(); }, [load]);

  const fail = (e: any) => toast({ title: e?.message || t('common.unknown_error'), variant: 'destructive' });

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); await load(); onChange?.(); } catch (e) { fail(e); }
    setBusy(false);
  }

  if (!state) return null;
  const e = state.endorsement;
  const date = (iso: string) => new Date(iso).toLocaleDateString(locale === 'en' ? 'en-GB' : 'el-GR', { day: 'numeric', month: 'long' });

  // Nothing yet, or the last attempt is over: offer to open a vote.
  if (!e || e.status === 'failed' || e.status === 'withdrawn') {
    return (
      <div className="space-y-2 rounded-xl border border-kyanos/30 bg-kyanos-wash p-4" data-testid="endorsement-panel">
        <div className="flex items-start gap-3">
          <Vote className="mt-0.5 h-5 w-5 shrink-0 text-kyanos" />
          <div className="flex-1 space-y-1 text-sm">
            <p className="font-medium text-ink">{t('groups.endorse_title')}</p>
            <p className="text-ink-soft">{t('groups.endorse_hint')}</p>
            {e?.status === 'failed' && (
              <p className="text-ink-soft">
                {t('groups.endorse_failed').replace('{yes}', String(e.tally.yes)).replace('{eligible}', String(e.tally.eligible)).replace('{threshold}', String(e.threshold))}
              </p>
            )}
          </div>
        </div>
        {state.canOpen && (
          <Button size="sm" disabled={busy} onClick={() => run(() => api.post(base, {}))} data-testid="endorsement-open">
            {t('groups.endorse_open')}
          </Button>
        )}
      </div>
    );
  }

  const { tally, threshold } = e;
  const progress = Math.min(100, (tally.yes / Math.max(1, threshold)) * 100);
  const you = e.you;

  return (
    <div className="space-y-3 rounded-xl border border-kyanos/30 bg-kyanos-wash p-4" data-testid="endorsement-panel">
      <div className="flex items-start gap-3">
        {e.status === 'passed' ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" /> : <Vote className="mt-0.5 h-5 w-5 shrink-0 text-kyanos" />}
        <div className="flex-1 text-sm">
          <p className="font-medium text-ink">
            {e.status === 'passed' ? t('groups.endorse_passed') : t('groups.endorse_title')}
          </p>
          <p className="text-ink-soft">
            {e.status === 'passed'
              ? t('groups.endorse_passed_detail').replace('{yes}', String(tally.yes)).replace('{eligible}', String(tally.eligible))
              : t('groups.endorse_open_detail').replace('{threshold}', String(threshold)).replace('{eligible}', String(tally.eligible)).replace('{date}', date(e.closesAt))}
          </p>
        </div>
      </div>

      <div className="space-y-1">
        <Progress value={progress} className="h-2" />
        <div className="flex flex-wrap gap-x-4 text-xs text-ink-soft">
          <span>{t('groups.endorse_yes')}: <b className="text-ink">{tally.yes}</b> / {threshold}</span>
          <span>{t('groups.endorse_no')}: {tally.no}</span>
          <span>{t('groups.endorse_abstain')}: {tally.abstain}</span>
          <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" />{t('groups.endorse_not_voted').replace('{n}', String(tally.eligible - tally.yes - tally.no - tally.abstain))}</span>
        </div>
      </div>

      {e.status === 'open' && you?.eligible && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {(['yes', 'no', 'abstain'] as const).map((choice) => (
              <Button
                key={choice}
                size="sm"
                variant={you.choice === choice ? 'default' : 'outline'}
                disabled={busy}
                data-testid={`endorsement-${choice}`}
                onClick={() => {
                  if (choice === 'no') setNoteOpen(true);
                  void run(() => api.put(`${base}/ballot`, { choice, note: choice === 'no' ? note : null }));
                }}
              >
                {t(`groups.endorse_${choice}`)}
              </Button>
            ))}
          </div>
          {you.choice && <p className="text-xs text-ink-soft">{t('groups.endorse_you_voted').replace('{choice}', t(`groups.endorse_${you.choice}`))}</p>}
        </div>
      )}
      {e.status === 'open' && you && !you.eligible && (
        <p className="text-xs text-ink-soft">{t('groups.endorse_not_eligible')}</p>
      )}

      {/* A no voter may say why, during the vote or after it passed. */}
      {you?.choice === 'no' && (noteOpen || e.status === 'passed' || !!you.note) && (
        <div className="space-y-2">
          <Textarea value={note} onChange={(ev) => setNote(ev.target.value)} rows={3} maxLength={1000}
            placeholder={t('groups.minority_placeholder')} />
          <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.put(`${base}/note`, { note }))}>
            {t('groups.minority_save')}
          </Button>
        </div>
      )}

      {e.minority.length > 0 && (
        <div className="space-y-2 border-t border-line pt-3">
          <p className="text-xs font-medium uppercase tracking-wide text-ink-soft">{t('groups.minority_title')}</p>
          {e.minority.map((m) => (
            <blockquote key={m.userId} className="border-l-2 border-rose-400 pl-3 text-sm">
              <p className="whitespace-pre-wrap text-ink">{m.note}</p>
              <footer className="mt-1 text-xs text-ink-soft">— {m.name}</footer>
            </blockquote>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {state.canPromote && (
          <Button size="sm" onClick={onPromote} data-testid="endorsement-promote">
            <Lightbulb className="mr-1 h-4 w-4" />{t('groups.promote')}
          </Button>
        )}
        {state.canWithdraw && (
          <Button size="sm" variant="ghost" disabled={busy}
            onClick={() => { if (window.confirm(t('groups.endorse_withdraw_confirm'))) void run(() => api.delete(base)); }}>
            <XCircle className="mr-1 h-4 w-4" />{t('groups.endorse_withdraw')}
          </Button>
        )}
      </div>
    </div>
  );
}
