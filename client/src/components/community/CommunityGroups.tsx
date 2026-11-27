/**
 * Thematic groups (ομάδες) tab.
 *
 * The list of a community's groups, and one group's page: its header, its
 * members, and its own forum (CommunityForum scoped to the group). The open
 * group lives in the URL (?tab=groups&group=N) so a link to a group is a
 * link to that group.
 *
 * The group discusses; the community votes. Nothing here casts a vote for
 * the community — a group topic goes up as a proposal after 50%+1 of the
 * group's members endorse it, and then follows the ordinary proposal path.
 */

import { useCallback, useEffect, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { useTranslation } from '@/hooks/use-translation';
import { api } from '@/lib/api';
import { Archive, ArrowLeft, Crown, LogOut, Plus, Users, Vote } from 'lucide-react';
import { CommunityForum } from './CommunityForum';

interface GroupSummary {
  id: number;
  name: string;
  description: string | null;
  emoji: string | null;
  memberCount: number;
  topicCount: number;
  openEndorsements: number;
  archived: boolean;
  viewerRole: 'member' | 'coordinator' | null;
}

interface GroupDetail {
  group: { id: number; name: string; description: string | null; emoji: string | null; archived: boolean };
  memberCount: number;
  members: Array<{ userId: number; role: 'member' | 'coordinator'; name: string | null; username: string }>;
  viewerRole: 'member' | 'coordinator' | null;
  canJoin: boolean;
  canManage: boolean;
  canArchive: boolean;
  threshold: number;
}

interface Props {
  communityId: number;
  isMember: boolean;
  canManage: boolean;
}

function readGroupParam(): number | null {
  const raw = new URLSearchParams(window.location.search).get('group');
  return raw && /^\d+$/.test(raw) ? parseInt(raw, 10) : null;
}

export function CommunityGroups({ communityId, isMember, canManage }: Props) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [openId, setOpenId] = useState<number | null>(readGroupParam);
  const [list, setList] = useState<{ enabled: boolean; canCreate: boolean; groups: GroupSummary[] } | null>(null);
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: '', description: '', emoji: '' });
  const [busy, setBusy] = useState(false);
  const [mineOnly, setMineOnly] = useState(false);
  const [showMembers, setShowMembers] = useState(false);

  const fail = (e: any) => toast({ title: e?.message || t('common.unknown_error'), variant: 'destructive' });

  const setOpen = useCallback((id: number | null) => {
    setOpenId(id);
    setDetail(null);
    setShowMembers(false);
    const params = new URLSearchParams(window.location.search);
    params.set('tab', 'groups');
    params.delete('post');
    if (id) params.set('group', String(id)); else params.delete('group');
    window.history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
  }, []);

  const loadList = useCallback(async () => {
    try {
      const res = await api.get(`/api/communities/${communityId}/groups`);
      setList(res.data as typeof list);
    } catch (e) { setList({ enabled: false, canCreate: false, groups: [] }); }
  }, [communityId]);

  const loadDetail = useCallback(async (id: number) => {
    try {
      const res = await api.get(`/api/communities/${communityId}/groups/${id}`);
      setDetail(res.data as GroupDetail);
    } catch (e) { fail(e); setOpen(null); }
  }, [communityId, setOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (openId) void loadDetail(openId); else void loadList();
  }, [openId, loadDetail, loadList]);

  async function create() {
    if (!form.name.trim()) return;
    setBusy(true);
    try {
      const res = await api.post(`/api/communities/${communityId}/groups`, {
        name: form.name.trim(), description: form.description.trim(), emoji: form.emoji.trim(),
      });
      setForm({ name: '', description: '', emoji: '' });
      setCreating(false);
      setOpen((res.data as { id: number }).id);
    } catch (e) { fail(e); }
    setBusy(false);
  }

  async function act(path: string, body: unknown = {}) {
    if (!openId) return;
    setBusy(true);
    try {
      await api.post(`/api/communities/${communityId}/groups/${openId}/${path}`, body);
      await loadDetail(openId);
    } catch (e) { fail(e); }
    setBusy(false);
  }

  async function makeCoordinator(userId: number, role: 'member' | 'coordinator') {
    if (!openId) return;
    try {
      await api.put(`/api/communities/${communityId}/groups/${openId}/members/${userId}/role`, { role });
      await loadDetail(openId);
    } catch (e) { fail(e); }
  }

  // ── One group ────────────────────────────────────────────────────────────

  if (openId) {
    if (!detail) return <p className="text-sm text-muted-foreground">{t('common.loading')}</p>;
    const { group } = detail;
    const coordinators = detail.members.filter((m) => m.role === 'coordinator');
    const nameOf = (m: { name: string | null; username: string }) => m.name?.trim() || `@${m.username}`;
    return (
      <div className="space-y-5" data-testid="group-page">
        <Button variant="ghost" size="sm" onClick={() => setOpen(null)}>
          <ArrowLeft className="mr-1 h-4 w-4" />{t('groups.back_to_groups')}
        </Button>

        <Card className="rounded-2xl border-line">
          <CardContent className="space-y-4 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-2xl font-semibold text-ink">
                  {group.emoji && <span className="mr-2">{group.emoji}</span>}{group.name}
                  {group.archived && <Badge variant="outline" className="ml-2 align-middle">{t('groups.archived')}</Badge>}
                </h2>
                {group.description && <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-ink-soft">{group.description}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-soft">
                  <button type="button" className="inline-flex items-center gap-1 hover:text-ink" onClick={() => setShowMembers((v) => !v)}>
                    <Users className="h-3.5 w-3.5" />{t('groups.n_members').replace('{n}', String(detail.memberCount))}
                  </button>
                  {coordinators.length > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Crown className="h-3.5 w-3.5" />{coordinators.map(nameOf).join(', ')}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <Vote className="h-3.5 w-3.5" />{t('groups.threshold_note').replace('{n}', String(detail.threshold))}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {detail.canJoin && (
                  <Button className="min-h-11 rounded-xl" disabled={busy} onClick={() => act('join')} data-testid="group-join">
                    {t('groups.join')}
                  </Button>
                )}
                {detail.viewerRole && (
                  <>
                    <Badge className="min-h-8 rounded-full bg-kyanos-wash text-kyanos" variant="secondary">
                      {detail.viewerRole === 'coordinator' ? t('groups.role_coordinator') : t('groups.role_member')}
                    </Badge>
                    <Button variant="outline" className="min-h-11 rounded-xl" disabled={busy}
                      onClick={() => { if (window.confirm(t('groups.leave_confirm'))) void act('leave'); }}>
                      <LogOut className="mr-1 h-4 w-4" />{t('groups.leave')}
                    </Button>
                  </>
                )}
                {detail.canArchive && (
                  <Button variant="ghost" className="min-h-11 rounded-xl" disabled={busy}
                    onClick={() => {
                      if (group.archived || window.confirm(t('groups.archive_confirm'))) void act('archive', { archived: !group.archived });
                    }}>
                    <Archive className="mr-1 h-4 w-4" />{group.archived ? t('groups.unarchive') : t('groups.archive')}
                  </Button>
                )}
              </div>
            </div>
            {!isMember && <p className="text-sm text-ink-soft">{t('groups.join_community_first')}</p>}

            {showMembers && (
              <ul className="grid gap-2 border-t border-line pt-4 sm:grid-cols-2">
                {detail.members.map((m) => (
                  <li key={m.userId} className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate">
                      {nameOf(m)}
                      {m.role === 'coordinator' && <Crown className="ml-1 inline h-3.5 w-3.5 text-amber-500" />}
                    </span>
                    {detail.canManage && (
                      <Button variant="ghost" size="sm" className="h-7 text-xs"
                        onClick={() => makeCoordinator(m.userId, m.role === 'coordinator' ? 'member' : 'coordinator')}>
                        {m.role === 'coordinator' ? t('groups.make_member') : t('groups.make_coordinator')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <CommunityForum
          key={group.id}
          communityId={communityId}
          isMember={isMember}
          canManage={canManage}
          groupId={group.id}
        />
      </div>
    );
  }

  // ── All groups ───────────────────────────────────────────────────────────

  if (!list) return <p className="text-sm text-muted-foreground">{t('common.loading')}</p>;

  if (!list.enabled && list.groups.length === 0) {
    return (
      <Card className="rounded-2xl border-line">
        <CardContent className="p-8 text-center text-ink-soft">
          <Users className="mx-auto mb-3 h-8 w-8 opacity-50" />
          <p>{t('groups.disabled')}</p>
        </CardContent>
      </Card>
    );
  }

  const groups = mineOnly ? list.groups.filter((g) => g.viewerRole) : list.groups;

  return (
    <div className="space-y-4" data-testid="groups-list">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm text-ink-soft">{t('groups.intro')}</p>
        <div className="flex gap-2">
          {list.groups.some((g) => g.viewerRole) && (
            <Button variant={mineOnly ? 'default' : 'outline'} size="sm" onClick={() => setMineOnly((v) => !v)}>
              {t('groups.mine')}
            </Button>
          )}
          {list.canCreate && (
            <Button size="sm" onClick={() => setCreating((v) => !v)} data-testid="group-new">
              <Plus className="mr-1 h-4 w-4" />{t('groups.new')}
            </Button>
          )}
        </div>
      </div>

      {creating && (
        <Card className="rounded-2xl border-line">
          <CardContent className="space-y-3 p-4">
            <div className="flex gap-2">
              <Input className="w-16 text-center" value={form.emoji} maxLength={8} placeholder="🌿"
                aria-label={t('groups.emoji')} onChange={(e) => setForm({ ...form, emoji: e.target.value })} />
              <Input value={form.name} maxLength={60} placeholder={t('groups.name_placeholder')}
                onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <Textarea value={form.description} maxLength={500} rows={3} placeholder={t('groups.description_placeholder')}
              onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !form.name.trim()} onClick={create}>{t('groups.create')}</Button>
              <Button size="sm" variant="outline" onClick={() => setCreating(false)}>{t('common.cancel')}</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {groups.length === 0 ? (
        <Card className="rounded-2xl border-line">
          <CardContent className="p-8 text-center text-ink-soft">
            <Users className="mx-auto mb-3 h-8 w-8 opacity-50" />
            <p>{t('groups.empty')}</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {groups.map((g) => (
            <Card key={g.id} className="cursor-pointer rounded-2xl border-line transition-colors hover:bg-muted/40" onClick={() => setOpen(g.id)}>
              <CardContent className="space-y-2 p-4">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold text-ink">{g.emoji && <span className="mr-1.5">{g.emoji}</span>}{g.name}</h3>
                  {g.viewerRole && <Badge variant="secondary" className="shrink-0 bg-kyanos-wash text-kyanos">{t('groups.role_member')}</Badge>}
                </div>
                {g.description && <p className="line-clamp-2 text-sm text-ink-soft">{g.description}</p>}
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-soft">
                  <span>{t('groups.n_members').replace('{n}', String(g.memberCount))}</span>
                  <span>{t('groups.n_topics').replace('{n}', String(g.topicCount))}</span>
                  {g.openEndorsements > 0 && (
                    <span className="font-medium text-kyanos">{t('groups.n_votes_open').replace('{n}', String(g.openEndorsements))}</span>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
