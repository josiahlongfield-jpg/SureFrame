import { z } from "zod";
import { db } from "@/lib/db";
import { clientLink, NAME_MAX, newClientToken, seatUsage } from "@/lib/clients";
import { optedOutBefore } from "@/lib/emailOptOut";
import { handle, HttpError, requireUser } from "@/lib/session";
import { limitByIp, MANY_CHANGES } from "@/lib/rateLimit";
import { KeyFingerprint, requireCurrentKey } from "@/lib/keys";
import { accessOf, clientScopeWhere, requirePerm, seesAllClients } from "@/lib/permissions";

const One = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  email: z.string().trim().email().max(200).optional().or(z.literal("").transform(() => undefined)),
  /** The client's new key, wrapped with the team key on the trainer's device. */
  teamKeyWrap: z.string().min(40).max(200),
});
const Body = One.extend({ keyFingerprint: KeyFingerprint });
/** Several at once, pasted as a list on the Clients page. */
const Many = z.object({ clients: z.array(One).min(1).max(200), keyFingerprint: KeyFingerprint });

export const GET = handle(async () => {
  const me = await requireUser();
  const { workspace } = me;
  const clients = await db.client.findMany({
    where: { ...clientScopeWhere(accessOf(me)), removedAt: null },
    orderBy: { name: "asc" },
    include: { _count: { select: { videos: true } } },
  });
  return Response.json({
    seats: await seatUsage(workspace),
    clients: clients.map((c) => ({ id: c.id, name: c.name, email: c.email, link: clientLink(c.token), teamKeyWrap: c.teamKeyWrap, videoCount: c._count.videos, assignedToId: c.assignedToId, paused: !!c.pausedAt, linkOff: !!c.linkDisabledAt, reached: !!c.linkOpenedAt })),
  });
});

/** Add a client, or several at once. Each active client uses one seat; clients never pay. */
export const POST = handle(async (req: Request) => {
  const me = await requireUser();
  const { user, workspace, role } = me;
  const access = accessOf(me);
  requirePerm(access, "addClients", "Ask the owner or an admin to add new clients");
  const json = await req.json().catch(() => null);
  const many = Many.safeParse(json);
  const one = many.success ? null : Body.safeParse(json);
  await limitByIp("clients", 30, 3600, MANY_CHANGES);
  if (!many.success && !one?.success) {
    // Say what's wrong: a name that's too long reads differently from a bad email.
    const names: unknown[] = Array.isArray(json?.clients) ? json.clients.map((c: { name?: unknown }) => c?.name) : [json?.name];
    if (names.some((n) => typeof n === "string" && n.trim().length > NAME_MAX)) throw new HttpError(400, `That name is too long. Names can be up to ${NAME_MAX} characters.`);
    throw new HttpError(400, "Enter a name and, optionally, a valid email");
  }
  const keyFingerprint = many.success ? many.data.keyFingerprint : one!.data!.keyFingerprint;
  await requireCurrentKey(workspace, keyFingerprint);
  const wanted = many.success ? many.data.clients : [one!.data!];
  const created = await db.$transaction(async (tx) => {
    // One add at a time per team, so two quick adds can't both take the last seat.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"clients:" + workspace.id}))`;
    // Someone already on the list isn't added twice (by email, or by name when neither has an email).
    const existing = await tx.client.findMany({ where: { workspaceId: workspace.id, removedAt: null }, select: { name: true, email: true } });
    const emails = new Set(existing.flatMap((c) => (c.email ? [c.email.toLowerCase()] : [])));
    const bare = new Set(existing.flatMap((c) => (c.email ? [] : [c.name.trim().toLowerCase()])));
    // Checked one by one, so the same client twice in one pasted list counts too.
    const dupe = wanted.find((c) => {
      const [seen, key] = c.email ? [emails, c.email.toLowerCase()] : [bare, c.name.trim().toLowerCase()];
      if (seen.has(key)) return true;
      seen.add(key);
      return false;
    });
    if (dupe) {
      // Staff who see only their own clients: the match can be a colleague's client, who is on no list they can see,
      // so "already on your client list" would be a dead end. Say who can sort it out instead (as the edit route does).
      if (!seesAllClients(access)) {
        const same = (c: { name: string; email: string | null }) => (dupe.email ? c.email?.toLowerCase() === dupe.email.toLowerCase() : !c.email && c.name.trim().toLowerCase() === dupe.name.trim().toLowerCase());
        const mine = await tx.client.findMany({ where: { ...clientScopeWhere(access), removedAt: null }, select: { name: true, email: true } });
        if (existing.some(same) && !mine.some(same)) {
          throw new HttpError(
            409,
            dupe.email
              ? `Someone else on your team already has a client with the email ${dupe.email}. Ask the owner or an admin to assign them to you.`
              : `Someone else on your team already has a client called ${dupe.name} with no email. Ask the owner or an admin to assign them to you, or add an email to tell them apart.`,
          );
        }
      }
      throw new HttpError(
        409,
        dupe.email
          ? `${dupe.email} is already on your client list. Each client is added once.`
          : `You already have a client called ${dupe.name} with no email. Add an email to tell them apart, or use a different name.`,
      );
    }
    const seats = await seatUsage(workspace, tx);
    const left = seats.limit - seats.used;
    // Seats can only be bought on a paid subscription: Free (and a plan we gave free of charge) is told how to get more instead.
    const more = workspace.plan === "FREE" ? "Choose a paid plan for more clients" : workspace.stripeSubscriptionId ? "Add more seats" : "Subscribe to a paid plan to add seats";
    if (left <= 0) throw new HttpError(402, `All ${seats.limit} client seats are in use. ${more}, or delete a client first.`);
    if (wanted.length > left) throw new HttpError(402, `That's ${wanted.length} clients, but only ${left} client ${left === 1 ? "seat is" : "seats are"} left. ${more}, or add fewer clients.`);
    // An address that turned this business's emails off before (a deleted client added again) starts with them off (MAIL-10).
    const optedOut = await optedOutBefore(workspace.id, wanted.map((c) => c.email), tx);
    const out = [];
    for (const c of wanted) {
      const remindersOff = !!c.email && optedOut.has(c.email.trim().toLowerCase());
      out.push(await tx.client.create({ data: { name: c.name, email: c.email, remindersOff, teamKeyWrap: c.teamKeyWrap, token: newClientToken(), workspaceId: workspace.id, assignedToId: role === "MEMBER" ? user.id : null } }));
    }
    return out;
  });
  const dto = (c: (typeof created)[number]) => ({ id: c.id, name: c.name, email: c.email, link: clientLink(c.token), teamKeyWrap: c.teamKeyWrap, videoCount: 0, assignedToId: c.assignedToId, reached: false });
  return Response.json(many.success ? { clients: created.map(dto) } : { client: dto(created[0]) }, { status: 201 });
});
