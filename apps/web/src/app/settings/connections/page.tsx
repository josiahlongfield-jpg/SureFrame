import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import AppHeader from "@/components/AppHeader";
import { CopyConnectorUrl, DesktopConnectionCode, DisconnectConnection } from "@/components/ConnectorSetup";
import { appUrl } from "@/lib/appUrl";
import { sendMail } from "@/lib/mail";
import { teamEmail } from "@/lib/teamEmail";
import { teamPath } from "@/lib/teamLink";
import { mcpResource } from "@/lib/connector/oauth";
import { USE_KEEP_DAYS } from "@/lib/connector/grants";
import { zoned } from "@/lib/dates";
import { db } from "@/lib/db";
import { PLANS } from "@/lib/plans";
import { followTeamLink, requirePageUser } from "@/lib/session";

export const metadata: Metadata = { title: "Connections" };

const KIND = { online: "Claude (online)", desktop: "Claude Desktop" } as const;
const TOOL_NAMES: Record<string, string> = {
  get_overview: "overview",
  list_clients: "client list",
  get_client_activity: "client activity",
  list_replies_waiting: "replies waiting",
  list_todos: "to-do dates",
  list_videos: "video list",
  get_team_activity: "team activity",
  read_client: "a client's notes and conversations",
  read_todos: "to-dos",
  read_notes: "notes",
  read_conversation: "a conversation",
  search_text: "a search",
  // Something other than Claude Desktop's own tools, using a desktop connection's code (B13).
  direct: "read directly, not through Claude Desktop",
};
// Claude Desktop's check for the team's current keys, every few minutes while it's open: logged, but it reads
// nothing of the content, so it isn't listed as something read.
const KEY_CHECK = "keys";

/**
 * Settings > Connections: connect your own Claude to SureFrame (lib/connector), see what each connection has
 * read and when, and disconnect it. Owners and admins also see, and can disconnect, their staff's connections.
 */
export default async function Connections({ searchParams }: { searchParams: Promise<{ disconnected?: string; ws?: string }> }) {
  const { disconnected, ws } = await searchParams;
  // The email telling a member their connection was disconnected names the team (?ws=).
  await followTeamLink(ws, "/settings/connections");
  const me = await requirePageUser("/settings/connections");
  const manager = me.role !== "MEMBER";
  const when = zoned(me.workspace.timezone);
  const grants = await db.connectorGrant.findMany({
    where: { workspaceId: me.workspace.id, revokedAt: null, ...(manager ? {} : { userId: me.user.id }), OR: [{ kind: "desktop" }, { refreshExpiresAt: { gt: new Date() } }] },
    include: { user: { select: { name: true, email: true } }, uses: { where: { tool: { not: KEY_CHECK } }, orderBy: { createdAt: "desc" }, take: 5 }, _count: { select: { uses: { where: { tool: { not: KEY_CHECK } } } } } },
    orderBy: { createdAt: "desc" },
  });
  const mine = grants.filter((g) => g.userId === me.user.id);
  const staff = grants.filter((g) => g.userId !== me.user.id);

  async function disconnect(form: FormData) {
    "use server";
    const now = await requirePageUser("/settings/connections");
    const id = String(form.get("id") ?? "");
    // Your own, or anyone's on your team if you're an owner or admin.
    const grant = await db.connectorGrant.findFirst({
      where: { id, workspaceId: now.workspace.id, revokedAt: null, ...(now.role === "MEMBER" ? { userId: now.user.id } : {}) },
      include: { user: { select: { name: true, email: true } } },
    });
    if (!grant) redirect("/settings/connections#yours");
    const done = await db.connectorGrant.updateMany({ where: { id: grant.id, revokedAt: null }, data: { revokedAt: new Date() } });
    const what = KIND[grant.kind as keyof typeof KIND] ?? grant.name;
    const theirs = grant.userId !== now.user.id;
    // Someone else's: they're told, so a Claude that stops working has an explanation (S75).
    if (done.count && theirs) {
      const by = now.user.name?.trim() || now.user.email;
      await sendMail({
        to: grant.user.email,
        ...teamEmail({
          business: now.workspace.name,
          subject: `Your ${what} connection to ${now.workspace.name} was disconnected`,
          lead: `${by} disconnected your ${what} connection to ${now.workspace.name} on SureFrame. Claude can't read SureFrame there any more.`,
          button: { label: "Open Settings > Connections", link: appUrl(teamPath("/settings/connections", now.workspace.id)) },
          footer: "To connect again, follow the steps there. Ask your team's owner or an admin if you're not sure why it was disconnected.",
        }),
      }).catch((err) => console.error("[connections] disconnect email not sent", String(err)));
    }
    revalidatePath("/settings/connections");
    const label = theirs ? `${grant.user.name ?? grant.user.email}'s ${what}` : `your ${what}`;
    redirect(`/settings/connections?disconnected=${encodeURIComponent(`${label}${theirs ? "|emailed" : ""}`)}#yours`);
  }
  const [gone, emailed] = (disconnected ?? "").split("|");

  const list = (rows: typeof grants, showWho: boolean) => (
    <ul className="mt-3 grid gap-3">
      {rows.map((g) => (
        <li key={g.id} className="rounded-2xl border border-line bg-surface p-4 text-sm" data-testid="connection-row">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-semibold text-ink">
                {KIND[g.kind as keyof typeof KIND] ?? g.name}
                {showWho && <span className="font-normal text-muted"> · {g.user.name ?? g.user.email}</span>}
              </p>
              <p className="mt-1 text-muted" data-testid="connection-status">
                {/* A desktop code is only a code until Claude Desktop first uses it (S73, O95). */}
                {g.kind === "desktop" && !g.lastUsedAt
                  ? `Code made ${when.day(g.createdAt)}, waiting for Claude Desktop`
                  : `Connected ${when.day(g.createdAt)}${g.lastUsedAt ? `, last used ${when.shortDayTime(g.lastUsedAt)}` : ", not used yet"}`}
              </p>
              {g.uses.length > 0 && (
                <p className="mt-1 text-xs text-dim" data-testid="connection-uses">
                  Recently read: {[...new Set(g.uses.map((u) => TOOL_NAMES[u.tool] ?? u.tool))].join(", ")}
                  {g._count.uses > 0 && ` (${g._count.uses} ${g._count.uses === 1 ? "time" : "times"} in the last ${USE_KEEP_DAYS} days)`}
                </p>
              )}
            </div>
            <DisconnectConnection id={g.id} what={KIND[g.kind as keyof typeof KIND] ?? g.name} who={showWho ? (g.user.name ?? g.user.email) : undefined} action={disconnect} />
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <AppHeader email={me.user.email} plan={PLANS[me.workspace.plan].name} />
      <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
        <p className="text-sm text-muted">
          <Link href="/settings" className="hover:underline">Settings</Link>
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Connections</h1>
        <p className="mt-1 text-sm font-medium text-accent" data-testid="connections-free">Free bonus on every plan. Uses your own Claude account.</p>
        <p className="mt-2 text-muted">
          Connect your own Claude, Anthropic&apos;s AI assistant, so it can read your {me.workspace.name} activity and make client reports, follow-up lists and more for you. It only reads, and only what you can
          see here. It can&apos;t send, change or delete anything. <Link href="/help/claude" className="font-medium text-ink underline">How it works</Link>
        </p>

        <section className="mt-8 rounded-2xl border border-line bg-surface p-5" data-testid="online-setup">
          <h2 className="text-lg font-semibold text-ink">Claude on the web, phone or computer</h2>
          <p className="mt-1 text-sm text-muted">
            Sees activity: client names, videos sent and opened, who&apos;s waiting for an answer and to-do due dates. Not your messages, notes or to-do
            text, which stay end-to-end encrypted.
          </p>
          <ol className="mt-3 grid list-decimal gap-1 pl-5 text-sm text-ink">
            <li>In Claude, open Settings, then Connectors, and choose Add custom connector.</li>
            <li>Name it SureFrame and paste this address:</li>
          </ol>
          <CopyConnectorUrl url={mcpResource()} />
          <ol start={3} className="mt-3 grid list-decimal gap-1 pl-5 text-sm text-ink">
            <li>Choose Connect and then Allow. If you&apos;re asked to sign in, we email you a code: type it in that same window.</li>
          </ol>
        </section>

        <section className="mt-6 rounded-2xl border border-line bg-surface p-5" data-testid="desktop-setup">
          <h2 className="text-lg font-semibold text-ink">Claude Desktop, with your notes and conversations</h2>
          <p className="mt-1 text-sm text-muted">
            Also reads your to-dos, notes, messages, replies, and AI transcripts and summaries (with our AI add-on). They&apos;re unlocked on your own computer with your team&apos;s key, so
            SureFrame still can&apos;t read them. Needs the Claude Desktop app on a Mac or Windows computer.
          </p>
          <ol className="mt-3 grid list-decimal gap-1 pl-5 text-sm text-ink">
            <li>
              No Claude Desktop yet?{" "}
              <a href="https://claude.ai/download" target="_blank" rel="noopener noreferrer" className="font-medium underline">
                Install it
              </a>{" "}
              and sign in.
            </li>
            <li>
              {/* Claude Desktop is for computers: on a phone the download would only sit in the phone's files. */}
              <span className="max-md:pointer-coarse:hidden">
                <a href="/connector/sureframe.mcpb" download className="font-medium underline" data-testid="desktop-download">
                  Download SureFrame for Claude Desktop
                </a>
                . If your computer asks which app to open it with, close that box.
              </span>
              <span className="hidden max-md:pointer-coarse:inline" data-testid="desktop-download-phone">
                Open this page on your Mac or Windows computer to download SureFrame for Claude Desktop.
              </span>
            </li>
            <li data-testid="desktop-install-step">
              In Claude Desktop, open Settings, then Extensions, and drag sureframe.mcpb from your Downloads folder onto that page.
            </li>
            <li>When it asks for a connection code, press Make a connection code below and paste it in.</li>
          </ol>
          <DesktopConnectionCode workspaceId={me.workspace.id} fingerprint={me.workspace.keyFingerprint} />
        </section>

        <section id="yours" className="mt-8">
          {gone && (
            <p role="status" className="mb-4 rounded-xl border border-ok-line bg-ok-bg p-3 text-sm text-ok-fg" data-testid="disconnected-note">
              Disconnected: {gone}. It can&apos;t read SureFrame any more.{emailed ? " We've emailed them to say so." : ""}
            </p>
          )}
          <h2 className="text-lg font-semibold text-ink">Your connections</h2>
          {mine.length ? list(mine, false) : <p className="mt-2 text-sm text-muted" data-testid="no-connections">You haven&apos;t connected Claude yet.</p>}
        </section>

        {manager && staff.length > 0 && (
          <section className="mt-8" data-testid="staff-connections">
            <h2 className="text-lg font-semibold text-ink">Your team&apos;s connections</h2>
            <p className="mt-1 text-sm text-muted">Each one reads only what that person can see. Disconnect any you don&apos;t want.</p>
            {list(staff, true)}
          </section>
        )}

        <p className="mt-8 text-xs text-dim">
          What Claude reads goes to Anthropic under your own Claude account, not ours. See{" "}
          <Link href="/legal/privacy#own-ai" className="underline">Privacy</Link>.
        </p>
      </main>
    </>
  );
}
