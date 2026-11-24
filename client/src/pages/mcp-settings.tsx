/**
 * AI assistant connection (MCP).
 *
 * Where a member makes the token an assistant — Claude Code, Claude Desktop,
 * any MCP client — uses to act as them: create communities, open proposals,
 * post in the forum, add to the library. See docs/MCP.md.
 *
 * A token is shown exactly once, in the response that creates it; the server
 * keeps only its hash. So the page says so before the member leaves, and the
 * list afterwards can show only a name and the first few characters.
 *
 * Who sees anything here is the server's call (GET /api/mcp/status follows
 * MCP_ACCESS): administrators only, to begin with.
 */
import { useEffect, useState } from 'react';
import AppShell from '@/components/layout/AppShell';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BookOpen, Check, ChevronRight, Copy, KeyRound, Loader2, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useTranslation } from '@/hooks/use-translation';
import { useErrorToast } from '@/hooks/use-error-toast';
import { useLocation } from 'wouter';
import { rememberFreshToken } from '@/lib/mcp-fresh-token';

interface TokenRow {
  id: number;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface CreatedToken extends TokenRow {
  token: string;
  endpoint: string;
}

function CopyButton({ value, label, copiedLabel }: { value: string; label: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* The text stays selectable on the page; nothing else to do. */
    }
  };
  return (
    <Button type="button" variant="outline" size="sm" onClick={copy} className="shrink-0">
      {copied ? <Check className="mr-1.5 h-4 w-4" /> : <Copy className="mr-1.5 h-4 w-4" />}
      {copied ? copiedLabel : label}
    </Button>
  );
}

function Snippet({ value, copyLabel, copiedLabel }: { value: string; copyLabel: string; copiedLabel: string }) {
  return (
    <div className="flex items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed">{value}</pre>
      <CopyButton value={value} label={copyLabel} copiedLabel={copiedLabel} />
    </div>
  );
}

export default function McpSettingsPage() {
  const { t, locale } = useTranslation();
  const errorToast = useErrorToast();
  const [, setLocation] = useLocation();

  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const [revoking, setRevoking] = useState<number | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<number | null>(null);

  const loadTokens = async () => {
    const res = await api.get<{ tokens: TokenRow[]; endpoint: string }>('/api/mcp/tokens');
    setTokens(res.data.tokens);
    setEndpoint(res.data.endpoint);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await api.get<{ enabled: boolean; endpoint: string }>('/api/mcp/status');
        if (cancelled) return;
        setEnabled(status.data.enabled);
        setEndpoint(status.data.endpoint);
        if (status.data.enabled) await loadTokens();
      } catch (err: any) {
        if (!cancelled) errorToast(t('mcp.loadFailed'), err?.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // errorToast/t are stable for the lifetime of the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    try {
      const res = await api.post<CreatedToken>('/api/mcp/tokens', { name: name.trim() });
      setCreated(res.data);
      rememberFreshToken(res.data.token);
      setName('');
      await loadTokens();
    } catch (err: any) {
      errorToast(t('mcp.createFailed'), err?.message);
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (id: number) => {
    setRevoking(id);
    try {
      await api.delete(`/api/mcp/tokens/${id}`);
      if (created?.id === id) { setCreated(null); rememberFreshToken(null); }
      await loadTokens();
    } catch (err: any) {
      errorToast(t('mcp.revokeFailed'), err?.message);
    } finally {
      setRevoking(null);
      setConfirmRevoke(null);
    }
  };

  const formatDate = (value: string | null) =>
    value
      ? new Date(value).toLocaleString(locale === 'en' ? 'en-GB' : 'el-GR', { dateStyle: 'medium', timeStyle: 'short' })
      : t('mcp.neverUsed');

  const copyLabel = t('mcp.copy');
  const copiedLabel = t('mcp.copied');

  return (
    <AppShell title={t('mcp.title')}>
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <p className="text-base leading-relaxed text-muted-foreground">{t('mcp.intro')}</p>

        {loading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('general.loading')}
          </div>
        )}

        {!loading && !enabled && (
          <div role="status" className="rounded-lg border p-5 text-sm leading-relaxed" data-testid="mcp-disabled">
            {t('mcp.notEnabled')}
          </div>
        )}

        {!loading && enabled && (
          <>
            {created && (
              <Card className="border-primary/40" data-testid="mcp-created">
                <CardHeader>
                  <CardTitle className="text-lg">{t('mcp.createdTitle')}</CardTitle>
                  <CardDescription>{t('mcp.createdHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="space-y-1.5">
                    <Label>{t('mcp.tokenLabel')}</Label>
                    <Snippet value={created.token} copyLabel={copyLabel} copiedLabel={copiedLabel} />
                  </div>
                  <Button type="button" onClick={() => setLocation('/settings/mcp/guide')} data-testid="mcp-created-guide">
                    <BookOpen className="mr-2 h-4 w-4" />
                    {t('mcp.guideLink')}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setCreated(null)}>
                    {t('mcp.createdDone')}
                  </Button>
                </CardContent>
              </Card>
            )}

            <button
              type="button"
              onClick={() => setLocation('/settings/mcp/guide')}
              className="flex w-full items-center gap-3 rounded-lg border bg-card p-4 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="mcp-guide-link"
            >
              <BookOpen className="h-5 w-5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{t('mcp.guideLink')}</span>
                <span className="block text-sm text-muted-foreground">{t('mcp.guideLinkHint')}</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground" />
            </button>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.newTitle')}</CardTitle>
                <CardDescription>{t('mcp.newHint')}</CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={create} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Label htmlFor="mcp-token-name">{t('mcp.nameLabel')}</Label>
                    <Input
                      id="mcp-token-name"
                      value={name}
                      maxLength={80}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={t('mcp.namePlaceholder')}
                      data-testid="mcp-token-name"
                    />
                  </div>
                  <Button type="submit" disabled={creating || !name.trim()} data-testid="mcp-token-create">
                    {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
                    {t('mcp.createButton')}
                  </Button>
                </form>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.listTitle')}</CardTitle>
                <CardDescription>{t('mcp.listHint')}</CardDescription>
              </CardHeader>
              <CardContent>
                {tokens.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('mcp.listEmpty')}</p>
                ) : (
                  <ul className="divide-y">
                    {tokens.map((token) => (
                      <li key={token.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid={`mcp-token-${token.id}`}>
                        <div className="min-w-0">
                          <p className="truncate font-medium">{token.name}</p>
                          <p className="text-sm text-muted-foreground">
                            <span className="font-mono">{token.tokenPrefix}…</span>
                            {' · '}{t('mcp.createdAt')} {formatDate(token.createdAt)}
                            {' · '}{t('mcp.lastUsed')} {formatDate(token.lastUsedAt)}
                          </p>
                        </div>
                        {confirmRevoke === token.id ? (
                          <div className="flex shrink-0 items-center gap-2">
                            <Button type="button" variant="destructive" size="sm" disabled={revoking === token.id} onClick={() => revoke(token.id)}>
                              {revoking === token.id && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                              {t('mcp.revokeConfirm')}
                            </Button>
                            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRevoke(null)}>
                              {t('general.cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => setConfirmRevoke(token.id)}>
                            <Trash2 className="mr-1.5 h-4 w-4" />
                            {t('mcp.revoke')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.endpointTitle')}</CardTitle>
                <CardDescription>{t('mcp.endpointHint')}</CardDescription>
              </CardHeader>
              <CardContent>
                <Snippet value={endpoint} copyLabel={copyLabel} copiedLabel={copiedLabel} />
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
