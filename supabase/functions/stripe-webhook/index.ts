import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Stripe price IDs → plan names (must match STRIPE_PRICES in App.jsx)
const PRICE_TO_PLAN: Record<string, string> = {
  "price_1Tf7SKJwbJqhqSCz6V76Rv14": "trial",
  "price_1Tm1oSJwbJqhqSCzgnFCXCkE": "basic",
  "price_1Tm1xxJwbJqhqSCzK25to7AK": "basic",
  "price_1Tm20RJwbJqhqSCzbhq2Mex2": "standard",
  "price_1Tm235JwbJqhqSCzZH8v5Eu6": "standard",
  "price_1Tm29PJwbJqhqSCz2drtO9FI": "premium",
  "price_1Tm2BMJwbJqhqSCz9PyI2d8x": "premium",
};

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;

// A referral reward is one month of the referrer's current plan, in cents.
const MONTHLY_CENTS: Record<string, number> = { basic: 199, standard: 499, premium: 999 };

// Give a referrer one free month (Stripe account credit) for each qualified
// referral. If they are not paying yet, the referrals stay "qualified" (banked)
// and are paid out when they subscribe.
async function rewardReferrer(supabase: ReturnType<typeof createClient>, referrerId: string) {
  const { data: referrer } = await supabase
    .from("profiles")
    .select("plan, stripe_customer_id, stripe_subscription_id")
    .eq("id", referrerId)
    .single();
  const cents = MONTHLY_CENTS[referrer?.plan ?? ""];
  if (!cents || !referrer?.stripe_customer_id || !referrer?.stripe_subscription_id) return;

  const { data: waiting, error } = await supabase
    .from("referrals").select("id")
    .eq("referrer_id", referrerId).eq("status", "qualified");
  if (error) return console.error("referral lookup error:", error.message);

  for (const { id } of waiting ?? []) {
    // Claim the referral first, so two events can never pay it twice.
    const { data: claimed } = await supabase
      .from("referrals")
      .update({ status: "rewarded", rewarded_at: new Date().toISOString() })
      .eq("id", id).eq("status", "qualified")
      .select("id");
    if (!claimed?.length) continue;

    let failure = "";
    try {
      const res = await fetch(
        `https://api.stripe.com/v1/customers/${referrer.stripe_customer_id}/balance_transactions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          // A negative amount is a credit toward their next invoice.
          body: new URLSearchParams({
            amount: String(-cents),
            currency: "usd",
            description: "Referral reward: one free month",
            "metadata[referral_id]": id,
          }),
        },
      );
      if (!res.ok) failure = await res.text();
    } catch (err) {
      failure = String(err);
    }

    if (failure) {
      console.error("referral credit failed:", id, failure);
      await supabase.from("referrals").update({ status: "qualified", rewarded_at: null }).eq("id", id);
    } else {
      console.log(`Referral ${id} rewarded to ${referrerId}`);
    }
  }
}

// HeyCatch business events. Any failure or slowness here is swallowed.
// When `identity` is given, the user's person properties are updated first.
async function track(
  userId: string,
  name: string,
  props: Record<string, string> = {},
  identity?: Record<string, string>,
) {
  try {
    const send = (async () => {
      const { analytics } = await import("npm:@heycatch/sdk@0.8.5/server");
      analytics.init({ projectKey: "hck_pk_ZzKUJUSLBhs6lLEyrB9WCHcDu0h-UjXQ" });
      if (identity) await analytics.setIdentity(userId, identity);
      await analytics.trackEvent(name, props, { userId });
    })();
    await Promise.race([send, new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch (err) {
    console.error("analytics error:", err);
  }
}

// Verify Stripe webhook signature using HMAC-SHA256
async function verifyStripeSignature(body: string, signature: string): Promise<boolean> {
  try {
    const parts = signature.split(",");
    const tPart = parts.find((p) => p.startsWith("t="));
    const v1Part = parts.find((p) => p.startsWith("v1="));
    if (!tPart || !v1Part) return false;

    const timestamp = tPart.slice(2);
    const expectedSig = v1Part.slice(3);
    const signedPayload = `${timestamp}.${body}`;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(STRIPE_WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const sigBytes = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(signedPayload),
    );

    const computedSig = Array.from(new Uint8Array(sigBytes))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Constant-time comparison to prevent timing attacks
    if (computedSig.length !== expectedSig.length) return false;
    let diff = 0;
    for (let i = 0; i < computedSig.length; i++) {
      diff |= computedSig.charCodeAt(i) ^ expectedSig.charCodeAt(i);
    }
    return diff === 0;
  } catch {
    return false;
  }
}

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return new Response("Missing stripe-signature header", { status: 400 });
  }

  const body = await req.text();

  const valid = await verifyStripeSignature(body, signature);
  if (!valid) {
    return new Response("Invalid signature", { status: 400 });
  }

  const event = JSON.parse(body);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  try {
    switch (event.type) {
      // ── User completed checkout (first subscription or trial payment)
      case "checkout.session.completed": {
        const session = event.data.object;
        const userId = session.metadata?.user_id;
        const planName = session.metadata?.plan_name;

        if (!userId || !planName) {
          console.warn("checkout.session.completed missing metadata:", session.id);
          break;
        }

        if (planName === "trial") {
          // The $0.99 single message. It is a one-time payment, not a plan, so it
          // adds ONE message credit and leaves the plan alone. The Stripe session id
          // makes a retried webhook harmless (the credit is only added once).
          if (session.payment_status === "paid") {
            const { data: added, error: creditError } = await supabase.rpc(
              "add_single_message_credit",
              { p_user: userId, p_session: session.id },
            );
            if (creditError) console.error("add credit error:", creditError.message);
            if (added) await track(userId, "credit_purchased");
            if (!creditError) console.log(added ? `Single message credit added for user ${userId}` : `Credit already counted for session ${session.id}`);
          }
          if (session.customer) {
            await supabase.from("profiles").update({ stripe_customer_id: session.customer }).eq("id", userId);
          }
        } else {
          // Read the saved subscription first: if this checkout's subscription is
          // already stored, this is a Stripe retry and must not be tracked twice.
          const { data: before } = await supabase
            .from("profiles")
            .select("stripe_subscription_id")
            .eq("id", userId)
            .single();
          const alreadyCounted = !!session.subscription &&
            before?.stripe_subscription_id === session.subscription;

          const { error } = await supabase
            .from("profiles")
            .update({
              plan: planName,
              stripe_customer_id: session.customer ?? null,
              stripe_subscription_id: session.subscription ?? null,
            })
            .eq("id", userId);

          if (error) console.error("profiles update error:", error.message);
          else {
            console.log(`Plan set to "${planName}" for user ${userId}`);
            if (alreadyCounted) {
              console.log(`subscription_started already tracked for ${session.subscription}; skipping`);
            } else {
              await track(userId, "subscription_started", { plan: planName }, { plan: planName });
            }
          }
        }

        // Referrals count only when the friend pays for a plan (not a $0.99 single message).
        if (planName !== "trial" && session.payment_status === "paid") {
          // .eq("status", "pending") makes this idempotent on webhook retries.
          const { error: referralError } = await supabase
            .from("referrals")
            .update({ status: "qualified", qualified_at: new Date().toISOString() })
            .eq("referred_id", userId)
            .eq("status", "pending");
          if (referralError) console.error("referral qualification error:", referralError.message);

          const { data: referral } = await supabase
            .from("referrals").select("referrer_id").eq("referred_id", userId).maybeSingle();
          if (referral?.referrer_id) await rewardReferrer(supabase, referral.referrer_id);

          // This user may have banked rewards from before they subscribed.
          await rewardReferrer(supabase, userId);
        }

        break;
      }

      // ── Subscription changed (upgrade / downgrade / renewal)
      case "customer.subscription.updated": {
        const sub = event.data.object;
        const priceId = sub.items?.data?.[0]?.price?.id;
        const plan = PRICE_TO_PLAN[priceId];

        if (!plan) {
          console.warn("Unrecognised price ID on subscription.updated:", priceId);
          break;
        }

        const { error } = await supabase
          .from("profiles")
          .update({ plan, stripe_subscription_id: sub.id })
          .eq("stripe_customer_id", sub.customer);

        if (error) console.error("profiles update error:", error.message);
        else console.log(`Plan updated to "${plan}" for customer ${sub.customer}`);
        break;
      }

      // ── Subscription cancelled / expired
      case "customer.subscription.deleted": {
        const sub = event.data.object;

        const { data: canceled, error } = await supabase
          .from("profiles")
          .update({ plan: "free", stripe_subscription_id: null })
          .eq("stripe_customer_id", sub.customer)
          .select("id");

        if (error) console.error("profiles update error:", error.message);
        else {
          console.log(`Plan reset to "free" for customer ${sub.customer}`);
          for (const p of canceled ?? []) await track(p.id, "subscription_canceled");
        }
        break;
      }

      // ── Payment failed — log for now, add email alert later
      case "invoice.payment_failed": {
        const invoice = event.data.object;
        console.warn("Payment failed — customer:", invoice.customer, "invoice:", invoice.id);
        break;
      }

      default:
        // Acknowledge but ignore unhandled event types
        break;
    }

    return new Response(JSON.stringify({ received: true }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (err) {
    console.error("Webhook handler error:", err);
    // Always return 200 so Stripe doesn't keep retrying on our bugs
    return new Response(JSON.stringify({ received: true, error: err.message }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  }
});
