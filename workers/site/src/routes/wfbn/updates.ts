import type { Context } from "hono";
import {
  confirmSubscriber,
  deleteSubscriberById,
  getFoodbankBySlug,
  getSubscriberByEmailAndFoodbank,
  getSubscriberBySubKey,
  getSubscriberByUnsubKey,
  insertSubscriber,
} from "@givefood/db";
import { buildPageContext, render } from "@givefood/templates";
import { url, urlForLocale } from "@givefood/urls";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { elapsedMs } from "../../middleware/serverTiming";
import { CHARITY_DETAIL_COUNTRIES, EMAIL_RE, fullNameLocaleAware } from "@givefood/models";
import { validateTurnstile } from "../../lib/turnstile";
import { sendEmail as sendEmailShared } from "../../lib/email";
import { generateSubUnsubKeys } from "../../lib/subscriberKeys";

// gfwfbn `updates` (re_path /needs/at/<slug>/updates/(subscribe|confirm|
// unsubscribe)/, i18n-patterned, namespace wfbn, route name "updates").
// Ported from gfwfbn/views.py:1100-1200 -- ONE handler for all three
// actions via the :action route param, matching Django's single regex +
// kwarg dispatch rather than three separate Hono routes.

// wfbn/emails/confirm.txt / confirm.html, ported verbatim (copy and
// links). It renders through emails/page.njk, the same shell its
// Django original extends -- see emails/subscribe_confirm.njk. It used to
// be assembled as bare <p> strings, on the reasoning that the shell was not
// ported; it has been since, and a multipart mail whose HTML part looks
// identical to its text part reads, in an inbox, exactly like a mail that
// sent no HTML at all.
function confirmEmailText(siteDomain: string, foodbankName: string, foodbankSlug: string, subKey: string): { text: string; confirmUrl: string } {
  const confirmUrl = `${siteDomain}${url("wfbn:updates", foodbankSlug, "confirm")}?key=${subKey}`;
  const text =
    `Please link the button below to confirm your email address and get updates from ${foodbankName} food bank.\n\n` +
    `${confirmUrl}\n\n` +
    `If you're not expecting this email then please ignore it.`;
  return { text, confirmUrl };
}

// The plain text half of the "you're signed up" email. The HTML half,
// emails/subscribe_confirmed.njk, is given the same links.
function confirmedEmailText(
  siteDomain: string,
  fullName: string,
  foodbankSlug: string,
  hasDonationPoints: boolean,
  unsubKey: string,
): { text: string; foodbankUrl: string; donationPointsUrl: string; nearbyUrl: string; writeUrl: string; unsubscribeUrl: string } {
  const foodbankUrl = `${siteDomain}${url("wfbn:foodbank", foodbankSlug)}`;
  const donationPointsUrl = `${siteDomain}${url("wfbn:foodbank_donationpoints", foodbankSlug)}`;
  const nearbyUrl = `${siteDomain}${url("wfbn:foodbank_nearby", foodbankSlug)}`;
  const writeUrl = `${siteDomain}${url("write:index")}`;
  const unsubscribeUrl = `${siteDomain}${url("wfbn:updates", foodbankSlug, "unsubscribe")}?key=${unsubKey}`;

  const text =
    `You're signed up\n\n` +
    `Thanks for confirming your email address. We'll send you the list whenever ${fullName} changes what it's asking for.\n\n` +
    `See what they need now:\n${foodbankUrl}\n\n` +
    (hasDonationPoints ? `Find where to donate:\n${donationPointsUrl}\n\n` : "") +
    `Other food banks nearby:\n${nearbyUrl}\n\n` +
    `Tell your MP food banks shouldn't exist:\n${writeUrl}\n\n` +
    `${hasDonationPoints ? "Get a reminder at the shop" : "Get alerts on your phone"} with our free app:\n` +
    `iPhone: https://apps.apple.com/gb/app/give-food/id6755759247\n` +
    `Android: https://play.google.com/store/apps/details?id=uk.org.givefood.android\n\n` +
    `----\n` +
    `You signed up for ${fullName} updates.\n` +
    `Unsubscribe:\n${unsubscribeUrl}\n`;

  return { text, foodbankUrl, donationPointsUrl, nearbyUrl, writeUrl, unsubscribeUrl };
}

export async function wfbnFoodbankUpdates(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  const action = c.req.param("action")!;
  const session = dbSession(c);
  const locale = c.get("lang") as "en" | "cy" | "ga" | "gd";

  const foodbank = await getFoodbankBySlug(session, slug);
  if (!foodbank) return c.notFound();

  let message = "";
  let confirmUnsubscribe = false;

  if (action === "subscribe") {
    // Django reads these off request.POST regardless of method (a GET
    // returns None for both, which fails EMAIL_RE below exactly like an
    // empty/invalid `validate_email(None)` does) -- parseBody() on a
    // bodyless GET resolves to {}, same effect.
    const body: Record<string, string | File> = c.req.method === "POST" ? await c.req.parseBody() : {};
    const emailRaw = typeof body.email === "string" ? body.email : "";
    const turnstileToken = typeof body["cf-turnstile-response"] === "string" ? body["cf-turnstile-response"] : "";

    if (!EMAIL_RE.test(emailRaw)) {
      return new Response("", { status: 403 });
    }

    const turnstileValid = await validateTurnstile(c.env.TURNSTILE_SECRET, turnstileToken);
    if (!turnstileValid) {
      const foodbankPath = urlForLocale(locale, "wfbn:foodbank", foodbank.slug);
      const target = `${foodbankPath}?turnstilefail=true&email=${encodeURIComponent(emailRaw)}`;
      return c.redirect(target, 302);
    }

    // FoodbankSubscriber.save() lowercases before the uniqueness
    // constraint (unique_together('email', 'foodbank')) ever sees it --
    // the pre-check has to do the same or it will miss a real dupe. Note
    // this only mutates the model instance's own `.email` in Django (the
    // view's local `email` name is never reassigned) -- the confirmation
    // email and the success message below both still use the ORIGINAL
    // (possibly mixed-case) `emailRaw`, only the stored row and the dupe
    // check use the lowercased form. Reproduced verbatim, not "fixed".
    const email = emailRaw.toLowerCase();
    const existing = await getSubscriberByEmailAndFoodbank(session, email, foodbank.id);

    if (existing) {
      message = "Sorry! That email address is already subscribed to that food bank.";
    } else {
      const { subKey, unsubKey } = await generateSubUnsubKeys(c.env.SUBSCRIBER_SALT ?? "");

      // The pre-check above narrows the window but doesn't close it -- two
      // near-simultaneous submits for the same (email, foodbank) can both
      // pass getSubscriberByEmailAndFoodbank before either inserts. Django's
      // original catches the equivalent IntegrityError from its
      // unique_together constraint (gfwfbn/views.py); do the same here by
      // catching sub_email_fb_uniq's violation specifically (D1/SQLite
      // raises "UNIQUE constraint failed" for this, not some other error),
      // re-throwing anything else rather than masking an unrelated failure.
      let inserted = true;
      try {
        await insertSubscriber(session, {
          foodbankId: foodbank.id,
          email,
          subKey,
          unsubKey,
        });
      } catch (err) {
        // MATCHES THE EMAIL INDEX SPECIFICALLY, not any "UNIQUE constraint
        // failed" (github #27). foodbanksubscriber has four unique indexes
        // able to raise that string, and only sub_email_fb_uniq means what
        // the message below says. Telling someone who has never subscribed
        // that they already have is a lie they act on -- they stop trying --
        // so anything else re-throws and 500s where the maintainer can see
        // it. The nonce in generateSubUnsubKeys should make a key collision
        // unreachable; this is what happens if it ever is not.
        //
        // SQLite names the COLUMNS, not the index: verified against
        // node:sqlite on this exact schema, an (email, foodbank_id) clash
        // raises "UNIQUE constraint failed: foodbanksubscriber.email,
        // foodbanksubscriber.foodbank_id" while a key clash raises
        // "...foodbanksubscriber.sub_key". Matching the index NAME would
        // never fire and would turn every ordinary repeat submission into a
        // 500, so the column name is the discriminator.
        if (err instanceof Error && err.message.includes("foodbanksubscriber.email")) {
          inserted = false;
        } else {
          throw err;
        }
      }

      if (!inserted) {
        message = "Sorry! That email address is already subscribed to that food bank.";
      } else {
        const { text, confirmUrl } = confirmEmailText(c.env.SITE_DOMAIN, foodbank.name, foodbank.slug, subKey);
        const html = await render("emails/subscribe_confirm.njk", { foodbank_name: foodbank.name, confirm_url: confirmUrl });
        await sendEmailShared(c, { to: emailRaw, subject: "Confirm your Give Food subscription", textBody: text, htmlBody: html });

        message =
          `Thanks, but we're not quite done yet.\n\n` +
          `We've sent an email to ${emailRaw} with a link to click to confirm your subscription. You might have to look in your spam folder though.`;
      }
    }
  }

  if (action === "confirm") {
    const key = c.req.query("key");
    const sub = key ? await getSubscriberBySubKey(session, key) : null;
    if (!sub) return c.notFound();

    if (!sub.confirmed) {
      await confirmSubscriber(session, sub.id);

      const fullName = fullNameLocaleAware(foodbank.name, foodbank.alt_name, locale);
      const hasDonationPoints = foodbank.no_donation_points !== 0;
      const links = confirmedEmailText(c.env.SITE_DOMAIN, fullName, foodbank.slug, hasDonationPoints, sub.unsub_key);
      const text = links.text;
      const html = await render("emails/subscribe_confirmed.njk", {
        foodbank_full_name: fullName,
        foodbank_url: links.foodbankUrl,
        donationpoints_url: links.donationPointsUrl,
        nearby_url: links.nearbyUrl,
        write_url: links.writeUrl,
        unsubscribe_url: links.unsubscribeUrl,
        has_donation_points: hasDonationPoints,
      });
      await sendEmailShared(c, {
        to: sub.email,
        subject: `Thank you for confirming your subscription to ${foodbank.name} Food Bank`,
        textBody: text,
        htmlBody: html,
      });
    }

    message = "Great! Thank you for confirming your subscription.";
  }

  if (action === "unsubscribe") {
    const key = c.req.query("key");
    if (!key) return new Response("", { status: 403 });

    const sub = await getSubscriberByUnsubKey(session, key);
    if (!sub) return c.notFound();

    // A GET only asks. Mail scanners open every link in an email, so a GET
    // that deleted would unsubscribe people who never clicked anything.
    if (c.req.method !== "POST") {
      confirmUnsubscribe = true;
      message = `Do you want to stop getting emails about ${fullNameLocaleAware(foodbank.name, foodbank.alt_name, locale)}?`;
    } else {
      // An unreadable body must not stop somebody unsubscribing.
      const body: Record<string, unknown> = await c.req.parseBody().catch(() => ({}));
      await deleteSubscriberById(session, sub.id);

      // RFC 8058 one-click unsubscribe: email clients POST here with body
      // "List-Unsubscribe=One-Click" and want a bare 200 with an empty body.
      // Anything but our own button gets that answer.
      if (body.from !== "page") return new Response(null, { status: 200 });

      message = "You have been unsubscribed.";
    }
  }

  const fullName = fullNameLocaleAware(foodbank.name, foodbank.alt_name, locale);
  const [latStr, lngStr] = foodbank.lat_lng.split(",");

  const context = buildPageContext({
    path: c.req.path,
    pageTranslatable: true,
    locale,
    unprefixedPath: c.get("pathAfterPrefix"),
  });

  const html = await render(
    "wfbn/foodbank/updates.njk",
    {
      ...context,
      render_time_ms: elapsedMs(c),
      section: "subscribe",
      foodbank,
      full_name: fullName,
      has_charity_details: CHARITY_DETAIL_COUNTRIES.has(foodbank.country),
      message,
      confirm_unsubscribe: confirmUnsubscribe,
      latt: Number(latStr),
      long: Number(lngStr),
      prefix: null,
    },
    locale,
  );
  return c.html(html);
}
