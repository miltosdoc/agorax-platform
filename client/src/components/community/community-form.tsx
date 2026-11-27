/**
 * Community creation walkthrough.
 *
 * A handful of plain questions instead of forty fields. Each answer sets a
 * group of settings behind the scenes (the pace alone sets a dozen durations,
 * majorities and quorums — see PACE_PRESETS); the founder sees the result in
 * plain sentences before creating, and every value stays editable on the
 * advanced settings page afterwards.
 */

import { useState, type ReactNode } from 'react';
import { useLocation } from 'wouter';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';
import { api } from '@/lib/api';
import { useTranslation } from '@/hooks/use-translation';
import { useQueryClient } from '@tanstack/react-query';
import {
  PACE_PRESETS,
  type CommunityJoinPolicy, type CommunityPace, type CommunityType, type CommunityVisibilityLevel,
} from '@shared/community-settings';

type GroupsChoice = 'off' | 'all_members' | 'admins';

const STEPS = ['basics', 'decide', 'join', 'visibility', 'pace', 'groups', 'review'] as const;
type Step = typeof STEPS[number];

function days(hours: number): number {
  return Math.round((hours / 24) * 10) / 10;
}

function OptionCard({ selected, onSelect, title, help, testId }: {
  selected: boolean; onSelect: () => void; title: string; help: string; testId?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={testId}
      onClick={onSelect}
      className={`flex w-full items-start gap-3 rounded-xl border p-4 text-left transition-colors ${
        selected ? 'border-kyanos bg-kyanos-wash' : 'border-line bg-surface hover:border-ink-faint'
      }`}
    >
      <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
        selected ? 'border-kyanos bg-kyanos text-white' : 'border-ink-faint'
      }`}>
        {selected && <Check className="h-3 w-3" />}
      </span>
      <span>
        <span className="block font-medium text-ink">{title}</span>
        <span className="mt-1 block text-sm leading-relaxed text-ink-soft">{help}</span>
      </span>
    </button>
  );
}

function Question({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold text-ink">{title}</h2>
        {help && <p className="mt-1 text-sm leading-relaxed text-ink-soft">{help}</p>}
      </div>
      <div role="radiogroup" className="space-y-3">{children}</div>
    </div>
  );
}

export function CommunityForm() {
  const [, navigate] = useLocation();
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Step>('basics');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<CommunityType>('autonomous');
  const [joinPolicy, setJoinPolicy] = useState<CommunityJoinPolicy>('open');
  const [visibility, setVisibility] = useState<CommunityVisibilityLevel>('public');
  const [pace, setPace] = useState<CommunityPace>('balanced');
  const [groups, setGroups] = useState<GroupsChoice>('off');
  const [openAdvanced, setOpenAdvanced] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const index = STEPS.indexOf(step);
  const canContinue = step !== 'basics' || name.trim().length > 0;
  // "Admins only" means nothing without admins.
  const groupsChoice: GroupsChoice = type === 'autonomous' && groups === 'admins' ? 'all_members' : groups;

  const next = () => setStep(STEPS[Math.min(index + 1, STEPS.length - 1)]);
  const back = () => (index === 0 ? navigate('/communities') : setStep(STEPS[index - 1]));

  const handleCreate = async () => {
    setError(null);
    setLoading(true);
    try {
      const resp = await api.post('/api/communities', {
        name: name.trim(),
        description: description.trim(),
        type,
        joinPolicy,
        memberListVisibility: visibility,
        contentVisibility: visibility,
        pace,
        groupsEnabled: groupsChoice !== 'off',
        groupCreationPolicy: groupsChoice === 'admins' ? 'admins' : 'all_members',
      });
      const data = resp.data as { id: number };
      await queryClient.invalidateQueries({ queryKey: ['/api/communities'] });
      navigate(openAdvanced ? `/communities/${data.id}/settings` : `/communities/${data.id}`);
    } catch (err: any) {
      setError(err.message || t('community.create_error'));
    }
    setLoading(false);
  };

  const p = PACE_PRESETS[pace];
  const summary: string[] = [
    t(type === 'autonomous' ? 'wizard.sum_autonomous' : 'wizard.sum_managed'),
    t(`wizard.sum_join_${joinPolicy}`),
    t(visibility === 'public' ? 'wizard.sum_public' : 'wizard.sum_members'),
    t('wizard.sum_pace')
      .replace('{deliberation}', String(days(p.deliberationMinHours)))
      .replace('{voting}', String(days(p.votingHours)))
      .replace('{statute}', t(`community.majority_${p.statuteMajority}`)),
    t(groupsChoice === 'off' ? 'wizard.sum_groups_off' : groupsChoice === 'admins' ? 'wizard.sum_groups_admins' : 'wizard.sum_groups_all'),
  ];

  return (
    <Card className="rounded-2xl border-line">
      <CardHeader>
        <CardTitle>{t('community.create_title')}</CardTitle>
        <CardDescription>
          {t('wizard.step_of').replace('{n}', String(index + 1)).replace('{total}', String(STEPS.length))}
        </CardDescription>
        <div className="mt-2 flex gap-1" aria-hidden>
          {STEPS.map((s, i) => (
            <span key={s} className={`h-1.5 flex-1 rounded-full ${i <= index ? 'bg-kyanos' : 'bg-line'}`} />
          ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {step === 'basics' && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-semibold text-ink">{t('wizard.basics_title')}</h2>
              <p className="mt-1 text-sm text-ink-soft">{t('community.createBasics')}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="name">{t('community.name_label')} *</Label>
              <Input id="name" value={name} onChange={(e) => setName(e.target.value)}
                placeholder={t('community.name_placeholder')} maxLength={120} autoFocus
                className="min-h-12 rounded-xl text-base" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="description">{t('community.description_label')}</Label>
              <Textarea id="description" value={description} onChange={(e) => setDescription(e.target.value)}
                placeholder={t('community.description_placeholder')} rows={4}
                className="rounded-xl text-base leading-relaxed" />
            </div>
          </div>
        )}

        {step === 'decide' && (
          <Question title={t('wizard.decide_title')} help={t('wizard.decide_help')}>
            <OptionCard testId="wizard-autonomous" selected={type === 'autonomous'} onSelect={() => setType('autonomous')}
              title={t('wizard.decide_autonomous')} help={t('wizard.decide_autonomous_help')} />
            <OptionCard testId="wizard-managed" selected={type === 'managed'} onSelect={() => setType('managed')}
              title={t('wizard.decide_managed')} help={t('wizard.decide_managed_help')} />
          </Question>
        )}

        {step === 'join' && (
          <Question title={t('community.createMembershipLabel')}>
            {(['open', 'approval', 'invite_only'] as const).map((value) => (
              <OptionCard key={value} selected={joinPolicy === value} onSelect={() => setJoinPolicy(value)}
                title={t(`wizard.join_${value}`)} help={t(`wizard.join_${value}_help`)} />
            ))}
          </Question>
        )}

        {step === 'visibility' && (
          <Question title={t('wizard.visibility_title')}>
            <OptionCard selected={visibility === 'public'} onSelect={() => setVisibility('public')}
              title={t('wizard.visibility_public')} help={t('wizard.visibility_public_help')} />
            <OptionCard selected={visibility === 'members'} onSelect={() => setVisibility('members')}
              title={t('wizard.visibility_members')} help={t('wizard.visibility_members_help')} />
          </Question>
        )}

        {step === 'pace' && (
          <Question title={t('wizard.pace_title')} help={t('wizard.pace_help')}>
            {(['fast', 'balanced', 'careful'] as const).map((value) => {
              const preset = PACE_PRESETS[value];
              const help = t(`wizard.pace_${value}_help`)
                .replace('{deliberation}', String(days(preset.deliberationMinHours)))
                .replace('{voting}', String(days(preset.votingHours)));
              return (
                <OptionCard key={value} testId={`wizard-pace-${value}`} selected={pace === value} onSelect={() => setPace(value)}
                  title={t(`wizard.pace_${value}`)} help={help} />
              );
            })}
          </Question>
        )}

        {step === 'groups' && (
          <Question title={t('wizard.groups_title')} help={t('wizard.groups_help')}>
            <OptionCard selected={groupsChoice === 'off'} onSelect={() => setGroups('off')}
              title={t('wizard.groups_off')} help={t('wizard.groups_off_help')} />
            <OptionCard selected={groupsChoice === 'all_members'} onSelect={() => setGroups('all_members')}
              title={t('wizard.groups_all')} help={t('wizard.groups_all_help')} />
            {type === 'managed' && (
              <OptionCard selected={groupsChoice === 'admins'} onSelect={() => setGroups('admins')}
                title={t('wizard.groups_admins')} help={t('wizard.groups_admins_help')} />
            )}
          </Question>
        )}

        {step === 'review' && (
          <div className="space-y-4">
            <h2 className="text-xl font-semibold text-ink">{t('wizard.review_title').replace('{name}', name.trim())}</h2>
            <ul className="space-y-2">
              {summary.map((line) => (
                <li key={line} className="flex gap-2 text-sm leading-relaxed text-ink">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-kyanos" />{line}
                </li>
              ))}
            </ul>
            {type === 'autonomous' && (
              <p className="rounded-xl bg-warn-wash px-4 py-3 text-sm leading-relaxed text-warn" data-testid="wizard-autonomous-warning">
                {t('wizard.review_autonomous_note')}
              </p>
            )}
            <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-soft">
              <Checkbox checked={openAdvanced} onCheckedChange={(v) => setOpenAdvanced(v === true)} />
              {t('wizard.review_open_advanced')}
            </label>
          </div>
        )}

        {error && <div className="rounded-xl bg-red-50 p-3 text-sm text-red-600">{error}</div>}

        <div className="flex justify-between gap-2 pt-2">
          <Button className="min-h-11 rounded-xl" type="button" variant="outline" onClick={back}>
            <ArrowLeft className="mr-2 h-4 w-4" />{index === 0 ? t('common.cancel') : t('common.back')}
          </Button>
          {step === 'review' ? (
            <Button className="min-h-11 rounded-xl" type="button" onClick={handleCreate} disabled={loading} data-testid="wizard-create">
              {loading ? t('community.creating') : t('community.create_button')}
            </Button>
          ) : (
            <Button className="min-h-11 rounded-xl" type="button" onClick={next} disabled={!canContinue} data-testid="wizard-next">
              {t('wizard.next')}<ArrowRight className="ml-2 h-4 w-4" />
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
