/**
 * Community Settings Page
 *
 * Low-cost, high-leverage admin screen: exposes the community parametrization
 * contract already enforced by the backend without introducing a new design
 * system or expensive custom UI.
 */

import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'wouter';
import AppShell from '@/components/layout/AppShell';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { ArrowLeft, Save, Settings } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { useTranslation } from '@/hooks/use-translation';
import type { Community } from '@shared/schema';
import {
  CONSTITUTION_SCOPES,
  type CommunityJoinPolicy, type CommunitySortitionMode, type CommunitySynthesisMode, type CommunityType,
  type CommunityVisibilityLevel, type ConstitutionScope,
} from '@shared/community-settings';
import { AutonomousSettingsView } from './community-settings-autonomous';
import { DiscordSettingsCard } from '@/components/community/DiscordSettingsCard';
import { VoteRulesSection, type VoteRulesForm } from '@/components/community/VoteRulesSection';
import { voteRulesFor } from '@shared/proposal-kinds';
import { useAuth } from '@/hooks/use-auth';
import { type CommunityProposalPolicy, type CommunityGroupCreationPolicy, effectiveProposalPolicy } from '@shared/community-settings';

interface CommunitySettingsForm extends VoteRulesForm {
  name: string;
  description: string;
  type: CommunityType;
  maxConcurrentVotes: number;
  sortitionSize: number;
  sortitionMode: CommunitySortitionMode;
  sortitionResponseHours: number;
  synthesisMode: CommunitySynthesisMode;
  amendmentThreshold: string;
  amendmentInclusionThreshold: string;
  maxAmendmentsPerProposal: number;
  proposalPolicy: CommunityProposalPolicy;
  joinPolicy: CommunityJoinPolicy;
  memberListVisibility: CommunityVisibilityLevel;
  contentVisibility: CommunityVisibilityLevel;
  constitutionScope: ConstitutionScope;
  authorReviewHours: number;
  communitySignalHours: number;
  votingHours: number;
  finalReviewHours: number;
  deliberationMinHours: number;
  deliberationMaxHours: number;
  groupsEnabled: boolean;
  groupCreationPolicy: CommunityGroupCreationPolicy;
}

function toForm(community: Community): CommunitySettingsForm {
  // Every kind's terms through the same reader the form and the server use,
  // so defaults and crossed ranges look here exactly as they behave there.
  const row = community as unknown as Record<string, unknown>;
  const decision = voteRulesFor(row, 'decision');
  const statute = voteRulesFor(row, 'statute');
  const election = voteRulesFor(row, 'election');
  const poll = voteRulesFor(row, 'poll');
  return {
    name: community.name ?? '',
    description: community.description ?? '',
    type: (community.type as CommunityType) || 'autonomous',
    maxConcurrentVotes: community.maxConcurrentVotes ?? -1,
    sortitionSize: community.sortitionSize ?? 12,
    sortitionMode: (community.sortitionMode as CommunitySortitionMode) || 'absolute',
    sortitionResponseHours: community.sortitionResponseHours ?? 72,
    synthesisMode: ((community as any).synthesisMode as CommunitySynthesisMode) || 'ai',
    amendmentThreshold: String(community.amendmentThreshold ?? '0.5'),
    amendmentInclusionThreshold: String((community as any).amendmentInclusionThreshold ?? '0.6'),
    maxAmendmentsPerProposal: community.maxAmendmentsPerProposal ?? -1,
    proposalPolicy: effectiveProposalPolicy(community as any),
    joinPolicy: ((community as any).joinPolicy as CommunityJoinPolicy) || 'open',
    memberListVisibility: ((community as any).memberListVisibility as CommunityVisibilityLevel) || 'public',
    contentVisibility: ((community as any).contentVisibility as CommunityVisibilityLevel) || 'public',
    constitutionScope: ((community as any).constitutionScope as ConstitutionScope) || 'all',
    authorReviewHours: (community as any).authorReviewHours ?? 72,
    communitySignalHours: (community as any).communitySignalHours ?? 48,
    votingHours: (community as any).votingHours ?? 168,
    finalReviewHours: (community as any).finalReviewHours ?? 24,
    deliberationMinHours: (community as any).deliberationMinHours ?? 24,
    deliberationMaxHours: (community as any).deliberationMaxHours ?? 336,
    votingMinHours: decision.minHours,
    votingMaxHours: decision.maxHours,
    decisionMajority: decision.majority ?? 'simple',
    minParticipationPct: String(decision.quorumPct ?? 0),
    statuteEnabled: statute.enabled,
    statuteMinHours: statute.minHours,
    statuteMaxHours: statute.maxHours,
    statuteMajority: statute.majority ?? 'two_thirds',
    statuteMinParticipationPct: String(statute.quorumPct ?? 0),
    electionEnabled: election.enabled,
    electionMinHours: election.minHours,
    electionMaxHours: election.maxHours,
    electionMinParticipationPct: String(election.quorumPct ?? 0),
    electionNominationsEnabled: election.codrafting,
    pollEnabled: poll.enabled,
    pollMinHours: poll.minHours,
    pollMaxHours: poll.maxHours,
    pollSuggestionsEnabled: poll.codrafting,
    groupsEnabled: (community as any).groupsEnabled === true,
    groupCreationPolicy: ((community as any).groupCreationPolicy as CommunityGroupCreationPolicy) || 'all_members',
  };
}

export default function CommunitySettingsPage() {
  const params = useParams();
  const communityId = params.id;
  const [, navigate] = useLocation();
  const { t } = useTranslation();
  const { toast } = useToast();

  const { user } = useAuth();
  const [form, setForm] = useState<CommunitySettingsForm | null>(null);
  const [community, setCommunity] = useState<Community | null>(null);
  const [isMember, setIsMember] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!communityId) return;

    Promise.all([
      api.get<Community>(`/api/communities/${communityId}`),
      api.get<{ members: Array<{ userId: number; role: string }> }>(`/api/communities/${communityId}/members`).catch(() => ({ data: { members: [] as Array<{ userId: number; role: string }> } })),
    ])
      .then(([communityResp, membersResp]) => {
        setCommunity(communityResp.data);
        setForm(toForm(communityResp.data));
        if (user) {
          const me = membersResp.data.members.find((m) => m.userId === user.id);
          setIsMember(!!me);
          setCanEdit(me?.role === 'admin' || me?.role === 'founder');
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : t('community.settings_load_error')))
      .finally(() => setLoading(false));
  }, [communityId, t, user]);

  function update<K extends keyof CommunitySettingsForm>(key: K, value: CommunitySettingsForm[K]) {
    setForm((current) => current ? { ...current, [key]: value } : current);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!communityId || !form) return;

    setSaving(true);
    setError(null);

    try {
      const payload = {
        ...form,
        minParticipationPct: form.minParticipationPct.trim(),
        statuteMinParticipationPct: form.statuteMinParticipationPct.trim(),
        electionMinParticipationPct: form.electionMinParticipationPct.trim(),
        amendmentThreshold: form.amendmentThreshold.trim(),
        amendmentInclusionThreshold: form.amendmentInclusionThreshold.trim(),
      };

      const resp = await api.patch<Community>(`/api/communities/${communityId}`, payload);
      setForm(toForm(resp.data));
      toast({ title: t('community.settings_saved'), description: t('community.settings_saved_description') });
    } catch (err) {
      const message = err instanceof ApiError || err instanceof Error
        ? err.message
        : t('community.settings_save_error');
      setError(message);
      toast({ title: t('community.settings_save_error'), description: message, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell breadcrumb={[{ label: t('nav.communities'), href: '/communities' }, { label: t('community.settings_title') }]}>
      <Button variant="ghost" className="mb-4" onClick={() => navigate(`/communities/${communityId}`)}>
        <ArrowLeft className="w-4 h-4 mr-2" />
        {t('common.back')}
      </Button>

        {communityId && user && <DiscordSettingsCard communityId={communityId} />}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings className="w-5 h-5" />
              {t('community.settings_title')}
            </CardTitle>
            <CardDescription>{t('community.settings_description')}</CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="py-8 text-center text-muted-foreground">{t('common.loading')}</div>
            ) : !form || !community ? (
              <div className="py-8 text-center text-muted-foreground">{t('community.not_found')}</div>
            ) : community.type === 'autonomous' && communityId ? (
              <AutonomousSettingsView communityId={communityId} isMember={isMember} />
            ) : (
              <form onSubmit={handleSubmit} className="space-y-8">
                {!canEdit && (
                  <div className="rounded-md border border-amber-300/40 bg-amber-50/40 p-3 text-sm">
                    {t('community.settings_read_only') || 'Read-only view — only admins and the founder can change settings here.'}
                  </div>
                )}
                <fieldset disabled={!canEdit} className="space-y-8">
                <section className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold">{t('community.settings_identity')}</h2>
                    <p className="text-sm text-muted-foreground">{t('community.settings_identity_help')}</p>
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="name">{t('community.name_label')}</Label>
                      <Input id="name" value={form.name} onChange={(e) => update('name', e.target.value)} required />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="type">{t('community.type_label')}</Label>
                      <Select value={form.type} onValueChange={(value) => update('type', value as CommunityType)}>
                        <SelectTrigger id="type"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="autonomous">{t('community.type_autonomous')}</SelectItem>
                          <SelectItem value="managed">{t('community.type_managed')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="description">{t('community.description_label')}</Label>
                    <Textarea id="description" value={form.description} rows={3} onChange={(e) => update('description', e.target.value)} />
                  </div>
                </section>

                <section className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold">{t('community.settings_governance')}</h2>
                    <p className="text-sm text-muted-foreground">{t('community.settings_governance_help')}</p>
                  </div>

                  {/* Managed only: an autonomous community has no admin team to
                      reserve anything for, so the choice would be a fiction. */}
                  {form.type === 'managed' && (
                    <div className="space-y-4 rounded-sm border border-line p-4">
                      <div>
                        <h3 className="text-sm font-semibold text-ink">{t('community.proposal_policy_label')}</h3>
                        <p className="mt-1 text-xs leading-relaxed text-ink-soft">{t('community.proposal_policy_help')}</p>
                      </div>

                      <div className="flex items-start justify-between gap-4">
                        <Label htmlFor="membersMayPropose" className="flex-1 cursor-pointer font-normal">
                          <span className="block text-sm text-ink">{t('community.proposal_policy_members')}</span>
                          <span className="mt-0.5 block text-xs text-ink-faint">{t('community.proposal_policy_members_help')}</span>
                        </Label>
                        <Switch
                          id="membersMayPropose"
                          data-testid="toggle-members-propose"
                          checked={form.proposalPolicy === 'all_members'}
                          onCheckedChange={(on) => update('proposalPolicy', on ? 'all_members' : 'admins')}
                        />
                      </div>

                      {/* Only meaningful while members are excluded: if everyone
                          may propose, so may the admins, and a switch that
                          changed nothing would be a lie. */}
                      {form.proposalPolicy !== 'all_members' && (
                        <div className="flex items-start justify-between gap-4 border-t border-line pt-4">
                          <Label htmlFor="adminsMayPropose" className="flex-1 cursor-pointer font-normal">
                            <span className="block text-sm text-ink">{t('community.proposal_policy_admins')}</span>
                            <span className="mt-0.5 block text-xs text-ink-faint">{t('community.proposal_policy_admins_help')}</span>
                          </Label>
                          <Switch
                            id="adminsMayPropose"
                            data-testid="toggle-admins-propose"
                            checked={form.proposalPolicy === 'admins'}
                            onCheckedChange={(on) => update('proposalPolicy', on ? 'admins' : 'founder')}
                          />
                        </div>
                      )}

                      {form.proposalPolicy !== 'all_members' && (
                        <p className="rounded-sm bg-warn-wash px-3 py-2 text-xs leading-relaxed text-warn" data-testid="proposal-policy-warning">
                          {t('community.proposal_policy_cost')}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="maxConcurrentVotes">{t('community.max_concurrent_votes')}</Label>
                      <Input id="maxConcurrentVotes" type="number" value={form.maxConcurrentVotes} onChange={(e) => update('maxConcurrentVotes', Number(e.target.value))} />
                      <p className="text-xs text-muted-foreground">{t('community.unlimited_hint')}</p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="joinPolicy">{t('community.join_policy_label') || 'Join policy'}</Label>
                    <Select value={form.joinPolicy} onValueChange={(value) => update('joinPolicy', value as CommunityJoinPolicy)}>
                      <SelectTrigger id="joinPolicy"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="open">{t('community.join_policy_open') || 'Open — anyone can join'}</SelectItem>
                        <SelectItem value="approval">{t('community.join_policy_approval') || 'Approval — admins approve each request'}</SelectItem>
                        <SelectItem value="invite_only">{t('community.join_policy_invite_only') || 'Invite-only — no public applications'}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">{t('community.join_policy_help') || 'How prospective members get into the community.'}</p>
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="memberListVisibility">{t('community.member_list_visibility') || 'Ορατότητα καταλόγου μελών'}</Label>
                      <Select value={form.memberListVisibility} onValueChange={(value) => update('memberListVisibility', value as CommunityVisibilityLevel)}>
                        <SelectTrigger id="memberListVisibility"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="public">{t('community.visibility_public') || 'Δημόσια'}</SelectItem>
                          <SelectItem value="members">{t('community.visibility_members') || 'Μόνο μέλη'}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{t('community.member_list_visibility_help') || 'Ο αριθμός μελών, ο ιδρυτής και οι διαχειριστές παραμένουν πάντα δημόσιοι.'}</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="contentVisibility">{t('community.content_visibility') || 'Ορατότητα περιεχομένου'}</Label>
                      <Select value={form.contentVisibility} onValueChange={(value) => update('contentVisibility', value as CommunityVisibilityLevel)}>
                        <SelectTrigger id="contentVisibility"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="public">{t('community.visibility_public') || 'Δημόσιο'}</SelectItem>
                          <SelectItem value="members">{t('community.visibility_members') || 'Μόνο μέλη'}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{t('community.content_visibility_help') || 'Καλύπτει προτάσεις, συζητήσεις, ψηφοφορίες και τα συνημμένα αρχεία/πολυμέσα. Για ουσιαστική ιδιωτικότητα συνδυάστε με πολιτική εισδοχής με έγκριση ή πρόσκληση.'}</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="constitutionScope">{t('community.constitution_scope')}</Label>
                      <Select value={form.constitutionScope} onValueChange={(value) => update('constitutionScope', value as ConstitutionScope)}>
                        <SelectTrigger id="constitutionScope"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {CONSTITUTION_SCOPES.map((scope) => (
                            <SelectItem key={scope} value={scope}>{t(`community.constitution_scope_${scope}`)}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{t('community.constitution_scope_help')}</p>
                    </div>
                  </div>
                </section>

                <section className="space-y-4" data-testid="settings-groups">
                  <div>
                    <h2 className="text-lg font-semibold">{t('groups.settings_title')}</h2>
                    <p className="text-sm text-muted-foreground">{t('groups.settings_help')}</p>
                  </div>
                  <div className="flex items-start justify-between gap-4 rounded-sm border border-line p-4">
                    <Label htmlFor="groupsEnabled" className="flex-1 cursor-pointer font-normal">
                      <span className="block text-sm text-ink">{t('community.groups_enabled')}</span>
                      <span className="mt-0.5 block text-xs text-ink-faint">{t('community.groups_enabled_help')}</span>
                    </Label>
                    <Switch id="groupsEnabled" checked={form.groupsEnabled} onCheckedChange={(on) => update('groupsEnabled', on)} />
                  </div>
                  {form.groupsEnabled && form.type === 'managed' && (
                    <div className="space-y-2">
                      <Label htmlFor="groupCreationPolicy">{t('groups.creation_policy')}</Label>
                      <Select value={form.groupCreationPolicy} onValueChange={(value) => update('groupCreationPolicy', value as CommunityGroupCreationPolicy)}>
                        <SelectTrigger id="groupCreationPolicy"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all_members">{t('groups.creation_policy_all_members')}</SelectItem>
                          <SelectItem value="admins">{t('groups.creation_policy_admins')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </section>

                <details className="group rounded-xl border border-line p-4 open:space-y-8" data-testid="settings-advanced">
                  <summary className="cursor-pointer list-none select-none">
                    <span className="text-lg font-semibold">{t('settings.advanced_title')}</span>
                    <span className="block text-sm text-muted-foreground">{t('settings.advanced_help')}</span>
                  </summary>

                <VoteRulesSection
                  form={form}
                  update={(key: keyof VoteRulesForm, value: unknown) => update(key, value as never)}
                />

                <section className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold">{t('community.settings_deliberation')}</h2>
                    <p className="text-sm text-muted-foreground">{t('community.settings_deliberation_help')}</p>
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="amendmentThreshold">{t('community.amendment_threshold')}</Label>
                      <Input id="amendmentThreshold" type="number" min="0" max="1" step="0.05" value={form.amendmentThreshold} onChange={(e) => update('amendmentThreshold', e.target.value)} />
                      <p className="text-xs text-muted-foreground">{t('community.amendment_threshold_help')}</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="maxAmendmentsPerProposal">{t('community.max_amendments')}</Label>
                      <Input id="maxAmendmentsPerProposal" type="number" value={form.maxAmendmentsPerProposal} onChange={(e) => update('maxAmendmentsPerProposal', Number(e.target.value))} />
                      <p className="text-xs text-muted-foreground">{t('community.unlimited_hint')}</p>
                    </div>
                    <div className="space-y-2 md:col-span-2">
                      <Label htmlFor="amendmentInclusionThreshold">{t('community.amendment_inclusion_threshold') || 'Όριο συμπερίληψης βάσει δημοφιλίας'}</Label>
                      <Input id="amendmentInclusionThreshold" type="number" min="0" max="1" step="0.05" value={form.amendmentInclusionThreshold} onChange={(e) => update('amendmentInclusionThreshold', e.target.value)} />
                      <p className="text-xs text-muted-foreground">{t('community.amendment_inclusion_threshold_help') || 'Όριο δημοφιλίας (0–1) πάνω από το οποίο μια τροπολογία εντάσσεται στο τελικό κείμενο ακόμη και χωρίς ρητή αποδοχή από τον συγγραφέα. Το 1 σημαίνει "μόνο όσες αποδέχτηκε ο συγγραφέας".'}</p>
                    </div>
                  </div>
                </section>

                <section className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold">{t('community.settings_sortition')}</h2>
                    <p className="text-sm text-muted-foreground">{t('community.settings_sortition_help')}</p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="synthesisMode">{t('community.synthesis_mode') || 'Σύνθεση τελικού κειμένου'}</Label>
                    <Select value={form.synthesisMode} onValueChange={(value) => update('synthesisMode', value as CommunitySynthesisMode)}>
                      <SelectTrigger id="synthesisMode"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="ai">{t('community.synthesis_mode_ai') || 'AI (προεπιλογή)'}</SelectItem>
                        <SelectItem value="sortition">{t('community.synthesis_mode_sortition') || 'Κληρωτό σώμα (με AI ως εφεδρεία)'}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      {t('community.synthesis_mode_help')
                        || 'Ποιος γράφει το τελικό κείμενο όταν κλείνει η συνδιαμόρφωση. Με «Κληρωτό σώμα», σώμα κληρώνεται μόνο όταν τα μέλη στηρίζουν έντονα μια τροποποίηση που απέρριψε ο συντάκτης (βλ. «Όριο σήματος τροπολογίας»)· τις άλλες προτάσεις τις συνθέτει το AI. Αν το σώμα δεν σχηματιστεί ή δεν υποβάλει κείμενο εγκαίρως, τη σύνθεση αναλαμβάνει το AI ώστε η πρόταση να μην κολλήσει.'}
                    </p>
                  </div>

                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="space-y-2">
                      <Label htmlFor="sortitionSize">{t('community.sortition_size')}</Label>
                      <Input id="sortitionSize" type="number" min="3" max="500" value={form.sortitionSize} onChange={(e) => update('sortitionSize', Number(e.target.value))} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="sortitionMode">{t('community.sortition_mode')}</Label>
                      <Select value={form.sortitionMode} onValueChange={(value) => update('sortitionMode', value as CommunitySortitionMode)}>
                        <SelectTrigger id="sortitionMode"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="absolute">{t('community.sortition_mode_absolute')}</SelectItem>
                          <SelectItem value="percentage">{t('community.sortition_mode_percentage')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="sortitionResponseHours">{t('community.sortition_response_hours')}</Label>
                      <Input id="sortitionResponseHours" type="number" min="1" max="720" value={form.sortitionResponseHours} onChange={(e) => update('sortitionResponseHours', Number(e.target.value))} />
                    </div>
                  </div>
                </section>

                <section className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold">Χρονικά όρια φάσεων</h2>
                    <p className="text-sm text-muted-foreground">
                      Ορίστε πόσες ώρες διαρκεί κάθε φάση πριν από την αυτόματη μετάβαση στην επόμενη. Η τιμή 0 σημαίνει χωρίς χρονικό όριο.
                    </p>
                  </div>

                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="space-y-2">
                      <Label htmlFor="authorReviewHours">Αξιολόγηση συγγραφέα (ώρες)</Label>
                      <Input
                        id="authorReviewHours"
                        type="number"
                        min="0"
                        max="8760"
                        value={form.authorReviewHours}
                        onChange={(e) => update('authorReviewHours', Number(e.target.value))}
                      />
                      <p className="text-xs text-muted-foreground">Προεπιλογή: 72 ώρες (3 ημέρες). 0 = χωρίς όριο.</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="communitySignalHours">Κοινοτικό σήμα (ώρες)</Label>
                      <Input
                        id="communitySignalHours"
                        type="number"
                        min="0"
                        max="8760"
                        value={form.communitySignalHours}
                        onChange={(e) => update('communitySignalHours', Number(e.target.value))}
                      />
                      <p className="text-xs text-muted-foreground">Προεπιλογή: 48 ώρες (2 ημέρες). 0 = χωρίς όριο.</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="votingHours">Ψηφοφορία (ώρες)</Label>
                      <Input
                        id="votingHours"
                        type="number"
                        min="0"
                        max="8760"
                        value={form.votingHours}
                        onChange={(e) => update('votingHours', Number(e.target.value))}
                      />
                      <p className="text-xs text-muted-foreground">Προεπιλογή: 168 ώρες (7 ημέρες). 0 = χωρίς όριο.</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="finalReviewHours">Κρίση τροπολογιών πριν την ψηφοφορία (ώρες)</Label>
                      <Input
                        id="finalReviewHours"
                        type="number"
                        min="0"
                        max="8760"
                        value={form.finalReviewHours}
                        onChange={(e) => update('finalReviewHours', Number(e.target.value))}
                      />
                      <p className="text-xs text-muted-foreground">
                        Μετά τη λήξη της συνδιαμόρφωσης ο συγγραφέας βλέπει το συγχωνευμένο κείμενο και προλαβαίνει να κρίνει
                        ό,τι εκκρεμεί. Η σιωπή αποδέχεται το κείμενο. Προεπιλογή: 24 ώρες.
                      </p>
                    </div>
                  </div>

                  <div className="space-y-3 pt-2">
                    <div>
                      <h3 className="text-sm font-medium">Διάρκεια συνδιαμόρφωσης που μπορεί να επιλέξει ο συντάκτης</h3>
                      <p className="text-xs text-muted-foreground">
                        Ο συντάκτης ορίζει τη δική του διάρκεια, αλλά μόνο μέσα σε αυτό το εύρος. Η διάρκεια της ψηφοφορίας
                        ορίζεται για κάθε τύπο στους «Κανόνες ψηφοφορίας».
                      </p>
                    </div>
                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="deliberationMinHours">Συνδιαμόρφωση: ελάχιστο</Label>
                        <Input
                          id="deliberationMinHours"
                          type="number"
                          min="1"
                          max="8760"
                          value={form.deliberationMinHours}
                          onChange={(e) => update('deliberationMinHours', Number(e.target.value))}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="deliberationMaxHours">Συνδιαμόρφωση: μέγιστο</Label>
                        <Input
                          id="deliberationMaxHours"
                          type="number"
                          min="1"
                          max="8760"
                          value={form.deliberationMaxHours}
                          onChange={(e) => update('deliberationMaxHours', Number(e.target.value))}
                        />
                      </div>
                    </div>
                  </div>
                </section>
                </details>

                </fieldset>

                {error && <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}

                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <Button type="button" variant="outline" onClick={() => navigate(`/communities/${communityId}`)}>
                    {t('common.cancel')}
                  </Button>
                  <Button type="submit" disabled={saving || !form.name.trim() || !canEdit}>
                    <Save className="w-4 h-4 mr-2" />
                    {saving ? t('community.settings_saving') : t('community.settings_save')}
                  </Button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>
    </AppShell>
  );
}
