// ============================================================
//  MYSTICAL MESSAGES — EDGE FUNCTION 1
//  Function name: send-message
//  What it does: Sends an SMS from a character's Twilio number
//                to the parent's registered phone number
// ============================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// The three built-in characters a $0.99 single message can use.
const BIG_THREE = ["santa", "tooth_fairy", "easter_bunny"];

// Keep in sync with FLAGGED_TERMS in src/App.jsx (and send-scheduled-messages).
// Used here for custom characters only.
const FLAGGED_TERMS = [
  "fuck","fucking","shit","bitch","bastard","ass","asshole","dick","cock","pussy","cunt","whore","slut",
  "sex","sexy","nude","naked","porn",
  "rape","kill yourself","kys","suicide",
  "drugs","cocaine","meth","heroin","weed","marijuana","alcohol","beer","wine","vodka",
  "gun","weapon","bomb","terrorist","violence","abuse","molest","predator",
];

function screenMessage(text: string): string | null {
  const lower = text.toLowerCase();
  const hit = FLAGGED_TERMS.find((t) => {
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(lower);
  });
  return hit ? `"${hit}" isn't something a magical character can say` : null;
}

serve(async (req) => {
  // Set when a single-message credit was used for this request, so we can give it
  // back if the text does not go out.
  let usedCreditFor: string | null = null;
  let supabaseRef: any = null;

  // ── CORS headers so your React app can call this function ──
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers });
  }

  try {

    // ── 1. Get the logged-in parent from their auth token ──
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Not authorized" }),
        { status: 401, headers }
      );
    }

    // ── 2. Connect to Supabase ──
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
    );
    supabaseRef = supabase;

    // ── 3. Verify the parent's identity ──
    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);
    if (userError || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid session" }),
        { status: 401, headers }
      );
    }

    // ── 4. Read the request body ──
    // Your React app will send these three things:
    // character_id — which character is sending the message
    // body         — the message text
    // child_id     — which child it is for (used to personalize)
    // is_ohcrap    — true if sent via Oh-Crap button
    const { character_id, body, child_id, is_ohcrap = false } = await req.json();

    if (!character_id || !body) {
      return new Response(
        JSON.stringify({ error: "character_id and body are required" }),
        { status: 400, headers }
      );
    }

    // ── 5. Load the parent's profile (we need their phone number) ──
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("phone_number, plan, trial_ends_at, trial_plan")
      .eq("id", user.id)
      .single();

    if (profileError || !profile) {
      return new Response(
        JSON.stringify({ error: "Profile not found" }),
        { status: 404, headers }
      );
    }

    if (!profile.phone_number) {
      return new Response(
        JSON.stringify({ error: "No phone number on file. Please add your phone number in settings." }),
        { status: 400, headers }
      );
    }

    // ── 6. Load the character (we need their Twilio sender number) ──
    const { data: character, error: charError } = await supabase
      .from("characters")
      .select("name, emoji, slug, twilio_number, required_plan, parent_id, is_active")
      .eq("id", character_id)
      .single();

    if (charError || !character) {
      return new Response(
        JSON.stringify({ error: "Character not found" }),
        { status: 404, headers }
      );
    }

    // ── 7. Check the parent has the right plan to use this character ──
    const planRank = { free: 0, trial: 1, basic: 2, standard: 3, premium: 4 };

    // Trial-aware effective plan (mirrors the client's getEffectivePlan).
    // A trial is stored as trial_ends_at + trial_plan while plan stays "free".
    // A paid plan always wins; an active trial grants its level; otherwise free.
    const trialActive = profile.trial_ends_at && new Date(profile.trial_ends_at) > new Date();
    const effectivePlan =
      (profile.plan && profile.plan !== "free") ? profile.plan
      : trialActive ? (profile.trial_plan || "standard")
      : "free";

    // What actually gets texted, and from which number. Custom characters change both.
    let fromNumber = character.twilio_number;
    let textBody   = body;

    // Custom characters (parent_id is set): only their owner can use them, only
    // while active, and only on Premium. This runs before the single-message credit
    // below, so a $0.99 credit is never spent on one.
    if (character.parent_id) {
      const refuse = (error: string, status = 403) =>
        new Response(JSON.stringify({ error }), { status, headers });

      if (character.parent_id !== user.id) {
        return refuse("This character isn't available on your account.");
      }
      if (!character.is_active) {
        return refuse("This character has been archived. Pick another one to send your message.");
      }
      if (effectivePlan !== "premium") {
        return refuse("Your own characters come with Premium. Please upgrade to use this one.");
      }
      const nameReason = screenMessage(character.name);
      if (nameReason) {
        return refuse(`Please rename this character: ${nameReason}.`);
      }
      const bodyReason = screenMessage(body);
      if (bodyReason) {
        return refuse(`Please edit your message: ${bodyReason}.`);
      }

      // They text from the shared Mystical Messages Network number and say who they are.
      const { data: network } = await supabase
        .from("characters")
        .select("twilio_number")
        .eq("slug", "mms_network")
        .is("parent_id", null)
        .single();
      if (!network?.twilio_number) {
        return refuse("Your characters can't send right now. Please try again later.", 500);
      }
      fromNumber = network.twilio_number;
      textBody   = `${character.emoji} ${character.name} here! ${body}`;
    }

    // No plan and no active trial: the only way to send is a $0.99 single-message
    // credit, good for ONE message from any one of the three built-in characters.
    if (effectivePlan === "free") {
      if (!BIG_THREE.includes(character.slug)) {
        return new Response(
          JSON.stringify({ error: "A single message can be sent from Santa, the Tooth Fairy or the Easter Bunny. Choose a plan to use other characters." }),
          { status: 403, headers }
        );
      }
      const { data: gotCredit } = await supabase.rpc("use_single_message_credit", { p_user: user.id });
      if (!gotCredit) {
        return new Response(
          JSON.stringify({ error: "Your free trial has ended. Choose a plan to keep sending magic." }),
          { status: 403, headers }
        );
      }
      usedCreditFor = user.id;
    }

    const parentRank = planRank[effectivePlan] ?? 0;
    const requiredRank = planRank[character.required_plan] ?? 0;

    if (!usedCreditFor && parentRank < requiredRank) {
      return new Response(
        JSON.stringify({ error: "Your current plan does not include this character. Please upgrade." }),
        { status: 403, headers }
      );
    }

    // ── 8. Send the SMS via Twilio ──
    const twilioAccountSid = Deno.env.get("TWILIO_ACCOUNT_SID");
    const twilioAuthToken  = Deno.env.get("TWILIO_AUTH_TOKEN");

    const twilioResponse = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${twilioAccountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          "Authorization": "Basic " + btoa(`${twilioAccountSid}:${twilioAuthToken}`),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          From: fromNumber,                // e.g. Santa's dedicated number
          To:   profile.phone_number,      // the parent's own phone — always
          Body: textBody,
        }),
      }
    );

    const twilioData = await twilioResponse.json();

    if (!twilioResponse.ok) {
      // The text did not go out, so give the single-message credit back.
      if (usedCreditFor) {
        await supabase.rpc("refund_single_message_credit", { p_user: usedCreditFor });
        usedCreditFor = null;
      }
      // Log the failure in the messages table
      await supabase.from("messages").insert({
        parent_id:    user.id,
        child_id:     child_id || null,
        character_id: character_id,
        body:         textBody,
        status:       "failed",
        is_ohcrap:    is_ohcrap,
        error_message: twilioData.message || "Twilio error",
      });

      return new Response(
        JSON.stringify({ error: "Failed to send SMS", detail: twilioData.message }),
        { status: 500, headers }
      );
    }

    // ── 9. Log the successful message in Supabase ──
    const { data: message } = await supabase.from("messages").insert({
      parent_id:    user.id,
      child_id:     child_id || null,
      character_id: character_id,
      body:         textBody,
      status:       "sent",
      is_ohcrap:    is_ohcrap,
      sent_at:      new Date().toISOString(),
      twilio_sid:   twilioData.sid,
    }).select().single();

    // ── 10. Return success ──
    return new Response(
      JSON.stringify({
        success: true,
        message_id: message?.id,
        twilio_sid: twilioData.sid,
      }),
      { status: 200, headers }
    );

  } catch (error) {
    // Something broke before the text was confirmed sent: give the credit back.
    if (usedCreditFor && supabaseRef) {
      try { await supabaseRef.rpc("refund_single_message_credit", { p_user: usedCreditFor }); } catch (_) { /* nothing more to do */ }
    }
    return new Response(
      JSON.stringify({ error: error.message }),
      { status: 500, headers }
    );
  }
});