// A new client's first video does it all (components/FirstLinkSender.tsx, SendPanel.tsx):
// - a business that records before adding anyone adds the client right in the Send box, and is
//   shown the three steps and the ways to send that first video itself (Send from your email first,
//   Copy link, Copy link + message); there's no separate personal-link step to do first;
// - the Clients page marks the client "Not opened yet" (no warning banner) until they open it;
// - everything fits a 320px phone.
import { chromium } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { agreed } from "./agree.mjs";

const BASE = process.env.BASE ?? "http://localhost:3000";
const prisma = new PrismaClient();
let failed = 0;
const ok = (name, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : ` ${detail}`}`);
  if (!pass) failed++;
};
const norm = (t) => (t ?? "").replace(/\s+/g, " ").trim();
const shots = process.argv[2] ?? "/tmp";
const waitFor = async (fn, ms = 15000) => {
  for (let t = 0; t < ms; t += 250) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  return fn();
};

const args = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args });
const perms = { permissions: ["camera", "microphone", "clipboard-read", "clipboard-write"] };
const stamp = Date.now();
const email = `pl-owner${stamp}@example.com`;
const ctx = await browser.newContext(perms);
const owner = await ctx.newPage();
const clip = () => owner.evaluate(() => navigator.clipboard.readText());

await owner.goto(`${BASE}/login`);
await agreed(email);
await owner.fill('input[name="email"]', email);
await owner.click("text=Continue");
await owner.waitForURL((u) => u.pathname === "/library");
const ws = (await prisma.membership.findFirst({ where: { user: { email } } })).workspaceId;
const business = `Business P ${stamp}`;
await prisma.workspace.update({ where: { id: ws }, data: { name: business } });
await owner.reload();
ok("library start: the first video goes from you, said up front", norm(await owner.textContent("[data-testid=first-steps]")).includes("Send their first video yourself") && !norm(await owner.textContent("[data-testid=first-steps]")).includes("personal link, once"));

// Record first, with no clients.
await owner.goto(BASE + "/record");
ok("record page: says a new client's first video goes from you", norm(await owner.textContent("[data-testid=no-clients-note]")).includes("A new client's first video goes from you, by your email or a copied link"));
await owner.click("text=Camera only");
await owner.click("text=Start recording");
await owner.waitForSelector("text=/Recording · \\d/", { timeout: 15000 });
await owner.waitForTimeout(2000);
await owner.click("button:has-text('Stop')");
await owner.waitForURL("**/v/**", { timeout: 30000 });
const vid = owner.url().split("/v/")[1].split("?")[0];
await owner.waitForSelector("[data-testid=send-no-clients]", { timeout: 20000 });
await owner.waitForSelector("text=I've saved it", { timeout: 3000 }).then((b) => b.click()).catch(() => {});
ok("no clients: add one right here, nothing else in the way", (await owner.isVisible("[data-testid=quick-add]")) && (await owner.locator("[data-testid=send-no-clients] [data-testid=personal-link-steps]").count()) === 0);
await owner.fill("[data-testid=quick-add] input[aria-label='Client name']", "Client Q");
await owner.check("[data-testid=quick-add] [data-testid=route-email]");
await owner.fill("[data-testid=quick-add] input[aria-label='Client email']", `client-q-${stamp}@example.com`);
await owner.click("[data-testid=quick-add] button:has-text('Add client')");
await owner.waitForSelector("[data-testid=send]", { timeout: 15000 });
ok("added and chosen: one Send to client button", norm(await owner.textContent("[data-testid=send]")) === "Send to client" && (await owner.textContent("[data-testid=client-picker]")).includes("Client Q"));
const q = await prisma.client.findFirst({ where: { workspaceId: ws, name: "Client Q" } });
ok("Client Q has their own key", !!q?.teamKeyWrap);
await owner.click("[data-testid=send]");
await owner.waitForSelector("[data-testid=sec-first]", { timeout: 15000 });
const qRow = "[data-testid=sec-first] [data-testid=sent-row]:has-text('Client Q')";
ok("Client Q's first video is under First time, with why it comes from you", norm(await owner.textContent("[data-testid=sec-first]")).includes("A new client's first link has to come from you, because it carries their private key, which we never see.") && !norm(await owner.textContent("[data-testid=send-panel]")).includes("can't be connected"));
ok("set to Email: just Send from your email", (await owner.locator(`${qRow} [data-testid=first-link-email]`).count()) === 1 && (await owner.locator(`${qRow} [data-testid=first-link-copy]`).count()) === 0);
ok("pressing Send gave Client Q this video, without emailing it", (await prisma.video.findUnique({ where: { id: vid } })).clientId === q.id && !(await prisma.video.findUnique({ where: { id: vid } })).emailedAt);
await owner.screenshot({ path: `${shots}/personal-link-send.png`, fullPage: true });

// Send from your email: the business's own email app, filled in (caught before it leaves the page).
await owner.evaluate(() => {
  window.__mailto = null;
  document.addEventListener("click", (e) => {
    const href = e.target?.href;
    if (typeof href === "string" && href.startsWith("mailto:")) {
      window.__mailto = href;
      e.preventDefault();
    }
  }, true);
});
await owner.click(`${qRow} [data-testid=first-link-email]`);
const mailto = await waitFor(() => owner.evaluate(() => window.__mailto));
const body = mailto ? decodeURIComponent(mailto.split("body=")[1] ?? "") : "";
ok("mailto: to Client Q, subject names the business, body has their video link with key", !!mailto && mailto.startsWith(`mailto:client-q-${stamp}%40example.com?subject=`) && decodeURIComponent(mailto).includes(`A video for you from ${business}`) && body.includes(`v=${vid}`) && body.includes("#k=") && body.includes("I've recorded a video for you") && body.trim().endsWith(business), mailto ?? "none");
await owner.waitForSelector(`${qRow} [data-testid=row-note]`);
// Said under Client Q's own row (S14), and not called sent: the email app only opened (O33, O41).
ok("their row says the email app should open, with Copy the link instead", norm(await owner.textContent(`${qRow} [data-testid=row-note]`)).includes("Your email app should open") && (await owner.locator(`${qRow} [data-testid=copy-instead]`).count()) === 1 && norm(await owner.textContent(qRow)).includes("Not opened yet"));
ok("marked as sent", !!(await waitFor(async () => (await prisma.client.findUnique({ where: { id: q.id } })).linkSentAt)));
await owner.click(`${qRow} [data-testid=copy-instead]`);
await owner.waitForTimeout(300);
const link = await clip();
ok("Copy the link instead: their video link with key", link.includes(`v=${vid}`) && link.includes("#k="), link);

// Clients page: no warning banner, just a quiet mark until they open it.
await owner.goto(BASE + "/clients");
await owner.waitForSelector("[data-testid=clients-search]");
ok("Clients page: no warning banner", (await owner.locator("[data-testid=waiting-banner]").count()) === 0);
ok("Client Q: Not opened yet", (await owner.textContent("li:has-text('Client Q') [data-testid=needs-first-link]"))?.includes("Not opened yet"));
ok("Client Q's row: just Copy link, like everyone's", (await owner.locator("li:has-text('Client Q') [data-testid=first-link-sender]").count()) === 0 && (await owner.locator("li:has-text('Client Q') button:text-is('Copy link')").count()) === 1);

// 320px: the Send box, the Clients page and the client's page fit.
await owner.setViewportSize({ width: 320, height: 700 });
const fits = async () => owner.evaluate(() => document.documentElement.scrollWidth <= 320);
ok("320px: Clients page fits", await fits());
await owner.screenshot({ path: `${shots}/personal-link-clients-320.png`, fullPage: true });
await owner.goto(`${BASE}/clients/${q.id}`);
await owner.waitForSelector("[data-testid=needs-first-card]");
ok("320px: client page card fits", await fits());
await owner.screenshot({ path: `${shots}/personal-link-client-320.png`, fullPage: true });
await owner.goto(`${BASE}/v/${vid}`);
await owner.waitForSelector(qRow, { timeout: 20000 });
ok("320px: Send box fits", await fits());
await owner.screenshot({ path: `${shots}/personal-link-send-320.png`, fullPage: true });
await owner.setViewportSize({ width: 1280, height: 800 });

// Client Q opens it: the banner goes.
const qPage = await (await browser.newContext(perms)).newPage();
await qPage.addLocatorHandler(qPage.getByTestId("sureframe-promo"), async () => qPage.click("text=/^Watch now$/", { timeout: 15000 }));
await qPage.goto(link);
await qPage.waitForSelector("main video", { timeout: 30000 });
ok("opening it is recorded", !!(await waitFor(async () => (await prisma.client.findUnique({ where: { id: q.id } })).linkOpenedAt)));

// Client Q's "All my videos": laid out like the library, with stills, Tiles or List, and the way back.
await qPage.click("[data-testid=all-videos-link]");
await qPage.waitForURL("**/inbox?from=**");
await qPage.waitForSelector("[data-testid=client-videos]");
ok("client page: folders like the library, newest open, with the video's still", (await qPage.locator("[data-testid=day-folder]").count()) >= 1 && !!(await qPage.waitForSelector(`a[href="/v/${vid}"] [data-testid=client-thumb]`, { timeout: 15000 }).catch(() => null)));
ok("client page: Tiles and List", (await qPage.locator("[data-testid=layout-tiles]").count()) === 1 && (await qPage.locator("[data-testid=layout-list]").count()) === 1);
await qPage.screenshot({ path: `${shots}/personal-link-inbox-tiles.png`, fullPage: true });
// A click before the page has finished loading does nothing yet, as for a person; click again then.
for (let i = 0; i < 3 && !(await qPage.isVisible("[data-testid=video-list]")); i++) {
  await qPage.click("[data-testid=layout-list]");
  await qPage.waitForSelector("[data-testid=video-list]", { timeout: 8000 }).catch(() => {});
}
{
  const rows = await qPage.locator(`[data-testid=video-list] a[href="/v/${vid}"]`).count();
  if (!rows) await qPage.screenshot({ path: `${shots}/personal-link-inbox-list-failed.png`, fullPage: true });
  const jar = (await qPage.context().cookies()).map((c) => `${c.name}=${c.value.slice(0, 8)}`).join(" ");
  ok("List: one line per video, remembered", rows === 1 && (await qPage.context().cookies()).some((c) => c.name === "sf_inbox_layout" && c.value === "list"), `rows=${rows} lists=${await qPage.locator("[data-testid=video-list]").count()} url=${qPage.url()} cookies=${jar}`);
}
await qPage.screenshot({ path: `${shots}/personal-link-inbox-list.png`, fullPage: true });
ok("Back to video, from All my videos", await qPage.isVisible("[data-testid=back-to-video]"));
await qPage.click("[data-testid=back-to-video]");
await qPage.waitForURL(`**/v/${vid}`);
ok("it goes back to the video", qPage.url().endsWith(`/v/${vid}`));
await qPage.setViewportSize({ width: 320, height: 700 });
await qPage.goto(`${BASE}/inbox?from=${vid}`);
await qPage.waitForSelector("[data-testid=client-videos]");
ok("320px: client's videos page fits, Back to video and Help in the bar", await qPage.evaluate(() => document.documentElement.scrollWidth <= 320) && (await qPage.isVisible("[data-testid=back-to-video]")));
await qPage.screenshot({ path: `${shots}/personal-link-inbox-320.png`, fullPage: true });
await qPage.goto(`${BASE}/inbox?from=notmine12345`);
ok("no way back offered to a video that isn't theirs", (await qPage.locator("[data-testid=back-to-video]").count()) === 0);
await owner.goto(BASE + "/clients");
await owner.waitForSelector("[data-testid=clients-search]");
ok("mark gone once they've opened it", (await owner.locator("li:has-text('Client Q') [data-testid=needs-first-link]").count()) === 0);

await browser.close();
await prisma.$disconnect();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
