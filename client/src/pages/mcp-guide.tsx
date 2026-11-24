/**
 * Setup guide for the MCP endpoint: one section per assistant ("harness"),
 * each with the file to edit and the exact text to put in it.
 *
 * The examples are filled with the platform's own /mcp address. The key is
 * filled in when the member has just created one (held in memory by
 * mcp-fresh-token) or pastes one here; it stays in this page and is not
 * stored or sent anywhere.
 *
 * The per-assistant wording lives here, next to the snippet it explains,
 * rather than in the locale files: forty keys that are only ever read
 * together would be harder to keep right than one table.
 */
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import AppShell from '@/components/layout/AppShell';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ArrowLeft, Check, Copy, Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useTranslation } from '@/hooks/use-translation';
import { freshToken } from '@/lib/mcp-fresh-token';

type Text = { el: string; en: string };

interface Step {
  /** What to do with the snippet: which file, which command. */
  where: Text;
  code: (url: string, token: string) => string;
}

interface Harness {
  id: string;
  name: string;
  steps: Step[];
  note?: Text;
}

const json = (value: unknown) => JSON.stringify(value, null, 2);
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const HARNESSES: Harness[] = [
  {
    id: 'claude-ai',
    name: 'Claude (claude.ai · Desktop · mobile)',
    steps: [
      {
        where: {
          el: 'Settings → Connectors → Add custom connector. Όνομα: AgoraX. Στη διεύθυνση βάλτε μόνο το παρακάτω — χωρίς κλειδί. Πατήστε Connect, συνδεθείτε στην AgoraX αν σας ζητηθεί και πατήστε «Αποδοχή».',
          en: 'Settings → Connectors → Add custom connector. Name: AgoraX. For the URL enter only the address below — no key. Click Connect, sign in to AgoraX if asked, and click Allow.',
        },
        code: (url) => url,
      },
    ],
    note: {
      el: 'Δεν χρειάζεται κλειδί: η σύνδεση γίνεται με OAuth και το κλειδί που δημιουργείται εμφανίζεται στη λίστα σας, όπου μπορείτε να το ανακαλέσετε. Η σύνδεση ισχύει και για το Claude Desktop και την εφαρμογή κινητού.',
      en: 'No key needed: the connection signs in with OAuth, and the key it creates appears in your list, where you can revoke it. The connector also works in Claude Desktop and the mobile app.',
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    steps: [
      {
        where: {
          el: 'Στο τερματικό. Με --scope user ο βοηθός είναι διαθέσιμος σε όλους τους φακέλους σας.',
          en: 'In a terminal. With --scope user the server is available in every folder.',
        },
        code: (url, token) =>
          `claude mcp add --transport http --scope user agorax ${url} \\\n  --header "Authorization: Bearer ${token}"`,
      },
    ],
    note: {
      el: 'Έλεγχος: γράψτε /mcp μέσα στο Claude Code· το agorax πρέπει να εμφανίζεται συνδεδεμένο. Χωρίς κλειδί: παραλείψτε το --header και στο /mcp επιλέξτε Authenticate για σύνδεση μέσω OAuth στον browser.',
      en: 'To check: type /mcp inside Claude Code; agorax should show as connected. Without a key: leave out --header, then pick Authenticate under /mcp to sign in with OAuth in the browser.',
    },
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    steps: [
      {
        where: {
          el: 'Settings → Developer → Edit Config (αρχείο claude_desktop_config.json). Η εφαρμογή συνδέεται μέσω της γέφυρας mcp-remote, που θέλει εγκατεστημένο το Node.js. Μετά την αποθήκευση κλείστε και ανοίξτε ξανά την εφαρμογή.',
          en: 'Settings → Developer → Edit Config (the file claude_desktop_config.json). The app connects through the mcp-remote bridge, which needs Node.js installed. Save, then quit and reopen the app.',
        },
        code: (url, token) =>
          json({
            mcpServers: {
              agorax: {
                command: 'npx',
                args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AGORAX_AUTH}'],
                env: { AGORAX_AUTH: `Bearer ${token}` },
              },
            },
          }),
      },
    ],
    note: {
      el: 'Πιο απλά: Settings → Connectors → Add custom connector, όπως στην ενότητα «Claude» παραπάνω — χωρίς αρχείο και χωρίς κλειδί.',
      en: 'Simpler: Settings → Connectors → Add custom connector, as in the "Claude" section above — no file and no key.',
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    steps: [
      {
        where: {
          el: 'Αρχείο ~/.cursor/mcp.json (για όλα τα έργα) ή .cursor/mcp.json μέσα σε ένα έργο.',
          en: 'File ~/.cursor/mcp.json (all projects) or .cursor/mcp.json inside one project.',
        },
        code: (url, token) => json({ mcpServers: { agorax: { url, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'vscode',
    name: 'VS Code (GitHub Copilot)',
    steps: [
      {
        where: {
          el: 'Αρχείο .vscode/mcp.json στο έργο, ή εντολή «MCP: Open User Configuration» για όλα τα έργα. Προσοχή: εδώ το κλειδί λέγεται servers, όχι mcpServers.',
          en: 'File .vscode/mcp.json in the project, or the command "MCP: Open User Configuration" for all projects. Note the key is servers here, not mcpServers.',
        },
        code: (url, token) => json({ servers: { agorax: { type: 'http', url, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex CLI (OpenAI)',
    steps: [
      {
        where: {
          el: 'Αρχείο ~/.codex/config.toml. Το κλειδί δεν γράφεται στο αρχείο· το Codex το διαβάζει από μεταβλητή περιβάλλοντος.',
          en: 'File ~/.codex/config.toml. The key is not written in the file; Codex reads it from an environment variable.',
        },
        code: (url) => `[mcp_servers.agorax]\nurl = "${url}"\nbearer_token_env_var = "AGORAX_MCP_TOKEN"`,
      },
      {
        where: {
          el: 'Και στο προφίλ του κελύφους σας (~/.zshrc ή ~/.bashrc):',
          en: 'And in your shell profile (~/.zshrc or ~/.bashrc):',
        },
        code: (_url, token) => `export AGORAX_MCP_TOKEN="${token}"`,
      },
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    steps: [
      {
        where: {
          el: 'Αρχείο ~/.gemini/settings.json.',
          en: 'File ~/.gemini/settings.json.',
        },
        code: (url, token) => json({ mcpServers: { agorax: { httpUrl: url, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    steps: [
      {
        where: {
          el: 'Αρχείο ~/.codeium/windsurf/mcp_config.json.',
          en: 'File ~/.codeium/windsurf/mcp_config.json.',
        },
        code: (url, token) => json({ mcpServers: { agorax: { serverUrl: url, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'cline',
    name: 'Cline / Roo Code',
    steps: [
      {
        where: {
          el: 'MCP Servers → Configure MCP Servers (αρχείο cline_mcp_settings.json).',
          en: 'MCP Servers → Configure MCP Servers (the file cline_mcp_settings.json).',
        },
        code: (url, token) =>
          json({ mcpServers: { agorax: { type: 'streamableHttp', url, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    steps: [
      {
        where: {
          el: 'Αρχείο opencode.json στο έργο ή ~/.config/opencode/opencode.json.',
          en: 'File opencode.json in the project, or ~/.config/opencode/opencode.json.',
        },
        code: (url, token) =>
          json({ mcp: { agorax: { type: 'remote', url, enabled: true, headers: bearer(token) } } }),
      },
    ],
  },
  {
    id: 'hermes',
    name: 'Hermes Agent',
    steps: [
      {
        where: {
          el: 'Αρχείο ~/.hermes/config.yaml, κάτω από το mcp_servers. Μετά επανεκκινήστε το Hermes.',
          en: 'File ~/.hermes/config.yaml, under mcp_servers. Then restart Hermes.',
        },
        code: (url, token) =>
          `mcp_servers:\n  agorax:\n    url: ${url}\n    headers:\n      Authorization: "Bearer ${token}"\n    enabled: true`,
      },
    ],
  },
  {
    id: 'other',
    name: 'Άλλος βοηθός / Other',
    steps: [
      {
        where: {
          el: 'Οποιοσδήποτε βοηθός μιλά MCP πάνω από HTTP («Streamable HTTP») θέλει δύο πράγματα: τη διεύθυνση και την κεφαλίδα Authorization. Η πιο συνηθισμένη μορφή:',
          en: 'Any assistant that speaks MCP over HTTP ("Streamable HTTP") needs two things: the address and the Authorization header. The most common form:',
        },
        code: (url, token) => json({ mcpServers: { agorax: { type: 'http', url, headers: bearer(token) } } }),
      },
      {
        where: {
          el: 'Αν ο βοηθός ξεκινά μόνο τοπικά προγράμματα (stdio), η γέφυρα mcp-remote κάνει τη σύνδεση:',
          en: 'If the assistant can only start local programs (stdio), the mcp-remote bridge makes the connection:',
        },
        code: (url, token) => `npx -y mcp-remote ${url} --header "Authorization: Bearer ${token}"`,
      },
    ],
  },
];

const TEST: Step = {
  where: {
    el: 'Απαντά με τη λίστα των εργαλείων; Τότε η διεύθυνση και το κλειδί είναι σωστά, και ό,τι δεν δουλεύει βρίσκεται στη ρύθμιση του βοηθού.',
    en: 'Does it answer with the list of tools? Then the address and the key are right, and whatever fails is in the assistant\'s own configuration.',
  },
  code: (url, token) =>
    `curl -s ${url} \\\n  -H "Authorization: Bearer ${token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
};

function Snippet({ value, copyLabel, copiedLabel }: { value: string; copyLabel: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* The text stays selectable on the page. */
    }
  };
  return (
    <div className="flex items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed">{value}</pre>
      <Button type="button" variant="outline" size="sm" onClick={copy} className="shrink-0">
        {copied ? <Check className="mr-1.5 h-4 w-4" /> : <Copy className="mr-1.5 h-4 w-4" />}
        {copied ? copiedLabel : copyLabel}
      </Button>
    </div>
  );
}

export default function McpGuidePage() {
  const { t, locale } = useTranslation();
  const [, setLocation] = useLocation();
  const lang: keyof Text = locale === 'en' ? 'en' : 'el';

  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState(`${window.location.origin}/mcp`);
  const [token, setToken] = useState(() => freshToken() ?? '');
  const [selected, setSelected] = useState(HARNESSES[0].id);

  useEffect(() => {
    let cancelled = false;
    api.get<{ enabled: boolean; endpoint: string }>('/api/mcp/status')
      .then((res) => {
        if (cancelled) return;
        setEnabled(res.data.enabled);
        if (res.data.endpoint) setEndpoint(res.data.endpoint);
      })
      .catch(() => { /* shown as "not enabled" below */ })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const shownToken = token.trim() || 'agx_…';
  const harness = useMemo(() => HARNESSES.find((h) => h.id === selected) ?? HARNESSES[0], [selected]);
  const copyLabel = t('mcp.copy');
  const copiedLabel = t('mcp.copied');

  return (
    <AppShell title={t('mcp.guideTitle')}>
      <div className="mx-auto w-full max-w-3xl space-y-5" data-testid="page-mcp-guide">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setLocation('/settings/mcp')}>
          <ArrowLeft className="mr-1 h-4 w-4" />
          {t('mcp.guideBack')}
        </Button>
        <p className="text-base leading-relaxed text-muted-foreground">{t('mcp.guideIntro')}</p>

        {loading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('general.loading')}
          </div>
        )}

        {!loading && !enabled && (
          <div role="status" className="rounded-lg border p-5 text-sm leading-relaxed">{t('mcp.notEnabled')}</div>
        )}

        {!loading && enabled && (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.guideNeedTitle')}</CardTitle>
                <CardDescription>{t('mcp.guideNeedHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <Label>{t('mcp.endpointTitle')}</Label>
                  <Snippet value={endpoint} copyLabel={copyLabel} copiedLabel={copiedLabel} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-guide-token">{t('mcp.guideTokenLabel')}</Label>
                  <Input
                    id="mcp-guide-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder="agx_…"
                    className="font-mono"
                    data-testid="mcp-guide-token"
                  />
                  <p className="text-sm text-muted-foreground">{t('mcp.guideTokenHint')}</p>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.guidePickTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-5">
                <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('mcp.guidePickTitle')}>
                  {HARNESSES.map((h) => (
                    <Button
                      key={h.id}
                      type="button"
                      role="tab"
                      aria-selected={h.id === selected}
                      variant={h.id === selected ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => setSelected(h.id)}
                      data-testid={`mcp-guide-tab-${h.id}`}
                    >
                      {h.name}
                    </Button>
                  ))}
                </div>

                <div className="space-y-4" role="tabpanel" data-testid={`mcp-guide-panel-${harness.id}`}>
                  {harness.steps.map((step, index) => (
                    <div key={index} className="space-y-2">
                      <p className="text-sm leading-relaxed">{step.where[lang]}</p>
                      <Snippet value={step.code(endpoint, shownToken)} copyLabel={copyLabel} copiedLabel={copiedLabel} />
                    </div>
                  ))}
                  {harness.note && (
                    <p className="text-sm leading-relaxed text-muted-foreground">{harness.note[lang]}</p>
                  )}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.guideTestTitle')}</CardTitle>
                <CardDescription>{TEST.where[lang]}</CardDescription>
              </CardHeader>
              <CardContent>
                <Snippet value={TEST.code(endpoint, shownToken)} copyLabel={copyLabel} copiedLabel={copiedLabel} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{t('mcp.guideLimitsTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm leading-relaxed">
                <p>{t('mcp.guideLimitsWeb')}</p>
                <p>{t('mcp.guideLimitsVote')}</p>
                <p>{t('mcp.guideLimitsFormats')}</p>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
