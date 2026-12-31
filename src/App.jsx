import { useState, useEffect, useRef } from "react";
import { analytics } from "@heycatch/sdk";
import { supabase, callFunction, isRecoveryLink, isExpiredLink, passwordResetRedirect } from "./lib/supabase.js";

/* ─── TEST MODE ─── */
// Set VITE_TEST_MODE to any non-empty value in Vercel env vars to skip Twilio charges.
// Delete the variable entirely once Twilio brand/10DLC approval is received.
const TEST_MODE = !!import.meta.env.VITE_TEST_MODE;

/* ─── ANALYTICS ─── */
async function logEvent(userId, event, metadata = {}) {
  if (!userId) return;
  try {
    await supabase.from("events").insert({ user_id: userId, event, metadata });
  } catch (_) {}
}

/* ─── SIGNUP ATTRIBUTION ─── */
// Reads the first-touch source saved by /mm-attribution.js (UTM tags, other-site
// referrer, in-app browser). Returns only non-empty text values; never throws.
// These go into signUp's user metadata, and the handle_new_user() database
// trigger copies them onto the profiles row.
const ATTRIBUTION_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "first_referrer", "in_app_browser"];
function getAttribution() {
  const out = {};
  try {
    const saved = JSON.parse(localStorage.getItem("mm_attribution") || "null");
    if (saved && typeof saved === "object") {
      for (const k of ATTRIBUTION_KEYS) {
        if (typeof saved[k] === "string" && saved[k]) out[k] = saved[k].slice(0, 200);
      }
    }
  } catch (_) {}
  return out;
}

// A referral code from a ?ref= link, from the address bar or saved earlier.
function getReferral() {
  try {
    const code = new URLSearchParams(window.location.search).get("ref") || localStorage.getItem("mm_ref_code");
    return code ? { ref_code: code.trim().toUpperCase().slice(0, 32) } : {};
  } catch (_) { return {}; }
}

/* ─── MESSAGE SCREENING ─── */
const FLAGGED_TERMS = [
  // Profanity
  "fuck","fucking","shit","bitch","bastard","ass","asshole","dick","cock","pussy","cunt","whore","slut",
  // Sexual
  "sex","sexy","nude","naked","porn",
  // Self-harm / crisis
  "rape","kill yourself","kys","suicide",
  // Drugs / substances
  "drugs","cocaine","meth","heroin","weed","marijuana","alcohol","beer","wine","vodka",
  // Violence / danger
  "gun","weapon","bomb","terrorist","violence","abuse","molest","predator",
];
function screenMessage(text) {
  const lower = text.toLowerCase();
  const hit = FLAGGED_TERMS.find(t => {
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(lower);
  });
  return hit ? `"${hit}" isn't something a magical character can say` : null;
}

/* ─── STRIPE PRICE IDs ─── */
const STRIPE_PRICES = {
  trial:            "price_1Tf7SKJwbJqhqSCz6V76Rv14",  // $0.99 one-time — unchanged
  basic_monthly:    "price_1Tm1oSJwbJqhqSCzgnFCXCkE",  // $1.99/mo
  basic_annual:     "price_1Tm1xxJwbJqhqSCzK25to7AK",  // $19.99/yr
  standard_monthly: "price_1Tm20RJwbJqhqSCzbhq2Mex2",  // $4.99/mo
  standard_annual:  "price_1Tm235JwbJqhqSCzZH8v5Eu6",  // $44.99/yr
  premium_monthly:  "price_1Tm29PJwbJqhqSCz2drtO9FI",  // $9.99/mo
  premium_annual:   "price_1Tm2BMJwbJqhqSCz9PyI2d8x",  // $74.99/yr
};

/* ─── PLAN RANK ─── */
const PLAN_RANK = { free: 0, trial: 1, basic: 2, standard: 3, premium: 4 };
// A $0.99 single message works with any one of these three built-in characters.
const BIG_THREE = ["santa", "tooth_fairy", "easter_bunny"];

/* ─── CUSTOM CHARACTERS (Premium) ───
   A character with a parent_id was built by that account. It needs Premium, texts
   from the shared Mystical Messages Network number, and introduces itself. The
   database enforces the limit of 5 and the 30-letter name; these match it. */
const MAX_CUSTOM_CHARACTERS = 5;
const CHARACTER_NAME_MAX = 30;
const CHARACTER_EMOJIS = ["🧙","🧜","🦄","🐉","🧞","🧝","👑","🦸","🤖","👻","🎃","🦃","💘","🍀","⛄","🌙","⭐","🦖"];

// The start of every text from a custom character ("" for the built-in ones).
// Must match the introduction built in both send Edge Functions.
function characterIntro(char) {
  return char?.parent_id ? `${char.emoji} ${char.name} here! ` : "";
}

// Built-in characters first, then this person's own active ones.
async function loadCharacters(userId) {
  const { data } = await supabase.from("characters").select("*")
    .or(`parent_id.is.null,parent_id.eq.${userId}`).eq("is_active", true).order("created_at");
  const rows = data || [];
  return [...rows.filter(c => !c.parent_id), ...rows.filter(c => c.parent_id)];
}

/* ─── SAVED SCRIPTS (Standard and Premium) ───
   The database enforces the plan limit and both lengths; these match it. */
const STANDARD_SCRIPT_LIMIT = 10;
const SCRIPT_TITLE_MAX = 40;
const SCRIPT_BODY_MAX = 320;
// How many scripts a plan can hold. 0 means the feature is locked.
function scriptLimit(plan) {
  if (plan === "premium") return Infinity;
  return ["standard", "trial"].includes(plan) ? STANDARD_SCRIPT_LIMIT : 0;
}

// This person's saved scripts (null until loaded) and a function to reload them.
function useSavedScripts(userId) {
  const [scripts, setScripts] = useState(null);
  async function reload() {
    const { data, error } = await supabase.from("saved_scripts").select("*, characters(name,emoji)").eq("parent_id", userId).order("created_at");
    if (!error) setScripts(data || []);
  }
  useEffect(() => { reload(); }, [userId]);
  return [scripts, reload];
}

/* ─── EFFECTIVE PLAN (trial-aware) ───
   A trial (the public 14-day one or a redeemed invite code) is stored on the
   profile as trial_ends_at + trial_plan, while profile.plan stays "free".
   These helpers resolve the plan the user should actually get right now. */
function trialActive(profile) {
  return !!profile?.trial_ends_at && new Date(profile.trial_ends_at) > new Date();
}
// 'active' = trial running · 'expired' = had one, now past · 'none' = never had one
function trialState(profile) {
  if (trialActive(profile)) return "active";
  return profile?.trial_ends_at ? "expired" : "none";
}
function trialDaysLeft(profile) {
  if (!trialActive(profile)) return 0;
  return Math.ceil((new Date(profile.trial_ends_at) - new Date()) / 86400000);
}
function getEffectivePlan(profile) {
  const base = profile?.plan || "free";
  if (base !== "free") return base;                                 // a paid plan always wins
  if (trialActive(profile)) return profile.trial_plan || "standard"; // active trial → its level
  return "free";                                                    // expired / never started
}

/* ─── SCHEDULED MESSAGES AND PLANS ───
   The scheduler checks the plan when a message is due. These mirror that check, so
   the app can warn ahead of time and keep messages it refused. */

// The plan the user will have at a given moment, if they change nothing.
function planAt(profile, when) {
  const base = profile?.plan || "free";
  if (base !== "free") return base;
  return profile?.trial_ends_at && new Date(profile.trial_ends_at) > when ? (profile.trial_plan || "standard") : "free";
}
// The lowest plan that can schedule this character.
function planNeeded(char) {
  if (char?.parent_id) return "premium"; // your own characters need Premium
  return PLAN_RANK[char?.required_plan] > PLAN_RANK.basic ? char.required_plan : "basic";
}
function canScheduleAt(profile, char, when) {
  return TEST_MODE || (PLAN_RANK[planAt(profile, when)] || 0) >= PLAN_RANK[planNeeded(char)];
}
// Reasons send-scheduled-messages saves when the plan was why a message was not
// sent. Keep in sync with that function.
const PLAN_FAILURES = [
  "Your free trial has ended. Choose a plan to keep sending magic.",
  "Your current plan does not include this character.",
  "Your own characters come with Premium. Your plan no longer includes this one.",
];
// Same idea, for one of your own characters that was archived. Also kept in sync.
const ARCHIVED_FAILURE = "This character was archived before the message was due.";
const isArchived = char => !!char?.parent_id && char.is_active === false;
// Messages still waiting, plus ones refused because of the plan or an archived character.
async function loadScheduled(userId) {
  const { data } = await supabase.from("messages")
    .select("*, characters(name,emoji,required_plan,parent_id,is_active)")
    .eq("parent_id", userId).in("status", ["scheduled", "failed"]).not("scheduled_for", "is", null).order("scheduled_for");
  const rows = uniqueById(data);
  return {
    upcoming: rows.filter(m => m.status === "scheduled"),
    unsent:   rows.filter(m => m.status === "failed" && [...PLAN_FAILURES, ARCHIVED_FAILURE].includes(m.error_message)),
  };
}

// Basic has no Oh-Crap!! Buttons, no history viewing and one child profile.
// Trial, Standard, Premium and $0.99 single messages are not limited by this.
function isBasicPlan(profile) {
  return getEffectivePlan(profile) === "basic";
}

// History comes with Standard and up, and with an active trial. Locked for Basic and
// once a trial has ended, unless a paid $0.99 message is still waiting to be used.
function isHistoryLocked(profile) {
  if (isBasicPlan(profile)) return true;
  return getEffectivePlan(profile) === "free" && !(profile?.single_message_credits > 0);
}

/* Format a message date safely. Falls back from the primary timestamp to a
   secondary (e.g. created_at), and shows a dash rather than an epoch date if
   both are null/invalid. */
/* Today's date as YYYY-MM-DD in the phone's own time zone. (toISOString() uses
   UTC, which is already "tomorrow" in the evening for US time zones.) */
function localDateStr(d = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* Easter Sunday for a year, as YYYY-MM-DD (it moves, so it has to be worked out). */
function easterDate(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114;
  return localDateStr(new Date(y, Math.floor(n / 31) - 1, (n % 31) + 1));
}
// The next time a yearly occasion comes around: this year's, or next year's once it has passed.
function nextOccasion(dateFor, time) {
  const y = new Date().getFullYear();
  return new Date(`${dateFor(y)}T${time}`) > new Date() ? dateFor(y) : dateFor(y + 1);
}

/* Fills {child} in a quick template. With no child name, the name is dropped
   cleanly ("Ho ho ho! ...") instead of inserting the word "there". */
function fillChild(t, name) {
  if (name) return t.split("{child}").join(name);
  return t
    .replace(/^\{child\}, (\w)/, (m, c) => c.toUpperCase())
    .replace(/, \{child\} —/g, " —")
    .replace(/, \{child\}(?=[!.])/g, "")
    .replace(/ \{child\}(?=!)/g, "")
    .replace(/\{child\}/g, "");
}

/* The reverse of fillChild, for saving a script: "Hi Emma!" becomes "Hi {child}!",
   so the script works for every child. Whole words only (Sam, but not Samantha). */
function unfillChild(t, name) {
  const word = name?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return word ? t.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "gu"), "$1{child}") : t;
}

// "2:30 PM" (or 14:30 on phones set to 24-hour time).
function clockTime(d) {
  return d.toLocaleTimeString([], { hour:"numeric", minute:"2-digit" });
}

function safeDate(primary, fallback, fmt = d => d.toLocaleDateString()) {
  for (const v of [primary, fallback]) {
    if (v) { const d = new Date(v); if (!isNaN(d.getTime())) return fmt(d); }
  }
  return "—";
}

/* A PostgREST embed (e.g. select "*, characters(...)") can return the same
   parent row more than once when the relationship resolves via more than one
   path, which renders a message twice. Collapse rows by id to be safe. */
function uniqueById(rows) {
  return Array.from(new Map((rows || []).map(r => [r.id, r])).values());
}

/* ─── DESIGN TOKENS ─── */
const T = {
  midnight: "#0d1b2a", navy: "#132233", parchment: "#fdf8f0",
  cream: "#f5ede0", gold: "#c9933a", goldLight: "#e8b96a",
  goldPale: "rgba(201,147,58,0.12)", ink: "#1a1614", body: "#3d3530",
  muted: "#7a6e66", warmWhite: "#fefcf8", success: "#4a8c6e",
  danger: "#b85c4a",
};

/* ─── GOOGLE FONTS ─── */
const FontLink = () => (
  <style>{`@import url('https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=Lora:ital,wght@0,400;0,500;1,400&family=DM+Sans:wght@300;400;500;600&display=swap');`}</style>
);

/* ─── GLOBAL STYLES ─── */
const G = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { overflow-x: hidden; }
  body { font-family: 'DM Sans', sans-serif; background: ${T.parchment}; color: ${T.body}; overflow-x: hidden; }
  input, textarea, select, button { font-family: 'DM Sans', sans-serif; }
  /* iPhones zoom the page in when you tap a box with text under 16px, and stay zoomed. Touch screens only. */
  @media (pointer:coarse) { input, textarea, select { font-size:16px !important; } }
  @keyframes fadeUp { from { opacity:0; transform:translateY(16px); } to { opacity:1; transform:translateY(0); } }
  @keyframes twinkle { 0%,100%{opacity:0;transform:scale(0.7);} 50%{opacity:var(--b,0.8);transform:scale(1);} }
  @keyframes spin { to { transform: rotate(360deg); } }
  .fade-up   { animation: fadeUp 0.5s ease both; }
  .fade-up-1 { animation: fadeUp 0.5s 0.08s ease both; }
  .fade-up-2 { animation: fadeUp 0.5s 0.16s ease both; }
  .fade-up-3 { animation: fadeUp 0.5s 0.24s ease both; }
  ::-webkit-scrollbar { width:6px; }
  ::-webkit-scrollbar-thumb { background:rgba(201,147,58,0.2); border-radius:3px; }
  .badge-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:16px; }
  .badge-carousel { display:none; }
  @media (max-width:640px) {
    .badge-grid { display:none; }
    .badge-carousel { display:flex; overflow-x:auto; scroll-snap-type:x mandatory; gap:14px; padding-bottom:12px; -webkit-overflow-scrolling:touch; scrollbar-width:none; }
    .badge-carousel::-webkit-scrollbar { display:none; }
    .badge-item { scroll-snap-align:start; flex-shrink:0; width:80vw; }
    .dash-nav { padding:14px 16px !important; }
    .nav-plan { padding:9px 12px !important; }
    .show-mobile { display:flex !important; }
  }
  @media (max-width:340px) { .dash-nav { padding:14px 8px !important; } .nav-plan { padding:9px 8px !important; } }
  /* The full row of dashboard links needs about 900px; below that they live in the ☰ menu. */
  @media (max-width:900px) { .hide-mobile { display:none !important; } }
  .show-mobile { display:none; }
  .post-carousel { display:flex; overflow-x:auto; scroll-snap-type:x mandatory; gap:20px; padding-bottom:16px; -webkit-overflow-scrolling:touch; scrollbar-width:none; }
  .post-carousel::-webkit-scrollbar { display:none; }
  .post-card { scroll-snap-align:start; flex-shrink:0; width:300px; }
  @media (min-width:900px) { .post-card { width:calc(33.33% - 14px); } }
`;

/* ══════════════════════════════════════
   SHARED UI COMPONENTS
══════════════════════════════════════ */

function Stars({ count = 80 }) {
  const stars = Array.from({ length: count }, (_, i) => ({
    id: i, left: Math.random()*100, top: Math.random()*100,
    size: Math.random()*2+0.5, dur: 2.5+Math.random()*4,
    delay: -Math.random()*6, bright: 0.3+Math.random()*0.7,
  }));
  return (
    <div style={{ position:"absolute", inset:0, pointerEvents:"none", overflow:"hidden" }}>
      {stars.map(s => (
        <div key={s.id} style={{
          position:"absolute", left:`${s.left}%`, top:`${s.top}%`,
          width:s.size, height:s.size, background:"#fff", borderRadius:"50%",
          animation:`twinkle ${s.dur}s ease-in-out infinite ${s.delay}s`, "--b":s.bright,
        }}/>
      ))}
    </div>
  );
}

function Spinner({ color = "#fff", track = "rgba(255,255,255,0.3)", size = 18 }) {
  return <div style={{ width:size, height:size, border:`2px solid ${track}`, borderTopColor:color, borderRadius:"50%", animation:"spin 0.7s linear infinite" }}/>;
}

function LoadingScreen() {
  return (
    <div style={{ minHeight:"100vh", background:T.midnight, display:"flex", alignItems:"center", justifyContent:"center", flexDirection:"column", gap:16 }}>
      <Stars count={60}/>
      <div style={{ position:"relative", zIndex:2, textAlign:"center" }}>
        <div style={{ fontFamily:"'Playfair Display', serif", fontSize:24, color:T.warmWhite, marginBottom:20 }}>✦ Mystical Messages</div>
        <Spinner/>
      </div>
    </div>
  );
}

function MagicShareModal({ variant, onShare, onDismiss }) {
  const isMoment = variant === "moment";
  return (
    <div
      style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.8)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:300, padding:24 }}
      onClick={onDismiss}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{ background:T.warmWhite, borderRadius:24, padding:"40px 32px", maxWidth:400, width:"100%", textAlign:"center", animation:"fadeUp 0.35s ease", boxShadow:"0 24px 64px rgba(0,0,0,0.25)" }}
      >
        <div style={{ fontSize:48, marginBottom:14 }}>{isMoment ? "✨" : "🌟"}</div>
        <h2 style={{ fontFamily:"'Playfair Display',serif", fontSize:24, fontWeight:700, color:T.ink, marginBottom:14, lineHeight:1.2 }}>
          {isMoment ? "Magic just happened." : "The magic doesn't stop here."}
        </h2>
        <p style={{ fontSize:15, color:T.body, lineHeight:1.8, fontFamily:"'Lora',serif", marginBottom:28 }}>
          {isMoment
            ? "Your child's eyes lit up. How did it go? An honest review helps other parents decide, and helps me make the magic better."
            : "Got a minute? Tell other parents how the magic went. Good or not so good, an honest review helps them decide, and I read every one myself."
          }
        </p>
        <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
          <Btn onClick={onShare} style={{ width:"100%", justifyContent:"center" }}>
            ✦ Leave an honest review
          </Btn>
          <button onClick={onDismiss} style={{ background:"none", border:"none", color:T.muted, fontSize:14, cursor:"pointer", padding:"6px 0", fontFamily:"'DM Sans',sans-serif" }}>
            {isMoment ? "Maybe later" : "Not now"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Shown on the dashboard once a first text has gone out, until "Got it" is tapped.
function SaveContactTip({ sharedNumber, onDone }) {
  return (
    <Card style={{ marginBottom:32, padding:"20px 22px", border:"2px solid rgba(201,147,58,0.5)" }}>
      <div style={{ fontSize:15, fontWeight:600, color:T.ink, marginBottom:6 }}>📱 Make it look like it's really them</div>
      <p style={{ fontSize:14, color:T.body, lineHeight:1.6, marginBottom: sharedNumber ? 8 : 14 }}>
        Open the text on your phone, tap the number at the top, and save it as a contact, like "Santa Claus". The next text will show a name instead of a number.
      </p>
      {sharedNumber && (
        <p style={{ fontSize:13, color:T.muted, lineHeight:1.6, marginBottom:14 }}>
          Your own characters and the Mystical Messages Network share one number, so save that one as "Mystical Messages".
        </p>
      )}
      <Btn small onClick={onDone}>Got it</Btn>
    </Card>
  );
}

function UpgradePrompt({ state, onUpgrade }) {
  const ended = state === "expired";
  return (
    <div style={{ background:T.warmWhite, border:`1.5px solid ${T.gold}`, borderRadius:16, padding:"32px 28px", textAlign:"center" }}>
      <div style={{ fontSize:34, marginBottom:10 }}>✨</div>
      <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:19, fontWeight:700, color:T.ink, marginBottom:8 }}>
        {ended ? "Your free magic has ended" : "Unlock the magic"}
      </h3>
      <p style={{ fontSize:14, color:T.body, fontFamily:"'Lora',serif", lineHeight:1.7, maxWidth:420, margin:"0 auto 18px" }}>
        Your account, message history, and your little ones' profiles are all still saved. Keep the wonder going from <strong>$1.99/mo</strong> — cancel anytime. Viewing history comes with Standard and up.
      </p>
      <Btn onClick={onUpgrade}>✦ Choose your plan</Btn>
    </div>
  );
}

function LockedFeature({ title, text, onUpgrade, cta = "✦ See Standard" }) {
  return (
    <div style={{ background:T.warmWhite, border:`1.5px solid ${T.gold}`, borderRadius:16, padding:"24px 22px", textAlign:"center" }}>
      <div style={{ fontSize:28, marginBottom:8 }}>🔒</div>
      <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:17, fontWeight:700, color:T.ink, marginBottom:6 }}>{title}</h3>
      <p style={{ fontSize:14, color:T.body, fontFamily:"'Lora',serif", lineHeight:1.7, maxWidth:420, margin:"0 auto 14px" }}>{text}</p>
      <Btn onClick={onUpgrade}>{cta}</Btn>
    </div>
  );
}

// A plan warning for a scheduled message, always ending in an upgrade button.
function PlanWarning({ char, text, onUpgrade, style={} }) {
  const need = planNeeded(char);
  return (
    <div style={{ background:T.cream, border:`1.5px solid ${T.gold}`, borderRadius:10, padding:"12px 14px", ...style }}>
      <p style={{ fontSize:13, color:T.ink, lineHeight:1.6, marginBottom:10 }}>⚠️ {text}</p>
      <Btn small onClick={onUpgrade}>✦ {need === "basic" ? "Choose a plan" : `Upgrade to ${need === "premium" ? "Premium" : "Standard"}`}</Btn>
    </div>
  );
}

// Same box for an archived character, ending in a button that brings them back.
function ArchivedWarning({ char, text, full, loading, onBringBack, style={} }) {
  return (
    <div style={{ background:T.cream, border:`1.5px solid ${T.gold}`, borderRadius:10, padding:"12px 14px", ...style }}>
      <p style={{ fontSize:13, color:T.ink, lineHeight:1.6, marginBottom: full ? 0 : 10, overflowWrap:"anywhere" }}>
        ⚠️ {text}{full && ` You already have ${MAX_CUSTOM_CHARACTERS} characters, so archive one on your dashboard first.`}
      </p>
      {!full && <Btn small onClick={onBringBack} loading={loading} style={{ whiteSpace:"normal" }}>✦ Bring {char.name} back</Btn>}
    </div>
  );
}

function Toast({ message, onDone, ms = 2800 }) {
  useEffect(() => { const t = setTimeout(onDone, ms); return () => clearTimeout(t); }, []);
  return (
    <div style={{
      position:"fixed", bottom:24, left:"50%", transform:"translateX(-50%)",
      background:T.midnight, color:T.warmWhite, padding:"12px 24px", borderRadius:100,
      fontSize:14, fontWeight:500, border:`1px solid ${T.gold}`, zIndex:9999,
      boxShadow:"0 8px 32px rgba(0,0,0,0.3)", animation:"fadeUp 0.3s ease", whiteSpace:"nowrap",
    }}>✦ {message}</div>
  );
}

function Btn({ children, onClick, variant="primary", style={}, disabled=false, small=false, loading=false, className="" }) {
  const base = {
    display:"inline-flex", alignItems:"center", justifyContent:"center", gap:8,
    border:"none", cursor: disabled||loading ? "not-allowed" : "pointer",
    borderRadius:8, fontFamily:"'DM Sans', sans-serif",
    fontSize: small ? 13 : 15, fontWeight:500,
    padding: small ? "9px 18px" : "13px 24px",
    transition:"all 0.18s ease", opacity: disabled||loading ? 0.6 : 1, whiteSpace:"nowrap",
  };
  const variants = {
    primary: { background:T.gold, color:T.midnight, fontFamily:"'Playfair Display', serif", fontWeight:700 },
    ghost:   { background:"transparent", color:"rgba(255,255,255,0.7)", border:"1px solid rgba(255,255,255,0.2)" },
    outline: { background:"transparent", color:T.gold, border:`1.5px solid rgba(201,147,58,0.35)`, fontFamily:"'Playfair Display', serif", fontWeight:700 },
    danger:  { background:"rgba(184,92,74,0.12)", color:T.danger, border:`1px solid rgba(184,92,74,0.25)` },
  };
  return (
    <button className={className} onClick={disabled||loading ? undefined : onClick} style={{ ...base, ...variants[variant], ...style }}>
      {loading ? <Spinner/> : children}
    </button>
  );
}

function Input({ label, type="text", value, onChange, placeholder, hint, error, icon }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
      {label && <label style={{ fontSize:13, fontWeight:500, color:T.body }}>{label}</label>}
      <div style={{ position:"relative" }}>
        {icon && <span style={{ position:"absolute", left:13, top:"50%", transform:"translateY(-50%)", fontSize:15, opacity:0.5 }}>{icon}</span>}
        <input type={type} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
          style={{
            width:"100%", padding: icon ? "12px 14px 12px 38px" : "12px 14px",
            border:`1.5px solid ${error ? T.danger : "rgba(201,147,58,0.2)"}`,
            borderRadius:8, fontSize:14, background:T.warmWhite, color:T.ink, outline:"none",
          }}
          onFocus={e => e.target.style.borderColor = T.gold}
          onBlur={e => e.target.style.borderColor = error ? T.danger : "rgba(201,147,58,0.2)"}
        />
      </div>
      {hint && !error && <span style={{ fontSize:12, color:T.muted }}>{hint}</span>}
      {error && <span style={{ fontSize:12, color:T.danger }}>{error}</span>}
    </div>
  );
}

function Card({ children, style={}, dark=false }) {
  return (
    <div style={{ background:T.warmWhite,
      border: dark ? "2px solid rgba(201,147,58,0.5)" : "1px solid rgba(201,147,58,0.15)",
      boxShadow: dark ? "0 8px 24px rgba(0,0,0,0.3)" : "none",
      borderRadius:16, padding:24, ...style }}>
      {children}
    </div>
  );
}

function SectionLabel({ children, light=false }) {
  return <span style={{ fontSize:11, fontWeight:500, letterSpacing:"0.18em", textTransform:"uppercase", color: light ? T.goldLight : T.gold, display:"block", marginBottom:8 }}>{children}</span>;
}

/* Navy, gold-ringed emoji badge (matches the landing/character-card motif).
   `soft` dials the warm backing glow down for already-bright gold emoji. */
function EmojiBadge({ emoji, size = 46, soft = false, style = {} }) {
  return (
    <span style={{
      flexShrink: 0, width: size, height: size, borderRadius: "50%",
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      fontSize: Math.round(size * 0.52),
      border: "1.4px solid rgba(232,201,122,0.5)",
      boxShadow: "0 0 14px rgba(232,201,122,0.18), inset 0 1px 5px rgba(232,201,122,0.12)",
      background: soft
        ? "radial-gradient(circle at 50% 47%, rgba(255,240,214,0.44) 0%, rgba(255,240,214,0.2) 27%, rgba(255,240,214,0) 54%), radial-gradient(circle at 50% 36%, #294066 0%, #16233d 68%, #101a30 100%)"
        : "radial-gradient(circle at 50% 47%, rgba(255,240,214,0.9) 0%, rgba(255,240,214,0.4) 27%, rgba(255,240,214,0) 54%), radial-gradient(circle at 50% 36%, #294066 0%, #16233d 68%, #101a30 100%)",
      ...style,
    }}>{emoji}</span>
  );
}

/* Decorative gold four-point sparkles scattered behind a dark section. */
const SPARKLE_PATH = "M12 0c.7 5.6 5.7 10.6 12 12-6.3 1.4-11.3 6.4-12 12-.7-5.6-5.7-10.6-12-12C6.3 10.6 11.3 5.6 12 0z";
function GoldSparkles({ marks }) {
  return (
    <div aria-hidden="true" style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none", zIndex: 0 }}>
      {marks.map((m, i) => (
        <svg key={i} viewBox="0 0 24 24" style={{ position: "absolute", left: `${m.l}%`, top: `${m.t}%`, width: m.s, height: m.s, opacity: m.o, fill: "#e8c97a" }}>
          <path d={SPARKLE_PATH}/>
        </svg>
      ))}
    </div>
  );
}
const DASH_SPARKLES = [
  { l: 9, t: 10, s: 16, o: 0.85 }, { l: 86, t: 7, s: 13, o: 0.7 }, { l: 70, t: 17, s: 10, o: 0.55 },
  { l: 22, t: 30, s: 11, o: 0.5 }, { l: 92, t: 48, s: 13, o: 0.5 }, { l: 6, t: 58, s: 12, o: 0.5 },
  { l: 60, t: 70, s: 10, o: 0.45 }, { l: 16, t: 84, s: 12, o: 0.5 }, { l: 84, t: 88, s: 11, o: 0.45 },
];

/* Full-page dark night-sky background (gradient + twinkling stars + gold sparkles + warm glow).
   Drop <NightSky/> as the first child of a screen whose root uses background:NIGHT_BG and
   position:relative; overflow:hidden. Foreground content should sit at zIndex >= 1. */
const NIGHT_BG = "linear-gradient(180deg, #0d1b2a 0%, #121a30 55%, #181637 100%)";
function NightSky() {
  return (
    <>
      <Stars count={70}/>
      <GoldSparkles marks={DASH_SPARKLES}/>
      <div aria-hidden="true" style={{ position:"absolute", top:0, left:"50%", transform:"translateX(-50%)", width:680, maxWidth:"120%", height:440, background:"radial-gradient(ellipse at center, rgba(232,201,122,0.14), rgba(232,201,122,0) 62%)", pointerEvents:"none", zIndex:0 }}/>
    </>
  );
}

function DisplayTitle({ children, light=false, style={} }) {
  return <h2 style={{ fontFamily:"'Playfair Display', serif", fontWeight:700, fontSize:"clamp(24px,4vw,36px)", lineHeight:1.15, color: light ? T.warmWhite : T.ink, ...style }}>{children}</h2>;
}

function PageNav({ onBack, title, menuItems = [] }) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div style={{ position:"sticky", top:0, zIndex:50 }}>
      <nav style={{ background:T.midnight, padding:"14px 28px", display:"flex", alignItems:"center", gap:16, borderBottom:"1px solid rgba(255,255,255,0.06)" }}>
        {onBack && (
          <button onClick={onBack} style={{ background:"rgba(255,255,255,0.08)", border:"1px solid rgba(255,255,255,0.12)", color:"rgba(255,255,255,0.7)", borderRadius:8, padding:"8px 14px", cursor:"pointer", fontSize:13 }}>← Back</button>
        )}
        <div style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:16, fontWeight:700, color:T.warmWhite, flex:1, whiteSpace:"nowrap" }}>
          ✦ <span style={{ color:T.goldLight }}>Mystical</span> {title || "Messages"}
        </div>
        {menuItems.length > 0 && (
          <button className="show-mobile" onClick={() => setMenuOpen(o => !o)} style={{ background:"none", border:"none", cursor:"pointer", padding:"6px 4px", display:"flex", flexDirection:"column", gap:5, alignItems:"center", justifyContent:"center" }}>
            <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
            <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
            <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
          </button>
        )}
      </nav>
      {menuOpen && (
        <div style={{ position:"absolute", top:"100%", right:0, background:T.midnight, borderLeft:`1px solid rgba(255,255,255,0.08)`, borderBottom:`1px solid rgba(255,255,255,0.08)`, borderRadius:"0 0 0 12px", padding:"8px 0", minWidth:160, boxShadow:"0 8px 32px rgba(0,0,0,0.4)", zIndex:1 }}>
          {menuItems.map(item => (
            <button key={item.label} onClick={() => { setMenuOpen(false); item.action(); }} style={{ display:"block", width:"100%", background:"none", border:"none", padding:"13px 24px", textAlign:"left", color:"rgba(255,255,255,0.8)", fontFamily:"'DM Sans', sans-serif", fontSize:14, cursor:"pointer" }}>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════
   FOOTER COMPONENT
══════════════════════════════════════ */
function Footer({ onGoToAbout, onGoToTerms, onGoToPrivacy, dark=false, menuItems=null }) {
  const metaColor = dark ? "rgba(244,238,226,0.55)" : T.muted;
  // Sub-pages pass their nav menuItems instead of explicit handlers — derive the links from them.
  if (menuItems) {
    const find = kw => menuItems.find(m => m.label.toLowerCase().includes(kw))?.action || (() => {});
    onGoToAbout = onGoToAbout || find("about");
    onGoToTerms = onGoToTerms || find("terms");
    onGoToPrivacy = onGoToPrivacy || find("privacy");
  }
  return (
    <>
      {/* Mobile: fixed bar at bottom of screen */}
      <style>{`
        @media (max-width: 768px) {
          .footer-fixed { display:flex !important; }
          .footer-inline { display:none !important; }
        }
        @media (min-width: 769px) {
          .footer-fixed { display:none !important; }
          .footer-inline { display:block !important; }
        }
      `}</style>

      {/* Mobile fixed footer */}
      <footer className="footer-fixed" style={{
        position:"fixed", bottom:0, left:0, right:0, zIndex:100,
        background: dark ? "rgba(11,20,32,0.96)" : T.warmWhite,
        borderTop: dark ? "1px solid rgba(232,201,122,0.2)" : `1px solid rgba(201,147,58,0.2)`,
        padding:"8px 20px", alignItems:"center", justifyContent:"center",
        gap:"6px 16px", display:"none", flexWrap:"wrap",
        boxShadow:"0 -4px 16px rgba(0,0,0,0.06)",
      }}>
        <img src="/logo-round.webp" alt="" width="400" height="380" style={{ width:19, height:19, borderRadius:"50%", flexShrink:0 }}/>
        <span style={{ fontSize:12, color:metaColor }}>© 2026 Mystical Texts LLC</span>
        <button onClick={onGoToAbout} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>About</button>
        <a href="/blog" style={{ color:T.gold, fontSize:13 }}>Blog</a>
        <button onClick={onGoToTerms} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>Terms</button>
        <button onClick={onGoToPrivacy} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>Privacy</button>
      </footer>

      {/* Desktop inline footer */}
      <footer className="footer-inline" style={{
        borderTop: dark ? "1px solid rgba(232,201,122,0.18)" : `1px solid rgba(201,147,58,0.15)`, marginTop:48,
        padding:"28px 24px", textAlign:"center", display:"none",
      }}>
        <img src="/logo-round.webp" alt="Mystical Messages" width="400" height="380" style={{ width:52, height:"auto", opacity:0.9, display:"block", margin:"0 auto 14px" }}/>
        <p style={{ fontSize:13, color:metaColor, marginBottom:12 }}>© 2026 Mystical Texts LLC. All rights reserved.</p>
        <div style={{ display:"flex", justifyContent:"center", gap:24, flexWrap:"wrap" }}>
          <button onClick={onGoToAbout} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>About</button>
          <a href="/blog" style={{ color:T.gold, fontSize:13 }}>Blog</a>
          <button onClick={onGoToTerms} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>Terms of Service</button>
          <button onClick={onGoToPrivacy} style={{ background:"none", border:"none", color:T.gold, fontSize:13, cursor:"pointer", textDecoration:"underline" }}>Privacy Policy</button>
          <a href="mailto:hello@mysticaltexts.com" style={{ color:T.gold, fontSize:13 }}>Contact</a>
        </div>
      </footer>
    </>
  );
}

/* ══════════════════════════════════════
   SCREEN: ABOUT
══════════════════════════════════════ */
const FB_POSTS = [
  {
    id: "wonder",
    image: "/post-wonder.png",
    caption: "Kids today fact-check Santa. They ask Alexa if the Tooth Fairy is real. Keeping the magic alive has never been harder — but we'd argue it's never been more important. Mystical Messages is built to use technology for magic, for once.",
    link: "https://www.facebook.com/share/p/16vvK9BoNG/?mibextid=wwXIfr",
  },
  {
    id: "schedule",
    image: "/post-schedule.png",
    caption: "You don't have to wait for a crisis moment. Schedule a Santa message for Christmas Eve at 8pm. Set up a Tooth Fairy note the moment that first wobbly tooth appears. The magic is always ready — even when you're not.",
    link: "https://www.facebook.com/share/p/1BqkiArUGc/?mibextid=wwXIfr",
  },
  {
    id: "toothfairy",
    image: "/post-toothfairy.png",
    caption: "My daughter lost her tooth on a Tuesday night. No cash. Not a single dollar bill in the house. All I kept thinking was: I wish the Tooth Fairy could just send her a message. That one moment planted a seed — and from it, Mystical Messages grew.",
    link: "https://www.facebook.com/share/p/1QtV28Hhxp/?mibextid=wwXIfr",
  },
];

/* Founder story card. The same wording lives in public/landing.html, so update both together. */
function FounderNote() {
  const text = { fontFamily:"'Lora', serif", fontSize:15, color:T.body, lineHeight:1.8, marginBottom:14 };
  const link = { color:T.gold };
  return (
    <div style={{ marginTop:56, textAlign:"center" }}>
      <SectionLabel light>Who's behind it</SectionLabel>
      <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:22, fontWeight:700, color:T.warmWhite, marginBottom:20 }}>Hi, I'm Melissa. I built this.</h3>
      <Card dark style={{ textAlign:"left", padding:"26px 28px" }}>
        <img src="/founder.webp" alt="Melissa Hipp, founder of Mystical Texts LLC" width="112" height="112" loading="lazy"
          style={{ display:"block", width:112, height:112, borderRadius:"50%", objectFit:"cover", margin:"0 auto 18px", border:"2px solid rgba(201,147,58,0.5)" }}/>
        <p style={text}>
          My daughter lost her tooth on a Tuesday night. No cash. Not a single dollar bill in the house.
        </p>
        <p style={text}>
          All I kept thinking was: I wish the Tooth Fairy could just send her a message. That one moment
          planted a seed, and from it, Mystical Messages grew.
        </p>
        <p style={text}>
          I'm a parent who's passionate about creating magical childhoods, and I created Mystical Messages through Mystical Texts LLC. Every message goes to your phone, never to a child.
          If something isn't working, write to me at <a href="mailto:melissa@mysticaltexts.com" style={link}>melissa@mysticaltexts.com</a>.
        </p>
        <p style={{ fontFamily:"'Playfair Display', serif", fontSize:15, fontWeight:700, color:T.ink, marginBottom:14 }}>Melissa Hipp, founder, Mystical Texts LLC</p>
        <p style={{ ...text, marginBottom:0 }}>
          Follow along: <a href="https://www.tiktok.com/@mysticaltexts" target="_blank" rel="me noopener noreferrer" style={link}>TikTok</a> · <a href="https://www.instagram.com/mysticaltexts" target="_blank" rel="me noopener noreferrer" style={link}>Instagram</a>
        </p>
      </Card>
    </div>
  );
}

function AboutScreen({ onBack, menuItems }) {
  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:680, margin:"0 auto", padding:"48px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:32 }}>
          <SectionLabel light>Our story</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>About Mystical Messages</DisplayTitle>
        </div>

        <div className="fade-up-1" style={{ display:"flex", flexDirection:"column", gap:20, fontFamily:"'Lora', serif", lineHeight:1.8 }}>
          <p style={{ fontSize:16, color:"rgba(244,238,226,0.82)" }}>
            Mystical Messages is a service operated by <strong>Mystical Texts LLC</strong>, a company dedicated to
            creating magical, memorable moments for families through the power of storytelling and imagination.
          </p>
          <p style={{ fontSize:15, color:"rgba(244,238,226,0.78)" }}>
            Our platform lets parents arrange SMS messages from beloved characters — Santa Claus, the Tooth Fairy,
            the Easter Bunny, and more — delivered straight to their own phones to share with their children.
            Messages are always parent-controlled and never sent directly to kids, keeping the magic safe and
            firmly in your hands.
          </p>
          <p style={{ fontSize:15, color:"rgba(244,238,226,0.78)" }}>
            We believe childhood is short, and wonder is worth protecting.
            Mystical Messages helps you be the architect of your child's most magical memories.
          </p>

          <div style={{ background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, padding:"24px 28px", marginTop:8 }}>
            <div style={{ fontFamily:"'Playfair Display', serif", fontSize:18, fontWeight:700, color:T.ink, marginBottom:6 }}>Get in touch</div>
            <p style={{ fontSize:14, color:T.muted }}>
              Questions or feedback? Reach us at{" "}
              <a href="mailto:hello@mysticaltexts.com" style={{ color:T.gold }}>hello@mysticaltexts.com</a>
            </p>
            <p style={{ fontSize:13, color:T.muted, marginTop:8 }}>Mystical Texts LLC · mysticaltexts.com</p>
          </div>
        </div>

        {/* ── Facebook post carousel ── */}
        <div className="fade-up-2" style={{ marginTop:56 }}>
          <div style={{ display:"flex", alignItems:"baseline", justifyContent:"space-between", flexWrap:"wrap", gap:8, marginBottom:24 }}>
            <div>
              <SectionLabel light>From our community</SectionLabel>
              <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, fontWeight:700, color:T.warmWhite }}>Magic in the making</h3>
            </div>
            <a
              href="https://www.facebook.com/share/1TxxRNpwU1/"
              target="_blank" rel="noopener noreferrer"
              style={{ fontSize:13, color:T.goldLight, textDecoration:"none", whiteSpace:"nowrap" }}
            >
              Follow us on Facebook →
            </a>
          </div>

          <div className="post-carousel">
            {FB_POSTS.map(post => (
              <div key={post.id} className="post-card">
                <div style={{ background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, overflow:"hidden", display:"flex", flexDirection:"column", height:"100%" }}>
                  <img
                    src={post.image}
                    alt=""
                    style={{ width:"100%", aspectRatio:"4/3", objectFit:"cover", display:"block" }}
                  />
                  <div style={{ padding:"20px 20px 16px", display:"flex", flexDirection:"column", flex:1, gap:14 }}>
                    <div style={{ fontSize:36, lineHeight:1, color:T.gold, fontFamily:"Georgia,serif", marginBottom:-8 }}>"</div>
                    <p style={{ fontFamily:"'Lora',serif", fontSize:13, color:T.body, lineHeight:1.8, flex:1 }}>
                      {post.caption}
                    </p>
                    <a
                      href={post.link}
                      target="_blank" rel="noopener noreferrer"
                      style={{ fontSize:12, color:T.gold, textDecoration:"none", fontWeight:500, alignSelf:"flex-start" }}
                    >
                      See full post →
                    </a>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <FounderNote/>

      </div>
      <Footer menuItems={menuItems} dark/>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: TERMS OF SERVICE
══════════════════════════════════════ */
function TermsScreen({ onBack, menuItems }) {
  const section = (title, text) => (
    <div style={{ marginBottom:28 }}>
      <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:17, fontWeight:700, color:T.ink, marginBottom:10 }}>{title}</h3>
      <p style={{ fontSize:14, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif" }}>{text}</p>
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", background:T.parchment }}>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ maxWidth:680, margin:"0 auto", padding:"48px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:8 }}>
          <SectionLabel>Legal</SectionLabel>
          <DisplayTitle>Terms of Service</DisplayTitle>
          <p style={{ fontSize:13, color:T.muted, marginTop:8 }}>Last updated: December 2026 · Mystical Texts LLC</p>
        </div>

        <div className="fade-up-1" style={{ marginTop:36 }}>
          <p style={{ fontSize:15, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif", marginBottom:32, padding:"18px 22px", background:T.warmWhite, borderRadius:14, border:`1px solid rgba(201,147,58,0.15)` }}>
            These Terms of Service govern your use of Mystical Messages, a service provided by{" "}
            <strong>Mystical Texts LLC</strong>. By creating an account or using our service, you agree to these terms.
          </p>

          {section("1. The Service", "Mystical Messages delivers SMS messages from fictional characters to phone numbers you provide. All messages are sent to parents or guardians — never directly to minors. You are responsible for ensuring the phone number you register is your own.")}
          {section("2. Your Account", "You must provide accurate information when creating an account. You are responsible for all activity under your account. Mystical Texts LLC reserves the right to suspend accounts that violate these terms.")}
          {section("3. SMS Messaging & Consent", "By subscribing, you consent to receive recurring automated SMS messages from Mystical Texts LLC via our platform at the number you provide. Message and data rates may apply. Message frequency varies. You can opt out at any time by replying STOP to any message or canceling your account. Reply HELP for help. This service is provided for personal, non-commercial use only.")}
          {section("4. Payments & Refunds", "Subscriptions are billed monthly or as stated at checkout. Mystical Texts LLC does not offer refunds for partial billing periods. You may cancel your subscription at any time and retain access through the end of your paid period.")}
          {section("5. Prohibited Use", "You may not use Mystical Messages to send messages to phone numbers you do not own or have permission to message. You may not use the service for commercial solicitation, harassment, or any unlawful purpose.")}
          {section("6. Limitation of Liability", "Mystical Texts LLC is not liable for message delivery failures caused by carrier filtering, network issues, or factors outside our control. The service is provided as-is.")}
          {section("7. Changes to Plans, Pricing and Terms", "We may add, change or remove plan features, and may change prices or these terms. If a change raises your price, removes a significant feature from your paid plan, or materially changes these terms, we will email you at least 30 days before it takes effect. A new price will not apply to a period you have already paid for. If you do not agree with a change, you may cancel before it takes effect.")}

          <div style={{ padding:"20px 22px", borderRadius:14, background:T.warmWhite, border:`1px solid rgba(201,147,58,0.15)` }}>
            <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:17, fontWeight:700, color:T.ink, marginBottom:8 }}>8. Contact</h3>
            <p style={{ fontSize:14, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif" }}>
              <strong>Mystical Texts LLC</strong><br/>
              <a href="mailto:hello@mysticaltexts.com" style={{ color:T.gold }}>hello@mysticaltexts.com</a><br/>
              mysticaltexts.com
            </p>
          </div>
        </div>
      </div>
      <Footer menuItems={menuItems}/>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: PRIVACY POLICY
══════════════════════════════════════ */
function PrivacyScreen({ onBack, menuItems }) {
  const section = (title, text) => (
    <div style={{ marginBottom:28 }}>
      <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:17, fontWeight:700, color:T.ink, marginBottom:10 }}>{title}</h3>
      <p style={{ fontSize:14, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif" }}>{text}</p>
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", background:T.parchment }}>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ maxWidth:680, margin:"0 auto", padding:"48px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:8 }}>
          <SectionLabel>Legal</SectionLabel>
          <DisplayTitle>Privacy Policy</DisplayTitle>
          <p style={{ fontSize:13, color:T.muted, marginTop:8 }}>Last updated: December 2026 · Mystical Texts LLC</p>
        </div>

        <div className="fade-up-1" style={{ marginTop:36 }}>
          <p style={{ fontSize:15, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif", marginBottom:32, padding:"18px 22px", background:T.warmWhite, borderRadius:14, border:`1px solid rgba(201,147,58,0.15)` }}>
            This Privacy Policy describes how <strong>Mystical Texts LLC</strong> collects, uses, and protects information when you use Mystical Messages. By using our service you agree to the practices described here.
          </p>

          {section("1. Information We Collect", "We collect the email address and phone number you provide during account setup, along with child profile information (name and age) you choose to enter. We also collect usage data such as messages sent and subscription status. We do not collect data directly from children.")}
          {section("2. How We Use Your Information", "Your phone number is used solely to deliver SMS messages from fictional characters that you initiate. Your email is used for account authentication and service communications. Child profile information is used only to personalise message content at your direction.")}
          {section("3. SMS Messaging", "By providing your phone number and checking the consent box during signup, you agree to receive recurring automated text messages from Mystical Messages. Message and data rates may apply. Message frequency varies based on your usage. You may opt out at any time by replying STOP to any message or canceling your account.")}
          {section("4. Message Screening & Content Policy", "All messages composed through Mystical Messages are subject to automated and manual review to ensure they are appropriate for a family audience. Messages that contain content deemed inappropriate, harmful, or unsuitable for children will be flagged. Flagged accounts are subject to suspension pending review, and repeated or serious violations may result in permanent loss of access to Mystical Messages and all associated services.")}
          {section("5. Data Sharing", "We do not sell or share your personal information with third parties for marketing purposes. We share data only as necessary to operate the service — including Twilio (SMS delivery), Stripe (payment processing), and Supabase (database and authentication) — all of whom are bound by their own privacy policies. We also use HeyCatch, an analytics service, to understand how our website and app are used. HeyCatch uses cookies or similar browser storage and receives information such as pages visited, clicks, device and browser details, IP address and, for signed-in users, an account ID, plan type, signup date and purchase or subscription events. Our setup is designed not to send HeyCatch your name, email address, phone number, child profile information or message content, and text inside the app is hidden from it. If you leave a review, we store your rating, review text and optional display name. We only publish a review after we approve it and only if you said we could share it.")}
          {section("6. Data Retention", "Your data is retained for as long as your account is active. You may request deletion of your account and associated data at any time by contacting us at hello@mysticaltexts.com.")}
          {section("7. Security", "We use industry-standard security measures to protect your information. However, no method of transmission over the internet is completely secure, and we cannot guarantee absolute security.")}
          {section("8. Children's Privacy", "Mystical Messages is intended for use by adults (18+) on behalf of their children. We do not knowingly collect personal information directly from children under 13.")}

          <div style={{ padding:"20px 22px", borderRadius:14, background:T.warmWhite, border:`1px solid rgba(201,147,58,0.15)` }}>
            <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:17, fontWeight:700, color:T.ink, marginBottom:8 }}>9. Contact</h3>
            <p style={{ fontSize:14, color:T.body, lineHeight:1.8, fontFamily:"'Lora', serif" }}>
              Questions about this policy? Reach us at:<br/>
              <strong>Mystical Texts LLC</strong><br/>
              <a href="mailto:hello@mysticaltexts.com" style={{ color:T.gold }}>hello@mysticaltexts.com</a><br/>
              mysticaltexts.com
            </p>
          </div>
        </div>
      </div>
      <Footer menuItems={menuItems}/>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: AUTH
══════════════════════════════════════ */
function AuthScreen({ onGoToAbout, onGoToTerms, onGoToPrivacy }) {
  const [mode, setMode] = useState(() => {
    if (_signupIntent) { _signupIntent = false; return "signup"; }
    return "login";
  });
  const [form, setForm] = useState({ email:"", password:"", name:"", confirmPassword:"" });
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [serverError, setServerError] = useState(isExpiredLink ? "That email link has expired or was already used. Request a new one." : "");

  const set = k => v => setForm(f => ({ ...f, [k]:v }));

  function validate() {
    const e = {};
    if (!form.email.includes("@")) e.email = "Enter a valid email";
    if (mode !== "forgot" && form.password.length < 6) e.password = "Password must be 6+ characters";
    if (mode === "signup") {
      if (!form.name.trim()) e.name = "Your name is required";
      if (form.password !== form.confirmPassword) e.confirmPassword = "Passwords don't match";
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function submit() {
    if (!validate()) return;
    setLoading(true);
    setServerError("");

    try {
      if (mode === "forgot") {
        const { error } = await supabase.auth.resetPasswordForEmail(form.email, { redirectTo: passwordResetRedirect() });
        if (error) throw error;
        setServerError("Check your email for a reset link. It arrives if that address has an account.");
      } else if (mode === "login") {
        const { error } = await supabase.auth.signInWithPassword({
          email: form.email, password: form.password,
        });
        if (error) throw error;
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: form.email,
          password: form.password,
          options: { data: { ...getAttribution(), ...getReferral(), full_name: form.name } },
        });
        if (error) throw error;
        // Remembered so signup_completed is sent once a real session exists (after email confirmation).
        try { if (data?.user?.id) localStorage.setItem("mm_signup_pending", data.user.id); } catch (_) {}
        setServerError("Check your email to confirm your account, then log in.");
        setMode("login");
      }
    } catch (err) {
      setServerError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div style={{ minHeight:"100vh", background:"linear-gradient(180deg, #0d1b2a 0%, #121a30 55%, #181637 100%)", display:"flex", alignItems:"center", justifyContent:"center", padding:24, position:"relative", overflow:"hidden" }}>
      <Stars count={90}/>
      <GoldSparkles marks={DASH_SPARKLES}/>
      <div style={{ position:"absolute", inset:0, pointerEvents:"none", background:`radial-gradient(ellipse 60% 45% at 50% 22%, rgba(232,201,122,0.12) 0%, transparent 60%), radial-gradient(ellipse 60% 45% at 25% 85%, rgba(201,147,58,0.06) 0%, transparent 60%)` }}/>

      <div style={{ position:"relative", zIndex:2, width:"100%", maxWidth:420 }}>
        <div className="fade-up" style={{ textAlign:"center", marginBottom:32 }}>
          <img src="/logo-badge.webp" alt="Mystical Messages" width="900" height="742" style={{ display:"block", width:"min(190px, 62%)", height:"auto", margin:"0 auto 14px", filter:"drop-shadow(0 12px 30px rgba(0,0,0,0.5))" }}/>
          <div style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:15, letterSpacing:"0.02em", color:"rgba(255,255,255,0.62)" }}>
            {mode === "login" ? "Welcome back" : mode === "forgot" ? "Reset your password" : "Create your parent account"}
          </div>
        </div>

        <div className="fade-up-1" style={{ background:"rgba(255,255,255,0.04)", backdropFilter:"blur(16px)", border:"1px solid rgba(255,255,255,0.1)", borderRadius:20, padding:32 }}>
          <div style={{ display:"flex", background:"rgba(255,255,255,0.06)", borderRadius:10, padding:4, marginBottom:28 }}>
            {["login","signup"].map(m => (
              <button key={m} onClick={() => { setMode(m); setErrors({}); setServerError(""); }} style={{
                flex:1, padding:"9px 0", border:"none", borderRadius:8, cursor:"pointer",
                fontSize:14, fontWeight:500, transition:"all 0.2s",
                background: mode===m ? T.gold : "transparent",
                color: mode===m ? T.midnight : "rgba(255,255,255,0.5)",
              }}>{m === "login" ? "Log In" : "Sign Up"}</button>
            ))}
          </div>

          <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
            {mode === "signup" && (
              <div style={{ color:"rgba(255,255,255,0.9)" }}>
                <Input label="Your name" value={form.name} onChange={set("name")} placeholder="Jane Smith" icon="👤" error={errors.name}/>
              </div>
            )}
            <div style={{ color:"rgba(255,255,255,0.9)" }}>
              <Input label="Email address" type="email" value={form.email} onChange={set("email")} placeholder="you@email.com" icon="✉️" error={errors.email}/>
            </div>
            {mode !== "forgot" && (
              <div style={{ color:"rgba(255,255,255,0.9)" }}>
                <Input label="Password" type="password" value={form.password} onChange={set("password")} placeholder="••••••••" icon="🔒" error={errors.password} hint={mode==="signup" ? "Minimum 6 characters" : undefined}/>
              </div>
            )}
            {mode === "login" && (
              <button onClick={() => { setMode("forgot"); setErrors({}); setServerError(""); }} style={{ alignSelf:"flex-end", background:"none", border:"none", color:T.goldLight, cursor:"pointer", fontSize:13, textDecoration:"underline" }}>Forgot password?</button>
            )}
            {mode === "signup" && (
              <div style={{ color:"rgba(255,255,255,0.9)" }}>
                <Input label="Confirm password" type="password" value={form.confirmPassword} onChange={set("confirmPassword")} placeholder="••••••••" icon="🔒" error={errors.confirmPassword}/>
              </div>
            )}
            {serverError && (
              <div style={{ fontSize:13, color: serverError.includes("Check your email") ? T.goldLight : T.danger, padding:"10px 14px", background:"rgba(255,255,255,0.05)", borderRadius:8, lineHeight:1.5 }}>
                {serverError}
              </div>
            )}
            <Btn onClick={submit} loading={loading} style={{ marginTop:4, width:"100%", justifyContent:"center" }}>
              {mode === "login" ? "✦ Log In" : mode === "forgot" ? "✦ Send reset link" : "✦ Create Account"}
            </Btn>
            {mode === "forgot" && (
              <button onClick={() => { setMode("login"); setErrors({}); setServerError(""); }} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.6)", cursor:"pointer", fontSize:13, textDecoration:"underline" }}>Back to log in</button>
            )}
          </div>

          {mode === "signup" && (
            <p style={{ fontSize:12, color:"rgba(255,255,255,0.3)", textAlign:"center", marginTop:18, lineHeight:1.7 }}>
              By signing up you confirm you are 18+ and agree to our{" "}
              <button onClick={onGoToTerms} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.4)", cursor:"pointer", textDecoration:"underline", fontSize:12 }}>Terms of Service</button>
              {" "}and{" "}
              <button onClick={onGoToPrivacy} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.4)", cursor:"pointer", textDecoration:"underline", fontSize:12 }}>Privacy Policy</button>.
              Adults-only platform — children never have accounts.
            </p>
          )}
        </div>

        <div className="fade-up-2" style={{ marginTop:20, display:"flex", justifyContent:"center", gap:20, flexWrap:"wrap" }}>
          {["📱 Messages to your phone only", "🔒 No child data stored", "🛡️ Adults 18+ only"].map(t => (
            <span key={t} style={{ fontSize:12, color:"rgba(255,255,255,0.3)" }}>{t}</span>
          ))}
        </div>

        <div className="fade-up-3" style={{ marginTop:16, display:"flex", justifyContent:"center", gap:20 }}>
          <button onClick={onGoToAbout} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.25)", cursor:"pointer", fontSize:12, textDecoration:"underline" }}>About</button>
          <a href="/blog" style={{ color:"rgba(255,255,255,0.25)", fontSize:12 }}>Blog</a>
          <button onClick={onGoToTerms} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.25)", cursor:"pointer", fontSize:12, textDecoration:"underline" }}>Terms</button>
          <button onClick={onGoToPrivacy} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.25)", cursor:"pointer", fontSize:12, textDecoration:"underline" }}>Privacy</button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: NEW PASSWORD (opened from the reset email)
══════════════════════════════════════ */
function NewPasswordScreen({ onDone, onCancel }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function save() {
    if (password.length < 6) { setError("Password must be 6+ characters"); return; }
    if (password !== confirm) { setError("Passwords don't match"); return; }
    setLoading(true);
    setError("");
    const { error } = await supabase.auth.updateUser({ password });
    setLoading(false);
    if (error) setError(error.message);
    else setSaved(true);
  }

  return (
    <div style={{ minHeight:"100vh", background:T.midnight, display:"flex", alignItems:"center", justifyContent:"center", padding:24 }}>
      <Card style={{ width:"100%", maxWidth:420, display:"flex", flexDirection:"column", gap:16 }}>
        <h2 style={{ fontFamily:"'Playfair Display', serif", fontSize:22, color:T.ink }}>{saved ? "Password saved" : "Choose a new password"}</h2>
        {saved ? (
          <Btn onClick={onDone} style={{ width:"100%", justifyContent:"center" }}>Continue</Btn>
        ) : (<>
          <Input label="New password" type="password" value={password} onChange={setPassword} hint="Minimum 6 characters"/>
          <Input label="Confirm new password" type="password" value={confirm} onChange={setConfirm}/>
          {error && <div style={{ fontSize:13, color:T.danger }}>{error}</div>}
          <Btn onClick={save} loading={loading} style={{ width:"100%", justifyContent:"center" }}>Save new password</Btn>
          <button onClick={onCancel} style={{ background:"none", border:"none", color:T.muted, cursor:"pointer", fontSize:13, textDecoration:"underline" }}>Cancel and log out</button>
        </>)}
      </Card>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: SETUP
══════════════════════════════════════ */
function SetupScreen({ user, onComplete, onGoToTerms, onGoToPrivacy }) {
  const [phone, setPhone] = useState("");
  const [childName, setChildName] = useState("");
  const [childAge, setChildAge] = useState("");
  const [smsConsent, setSmsConsent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    if (!phone.trim()) { setError("Phone number is required — it's where your messages arrive."); return; }
    if (!smsConsent) { setError("Please agree to receive text messages to continue."); return; }
    setLoading(true);
    try {
      let formattedPhone = phone.replace(/\D/g, "");
      if (formattedPhone.length === 10) formattedPhone = "+1" + formattedPhone;
      else if (!formattedPhone.startsWith("+")) formattedPhone = "+" + formattedPhone;

      const { error: profileError } = await supabase
        .from("profiles")
        .update({ phone_number: formattedPhone, sms_consent_at: new Date().toISOString() })
        .eq("id", user.id);
      if (profileError) throw profileError;

      // ── Record referral if a ?ref= code was captured at landing ──
      const storedRef = localStorage.getItem("mm_ref_code") || user.user_metadata?.ref_code;
      if (storedRef) {
        try {
          const { data: referrerId, error: lookupError } = await supabase
            .rpc("get_referrer_id", { code: storedRef });

          if (lookupError) throw lookupError;

          if (referrerId && referrerId !== user.id) {
            await supabase.from("referrals").insert({
              referrer_id: referrerId,
              referred_id: user.id,
              code_used:   storedRef,
              status:      "pending",
            });
          } else if (!referrerId) {
            await supabase.from("referrals").insert({
              referrer_id: null,
              referred_id: user.id,
              code_used:   storedRef,
              status:      "unverified",
            });
          }
          // Self-referral: silently skip
        } catch {
          // Never block signup on referral failure
        }
        localStorage.removeItem("mm_ref_code");
      }

      if (childName.trim()) {
        await supabase.from("children").insert({
          parent_id: user.id,
          name: childName.trim(),
          age: childAge ? parseInt(childAge) : null,
          belief_level: "full",
        });
      }

      localStorage.setItem("mm_sms_consent_v1", "true");
      const firstName = (user.user_metadata?.full_name || user.email || "").split(" ")[0] || "there";
      callFunction("send-onboarding-email", {
        first_name: firstName,
        email: user.email,
      }).catch(() => {});
      analytics.trackEvent("setup_completed"); // HeyCatch funnel: phone (and first child) saved
      onComplete();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div style={{ minHeight:"100vh", background:NIGHT_BG, display:"flex", alignItems:"center", justifyContent:"center", padding:24, position:"relative", overflow:"hidden" }}>
      <Stars count={70}/>
      <GoldSparkles marks={DASH_SPARKLES}/>
      <div aria-hidden="true" style={{ position:"absolute", inset:0, pointerEvents:"none", background:"radial-gradient(ellipse 60% 45% at 50% 20%, rgba(232,201,122,0.12) 0%, transparent 60%)" }}/>
      <div style={{ position:"relative", zIndex:2, width:"100%", maxWidth:460 }}>
        <div className="fade-up" style={{ textAlign:"center", marginBottom:32 }}>
          <div style={{ fontSize:40, marginBottom:12 }}>✨</div>
          <DisplayTitle light style={{ marginBottom:10, fontFamily:"'Cinzel Decorative','Playfair Display', serif" }}>Almost ready!</DisplayTitle>
          <p style={{ fontSize:14, color:"rgba(255,255,255,0.5)", lineHeight:1.7 }}>
            One last step. We need your phone number — that's where all the magic arrives.
          </p>
        </div>

        <div className="fade-up-1" style={{ background:"rgba(255,255,255,0.04)", border:"1px solid rgba(255,255,255,0.1)", borderRadius:20, padding:32 }}>
          <div style={{ display:"flex", flexDirection:"column", gap:18 }}>
            <div style={{ color:"rgba(255,255,255,0.9)" }}>
              <Input label="Your mobile number" type="tel" value={phone} onChange={setPhone} placeholder="(555) 123-4567" icon="📱"
                hint="This is the only number messages will ever be sent to."/>
            </div>

            <label style={{ display:"flex", gap:10, alignItems:"flex-start", cursor:"pointer" }}>
              <input
                type="checkbox"
                checked={smsConsent}
                onChange={e => setSmsConsent(e.target.checked)}
                style={{ marginTop:3, accentColor:T.gold, width:16, height:16, flexShrink:0, cursor:"pointer" }}
              />
              <span style={{ fontSize:12, color:"rgba(255,255,255,0.55)", lineHeight:1.6 }}>
                I agree to receive recurring automated text messages from Mystical Messages to deliver the personalized holiday character messages I schedule (e.g., from Santa, the Tooth Fairy, or the Easter Bunny) at the number provided.
                Msg &amp; data rates may apply. Msg frequency varies. Reply STOP to cancel, HELP for help.{" "}
                <button type="button" onClick={onGoToTerms} style={{ background:"none", border:"none", padding:0, color:T.gold, fontSize:12, cursor:"pointer", textDecoration:"underline" }}>Terms of Service</button>
                {" · "}
                <button type="button" onClick={onGoToPrivacy} style={{ background:"none", border:"none", padding:0, color:T.gold, fontSize:12, cursor:"pointer", textDecoration:"underline" }}>Privacy Policy</button>
              </span>
            </label>

            <div style={{ height:1, background:"rgba(255,255,255,0.08)" }}/>

            <div style={{ color:"rgba(255,255,255,0.9)" }}>
              <Input label="First child's name (optional — you can add more later)" value={childName} onChange={setChildName} placeholder="e.g. Lily" icon="✏️"/>
            </div>
            {childName.trim() && (
              <div style={{ color:"rgba(255,255,255,0.9)" }}>
                <Input label="Their age" type="number" value={childAge} onChange={setChildAge} placeholder="7"/>
              </div>
            )}

            {error && <div style={{ fontSize:13, color:T.danger, padding:"10px 14px", background:"rgba(184,92,74,0.1)", borderRadius:8 }}>{error}</div>}

            <Btn onClick={save} loading={loading} style={{ width:"100%", justifyContent:"center", marginTop:4 }}>
              ✦ Start the Magic
            </Btn>
          </div>
        </div>

        <p style={{ textAlign:"center", fontSize:12, color:"rgba(255,255,255,0.25)", marginTop:16, lineHeight:1.7 }}>
          Your number is only used to deliver messages from magical characters. We never share it.
        </p>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: DASHBOARD
══════════════════════════════════════ */

// Prevents the community modal from re-appearing if DashboardScreen re-mounts within the same session
let _communityModalShownThisSession = false;
// Set to "true" once this browser has sent a review; both review pop-ups then stop showing.
const reviewAlreadyDone = () => localStorage.getItem("mm_review_done") === "true";

// Signup intent from the landing "Start the Magic" CTA (/login?signup=1).
// Consumed once by the first AuthScreen mount; the param is stripped so
// bookmarks and post-logout returns default to the Log In tab.
let _signupIntent = false;
if (typeof window !== "undefined") {
  const _p = new URLSearchParams(window.location.search);
  if (_p.get("signup") === "1") {
    _signupIntent = true;
    _p.delete("signup");
    const _qs = _p.toString();
    window.history.replaceState({}, "", window.location.pathname + (_qs ? `?${_qs}` : "") + window.location.hash);
  }
}

// Email buttons open a particular screen with /login?go=NAME. A logged-out
// visitor logs in first and then lands there.
let _goTarget = null;
if (typeof window !== "undefined") {
  const _go = new URLSearchParams(window.location.search).get("go");
  if (["dashboard", "schedule", "account", "billing"].includes(_go)) _goTarget = _go;
}

const OH_CRAP_DEFAULTS = [
  { id:"santa_watching",  emoji:"🎅", label:"Santa's Watching", sub:"Instant naughty/nice check", charSlug:"santa" },
  { id:"tooth_emergency", emoji:"🦷", label:"Lost Tooth!!!", sub:"Her flight path’s jammed — landing tomorrow night", charSlug:"tooth_fairy" },
  { id:"bunny_alert",     emoji:"🐰", label:"No Eggs Yet?!", sub:"Bunny hopped off course — baskets land this afternoon!", charSlug:"easter_bunny" },
  { id:"wishlist",        emoji:"📝", label:"Wish List Confirmed", sub:"Santa got the list!", charSlug:"santa" },
];

/* Confirmation overlay for Oh-Crap!! buttons. Renders as a fixed full-screen
   layer on top of the still-mounted dashboard so closing preserves scroll.
   The preview is built from getOhCrapTemplate — the SAME source sendOhCrap
   uses — so preview and sent message can never drift apart. */
function OhCrapConfirmOverlay({ btn, childName, sending, onSend, onCreateOwn, onClose }) {
  const message = getOhCrapTemplate(btn.id, childName);
  return (
    <div role="dialog" aria-modal="true" onClick={onClose}
      style={{ position:"fixed", inset:0, zIndex:200, background:"rgba(8,12,24,0.72)",
        backdropFilter:"blur(3px)", WebkitBackdropFilter:"blur(3px)",
        display:"flex", alignItems:"flex-end", justifyContent:"center" }}>
      <div onClick={e => e.stopPropagation()}
        style={{ width:"100%", maxWidth:440, maxHeight:"92vh", overflowY:"auto",
          background:T.warmWhite, borderRadius:"20px 20px 0 0",
          border:`2px solid rgba(201,147,58,0.5)`, borderBottom:"none",
          boxShadow:"0 -12px 40px rgba(0,0,0,0.45)",
          padding:"22px 20px calc(22px + env(safe-area-inset-bottom))", position:"relative" }}>

        <button onClick={onClose} aria-label="Close" style={{ position:"absolute", top:12, right:12,
          width:36, height:36, borderRadius:"50%", border:"1px solid rgba(201,147,58,0.3)",
          background:T.parchment, color:T.muted, fontSize:20, lineHeight:1, cursor:"pointer",
          display:"flex", alignItems:"center", justifyContent:"center" }}>×</button>

        <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:14, paddingRight:34 }}>
          <EmojiBadge emoji={btn.emoji} size={46}/>
          <div style={{ minWidth:0 }}>
            <div style={{ fontFamily:"'Playfair Display', serif", fontSize:18, fontWeight:700, color:T.ink }}>{btn.label}</div>
            <div style={{ fontSize:12.5, color:T.muted, lineHeight:1.45 }}>Here's exactly what will be texted to your phone if you hit send.</div>
          </div>
        </div>

        <div style={{ background:T.parchment, border:"1.5px solid rgba(201,147,58,0.25)",
          borderRadius:14, padding:"16px", marginBottom:18, fontFamily:"'Lora', serif",
          fontSize:15, lineHeight:1.65, color:T.ink, whiteSpace:"pre-wrap" }}>
          {message}
        </div>

        <Btn onClick={onSend} loading={sending} style={{ width:"100%", padding:"15px 24px", fontSize:16 }}>
          ✦ Send the Magic Now
        </Btn>

        <button onClick={onCreateOwn} disabled={sending} style={{ width:"100%", marginTop:12,
          padding:"13px 24px", borderRadius:8, background:"transparent",
          border:"1px solid rgba(201,147,58,0.28)", color:T.muted, fontSize:14, fontWeight:500,
          cursor: sending ? "not-allowed" : "pointer", opacity: sending ? 0.5 : 0.8 }}>
          Let me create my own message
        </button>
      </div>
    </div>
  );
}

function DashboardScreen({ session, profile, onGoToBilling, onGoToHistory, onGoToSchedule, onGoToProfiles, onGoToAbout, onGoToTerms, onGoToPrivacy, onGoToAccount, onGoToReview, onLogout, onProfileUpdated }) {
  const [characters, setCharacters] = useState([]);
  const [children, setChildren]     = useState([]);
  const [recentMessages, setRecentMessages] = useState([]);
  const [totalMessages, setTotalMessages]   = useState(null);
  const [scheduled, setScheduled]   = useState({ upcoming:[], unsent:[] });
  const [activeChar, setActiveChar] = useState(null);
  const [composing, setComposing]   = useState(false);
  const [msgText, setMsgText]       = useState("");
  const [selectedChild, setSelectedChild] = useState(null);
  const [toast, setToast]           = useState(null);
  const [sending, setSending]       = useState(false);
  const [ohCrapSending, setOhCrapSending] = useState(null);
  const [ohCrapConfirm, setOhCrapConfirm] = useState(null); // selected oh-crap btn, or null when overlay closed
  const composerRef = useRef(null);          // the inline custom-message composer, for scroll-into-view
  const scrollToComposer = useRef(false);    // set when the composer should be scrolled to after it opens
  const [showMomentModal, setShowMomentModal] = useState(false);
  const [showCommunityModal, setShowCommunityModal] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const contactTipKey = `mm_contact_tip_done_${session.user.id}`;
  const [contactTipDone, setContactTipDone] = useState(() => localStorage.getItem(contactTipKey) === "true");

  const [scripts, reloadScripts] = useSavedScripts(session.user.id);

  const plan = getEffectivePlan(profile);   // trial-aware: active trial counts as its plan level
  const credits = profile?.single_message_credits || 0;   // paid $0.99 single messages not used yet
  const canSend = plan !== "free" || credits > 0;          // false once a trial expires and no credit is left
  const tState = trialState(profile);
  const isBasic = isBasicPlan(profile);
  const historyLocked = isHistoryLocked(profile);
  const wontSend = scheduled.upcoming.filter(m => isArchived(m.characters) || !canScheduleAt(profile, m.characters, new Date(m.scheduled_for))).length;
  const userName = profile?.full_name?.split(" ")[0] || "there";

  // Time-of-day greeting from the device's local time (morning until 12pm,
  // afternoon until 5pm, evening after 5pm).
  const localHour = new Date().getHours();
  const partOfDay = localHour < 12 ? "morning" : localHour < 17 ? "afternoon" : "evening";
  const magicWhen = localHour < 12 ? "this morning" : localHour < 17 ? "this afternoon" : "tonight";

  useEffect(() => {
    loadData();
    if (!_communityModalShownThisSession && !reviewAlreadyDone() && localStorage.getItem("mm_pending_share") === "true") {
      _communityModalShownThisSession = true;
      localStorage.removeItem("mm_pending_share");
      setShowCommunityModal(true);
    }
  }, []);

  // Lock background scroll while the oh-crap confirm overlay is open; restore on close.
  useEffect(() => {
    if (!ohCrapConfirm) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [ohCrapConfirm]);

  // When the composer is opened from the overlay it lives further down the page,
  // so bring it into view once it has rendered. (Card taps open it in place.)
  useEffect(() => {
    if (composing && activeChar && scrollToComposer.current) {
      scrollToComposer.current = false;
      composerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [composing, activeChar]);

  async function loadData() {
    setCharacters(await loadCharacters(session.user.id));

    const { data: kids } = await supabase.from("children").select("*").eq("parent_id", session.user.id).order("created_at");
    setChildren(kids || []);
    if (kids?.length > 0) setSelectedChild(kids[0]);

    const { data: msgs } = await supabase.from("messages").select("*, characters(name,emoji)").eq("parent_id", session.user.id).eq("status","sent").order("sent_at", { ascending:false, nullsFirst:false }).limit(5);
    setRecentMessages(uniqueById(msgs));

    const { count } = await supabase.from("messages").select("*", { count:"exact", head:true }).eq("parent_id", session.user.id).eq("status","sent");
    setTotalMessages(count ?? 0);

    setScheduled(await loadScheduled(session.user.id));
  }

  // After a character is added, edited or archived. Keeps an open composer in step
  // (new name shown, or closed if that character was archived).
  async function refreshCharacters() {
    const rows = await loadCharacters(session.user.id);
    setCharacters(rows);
    setActiveChar(cur => cur && (rows.find(c => c.id === cur.id) || null));
    setScheduled(await loadScheduled(session.user.id)); // archiving changes which ones will send
  }

  // Either pop-up's "Leave an honest review" button: close it and open the review screen.
  function handleReviewTap(popup) {
    analytics.trackEvent("review_prompt_tapped", { popup }); // HeyCatch: only which pop-up, nothing personal
    localStorage.removeItem("mm_pending_share");
    setShowMomentModal(false);
    setShowCommunityModal(false);
    onGoToReview();
  }

  function handleDismissMoment() {
    setShowMomentModal(false);
    // Leave mm_pending_share set so Pop-up 2 shows on next session
  }

  function handleDismissCommunity() {
    setShowCommunityModal(false);
  }

  function canUse(char) {
    if (TEST_MODE) return true;
    if (char.parent_id) return plan === "premium"; // your own characters need Premium
    if (plan === "free") return credits > 0 && BIG_THREE.includes(char.slug); // single message: one send from one of the big three
    return (PLAN_RANK[plan] || 0) >= (PLAN_RANK[char.required_plan] || 0);
  }

  // Opens a character's custom-message composer. Reused by both the character
  // cards and the overlay's "Let me create my own message" action.
  function openComposer(char) {
    setActiveChar(char);
    setComposing(true);
    setMsgText("");
  }

  // Oh-crap tap: run the same guards as sendOhCrap, then open the confirm
  // overlay instead of sending. Guards stay up front so a child mashing a
  // button is routed to billing/settings and never reaches "Send the Magic Now."
  function openOhCrapConfirm(btn) {
    const char = characters.find(c => c.slug === btn.charSlug);
    if (!char) { setToast("Character not found. Please contact support."); return; }
    if (!canUse(char)) { onGoToBilling(); return; }
    if (!profile?.phone_number) { setToast("Please add your phone number in settings first."); return; }
    setOhCrapConfirm(btn);
  }

  // Overlay secondary action: reuse the character-card composer flow, then close.
  function ohCrapCreateOwn() {
    const char = characters.find(c => c.slug === ohCrapConfirm.charSlug);
    if (char) { scrollToComposer.current = true; openComposer(char); }
    setOhCrapConfirm(null);
  }

  async function sendOhCrap(btn) {
    const char = characters.find(c => c.slug === btn.charSlug);
    if (!char) { setToast("Character not found. Please contact support."); return; }
    if (!canUse(char)) { onGoToBilling(); return; }
    if (!profile?.phone_number) { setToast("Please add your phone number in settings first."); return; }

    const childName = selectedChild?.name || "there";
    const body = getOhCrapTemplate(btn.id, childName);

    const flagReason = screenMessage(body);

    setOhCrapSending(btn.id);
    try {
      if (!TEST_MODE) {
        // The send-message Edge Function already logs the message row (with
        // sent_at). Flag it if needed — like the composer path — instead of
        // inserting a duplicate row.
        await callFunction("send-message", {
          character_id: char.id, body, child_id: selectedChild?.id || null, is_ohcrap: true,
        });
        await supabase.from("messages")
          .update({ flagged: !!flagReason, flagged_reason: flagReason || null })
          .eq("parent_id", session.user.id).eq("body", body).eq("status", "sent").is("is_ohcrap", true)
          .order("created_at", { ascending: false }).limit(1);
      } else {
        await supabase.from("messages").insert({
          parent_id: session.user.id,
          character_id: char.id,
          child_id: selectedChild?.id || null,
          body,
          status: "test",
          sent_at: new Date().toISOString(),
          is_ohcrap: true,
          flagged: !!flagReason,
          flagged_reason: flagReason || null,
        });
      }
      logEvent(session.user.id, "message_sent", { character: char.slug, is_ohcrap: true, flagged: !!flagReason });
      analytics.trackEvent("message_sent", { character: char.slug, oh_crap: true }); // HeyCatch funnel
      setToast(TEST_MODE ? `[TEST] ${btn.emoji} ${btn.label} — no SMS sent` : `${btn.emoji} ${btn.label} message sent to your phone!`);
      setOhCrapConfirm(null); // close the confirm overlay on success (error path leaves it open to retry)
      if (!reviewAlreadyDone()) {
        localStorage.setItem("mm_pending_share", "true");
        setShowMomentModal(true);
      }
      loadData();
      onProfileUpdated?.(); // refresh the single-message count
    } catch (err) {
      setToast(`Error: ${err.message}`);
    } finally {
      setOhCrapSending(null);
    }
  }

  async function sendMessage() {
    if (!msgText.trim() || !activeChar) return;
    if (!canSend) { onGoToBilling(); return; } // locked (trial expired / never started)
    const flagReason = screenMessage(msgText);
    if (flagReason) { setToast(`Blocked: ${flagReason}.`); return; }
    setSending(true);
    try {
      if (!TEST_MODE) {
        await callFunction("send-message", {
          character_id: activeChar.id, body: msgText,
          child_id: selectedChild?.id || null, is_ohcrap: false,
        });
      }
      await supabase.from("messages").update({ flagged: !!flagReason, flagged_reason: flagReason || null })
        .eq("parent_id", session.user.id).eq("body", characterIntro(activeChar) + msgText).eq("status", "sent").is("is_ohcrap", false)
        .order("created_at", { ascending: false }).limit(1);
      logEvent(session.user.id, "message_sent", { character: activeChar.slug, is_ohcrap: false, flagged: !!flagReason });
      analytics.trackEvent("message_sent", { character: activeChar.slug, oh_crap: false }); // HeyCatch funnel
      setToast(TEST_MODE ? `[TEST] ${activeChar.emoji} Message simulated — no SMS sent` : `${activeChar.emoji} Message sent to your phone!`);
      setMsgText(""); setComposing(false); setActiveChar(null);
      if (!reviewAlreadyDone()) {
        localStorage.setItem("mm_pending_share", "true");
        setShowMomentModal(true);
      }
      loadData();
      onProfileUpdated?.(); // refresh the single-message count
    } catch (err) {
      setToast(`Error: ${err.message}`);
    } finally {
      setSending(false);
    }
  }

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:"linear-gradient(180deg, #0d1b2a 0%, #121a30 55%, #181637 100%)" }}>
      <Stars count={70}/>
      <GoldSparkles marks={DASH_SPARKLES}/>
      <div aria-hidden="true" style={{ position:"absolute", top:0, left:"50%", transform:"translateX(-50%)", width:680, maxWidth:"120%", height:440, background:"radial-gradient(ellipse at center, rgba(232,201,122,0.14), rgba(232,201,122,0) 62%)", pointerEvents:"none", zIndex:0 }}/>
      {/* Nav wrapper is the sticky anchor; dropdown uses position:absolute relative to it */}
      <div style={{ position:"sticky", top:0, zIndex:50 }}>
        <nav className="dash-nav" style={{ background:T.midnight, padding:"14px 28px", display:"flex", alignItems:"center", justifyContent:"space-between", gap:10, borderBottom:"1px solid rgba(255,255,255,0.06)" }}>
          <div style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(13px, 4vw, 16px)", fontWeight:700, color:T.warmWhite, whiteSpace:"nowrap" }}>
            ✦ <span style={{ color:T.goldLight }}>Mystical</span> Messages
          </div>
          <div style={{ display:"flex", gap:8, alignItems:"center", flexWrap:"nowrap" }}>
            <Btn variant="ghost" small onClick={onGoToProfiles} className="hide-mobile">👨‍👩‍👧 Profiles</Btn>
            <Btn variant="ghost" small onClick={onGoToSchedule} className="hide-mobile">📅 Schedule</Btn>
            <Btn variant="ghost" small onClick={onGoToHistory} className="hide-mobile">🕰 History</Btn>
            <Btn variant="outline" small className="nav-plan" onClick={onGoToBilling} style={{ color:T.goldLight, borderColor:"rgba(201,147,58,0.3)" }}>
              <span>⭐ {plan.charAt(0).toUpperCase()+plan.slice(1)}<span className="hide-mobile"> Plan</span></span>
            </Btn>
            <Btn variant="ghost" small onClick={onLogout} className="hide-mobile">Log out</Btn>
            {/* Hamburger — mobile only */}
            <button className="show-mobile" onClick={() => setMenuOpen(o => !o)} style={{ background:"none", border:"none", cursor:"pointer", padding:"6px 4px", display:"flex", flexDirection:"column", gap:5, alignItems:"center", justifyContent:"center" }}>
              <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
              <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
              <span style={{ display:"block", width:22, height:2, background:"rgba(255,255,255,0.8)", borderRadius:2 }}/>
            </button>
          </div>
        </nav>
        {/* Mobile dropdown — absolute so it appears just below the nav bar */}
        {menuOpen && (
          <div style={{ position:"absolute", top:"100%", right:0, background:T.midnight, borderLeft:`1px solid rgba(255,255,255,0.08)`, borderBottom:`1px solid rgba(255,255,255,0.08)`, borderRadius:"0 0 0 12px", padding:"8px 0", minWidth:180, boxShadow:"0 8px 32px rgba(0,0,0,0.4)" }}>
            {[
              { label:"👤 My Account", action: onGoToAccount },
              { label:"👨‍👩‍👧 Profiles",  action: onGoToProfiles },
              { label:"📅 Schedule",  action: onGoToSchedule },
              { label:"🕰 History",   action: onGoToHistory },
              { label:"✨ About",     action: onGoToAbout },
              { label:"📜 Terms",     action: onGoToTerms },
              { label:"🔒 Privacy",   action: onGoToPrivacy },
              { label:"Log out",     action: onLogout },
            ].map(item => (
              <button key={item.label} onClick={() => { setMenuOpen(false); item.action(); }} style={{ display:"block", width:"100%", background:"none", border:"none", padding:"13px 24px", textAlign:"left", color:"rgba(255,255,255,0.8)", fontFamily:"'DM Sans', sans-serif", fontSize:14, cursor:"pointer" }}>
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <style>{`@media (max-width: 768px) { .dash-content { padding-bottom: 80px !important; } }`}</style>
      <div className="dash-content" style={{ position:"relative", zIndex:2, flex:1, maxWidth:860, margin:"0 auto", width:"100%", padding:"28px 24px 20px" }}>

        <img src="/logo-badge.webp" alt="Mystical Messages" width="900" height="742" style={{ display:"block", width:"min(150px, 44%)", height:"auto", margin:"2px auto 22px", filter:"drop-shadow(0 10px 26px rgba(0,0,0,0.5))" }}/>

        <div className="fade-up" style={{ marginBottom:32 }}>
          <SectionLabel light>Welcome back</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>Good {partOfDay}, {userName} ✦</DisplayTitle>
          {children.length > 0 && (
            <p style={{ fontSize:14, color:"rgba(244,238,226,0.6)", marginTop:6, fontFamily:"'Lora', serif", fontStyle:"italic" }}>
              {selectedChild?.name} is waiting for a little magic {magicWhen}.
            </p>
          )}
        </div>

        {children.length > 1 && (
          <div className="fade-up" style={{ marginBottom:24, display:"flex", gap:8, flexWrap:"wrap" }}>
            <span style={{ fontSize:13, color:"rgba(244,238,226,0.55)", alignSelf:"center" }}>Sending for:</span>
            {children.map(child => (
              <button key={child.id} onClick={() => setSelectedChild(child)} style={{
                padding:"6px 14px", borderRadius:100, fontSize:13, cursor:"pointer",
                border:`1.5px solid ${selectedChild?.id===child.id ? T.goldLight : "rgba(232,201,122,0.28)"}`,
                background: selectedChild?.id===child.id ? "rgba(232,201,122,0.14)" : "transparent",
                color: selectedChild?.id===child.id ? T.goldLight : "rgba(244,238,226,0.6)",
                fontWeight: selectedChild?.id===child.id ? 600 : 400,
              }}>{child.avatar || "🧒"} {child.name}</button>
            ))}
          </div>
        )}

        {!profile?.phone_number && (
          <div className="fade-up" style={{ marginBottom:24, padding:"14px 18px", background:"rgba(184,92,74,0.08)", border:`1px solid rgba(184,92,74,0.25)`, borderRadius:12, display:"flex", gap:12, alignItems:"center" }}>
            <span style={{ fontSize:20 }}>📱</span>
            <div>
              <div style={{ fontSize:14, fontWeight:600, color:T.danger }}>No phone number on file</div>
              <div style={{ fontSize:13, color:"rgba(244,238,226,0.6)" }}>Messages need a destination. Add your phone number in Account Settings to start sending.</div>
            </div>
          </div>
        )}

        {(wontSend > 0 || scheduled.unsent.length > 0) && (
          <div style={{ marginBottom:28, background:T.warmWhite, border:`2px solid ${T.gold}`, borderRadius:14, padding:"16px 20px", textAlign:"center" }}>
            <div style={{ fontSize:15, fontWeight:600, color:T.ink, marginBottom:4 }}>⚠️ Scheduled messages need your attention</div>
            <div style={{ fontSize:13, color:T.body, lineHeight:1.6, marginBottom:12 }}>
              {wontSend > 0 && <div>{wontSend} won't send yet. Tap below to see why.</div>}
              {scheduled.unsent.length > 0 && <div>{scheduled.unsent.length} didn't send. We saved {scheduled.unsent.length === 1 ? "it" : "them"} for you.</div>}
            </div>
            <Btn small onClick={onGoToSchedule}>See my scheduled messages</Btn>
          </div>
        )}

        {canSend && totalMessages > 0 && !contactTipDone && (
          <SaveContactTip sharedNumber={plan === "premium"} onDone={() => { localStorage.setItem(contactTipKey, "true"); setContactTipDone(true); }}/>
        )}

        {!canSend && (
          <div className="fade-up-1" style={{ marginBottom:36 }}>
            <UpgradePrompt state={tState} onUpgrade={onGoToBilling}/>
          </div>
        )}

        {canSend && (<>
        {plan === "free" && credits > 0 && (
          <div className="fade-up-1" style={{ marginBottom:28, background:"rgba(201,147,58,0.12)", border:`1px solid ${T.gold}`, borderRadius:14, padding:"16px 20px", textAlign:"center" }}>
            <div style={{ fontSize:15, fontWeight:600, color:T.goldLight, marginBottom:4 }}>
              ✨ You have {credits} single {credits === 1 ? "message" : "messages"} ready
            </div>
            <div style={{ fontSize:13, color:"rgba(244,238,226,0.75)", fontFamily:"'Lora',serif", lineHeight:1.6 }}>
              Pick Santa, the Tooth Fairy or the Easter Bunny and send one. Want more magic?{" "}
              <button onClick={onGoToBilling} style={{ background:"none", border:"none", padding:0, color:T.goldLight, textDecoration:"underline", cursor:"pointer", fontSize:13, fontFamily:"'Lora',serif" }}>See plans</button>
            </div>
          </div>
        )}
        <div className="fade-up-1" style={{ marginBottom:36 }}>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:14 }}>
            <div>
              <SectionLabel light>Emergency Magic</SectionLabel>
              <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite }}>🚨 Oh-Crap!! Buttons</h3>
            </div>
            <span style={{ fontSize:12, color:"rgba(244,238,226,0.5)", fontStyle:"italic" }}>One tap. Magic in seconds.</span>
          </div>
          {isBasic ? (
            <LockedFeature title="Oh-Crap!! Buttons come with Standard" text="One-tap magic for last-minute saves. You can still write or schedule a message below." onUpgrade={onGoToBilling}/>
          ) : (
          <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill, minmax(150px, 1fr))", gap:12 }}>
            {OH_CRAP_DEFAULTS.map(btn => {
              const isSending = ohCrapSending === btn.id;
              return (
                <button key={btn.id} onClick={() => openOhCrapConfirm(btn)} disabled={!!ohCrapSending} style={{
                  background: isSending ? `rgba(201,147,58,0.1)` : T.warmWhite,
                  border:`2px solid ${isSending ? T.gold : "rgba(201,147,58,0.5)"}`,
                  boxShadow:"0 8px 24px rgba(0,0,0,0.3)",
                  borderRadius:14, padding:"16px 18px", cursor: ohCrapSending ? "not-allowed" : "pointer",
                  display:"flex", alignItems:"center", gap:14, textAlign:"left", transition:"all 0.2s",
                }}
                  onMouseEnter={e => { if(!ohCrapSending) { e.currentTarget.style.borderColor=T.gold; e.currentTarget.style.transform="translateY(-1px)"; }}}
                  onMouseLeave={e => { e.currentTarget.style.borderColor=isSending?T.gold:"rgba(201,147,58,0.5)"; e.currentTarget.style.transform="translateY(0)"; }}
                >
                  <EmojiBadge emoji={isSending ? "⏳" : btn.emoji} size={46}/>
                  <div style={{ minWidth:0 }}>
                    <div style={{ fontSize:14, fontWeight:600, color:T.ink, marginBottom:3 }}>{btn.label}</div>
                    <div style={{ fontSize:12, color:T.muted }}>{btn.sub}</div>
                  </div>
                </button>
              );
            })}
          </div>
          )}
        </div>

        <div className="fade-up-2" style={{ marginBottom:36 }}>
          <SectionLabel light>Send a Message</SectionLabel>
          <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite, marginBottom:16 }}>Choose a character</h3>
          <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill, minmax(140px, 1fr))", gap:12 }}>
            {characters.map(char => {
              const unlocked = canUse(char);
              const selected = activeChar?.id === char.id;
              return (
                <button key={char.id} onClick={() => {
                  if (!unlocked) { onGoToBilling(); return; }
                  if (selected) { setActiveChar(null); setComposing(false); setMsgText(""); return; }
                  openComposer(char);
                }} style={{
                  background: selected ? `rgba(201,147,58,0.14)` : T.warmWhite,
                  border:`2px solid ${selected ? T.gold : "rgba(201,147,58,0.5)"}`,
                  boxShadow:"0 8px 24px rgba(0,0,0,0.3)",
                  borderRadius:14, padding:"20px 12px", cursor:"pointer",
                  textAlign:"center", transition:"all 0.2s", opacity: unlocked ? 1 : 0.92, position:"relative",
                }}>
                  {!unlocked && <div style={{ position:"absolute", top:8, right:8, background:T.gold, color:T.midnight, fontSize:9, fontWeight:700, padding:"2px 6px", borderRadius:100 }}>UPGRADE</div>}
                  <EmojiBadge emoji={char.emoji} size={56} soft={!unlocked} style={{ display:"flex", margin:"0 auto 10px" }}/>
                  <div style={{ fontSize:13, fontWeight:600, color: selected ? T.warmWhite : T.ink, marginBottom:4 }}>{char.name}</div>
                  {selected && <div style={{ marginTop:8, fontSize:11, color:T.gold, fontWeight:600 }}>Selected ✓</div>}
                </button>
              );
            })}
          </div>

          {composing && activeChar && (
            <div ref={composerRef} style={{ marginTop:16, background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 10px 28px rgba(0,0,0,0.32)", borderRadius:16, padding:24, animation:"fadeUp 0.3s ease" }}>
              <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:16 }}>
                <EmojiBadge emoji={activeChar.emoji} size={40}/>
                <div>
                  <div style={{ fontSize:14, fontWeight:600, color:T.ink }}>Message from {activeChar.name}</div>
                  <div style={{ fontSize:12, color:T.muted }}>To: {selectedChild?.name ? `${selectedChild.name}'s` : "your"} parent phone (you)</div>
                </div>
              </div>
              <TemplateChips plan={plan} slug={activeChar.slug} childName={selectedChild?.name} onPick={setMsgText} onUpgrade={onGoToBilling}/>
              <ScriptChips plan={plan} scripts={scripts} charId={activeChar.id} childName={selectedChild?.name} onPick={setMsgText} onUpgrade={onGoToBilling}/>
              <textarea value={msgText} onChange={e => setMsgText(e.target.value)}
                placeholder={`Write your message as ${activeChar.name}…`} rows={4}
                style={{ width:"100%", padding:14, borderRadius:10, border:"1.5px solid rgba(201,147,58,0.2)", fontSize:14, color:T.ink, background:T.parchment, resize:"vertical", fontFamily:"'Lora',serif", lineHeight:1.65, outline:"none" }}
                onFocus={e => e.target.style.borderColor=T.gold}
                onBlur={e => e.target.style.borderColor="rgba(201,147,58,0.2)"}
              />
              {activeChar.parent_id && (
                <div style={{ marginTop:8, fontSize:12, color:T.muted, lineHeight:1.6 }}>
                  Your message will start with: <strong style={{ color:T.ink }}>{characterIntro(activeChar)}</strong>
                </div>
              )}
              {screenMessage(msgText) && (
                <div style={{ marginTop:10, padding:"10px 14px", borderRadius:8, background:"rgba(180,60,60,0.07)", border:"1px solid rgba(180,60,60,0.25)", fontSize:13, color:"#b43c3c" }}>
                  ⚠️ {screenMessage(msgText)} — please edit before sending.
                </div>
              )}
              <SaveScript key={activeChar.id} session={session} plan={plan} scripts={scripts} text={msgText} charId={activeChar.id} childName={selectedChild?.name} onSaved={reloadScripts} setToast={setToast} onUpgrade={onGoToBilling}/>
              <div style={{ display:"flex", flexWrap:"wrap", gap:10, marginTop:12, alignItems:"center" }}>
                <Btn onClick={sendMessage} disabled={!msgText.trim() || !!screenMessage(msgText)} loading={sending}>✦ Send to My Phone</Btn>
                <Btn variant="outline" small onClick={() => { setComposing(false); setActiveChar(null); }}>Cancel</Btn>
                <span style={{ fontSize:12, color:T.muted, marginLeft:"auto" }}>{characterIntro(activeChar).length + msgText.length}/320</span>
              </div>
            </div>
          )}
        </div>

        {plan !== "free" && (
          // No fade-up class here: its animation would trap the archive pop-up inside this section.
          <div style={{ marginBottom:36 }}>
            <SectionLabel light>Premium magic</SectionLabel>
            {plan === "premium" ? (
              <MyCharacters session={session} characters={characters.filter(c => c.parent_id)} onChanged={refreshCharacters} setToast={setToast}/>
            ) : (
              <LockedFeature title="Build your own character comes with Premium" text="Give them a name and an emoji, then text as them any time." cta="✦ See Premium" onUpgrade={onGoToBilling}/>
            )}
          </div>
        )}

        {/* Schedule CTA — only for plans that can schedule (not $0.99-credit-only accounts) */}
        {plan !== "free" && (
          <div className="fade-up-2 sched-cta" style={{ position:"relative", overflow:"hidden", marginBottom:36, padding:"22px 18px", textAlign:"center", background:"rgba(201,147,58,0.14)", border:`2px solid ${T.goldLight}`, borderRadius:16, boxShadow:"0 8px 24px rgba(0,0,0,0.3)" }}>
            <style>{`
              .sched-sweep { position:absolute; top:0; bottom:0; left:0; width:40%; pointer-events:none; background:linear-gradient(105deg, transparent, rgba(255,232,170,0.28), transparent); transform:translateX(-120%); animation:schedSweep 3.8s ease-in-out infinite; }
              .sched-spark { position:absolute; color:#f3d98f; pointer-events:none; animation:schedTwinkle 2.4s ease-in-out infinite; }
              @keyframes schedSweep { 0% { transform:translateX(-120%); } 55%, 100% { transform:translateX(270%); } }
              @keyframes schedTwinkle { 0%, 100% { opacity:0.2; transform:scale(0.7); } 50% { opacity:1; transform:scale(1.15); } }
              @media (prefers-reduced-motion: reduce) { .sched-sweep { display:none; } .sched-spark { animation:none; } }
            `}</style>
            <span className="sched-sweep" aria-hidden="true"/>
            <span className="sched-spark" aria-hidden="true" style={{ top:10, left:16, fontSize:16 }}>✦</span>
            <span className="sched-spark" aria-hidden="true" style={{ top:16, right:20, fontSize:11, animationDelay:"0.8s" }}>✦</span>
            <span className="sched-spark" aria-hidden="true" style={{ bottom:14, left:30, fontSize:11, animationDelay:"1.4s" }}>✦</span>
            <span className="sched-spark" aria-hidden="true" style={{ bottom:10, right:16, fontSize:15, animationDelay:"0.4s" }}>✦</span>
            <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite, marginBottom:12 }}>Need the magic later?</h3>
            <Btn onClick={onGoToSchedule}>📅 Schedule now</Btn>
          </div>
        )}
        </>)}

        {/* Also shown on lower plans if scripts are left from before, so they can be edited or cleared. */}
        {scripts && (scriptLimit(plan) > 0 || scripts.length > 0) && (
          // No fade-up class here, for the same reason as Premium magic above.
          <div style={{ marginBottom:36 }}>
            <SectionLabel light>Saved for next time</SectionLabel>
            <MyScripts plan={plan} scripts={scripts} onChanged={reloadScripts} setToast={setToast} onUpgrade={onGoToBilling}/>
          </div>
        )}

        <div className="fade-up-3">
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:14 }}>
            <div>
              <SectionLabel light>History</SectionLabel>
              <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite }}>Recent messages</h3>
            </div>
            {!historyLocked && <span style={{ fontSize:13, color:T.goldLight, cursor:"pointer" }} onClick={onGoToHistory}>View all →</span>}
          </div>
          {historyLocked ? (
            <LockedFeature title="Message history comes with Standard" text="Your messages are saved. Upgrade to read them again." onUpgrade={onGoToBilling}/>
          ) : recentMessages.length === 0 ? (
            <div style={{ textAlign:"center", padding:"32px 24px", color:T.muted, background:T.warmWhite, borderRadius:16, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)" }}>
              <div style={{ fontSize:32, marginBottom:8 }}>✨</div>
              <div style={{ fontFamily:"'Playfair Display', serif", fontSize:16, color:T.ink }}>No messages yet</div>
              <div style={{ fontSize:13, marginTop:4 }}>Your first magical moment will appear here.</div>
            </div>
          ) : recentMessages.map((msg,i) => (
            <div key={msg.id} style={{ background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:12, padding:"14px 16px", display:"flex", alignItems:"center", gap:14, marginBottom:10 }}>
              <EmojiBadge emoji={msg.characters?.emoji} size={42}/>
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ display:"flex", gap:8, alignItems:"center", marginBottom:3 }}>
                  <span style={{ fontSize:13, fontWeight:600, color:T.ink }}>{msg.characters?.name}</span>
                </div>
                <div style={{ fontSize:13, color:T.muted, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{msg.body}</div>
              </div>
              <div style={{ textAlign:"right", flexShrink:0 }}>
                <div style={{ fontSize:11, color:T.muted }}>{safeDate(msg.sent_at, msg.created_at)}</div>
                <div style={{ fontSize:11, color:T.success, marginTop:3 }}>✓ Sent</div>
              </div>
            </div>
          ))}
        </div>

        <FounderNote/>
      </div>

      <Footer onGoToAbout={onGoToAbout} onGoToTerms={onGoToTerms} onGoToPrivacy={onGoToPrivacy} dark/>

      {showMomentModal && (
        <MagicShareModal variant="moment" onShare={() => handleReviewTap("moment")} onDismiss={handleDismissMoment}/>
      )}
      {showCommunityModal && (
        <MagicShareModal variant="community" onShare={() => handleReviewTap("community")} onDismiss={handleDismissCommunity}/>
      )}

      {ohCrapConfirm && (
        <OhCrapConfirmOverlay
          btn={ohCrapConfirm}
          childName={selectedChild?.name || "there"}
          sending={ohCrapSending === ohCrapConfirm.id}
          onSend={() => sendOhCrap(ohCrapConfirm)}
          onCreateOwn={ohCrapCreateOwn}
          onClose={() => setOhCrapConfirm(null)}
        />
      )}

      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

/* ══════════════════════════════════════
   SAVED SCRIPTS
   ScriptChips and SaveScript sit in the dashboard composer and the schedule
   screen's message step (`dark` = on the night-sky background). MyScripts is the
   dashboard list. The limit only blocks adding: scripts over it stay usable.
══════════════════════════════════════ */
function ScriptChips({ plan, scripts, charId, childName, onPick, onUpgrade, dark=false }) {
  if (scriptLimit(plan) === 0) return (
    <div style={{ marginBottom:14 }}>
      <LockedFeature title="Saved scripts come with Standard" text="Save your favorite messages and use them again with one tap." onUpgrade={onUpgrade}/>
    </div>
  );
  if (!scripts?.length) return null;
  // Scripts usually sent by this character come first.
  const sorted = [...scripts.filter(s => s.character_id === charId), ...scripts.filter(s => s.character_id !== charId)];
  return (
    <div style={{ marginBottom:14 }}>
      <div style={{ fontSize:12, color: dark ? "rgba(244,238,226,0.6)" : T.muted, marginBottom:8, fontWeight:500 }}>My scripts:</div>
      <div style={{ display:"flex", gap:8, flexWrap:"wrap", maxHeight:150, overflowY:"auto" }}>
        {sorted.map(s => (
          <button key={s.id} onClick={() => onPick(fillChild(s.body, childName))} style={{
            fontSize:12, padding:"6px 12px", borderRadius:100, border:"1px solid rgba(201,147,58,0.25)",
            background:T.parchment, color:T.body, cursor:"pointer", maxWidth:"100%", overflowWrap:"anywhere",
          }}>{s.characters?.emoji || "📜"} {s.title}</button>
        ))}
      </div>
    </div>
  );
}

// "7 of 10 saved". Nothing for Premium, which has no limit.
function scriptCount(count, limit) {
  if (limit === Infinity || limit === 0) return "";
  return count > limit ? `${count} saved` : `${count} of ${limit} saved`;
}

// Why a new script can't be added right now.
function ScriptLimitNote({ count, limit, onUpgrade, dark=false }) {
  return (
    <div style={{ fontSize:13, color: dark ? "rgba(244,238,226,0.75)" : T.muted, lineHeight:1.6 }}>
      {count > limit
        ? `You have ${count} saved scripts and Standard holds ${limit}. You can keep using all of them. To save a new one, delete ${count - limit + 1} first, or upgrade to Premium for unlimited.`
        : `You have ${count} of ${limit} scripts saved. Delete one on your dashboard to make room, or upgrade to Premium for unlimited.`}
      <div style={{ marginTop:8 }}><Btn variant="outline" small onClick={onUpgrade}>✦ See Premium</Btn></div>
    </div>
  );
}

function SaveScript({ session, plan, scripts, text, charId, childName, onSaved, setToast, onUpgrade, dark=false }) {
  const [open, setOpen]     = useState(false);
  const [title, setTitle]   = useState("");
  const [error, setError]   = useState(null);
  const [saving, setSaving] = useState(false);

  const limit = scriptLimit(plan);
  if (limit === 0 || !scripts) return null;   // locked (ScriptChips shows the card) or still loading
  if (scripts.length >= limit) return <div style={{ marginTop:12 }}><ScriptLimitNote count={scripts.length} limit={limit} onUpgrade={onUpgrade} dark={dark}/></div>;

  const body = unfillChild(text.trim(), childName);
  const tooLong = body.length > SCRIPT_BODY_MAX;

  function openForm() {
    const reason = screenMessage(text);
    if (reason) { setToast(`Blocked: ${reason}.`); return; }
    setTitle(""); setError(null); setOpen(true);
  }

  async function save() {
    const reason = screenMessage(text); // the message can change while this form is open
    if (reason) { setError(`Blocked: ${reason}.`); return; }
    setSaving(true); setError(null);
    try {
      const { error: failed } = await supabase.from("saved_scripts")
        .insert({ parent_id:session.user.id, title:title.trim(), body, character_id:charId || null });
      if (failed) throw failed;
      setOpen(false);
      setToast("📜 Script saved!");
      await onSaved();
    } catch (err) {
      setError(err.message); // the database's own words, e.g. when the plan is full
    } finally { setSaving(false); }
  }

  if (!open) return (
    <div style={{ display:"flex", alignItems:"center", gap:10, flexWrap:"wrap", marginTop:12 }}>
      <Btn variant="outline" small onClick={openForm} disabled={!text.trim()}>📜 Save as script</Btn>
      <span style={{ fontSize:12, color: dark ? "rgba(244,238,226,0.6)" : T.muted }}>{scriptCount(scripts.length, limit)}</span>
    </div>
  );
  return (
    <div style={{ marginTop:12, padding:16, borderRadius:12, background:T.cream, border:"1px solid rgba(201,147,58,0.25)", display:"flex", flexDirection:"column", gap:12 }}>
      <Input label="Give this script a short title" value={title} onChange={v => setTitle(v.slice(0, SCRIPT_TITLE_MAX))}
        placeholder="e.g. Brave at the dentist" hint={`${title.length}/${SCRIPT_TITLE_MAX}`} error={error}/>
      {body !== text.trim() && (
        <div style={{ fontSize:12, color:T.muted, lineHeight:1.6 }}>"{childName.trim()}" will be saved as {"{child}"}, so the script fills in whichever child you pick.</div>
      )}
      {tooLong && (
        <div style={{ fontSize:12, color:T.danger, lineHeight:1.6 }}>Scripts can be up to {SCRIPT_BODY_MAX} characters. This one is {body.length}.</div>
      )}
      <div style={{ display:"flex", gap:10 }}>
        <Btn small onClick={save} disabled={!title.trim() || !text.trim() || tooLong} loading={saving}>Save script</Btn>
        <Btn variant="outline" small onClick={() => setOpen(false)}>Cancel</Btn>
      </div>
    </div>
  );
}

const SCRIPTS_SHOWN = 5; // the list starts with this many; the rest are behind "Show all"

function MyScripts({ plan, scripts, onChanged, setToast, onUpgrade }) {
  const [editing, setEditing]   = useState(null); // a script id
  const [form, setForm]         = useState({ title:"", body:"" });
  const [deleting, setDeleting] = useState(null); // the script being confirmed
  const [error, setError]       = useState(null);
  const [saving, setSaving]     = useState(false);
  const [showAll, setShowAll]   = useState(false);

  const limit = scriptLimit(plan);
  const title = form.title.trim(), body = form.body.trim();
  const bodyReason = screenMessage(body);

  function openEdit(s) { setForm({ title:s.title, body:s.body }); setError(null); setEditing(s.id); }
  function askDelete(s) { setError(null); setEditing(null); setDeleting(s); }

  // Runs one database change. Zero changed rows means the script is already gone
  // (for example, deleted on another phone).
  async function run(request, doneMessage) {
    setSaving(true); setError(null);
    try {
      const { data, error: failed } = await request;
      if (failed) throw failed;
      setToast(data?.length ? doneMessage : "That script was already deleted.");
      setEditing(null); setDeleting(null);
      await onChanged();
    } catch (err) {
      setError(err.message);
    } finally { setSaving(false); }
  }

  function save() {
    if (!title || !body || bodyReason) return;
    run(supabase.from("saved_scripts").update({ title, body }).eq("id", editing).select("id"), "📜 Script updated!");
  }

  const shown = showAll ? scripts : scripts.slice(0, SCRIPTS_SHOWN);
  const hasFooter = scripts.length > SCRIPTS_SHOWN || scripts.length >= limit; // something sits below the last script

  return (
    <>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:14 }}>
        <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite }}>My scripts</h3>
        <span style={{ fontSize:12, color:"rgba(244,238,226,0.6)" }}>{scriptCount(scripts.length, limit)}</span>
      </div>

      <Card dark>
        {scripts.length === 0 && (
          <p style={{ fontSize:14, color:T.body, fontFamily:"'Lora',serif", lineHeight:1.7 }}>
            Nothing saved yet. Pick a character, write a message you love, then tap "Save as script" to use it again any time.
          </p>
        )}

        {shown.map((s, i) => (
          <div key={s.id} style={i < shown.length - 1 ? { paddingBottom:14, marginBottom:14, borderBottom:"1px solid rgba(201,147,58,0.15)" } : { marginBottom: hasFooter ? 14 : 0 }}>
            {editing === s.id ? (
              <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
                <Input label="Title" value={form.title} onChange={v => setForm(f => ({ ...f, title:v.slice(0, SCRIPT_TITLE_MAX) }))} hint={`${form.title.length}/${SCRIPT_TITLE_MAX}`}/>
                <div>
                  <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:6 }}>Message</label>
                  <textarea value={form.body} onChange={e => setForm(f => ({ ...f, body:e.target.value.slice(0, SCRIPT_BODY_MAX) }))} rows={4}
                    style={{ width:"100%", padding:14, borderRadius:10, border:"1.5px solid rgba(201,147,58,0.2)", fontSize:14, color:T.ink, background:T.parchment, resize:"vertical", fontFamily:"'Lora',serif", lineHeight:1.65, outline:"none" }}/>
                  <div style={{ fontSize:12, color:T.muted, lineHeight:1.6 }}>{form.body.length}/{SCRIPT_BODY_MAX}. Type {"{child}"} where the child's name should go.</div>
                </div>
                {(bodyReason || error) && <div style={{ fontSize:13, color:T.danger, lineHeight:1.6 }}>⚠️ {bodyReason ? `${bodyReason}. Please edit before saving.` : error}</div>}
                <div style={{ display:"flex", gap:10 }}>
                  <Btn small onClick={save} disabled={!title || !body || !!bodyReason} loading={saving}>✦ Save</Btn>
                  <Btn variant="outline" small onClick={() => setEditing(null)}>Cancel</Btn>
                </div>
              </div>
            ) : (
              <div style={{ display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}>
                <EmojiBadge emoji={s.characters?.emoji || "📜"} size={42}/>
                <div style={{ flex:1, minWidth:140 }}>
                  <div style={{ fontSize:14, fontWeight:600, color:T.ink, overflowWrap:"anywhere" }}>{s.title}</div>
                  {s.characters && <div style={{ fontSize:12, color:T.muted, marginTop:2 }}>Usually sent by {s.characters.name}</div>}
                  <div style={{ fontSize:13, color:T.muted, lineHeight:1.5, marginTop:3, overflowWrap:"anywhere" }}>{s.body.length > 80 ? `${s.body.slice(0, 80)}…` : s.body}</div>
                </div>
                <div style={{ display:"flex", gap:8 }}>
                  <Btn variant="outline" small onClick={() => openEdit(s)}>Edit</Btn>
                  <Btn variant="danger" small onClick={() => askDelete(s)}>Delete</Btn>
                </div>
              </div>
            )}
          </div>
        ))}

        {scripts.length > SCRIPTS_SHOWN && (
          <button aria-expanded={showAll} onClick={() => setShowAll(o => !o)} style={{ background:"none", border:"none", cursor:"pointer", padding:"6px 0", marginBottom:8, fontSize:13, fontWeight:500, color:T.muted, fontFamily:"'DM Sans',sans-serif" }}>
            {showAll ? "▾ Show fewer" : `▸ Show all (${scripts.length})`}
          </button>
        )}

        {limit === 0 ? (
          <div style={{ fontSize:13, color:T.muted, lineHeight:1.6 }}>
            Saved scripts come with Standard. Yours are safe here, and you can still edit or delete them.
            <div style={{ marginTop:8 }}><Btn variant="outline" small onClick={onUpgrade}>✦ See Standard</Btn></div>
          </div>
        ) : scripts.length >= limit && <ScriptLimitNote count={scripts.length} limit={limit} onUpgrade={onUpgrade}/>}
      </Card>

      {deleting && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, padding:24 }} onClick={() => setDeleting(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.warmWhite, borderRadius:20, padding:32, maxWidth:360, width:"100%", textAlign:"center", animation:"fadeUp 0.3s ease" }}>
            <div style={{ fontSize:32, marginBottom:12 }}>📜</div>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, color:T.ink, marginBottom:10, overflowWrap:"anywhere" }}>Delete "{deleting.title}"?</h3>
            <p style={{ fontSize:14, color:T.muted, lineHeight:1.7, marginBottom:22 }}>This can't be undone. Messages you already sent or scheduled with it won't change.</p>
            {error && <p style={{ fontSize:13, color:T.danger, lineHeight:1.6, marginBottom:14 }}>⚠️ {error}</p>}
            <div style={{ display:"flex", gap:10, justifyContent:"center" }}>
              <Btn variant="danger" onClick={() => run(supabase.from("saved_scripts").delete().eq("id", deleting.id).select("id"), "Script deleted.")} loading={saving}>Yes, delete</Btn>
              <Btn onClick={() => setDeleting(null)}>Keep it</Btn>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ══════════════════════════════════════
   MY CHARACTERS (dashboard section, Premium)
   There is no delete: archiving hides a character and frees its slot, while past
   messages keep their name.
══════════════════════════════════════ */
function MyCharacters({ session, characters, onChanged, setToast }) {
  const [editing, setEditing] = useState(null);   // null, "new", or a character id
  const [form, setForm]       = useState({ name:"", emoji:CHARACTER_EMOJIS[0] });
  const [saving, setSaving]   = useState(false);
  const [archiving, setArchiving] = useState(null); // the character being confirmed
  const [archived, setArchived]   = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [bringingBack, setBringingBack] = useState(null); // id of the archived character being brought back

  // Reload the archived list whenever a character is added, archived or brought back.
  const activeIds = characters.map(c => c.id).join();
  useEffect(() => {
    let current = true;
    supabase.from("characters").select("id,name,emoji").eq("parent_id", session.user.id).eq("is_active", false).order("name")
      .then(({ data }) => { if (current) setArchived(data || []); });
    return () => { current = false; };
  }, [activeIds]);

  const full = characters.length >= MAX_CUSTOM_CHARACTERS;
  const name = form.name.trim();
  const nameReason = screenMessage(name);

  function openNew() { setForm({ name:"", emoji:CHARACTER_EMOJIS[0] }); setEditing("new"); }
  function openEdit(char) { setForm({ name:char.name, emoji:char.emoji }); setEditing(char.id); }

  // Runs one database change. An update blocked by the Premium rule returns no
  // error, only zero changed rows, so that is checked too.
  async function run(request, doneMessage) {
    setSaving(true);
    try {
      const { data, error } = await request;
      if (error && error.code !== "42501") throw error;
      if (error || !data?.length) throw new Error("Your own characters come with Premium.");
      setToast(doneMessage);
      setEditing(null); setArchiving(null);
      await onChanged();
    } catch (err) {
      setToast(err.message);
    } finally { setSaving(false); }
  }

  function save() {
    if (!name || nameReason) return;
    const values = { name, emoji:form.emoji };
    const table = supabase.from("characters");
    if (editing === "new") run(table.insert({ ...values, parent_id:session.user.id }).select("id"), `${form.emoji} ${name} is ready!`);
    else run(table.update(values).eq("id", editing).select("id"), `${form.emoji} ${name} updated!`);
  }

  function archive(char) {
    run(supabase.from("characters").update({ is_active:false }).eq("id", char.id).select("id"), `${char.emoji} ${char.name} archived.`);
  }

  async function bringBack(char) {
    setBringingBack(char.id);
    await run(supabase.from("characters").update({ is_active:true }).eq("id", char.id).select("id"), `${char.emoji} ${char.name} is back!`);
    setBringingBack(null);
  }

  // Keep a saved emoji selectable even if it is not in our list.
  const emojis = CHARACTER_EMOJIS.includes(form.emoji) ? CHARACTER_EMOJIS : [form.emoji, ...CHARACTER_EMOJIS];

  return (
    <>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:14 }}>
        <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:19, fontWeight:700, color:T.warmWhite }}>My characters</h3>
        <span style={{ fontSize:12, color:"rgba(244,238,226,0.6)" }}>{characters.length} of {MAX_CUSTOM_CHARACTERS} used</span>
      </div>

      <Card dark>
        {characters.length === 0 && editing === null && (
          <p style={{ fontSize:14, color:T.body, fontFamily:"'Lora',serif", lineHeight:1.7, marginBottom:16 }}>
            Build a character of your own. They text from the Mystical Messages Network number and always say who they are.
          </p>
        )}

        {characters.map(char => (
          <div key={char.id} style={{ display:"flex", alignItems:"center", gap:12, flexWrap:"wrap", paddingBottom:14, marginBottom:14, borderBottom:"1px solid rgba(201,147,58,0.15)" }}>
            <EmojiBadge emoji={char.emoji} size={42}/>
            <div style={{ flex:1, minWidth:110, fontSize:14, fontWeight:600, color:T.ink, overflowWrap:"anywhere" }}>{char.name}</div>
            <div style={{ display:"flex", gap:8 }}>
              <Btn variant="outline" small onClick={() => openEdit(char)}>Edit</Btn>
              <Btn variant="danger" small onClick={() => setArchiving(char)}>Archive</Btn>
            </div>
          </div>
        ))}

        {editing === null ? (
          full
            ? <p style={{ fontSize:13, color:T.muted, lineHeight:1.6 }}>You can have up to {MAX_CUSTOM_CHARACTERS} characters. Archive one to make room for another{archived.length > 0 && ", or to bring one back"}.</p>
            : <Btn onClick={openNew}>+ Create a character</Btn>
        ) : (
          <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
            <Input label={editing === "new" ? "Character name" : "New name"} value={form.name}
              onChange={v => setForm(f => ({ ...f, name:v.slice(0, CHARACTER_NAME_MAX) }))}
              placeholder="e.g. Merlin" hint={`${form.name.length}/${CHARACTER_NAME_MAX}`} error={nameReason && `${nameReason}. Please pick another name.`}/>
            <div>
              <div style={{ fontSize:13, fontWeight:500, color:T.body, marginBottom:10 }}>Pick an emoji</div>
              <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                {emojis.map(e => (
                  <button key={e} aria-label={`Use ${e}`} aria-pressed={form.emoji===e} onClick={() => setForm(f => ({ ...f, emoji:e }))} style={{ width:44, height:44, borderRadius:"50%", fontSize:22, border:`2px solid ${form.emoji===e ? T.gold : "rgba(201,147,58,0.2)"}`, background: form.emoji===e ? T.goldPale : T.cream, cursor:"pointer" }}>{e}</button>
                ))}
              </div>
            </div>
            {name && !nameReason && (
              <div style={{ fontSize:13, color:T.muted, lineHeight:1.6 }}>
                Their messages will start with: <strong style={{ color:T.ink }}>{form.emoji} {name} here!</strong>
              </div>
            )}
            <div style={{ display:"flex", gap:10 }}>
              <Btn onClick={save} disabled={!name || !!nameReason} loading={saving}>✦ {editing === "new" ? "Create" : "Save"}</Btn>
              <Btn variant="outline" onClick={() => setEditing(null)}>Cancel</Btn>
            </div>
          </div>
        )}

        {editing === null && archived.length > 0 && (
          <div style={{ marginTop:18, paddingTop:14, borderTop:"1px solid rgba(201,147,58,0.15)" }}>
            <button aria-expanded={showArchived} onClick={() => setShowArchived(o => !o)} style={{ background:"none", border:"none", cursor:"pointer", padding:"6px 0", fontSize:13, fontWeight:500, color:T.muted, fontFamily:"'DM Sans',sans-serif" }}>
              {showArchived ? "▾" : "▸"} Archived characters ({archived.length})
            </button>
            {showArchived && archived.map(char => (
              <div key={char.id} style={{ display:"flex", alignItems:"center", gap:12, flexWrap:"wrap", paddingTop:12 }}>
                <EmojiBadge emoji={char.emoji} size={36}/>
                <div style={{ flex:1, minWidth:110, fontSize:14, color:T.body, overflowWrap:"anywhere" }}>{char.name}</div>
                {!full && <Btn variant="outline" small disabled={saving} loading={bringingBack === char.id} onClick={() => bringBack(char)}>Bring back</Btn>}
              </div>
            ))}
          </div>
        )}
      </Card>

      {archiving && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, padding:24 }} onClick={() => setArchiving(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.warmWhite, borderRadius:20, padding:32, maxWidth:360, width:"100%", textAlign:"center", animation:"fadeUp 0.3s ease" }}>
            <div style={{ fontSize:32, marginBottom:12 }}>{archiving.emoji}</div>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, color:T.ink, marginBottom:10 }}>Archive {archiving.name}?</h3>
            <p style={{ fontSize:14, color:T.muted, lineHeight:1.7, marginBottom:22 }}>You won't be able to pick them any more, and messages already scheduled from them won't send unless you bring them back. Past messages stay in your history.</p>
            <div style={{ display:"flex", gap:10, justifyContent:"center" }}>
              <Btn variant="danger" onClick={() => archive(archiving)} loading={saving}>Yes, archive</Btn>
              <Btn onClick={() => setArchiving(null)}>Keep them</Btn>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ══════════════════════════════════════
   SCREEN: BILLING
══════════════════════════════════════ */
const PLANS = [
  { id:"trial",    tier:"Try It Once",
    priceMonthly:"$0.99", periodMonthly:"one-time",
    priceAnnual:null,     periodAnnual:null,     savingsAnnual:null,
    badge:null,
    features:["1 message from Santa, Tooth Fairy or Easter Bunny","Template or custom","No subscription"], cta:"Send one message" },
  { id:"basic",    tier:"Basic",
    priceMonthly:"$1.99", periodMonthly:"/mo",
    priceAnnual:"$19.99", periodAnnual:"/yr",    savingsAnnual:"16%",
    badge:null,
    features:["Santa & Tooth Fairy","Schedule messages ahead","6 message templates","1 child profile"], cta:"Choose Basic" },
  { id:"standard", tier:"Standard",
    priceMonthly:"$4.99", periodMonthly:"/mo",
    priceAnnual:"$44.99", periodAnnual:"/yr",    savingsAnnual:"25%",
    badge:"Best Value",
    features:["All 3 core characters","Schedule messages ahead","20 message templates","Oh-Crap!! Buttons","Message history","Multiple children","10 saved scripts"], cta:"Choose Standard" },
  { id:"premium",  tier:"Premium",
    priceMonthly:"$9.99", periodMonthly:"/mo",
    priceAnnual:"$74.99", periodAnnual:"/yr",    savingsAnnual:"37%",
    badge:null,
    features:["Everything in Standard","Create your own character","All 34 message templates","Unlimited saved scripts","Priority support"], cta:"Choose Premium" },
];

const BADGE_DATA = [
  { id:"trial",    image:"/badge-trial.png",    tier:"Try It Once", priceMonthly:"$0.99",    priceAnnual:null,      badge:null,         description:"Not sure yet? No pressure at all. One magical message, zero commitment — just the perfect way to see your child's face light up.", scrollCta:"Let's give it a whirl ✨" },
  { id:"basic",    image:"/badge-basic.png",    tier:"Basic",       priceMonthly:"$1.99/mo", priceAnnual:"$19.99/yr", badge:null,         description:"Santa and the Tooth Fairy are standing by. Schedule ahead and nail the classics.", scrollCta:"This feels right for us →" },
  { id:"standard", image:"/badge-standard.png", tier:"Standard",    priceMonthly:"$4.99/mo", priceAnnual:"$44.99/yr", badge:"Best Value", description:"Honestly? This is the one most families end up loving. All three characters, Oh-Crap!! buttons for those last-minute saves, and plenty of room to grow.", scrollCta:"Ooh yes, this is the one →" },
  { id:"premium",  image:"/badge-premium.png",  tier:"Premium",     priceMonthly:"$9.99/mo", priceAnnual:"$74.99/yr", badge:null,         description:"You take magic seriously — and I respect it. Create your own character and make every moment uniquely yours.", scrollCta:"Go big — we deserve it ✨" },
];

function BadgeFlipCard({ badge, isFlipped, onFlip, onScrollTo, billingCycle = "monthly" }) {
  return (
    <div onClick={onFlip} style={{ perspective:1000, cursor:"pointer", height:290, userSelect:"none" }}>
      <div style={{
        position:"relative", width:"100%", height:"100%",
        transformStyle:"preserve-3d",
        transform: isFlipped ? "rotateY(180deg)" : "rotateY(0deg)",
        transition:"transform 0.55s cubic-bezier(0.4,0.2,0.2,1)",
      }}>
        {/* FRONT */}
        <div style={{
          position:"absolute", inset:0, backfaceVisibility:"hidden",
          background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)",
          borderRadius:16, display:"flex", flexDirection:"column",
          alignItems:"center", justifyContent:"center", padding:"24px 16px", gap:6,
        }}>
          {badge.badge && (
            <div style={{ position:"absolute", top:-11, left:"50%", transform:"translateX(-50%)", background:T.gold, color:T.midnight, fontSize:10, fontWeight:700, padding:"3px 12px", borderRadius:100, whiteSpace:"nowrap" }}>
              {badge.badge}
            </div>
          )}
          <img src={badge.image} alt={badge.tier} style={{ width:84, height:"auto", marginBottom:6 }}/>
          <div style={{ fontFamily:"'Playfair Display',serif", fontSize:15, fontWeight:700, color:T.ink, textAlign:"center" }}>{badge.tier}</div>
          <div style={{ fontFamily:"'Playfair Display',serif", fontSize:22, fontWeight:700, color:T.gold }}>
            {billingCycle === "annual" && badge.priceAnnual ? badge.priceAnnual : badge.priceMonthly}
          </div>
          <div style={{ fontSize:10, color:T.muted, letterSpacing:"0.05em", marginTop:4 }}>tap to learn more</div>
        </div>
        {/* BACK */}
        <div style={{
          position:"absolute", inset:0, backfaceVisibility:"hidden",
          transform:"rotateY(180deg)",
          background:"#16233d", border:"1.5px solid rgba(232,201,122,0.32)", borderRadius:16,
          display:"flex", flexDirection:"column",
          alignItems:"center", justifyContent:"center",
          padding:"28px 20px", gap:16, textAlign:"center",
        }}>
          <div style={{ fontFamily:"'Lora',serif", fontSize:13, color:"rgba(255,255,255,0.78)", lineHeight:1.75 }}>
            {badge.description}
          </div>
          <button
            onClick={e => { e.stopPropagation(); onScrollTo(); }}
            style={{
              background:T.gold, border:"none",
              color:T.midnight, borderRadius:8, padding:"11px 14px",
              fontSize:14, fontWeight:700, cursor:"pointer",
              fontFamily:"'Playfair Display', serif", width:"100%",
              boxShadow:"0 4px 14px rgba(201,147,58,0.35)",
            }}
          >
            {badge.scrollCta}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: ACCOUNT SETTINGS
══════════════════════════════════════ */
function AccountScreen({ session, profile, onBack, menuItems, onProfileUpdated, onGoToBilling }) {
  const [phone, setPhone]           = useState(profile?.phone_number || "");
  const [emailInput, setEmailInput] = useState(session?.user?.email || "");
  const [emailSent, setEmailSent]   = useState(false);
  const [resetSent, setResetSent]   = useState(false);
  const [saving, setSaving]         = useState(false);
  const [toast, setToast]           = useState(null);

  const plan = profile?.plan || "free";
  const planLabel = plan.charAt(0).toUpperCase() + plan.slice(1);

  async function savePhone() {
    setSaving(true);
    const { error } = await supabase.from("profiles").update({ phone_number: phone }).eq("id", session.user.id);
    setSaving(false);
    if (error) setToast("Couldn't save — try again.");
    else { setToast("Phone number updated!"); onProfileUpdated?.(); }
  }

  async function updateEmail() {
    const trimmed = emailInput.trim();
    if (!trimmed || trimmed === session.user.email) return;
    setSaving(true);
    const { error } = await supabase.auth.updateUser({ email: trimmed });
    setSaving(false);
    if (error) setToast("Couldn't update: " + error.message);
    else setEmailSent(true);
  }

  async function resetPassword() {
    const { error } = await supabase.auth.resetPasswordForEmail(session.user.email, { redirectTo: passwordResetRedirect() });
    if (error) setToast("Couldn't send reset email.");
    else setResetSent(true);
  }

  const field = (label, content) => (
    <div style={{ marginBottom:24 }}>
      <SectionLabel>{label}</SectionLabel>
      {content}
    </div>
  );

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Account" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:560, margin:"0 auto", padding:"32px 24px 80px" }}>

        <div className="fade-up" style={{ marginBottom:28 }}>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>Account Settings</DisplayTitle>
        </div>

        {/* ── Email ── */}
        <Card dark style={{ marginBottom:16 }}>
          {field("Email Address",
            emailSent ? (
              <p style={{ fontSize:14, color:T.gold }}>✓ Confirmation sent — check your new inbox to confirm the change.</p>
            ) : (
              <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
                <Input type="email" value={emailInput} onChange={setEmailInput} placeholder="your@email.com"/>
                <p style={{ fontSize:12, color:T.muted, fontFamily:"'Lora',serif" }}>We'll send a confirmation link to the new address. Nothing changes until you click it.</p>
                <div>
                  <Btn small onClick={updateEmail} loading={saving} disabled={!emailInput.trim() || emailInput.trim() === session.user.email}>Update email</Btn>
                </div>
              </div>
            )
          )}
        </Card>

        {/* ── Phone ── */}
        <Card dark style={{ marginBottom:16 }}>
          {field("Phone Number",
            <>
              <p style={{ fontSize:13, color:T.muted, marginBottom:12, fontFamily:"'Lora',serif" }}>This is where your magic messages are delivered.</p>
              <Input type="tel" value={phone} onChange={setPhone} placeholder="+1 (555) 000-0000"/>
              <div style={{ marginTop:12 }}>
                <Btn small onClick={savePhone} loading={saving}>Save</Btn>
              </div>
            </>
          )}
        </Card>

        {/* ── Password ── */}
        <Card dark style={{ marginBottom:16 }}>
          {field("Password",
            resetSent ? (
              <p style={{ fontSize:14, color:T.gold }}>✓ Reset link sent — check {session.user.email}</p>
            ) : (
              <>
                <p style={{ fontSize:13, color:T.muted, marginBottom:12, fontFamily:"'Lora',serif" }}>We'll email a reset link to {session.user.email}.</p>
                <Btn small onClick={resetPassword}>Send password reset link</Btn>
              </>
            )
          )}
        </Card>

        {/* ── Plan ── */}
        <Card dark>
          {field("Current Plan",
            <>
              <div style={{ display:"flex", alignItems:"baseline", gap:10, marginBottom:12 }}>
                <span style={{ fontFamily:"'Playfair Display',serif", fontSize:22, fontWeight:700, color:T.ink }}>{planLabel}</span>
                {plan !== "free" && <span style={{ fontSize:13, color:T.muted }}>· renews monthly</span>}
              </div>
              {plan === "free" && (
                <p style={{ fontSize:13, color:T.muted, marginBottom:12, fontFamily:"'Lora',serif" }}>You're on the free plan. Upgrade anytime to unlock more magic.</p>
              )}
              <Btn variant="outline" small onClick={onGoToBilling} style={{ color:T.goldLight, borderColor:"rgba(201,147,58,0.3)" }}>
                {plan === "free" ? "See Plans & Upgrade →" : "Manage Plan →"}
              </Btn>
            </>
          )}
        </Card>

      </div>
      <Footer menuItems={menuItems} dark/>
      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

function BillingScreen({ profile, session, onBack, onRedeemCode, menuItems }) {
  const [toast, setToast]               = useState(null);
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [loadingPlan, setLoadingPlan]   = useState(null);
  const [flippedCard, setFlippedCard]   = useState(null);
  const [billingCycle, setBillingCycle] = useState("monthly");

  const currentPlan = profile?.plan || "free";

  function scrollToPlan(planId) {
    document.getElementById(`plan-card-${planId}`)?.scrollIntoView({ behavior:"smooth", block:"center" });
  }

  async function checkout(planId) {
    setLoadingPlan(planId);
    const priceKey = planId === "trial" ? "trial" : `${planId}_${billingCycle}`;
    analytics.trackEvent("upgrade_clicked", { plan: planId }); // HeyCatch funnel: tapped a plan
    try {
      const { url } = await callFunction("create-checkout-session", {
        price_id: STRIPE_PRICES[priceKey],
        plan_name: planId,
      });
      if (url) window.location.href = url;
      else setToast("Could not start checkout. Please try again.");
    } catch (err) {
      setToast(`Error: ${err.message}`);
    } finally {
      setLoadingPlan(null);
    }
  }

  async function cancelSubscription() {
    setToast("To cancel, please email support@mysticaltexts.com and we'll process it within 24 hours.");
    setCancelConfirm(false);
  }


  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:"linear-gradient(180deg, #0d1b2a 0%, #121a30 55%, #181637 100%)" }}>
      <Stars count={70}/>
      <GoldSparkles marks={DASH_SPARKLES}/>
      <div aria-hidden="true" style={{ position:"absolute", top:0, left:"50%", transform:"translateX(-50%)", width:680, maxWidth:"120%", height:440, background:"radial-gradient(ellipse at center, rgba(232,201,122,0.14), rgba(232,201,122,0) 62%)", pointerEvents:"none", zIndex:0 }}/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>

      <div style={{ position:"relative", zIndex:1, maxWidth:900, margin:"0 auto", padding:"40px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:40 }}>
          <SectionLabel light>Account & Billing</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>Your subscription</DisplayTitle>

          {currentPlan === "free" && (
            <div style={{ marginTop:20, background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, padding:"18px 22px", display:"flex", alignItems:"center", gap:14 }}>
              <EmojiBadge emoji="✨" size={44} soft/>
              <p style={{ fontFamily:"'Lora',serif", fontSize:14, color:T.body, lineHeight:1.7, margin:0 }}>
                Choose a plan to keep the magic going — then from $1.99/mo, or send a single message for $0.99. The badges up ahead will help you find your fit.
              </p>
            </div>
          )}

          {currentPlan !== "free" && (
            <div style={{ marginTop:20, background:T.warmWhite, border:`2px solid ${T.gold}`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, padding:"20px 22px", display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:12 }}>
              <div style={{ display:"flex", alignItems:"center", gap:14 }}>
                <EmojiBadge emoji="🌠" size={44}/>
                <div>
                  <div style={{ fontSize:16, fontWeight:700, color:T.ink, fontFamily:"'Playfair Display', serif" }}>{currentPlan.charAt(0).toUpperCase()+currentPlan.slice(1)} Plan</div>
                  <div style={{ fontSize:13, color:T.muted }}>Managed via Stripe · Cancel anytime</div>
                </div>
              </div>
              <div style={{ display:"flex", gap:10, alignItems:"center" }}>
                <span style={{ background:"rgba(74,140,110,0.1)", color:T.success, border:"1px solid rgba(74,140,110,0.25)", fontSize:12, fontWeight:600, padding:"5px 14px", borderRadius:100, whiteSpace:"nowrap" }}>✓ Active</span>
                <button onClick={() => setCancelConfirm(true)} style={{ background:"none", border:"none", color:T.muted, fontSize:13, cursor:"pointer", textDecoration:"underline", whiteSpace:"nowrap" }}>Cancel</button>
              </div>
            </div>
          )}
        </div>

        {/* ── Billing Cycle Toggle ── */}
        <div className="fade-up-1" style={{ display:"flex", justifyContent:"center", marginBottom:36 }}>
          <div style={{ background:"#16233d", border:"1px solid rgba(232,201,122,0.22)", borderRadius:100, padding:4, display:"inline-flex", gap:2 }}>
            <button
              onClick={() => setBillingCycle("monthly")}
              style={{ padding:"9px 26px", borderRadius:100, border:"none", cursor:"pointer", fontFamily:"'DM Sans',sans-serif", fontSize:14, fontWeight:600, transition:"all 0.2s",
                background: billingCycle === "monthly" ? T.gold : "transparent",
                color: billingCycle === "monthly" ? T.midnight : "rgba(255,255,255,0.5)" }}
            >Monthly</button>
            <button
              onClick={() => setBillingCycle("annual")}
              style={{ padding:"9px 26px", borderRadius:100, border:"none", cursor:"pointer", fontFamily:"'DM Sans',sans-serif", fontSize:14, fontWeight:600, transition:"all 0.2s", display:"flex", alignItems:"center", gap:8,
                background: billingCycle === "annual" ? T.gold : "transparent",
                color: billingCycle === "annual" ? T.midnight : "rgba(255,255,255,0.5)" }}
            >
              Annual
              <span style={{ fontSize:11, fontWeight:700, padding:"2px 8px", borderRadius:100,
                background: billingCycle === "annual" ? "rgba(13,27,42,0.15)" : "rgba(74,140,110,0.2)",
                color: billingCycle === "annual" ? T.midnight : "#4a8c6e" }}>Save up to 37%</span>
            </button>
          </div>
        </div>

        {/* ── Badge Flip Cards ── */}
        <div className="fade-up-2" style={{ marginBottom:48 }}>
          <div style={{ marginBottom:20 }}>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, fontWeight:700, color:T.warmWhite, marginBottom:6 }}>Which level of magic fits your family?</h3>
            <p style={{ fontSize:13, color:"rgba(244,238,226,0.55)" }}>Tap a badge to see what each plan is all about.</p>
          </div>
          <div className="badge-grid">
            {BADGE_DATA.map(badge => (
              <BadgeFlipCard
                key={badge.id}
                badge={badge}
                isFlipped={flippedCard === badge.id}
                onFlip={() => setFlippedCard(prev => prev === badge.id ? null : badge.id)}
                onScrollTo={() => { setFlippedCard(null); scrollToPlan(badge.id); }}
              />
            ))}
          </div>
          <div className="badge-carousel">
            {BADGE_DATA.map(badge => (
              <div key={badge.id} className="badge-item">
                <BadgeFlipCard
                  badge={badge}
                  isFlipped={flippedCard === badge.id}
                  onFlip={() => setFlippedCard(prev => prev === badge.id ? null : badge.id)}
                  onScrollTo={() => { setFlippedCard(null); scrollToPlan(badge.id); }}
                  billingCycle={billingCycle}
                />
              </div>
            ))}
          </div>
        </div>

        <div className="fade-up-3" style={{ marginBottom:48 }}>
          <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:20, fontWeight:700, color:T.warmWhite, marginBottom:20 }}>All plans</h3>
          <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit, minmax(200px, 1fr))", gap:14 }}>
            {PLANS.map(plan => {
              const isCurrent = currentPlan === plan.id;
              const showAnnual = billingCycle === "annual" && plan.priceAnnual !== null;
              const displayPrice = showAnnual ? plan.priceAnnual : plan.priceMonthly;
              const displayPeriod = showAnnual ? plan.periodAnnual : plan.periodMonthly;
              return (
                <div key={plan.id} id={`plan-card-${plan.id}`} style={{
                  background: T.warmWhite,
                  border:`2px solid ${isCurrent ? T.gold : "rgba(201,147,58,0.5)"}`,
                  borderRadius:16, padding:"28px 20px", position:"relative",
                  boxShadow: isCurrent ? "0 0 0 3px rgba(232,201,122,0.2), 0 12px 34px rgba(0,0,0,0.4)" : "0 8px 24px rgba(0,0,0,0.3)",
                }}>
                  {plan.badge && <div style={{ position:"absolute", top:-11, left:"50%", transform:"translateX(-50%)", background:T.gold, color:T.midnight, fontSize:10, fontWeight:700, padding:"3px 12px", borderRadius:100, whiteSpace:"nowrap" }}>{plan.badge}</div>}
                  <div style={{ fontSize:11, fontWeight:500, letterSpacing:"0.15em", textTransform:"uppercase", color: T.gold, marginBottom:6 }}>{plan.tier}</div>
                  <div style={{ fontFamily:"'Playfair Display', serif", fontSize:32, fontWeight:700, color: T.ink, lineHeight:1 }}>{displayPrice}</div>
                  <div style={{ fontSize:13, color: T.muted, marginBottom: showAnnual && plan.savingsAnnual ? 4 : 18 }}>{displayPeriod}</div>
                  {showAnnual && plan.savingsAnnual && (
                    <div style={{ fontSize:11, fontWeight:700, color:"#4a8c6e", background:"rgba(74,140,110,0.1)", display:"inline-block", padding:"2px 8px", borderRadius:100, marginBottom:14 }}>Save {plan.savingsAnnual}</div>
                  )}
                  <div style={{ height:1, background:"rgba(201,147,58,0.18)", marginBottom:16 }}/>
                  <ul style={{ listStyle:"none", display:"flex", flexDirection:"column", gap:8, marginBottom:20 }}>
                    {plan.features.map((f,i) => (
                      <li key={i} style={{ display:"flex", gap:8, fontSize:12, color: T.body, lineHeight:1.4 }}>
                        <span style={{ color:T.gold, flexShrink:0, fontSize:10, marginTop:2 }}>✦</span>{f}
                      </li>
                    ))}
                  </ul>
                  <button onClick={() => !isCurrent && checkout(plan.id)} disabled={isCurrent || loadingPlan === plan.id} style={{
                    width:"100%", padding:"11px 0", borderRadius:8, fontSize:14, fontWeight:700,
                    cursor: isCurrent ? "default" : "pointer", transition:"all 0.2s",
                    background: isCurrent ? "rgba(201,147,58,0.15)" : "transparent",
                    border: isCurrent ? "1.5px solid rgba(201,147,58,0.3)" : "1.5px solid rgba(201,147,58,0.3)",
                    color: T.gold,
                    fontFamily:"'Playfair Display', serif",
                    display:"flex", alignItems:"center", justifyContent:"center", gap:8,
                  }}>
                    {loadingPlan === plan.id ? <><Spinner color={T.gold} track="rgba(201,147,58,0.25)" size={15}/> Summoning…</> : isCurrent ? "Current Plan" : plan.cta}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* ── Invite code ── */}
        <div className="fade-up-4" style={{ marginBottom:40 }}>
          <div style={{ background:T.warmWhite, border:`2px solid rgba(201,147,58,0.5)`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, padding:"24px 26px" }}>
            <div style={{ fontFamily:"'Playfair Display',serif", fontSize:16, fontWeight:700, color:T.ink, marginBottom:4 }}>Have an invite code?</div>
            <p style={{ fontSize:13, color:T.muted, marginBottom:16, fontFamily:"'Lora',serif" }}>Enter it below to extend your free trial — no payment needed.</p>
            <button
              onClick={onRedeemCode}
              style={{ padding:"11px 22px", borderRadius:8, background:T.gold, color:T.midnight, border:"none", fontSize:14, fontWeight:700, cursor:"pointer", fontFamily:"'Playfair Display', serif", transition:"all 0.2s" }}
            >
              Redeem code ✦
            </button>
          </div>
        </div>

        <div style={{ textAlign:"center", display:"flex", justifyContent:"center", gap:24, flexWrap:"wrap" }}>
          {["🔒 Stripe Secure","❌ Cancel anytime","📱 Messages to your phone only"].map(t => (
            <span key={t} style={{ fontSize:12, color:"rgba(244,238,226,0.5)" }}>{t}</span>
          ))}
        </div>
      </div>

      {cancelConfirm && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, padding:24 }} onClick={() => setCancelConfirm(false)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.warmWhite, borderRadius:20, padding:32, maxWidth:400, width:"100%", textAlign:"center", animation:"fadeUp 0.3s ease" }}>
            <div style={{ fontSize:36, marginBottom:12 }}>😔</div>
            <h3 style={{ fontFamily:"'Playfair Display', serif", fontSize:22, marginBottom:10, color:T.ink }}>Cancel your plan?</h3>
            <p style={{ fontSize:14, color:T.muted, lineHeight:1.7, marginBottom:24 }}>Email support@mysticaltexts.com and we will process your cancellation within 24 hours.</p>
            <div style={{ display:"flex", gap:10, justifyContent:"center" }}>
              <Btn variant="danger" onClick={cancelSubscription}>Yes, cancel</Btn>
              <Btn onClick={() => setCancelConfirm(false)}>Keep the magic</Btn>
            </div>
          </div>
        </div>
      )}

      <Footer menuItems={menuItems} dark/>
      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: CHILD PROFILES
══════════════════════════════════════ */
const AVATARS = ["🧒","👦","👧","🧑","🌟","🦋","🐻","🦊","🐼","🦁","🐸","🌈"];
const BELIEF_LEVELS = [
  { id:"full",      label:"Full believer",       desc:"100% believes — keep it magical!", color:T.success },
  { id:"wavering",  label:"Starting to wonder",  desc:"Some doubts — tread carefully",    color:T.gold },
  { id:"knows",     label:"In on the secret",    desc:"They know — but play along",       color:T.muted },
];

function ChildProfileScreen({ session, profile, onGoToBilling, onBack, menuItems }) {
  const [children, setChildren] = useState([]);
  const [editing, setEditing]   = useState(null);
  const [form, setForm]         = useState({ name:"", age:"", avatar:"🧒", belief_level:"full", notes:"" });
  const [toast, setToast]       = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [saving, setSaving]     = useState(false);

  const set = k => v => setForm(f => ({ ...f, [k]:v }));

  useEffect(() => { loadChildren(); }, []);

  async function loadChildren() {
    const { data } = await supabase.from("children").select("*").eq("parent_id", session.user.id).order("created_at");
    setChildren(data || []);
  }

  function openNew() { setForm({ name:"", age:"", avatar:"🧒", belief_level:"full", notes:"" }); setEditing("new"); }
  function openEdit(child) { setForm({ ...child }); setEditing(child.id); }

  async function saveChild() {
    if (!form.name.trim()) return;
    setSaving(true);
    try {
      if (editing === "new") {
        const { error } = await supabase.from("children").insert({ ...form, parent_id: session.user.id, age: form.age ? parseInt(form.age) : null });
        if (error) throw error;
        setToast(`${form.avatar} ${form.name} added!`);
      } else {
        await supabase.from("children").update({ ...form, age: form.age ? parseInt(form.age) : null }).eq("id", editing);
        setToast(`${form.avatar} ${form.name} updated!`);
      }
      setEditing(null);
      loadChildren();
    } catch (err) {
      setToast(`Error: ${err.message}`);
    } finally { setSaving(false); }
  }

  async function deleteChild(id) {
    await supabase.from("children").delete().eq("id", id);
    setDeleteConfirm(null);
    setToast("Child profile removed.");
    loadChildren();
  }

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:720, margin:"0 auto", padding:"40px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:32 }}>
          <SectionLabel light>Family Setup</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>Child Profiles</DisplayTitle>
          <p style={{ fontSize:14, color:"rgba(244,238,226,0.6)", marginTop:8, fontFamily:"'Lora',serif", fontStyle:"italic" }}>
            Add each child to personalise messages with their name and belief level.
          </p>
        </div>

        <div style={{ display:"flex", flexDirection:"column", gap:12, marginBottom:20 }}>
          {children.map(child => {
            const belief = BELIEF_LEVELS.find(b => b.id === child.belief_level);
            return (
              <div key={child.id} style={{ background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:16, padding:"18px 20px", display:"flex", alignItems:"center", gap:16, transition:"border-color 0.2s" }}
                onMouseEnter={e => e.currentTarget.style.borderColor=T.gold}
                onMouseLeave={e => e.currentTarget.style.borderColor="rgba(201,147,58,0.5)"}
              >
                <EmojiBadge emoji={child.avatar} size={56}/>
                <div style={{ flex:1, minWidth:0 }}>
                  <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:4, flexWrap:"wrap" }}>
                    <span style={{ fontFamily:"'Playfair Display',serif", fontSize:18, fontWeight:700, color:T.ink }}>{child.name}</span>
                    {child.age && <span style={{ fontSize:12, color:T.muted }}>Age {child.age}</span>}
                    <span style={{ fontSize:11, fontWeight:600, padding:"2px 10px", borderRadius:100, background:`${belief?.color}18`, color:belief?.color, border:`1px solid ${belief?.color}40` }}>{belief?.label}</span>
                  </div>
                  {child.notes && <div style={{ fontSize:13, color:T.muted, fontStyle:"italic", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>"{child.notes}"</div>}
                </div>
                <div style={{ display:"flex", gap:8, flexShrink:0 }}>
                  <Btn variant="outline" small onClick={() => openEdit(child)}>Edit</Btn>
                  <Btn variant="danger" small onClick={() => setDeleteConfirm(child.id)}>✕</Btn>
                </div>
              </div>
            );
          })}
        </div>

        {editing === null && isBasicPlan(profile) && children.length >= 1 && (
          <LockedFeature title="More children come with Standard" text="Basic includes one child profile." onUpgrade={onGoToBilling}/>
        )}

        {editing === null && !(isBasicPlan(profile) && children.length >= 1) && (
          <button onClick={openNew} style={{ width:"100%", padding:18, borderRadius:16, border:"2px dashed rgba(232,201,122,0.4)", background:"transparent", color:T.goldLight, fontSize:14, fontWeight:500, cursor:"pointer", transition:"all 0.2s" }}
            onMouseEnter={e => { e.currentTarget.style.borderColor=T.goldLight; e.currentTarget.style.background="rgba(232,201,122,0.08)"; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor="rgba(232,201,122,0.4)"; e.currentTarget.style.background="transparent"; }}
          >+ Add a child</button>
        )}

        {editing !== null && (
          <div style={{ background:T.warmWhite, border:`2px solid ${T.gold}`, boxShadow:"0 10px 28px rgba(0,0,0,0.32)", borderRadius:20, padding:28, animation:"fadeUp 0.3s ease", marginTop:8 }}>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, fontWeight:700, color:T.ink, marginBottom:22 }}>
              {editing === "new" ? "Add a child" : `Edit ${form.name}`}
            </h3>
            <div style={{ display:"flex", flexDirection:"column", gap:20 }}>
              <div>
                <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:10 }}>Choose an avatar</label>
                <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                  {AVATARS.map(a => (
                    <button key={a} onClick={() => set("avatar")(a)} style={{ width:44, height:44, borderRadius:"50%", fontSize:22, border:`2px solid ${form.avatar===a ? T.gold : "rgba(201,147,58,0.2)"}`, background: form.avatar===a ? T.goldPale : T.cream, cursor:"pointer" }}>{a}</button>
                  ))}
                </div>
              </div>
              <div style={{ display:"grid", gridTemplateColumns:"1fr 100px", gap:14 }}>
                <Input label="Child's first name" value={form.name} onChange={set("name")} placeholder="e.g. Lily" icon="✏️"/>
                <Input label="Age" type="number" value={form.age} onChange={set("age")} placeholder="7"/>
              </div>
              <div>
                <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:10 }}>Belief level</label>
                <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
                  {BELIEF_LEVELS.map(b => (
                    <button key={b.id} onClick={() => set("belief_level")(b.id)} style={{ padding:"13px 16px", borderRadius:10, cursor:"pointer", textAlign:"left", border:`1.5px solid ${form.belief_level===b.id ? b.color : "rgba(201,147,58,0.15)"}`, background: form.belief_level===b.id ? `${b.color}12` : T.parchment, display:"flex", alignItems:"center", gap:12 }}>
                      <div style={{ width:16, height:16, borderRadius:"50%", border:`2px solid ${b.color}`, background: form.belief_level===b.id ? b.color : "transparent", flexShrink:0 }}/>
                      <div>
                        <div style={{ fontSize:13, fontWeight:600, color:T.ink }}>{b.label}</div>
                        <div style={{ fontSize:12, color:T.muted }}>{b.desc}</div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:6 }}>Notes for yourself <span style={{ fontWeight:400, color:T.muted }}>(optional)</span></label>
                <textarea value={form.notes} onChange={e => set("notes")(e.target.value)} placeholder="e.g. Loves dinosaurs, asks about the Tooth Fairy a lot…" rows={3}
                  style={{ width:"100%", padding:12, borderRadius:10, border:"1.5px solid rgba(201,147,58,0.2)", fontSize:13, color:T.ink, background:T.parchment, resize:"vertical", fontFamily:"'Lora',serif", lineHeight:1.65, outline:"none" }}/>
              </div>
              <div style={{ display:"flex", gap:10 }}>
                <Btn onClick={saveChild} disabled={!form.name.trim()} loading={saving}>✦ {editing==="new" ? "Add child" : "Save changes"}</Btn>
                <Btn variant="outline" onClick={() => setEditing(null)}>Cancel</Btn>
              </div>
            </div>
          </div>
        )}

        <div style={{ marginTop:28, padding:"14px 18px", borderRadius:12, background:"rgba(201,147,58,0.06)", border:"1px solid rgba(201,147,58,0.15)", display:"flex", gap:12, alignItems:"flex-start" }}>
          <span style={{ fontSize:16, flexShrink:0 }}>📱</span>
          <p style={{ fontSize:13, color:T.muted, lineHeight:1.65 }}>
            <strong style={{ color:T.body }}>Reminder:</strong> All messages are delivered to your phone — never directly to your child. Child profiles are only used for personalising message text.
          </p>
        </div>
      </div>

      {deleteConfirm && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, padding:24 }} onClick={() => setDeleteConfirm(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.warmWhite, borderRadius:20, padding:32, maxWidth:360, width:"100%", textAlign:"center", animation:"fadeUp 0.3s ease" }}>
            <div style={{ fontSize:32, marginBottom:12 }}>🗑️</div>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, color:T.ink, marginBottom:10 }}>Remove this profile?</h3>
            <p style={{ fontSize:14, color:T.muted, lineHeight:1.7, marginBottom:22 }}>This only removes the profile. Your message history is not affected.</p>
            <div style={{ display:"flex", gap:10, justifyContent:"center" }}>
              <Btn variant="danger" onClick={() => deleteChild(deleteConfirm)}>Yes, remove</Btn>
              <Btn onClick={() => setDeleteConfirm(null)}>Keep it</Btn>
            </div>
          </div>
        </div>
      )}

      <Footer menuItems={menuItems} dark/>
      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: MESSAGE HISTORY
══════════════════════════════════════ */
function HistoryScreen({ session, profile, onGoToBilling, onBack, menuItems }) {
  const historyLocked = isHistoryLocked(profile);
  const [messages, setMessages] = useState([]);
  const [filter, setFilter]     = useState("all");
  const [search, setSearch]     = useState("");
  const [expanded, setExpanded] = useState(null);
  const [loading, setLoading]   = useState(true);
  const [toast, setToast]       = useState(null);

  const FILTERS = [
    { id:"all", label:"All", emoji:"✦" },
    { id:"santa", label:"Santa", emoji:"🎅" },
    { id:"tooth_fairy", label:"Tooth Fairy", emoji:"🧚" },
    { id:"easter_bunny", label:"Easter Bunny", emoji:"🐰" },
  ];
  // Every other character in this history (the Network, and your own, even archived
  // ones) gets a button too. Your own characters all share one slug, so they go by name.
  const filterId = c => c?.slug === "custom" ? `custom:${c.name.trim().toLowerCase()}` : c?.slug;
  for (const { characters: c } of messages) {
    if (c && !FILTERS.some(f => f.id === filterId(c))) {
      FILTERS.push({ id: filterId(c), label: c.slug === "mms_network" ? "Network" : c.name, emoji: c.emoji });
    }
  }

  useEffect(() => { loadHistory(); }, []);

  async function loadHistory() {
    setLoading(true);
    const { data } = await supabase.from("messages").select("*, characters(name,emoji,slug)").eq("parent_id", session.user.id).eq("status","sent").order("sent_at", { ascending:false, nullsFirst:false });
    setMessages(uniqueById(data));
    setLoading(false);
  }

  const filtered = messages.filter(m => {
    const matchChar   = filter === "all" || filterId(m.characters) === filter;
    const matchSearch = search === "" || m.body.toLowerCase().includes(search.toLowerCase());
    return matchChar && matchSearch;
  });

  if (historyLocked) {
    return (
      <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
        <NightSky/>
        <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
        <div style={{ position:"relative", zIndex:1, maxWidth:720, margin:"0 auto", padding:"40px 24px 80px" }}>
          <LockedFeature title="Message history comes with Standard" text="Your messages are saved. Upgrade to read them again." onUpgrade={onGoToBilling}/>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:720, margin:"0 auto", padding:"40px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:28 }}>
          <SectionLabel light>Memories</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>Message History</DisplayTitle>
        </div>

        <div className="fade-up-1" style={{ display:"flex", gap:0, background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:14, overflow:"hidden", marginBottom:24 }}>
          {[{ label:"Total sent", value:messages.length },{ label:"Characters", value: new Set(messages.map(m=>m.character_id)).size },].map((s,i) => (
            <div key={i} style={{ flex:1, padding:"16px 20px", textAlign:"center", borderRight: i<1 ? "1px solid rgba(201,147,58,0.12)" : "none" }}>
              <div style={{ fontFamily:"'Playfair Display',serif", fontSize:26, fontWeight:700, color:T.gold }}>{s.value}</div>
              <div style={{ fontSize:12, color:T.muted, marginTop:2 }}>{s.label}</div>
            </div>
          ))}
        </div>

        <div className="fade-up-2" style={{ marginBottom:20 }}>
          <div style={{ position:"relative", marginBottom:12 }}>
            <span style={{ position:"absolute", left:13, top:"50%", transform:"translateY(-50%)", fontSize:15, opacity:0.4 }}>🔍</span>
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search messages…"
              style={{ width:"100%", padding:"11px 14px 11px 38px", border:"1.5px solid rgba(201,147,58,0.2)", borderRadius:10, fontSize:14, background:T.warmWhite, color:T.ink, outline:"none" }}/>
          </div>
          <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
            {FILTERS.map(f => (
              <button key={f.id} onClick={() => setFilter(f.id)} style={{ padding:"7px 14px", borderRadius:100, fontSize:13, cursor:"pointer", border:`1.5px solid ${filter===f.id ? T.goldLight : "rgba(232,201,122,0.28)"}`, background: filter===f.id ? "rgba(232,201,122,0.14)" : "transparent", color: filter===f.id ? T.goldLight : "rgba(244,238,226,0.6)", fontWeight: filter===f.id ? 600 : 400 }}>{f.emoji} {f.label}</button>
            ))}
          </div>
        </div>

        {loading ? (
          <div style={{ textAlign:"center", padding:48 }}><Spinner/></div>
        ) : filtered.length === 0 ? (
          <div style={{ textAlign:"center", padding:"48px 24px", color:"rgba(244,238,226,0.6)" }}>
            <div style={{ fontSize:36, marginBottom:12 }}>🔮</div>
            <div style={{ fontFamily:"'Playfair Display',serif", fontSize:18, color:T.warmWhite }}>No messages found</div>
          </div>
        ) : filtered.map((msg,i) => {
          const isOpen = expanded === msg.id;
          return (
            <div key={msg.id} style={{ background:T.warmWhite, border:`2px solid ${isOpen ? T.gold : "rgba(201,147,58,0.5)"}`, boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:14, overflow:"hidden", marginBottom:10, animation:`fadeUp 0.4s ${i*0.04}s ease both` }}>
              <button onClick={() => setExpanded(isOpen ? null : msg.id)} style={{ width:"100%", background:"none", border:"none", cursor:"pointer", padding:"14px 16px", display:"flex", alignItems:"center", gap:14, textAlign:"left" }}>
                <EmojiBadge emoji={msg.characters?.emoji} size={42}/>
                <div style={{ flex:1, minWidth:0 }}>
                  <div style={{ fontSize:14, fontWeight:600, color:T.ink, marginBottom:3 }}>{msg.characters?.name}</div>
                  <div style={{ fontSize:13, color:T.muted, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{msg.body}</div>
                </div>
                <div style={{ textAlign:"right", flexShrink:0 }}>
                  <div style={{ fontSize:12, color:T.muted }}>{safeDate(msg.sent_at, msg.created_at)}</div>
                  <div style={{ fontSize:11, color:T.success, marginTop:3 }}>✓ Sent</div>
                </div>
                <span style={{ color:T.gold, fontSize:12, flexShrink:0, marginLeft:8, transform: isOpen ? "rotate(180deg)" : "none", transition:"transform 0.2s" }}>▼</span>
              </button>
              {isOpen && (
                <div style={{ padding:"0 18px 18px", borderTop:"1px solid rgba(201,147,58,0.1)", animation:"fadeUp 0.25s ease" }}>
                  <div style={{ margin:"16px auto", maxWidth:340, background:T.midnight, borderRadius:20, padding:16 }}>
                    <div style={{ fontSize:11, color:"rgba(255,255,255,0.4)", textAlign:"center", marginBottom:12, fontFamily:"-apple-system,sans-serif" }}>{safeDate(msg.sent_at, msg.created_at, d => d.toLocaleString())}</div>
                    <div style={{ background:"#e5e5ea", borderRadius:"18px 18px 18px 4px", padding:"10px 14px", fontSize:13, color:"#1c1c1e", lineHeight:1.55, fontFamily:"-apple-system,sans-serif", maxWidth:"88%" }}>{msg.body}</div>
                  </div>
                  <div style={{ display:"flex", gap:8, justifyContent:"center" }}>
                    <Btn small variant="outline" onClick={() => { navigator.clipboard?.writeText(msg.body); setToast("Copied to clipboard!"); }}>📋 Copy</Btn>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Footer menuItems={menuItems} dark/>
      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: HONEST REVIEW
   Saves one review per account to the `reviews` table (status 'pending').
   Nothing is shown publicly: the owner approves reviews in the Supabase dashboard.
   Collects nothing about children.
══════════════════════════════════════ */
const REVIEW_MIN = 10;
const REVIEW_MAX = 1000;
const REVIEW_NAME_MAX = 40;

function ReviewScreen({ onBack, menuItems }) {
  const [rating, setRating]         = useState(0);
  const [text, setText]             = useState("");
  const [displayName, setDisplayName] = useState("");
  const [okToShare, setOkToShare]   = useState(false);
  const [okToFeature, setOkToFeature] = useState(false);
  const [saving, setSaving]         = useState(false);
  const [error, setError]           = useState(null);
  const [done, setDone]             = useState(null); // null | "thanks" | "already"

  const trimmedLength = text.trim().length;

  async function submitReview() {
    setError(null);
    if (rating < 1) { setError("Please tap a star rating."); return; }
    if (trimmedLength < REVIEW_MIN) { setError(`Please write at least ${REVIEW_MIN} characters.`); return; }

    setSaving(true);
    const { error: dbError } = await supabase.from("reviews").insert({
      rating,
      review_text: text.trim(),
      display_name: displayName.trim() || null,
      ok_to_use_on_site: okToShare,
      happy_to_be_featured: okToFeature,
    });
    setSaving(false);

    if (dbError) {
      if (dbError.code === "23505") { // unique: this account already left a review
        localStorage.setItem("mm_review_done", "true");
        setDone("already");
        return;
      }
      setError("Sorry, your review couldn't be saved. Please try again in a moment.");
      return;
    }
    localStorage.setItem("mm_review_done", "true");
    analytics.trackEvent("review_submitted", { rating }); // HeyCatch: the star rating only, nothing personal
    setDone("thanks");
  }

  const checkboxRow = (checked, onChange, label) => (
    <label style={{ display:"flex", alignItems:"flex-start", gap:12, cursor:"pointer", fontSize:14, color:T.body, lineHeight:1.6, padding:"6px 0" }}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)}
        style={{ width:22, height:22, flexShrink:0, marginTop:1, accentColor:T.gold, cursor:"pointer" }}/>
      <span>{label}</span>
    </label>
  );

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:620, margin:"0 auto", padding:"40px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:24 }}>
          <SectionLabel light>Your honest review</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>How did the magic go?</DisplayTitle>
        </div>

        {done ? (
          <Card dark style={{ textAlign:"center", padding:"36px 26px", animation:"fadeUp 0.35s ease" }}>
            <div style={{ fontSize:44, marginBottom:12 }}>✨</div>
            <p style={{ fontSize:16, color:T.ink, fontFamily:"'Lora',serif", lineHeight:1.8, marginBottom:24 }}>
              {done === "already"
                ? "Looks like you've already sent a review. Thank you!"
                : "Thank you! I read every review myself before anything is shared."}
            </p>
            <Btn onClick={onBack}>✦ Back to dashboard</Btn>
          </Card>
        ) : (
          <Card dark style={{ display:"flex", flexDirection:"column", gap:22 }}>
            <p style={{ fontSize:15, color:T.body, fontFamily:"'Lora',serif", lineHeight:1.8 }}>
              We'd love your honest review, good or not so good. It helps us make the magic better, and I read every one myself.
            </p>

            <div>
              <div style={{ fontSize:13, fontWeight:500, color:T.body, marginBottom:6 }}>Your rating</div>
              <div role="radiogroup" aria-label="Star rating" style={{ display:"flex", gap:4 }}>
                {[1,2,3,4,5].map(n => (
                  <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={`${n} star${n > 1 ? "s" : ""}`}
                    onClick={() => setRating(n)}
                    style={{ width:52, height:52, background:"none", border:"none", cursor:"pointer", fontSize:38, lineHeight:1, padding:0, color: n <= rating ? T.gold : "rgba(201,147,58,0.3)", transition:"color 0.15s" }}>
                    ★
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
              <label style={{ fontSize:13, fontWeight:500, color:T.body }}>How did it go?</label>
              <textarea value={text} onChange={e => setText(e.target.value.slice(0, REVIEW_MAX))} maxLength={REVIEW_MAX} rows={5}
                placeholder="Tell us what happened, good or not so good…"
                style={{ width:"100%", padding:14, borderRadius:10, border:"1.5px solid rgba(201,147,58,0.2)", fontSize:15, color:T.ink, background:T.parchment, resize:"vertical", fontFamily:"'Lora',serif", lineHeight:1.65, outline:"none" }}
                onFocus={e => e.target.style.borderColor=T.gold}
                onBlur={e => e.target.style.borderColor="rgba(201,147,58,0.2)"}
              />
              <div style={{ display:"flex", justifyContent:"space-between", gap:12, fontSize:12, color:T.muted }}>
                <span>Please leave out your child's full name or other personal details.</span>
                <span style={{ flexShrink:0, color: trimmedLength > 0 && trimmedLength < REVIEW_MIN ? T.danger : T.muted }}>{text.length}/{REVIEW_MAX}</span>
              </div>
            </div>

            <Input label="Name to show with your review (optional)" value={displayName}
              onChange={v => setDisplayName(v.slice(0, REVIEW_NAME_MAX))}
              placeholder="Sarah K." hint="First name and last initial, like Sarah K."/>

            <div style={{ display:"flex", flexDirection:"column", gap:4 }}>
              {checkboxRow(okToShare, setOkToShare, "You can share my review on the Mystical Messages website and social pages.")}
              {checkboxRow(okToFeature, setOkToFeature, "I'd be happy to be featured. You can contact me by email to ask first.")}
            </div>

            {error && <div style={{ padding:"10px 14px", borderRadius:8, background:"rgba(184,92,74,0.08)", border:"1px solid rgba(184,92,74,0.25)", fontSize:13, color:T.danger }}>{error}</div>}

            <Btn onClick={submitReview} loading={saving} style={{ width:"100%" }}>✦ Send my review</Btn>
          </Card>
        )}
      </div>
      <Footer menuItems={menuItems}/>
    </div>
  );
}

/* ══════════════════════════════════════
   SCREEN: SCHEDULE
══════════════════════════════════════ */
function ScheduleScreen({ session, profile, onGoToBilling, onBack, menuItems }) {
  const [step, setStep]           = useState(1);
  const [characters, setCharacters] = useState([]);
  const [children, setChildren]   = useState([]);
  const [selectedChar, setSelectedChar] = useState(null);
  const [selectedChild, setSelectedChild] = useState(null);
  const [msgText, setMsgText]     = useState("");
  const [schedDate, setSchedDate] = useState("");
  const [schedTime, setSchedTime] = useState("08:00");
  const [upcoming, setUpcoming]   = useState([]);
  const [unsent, setUnsent]       = useState([]);     // refused because of the plan, kept so nothing is lost
  const [replacing, setReplacing] = useState(null);   // id of the unsent message being given a new time
  const [editing, setEditing]     = useState(null);   // the scheduled message being changed
  const [toast, setToast]         = useState(null);
  const [saving, setSaving]       = useState(false);
  const [deleteId, setDeleteId]   = useState(null);
  const [bringingBack, setBringingBack] = useState(null); // id of the archived character being brought back
  const [scripts, reloadScripts] = useSavedScripts(session.user.id);
  const plan = getEffectivePlan(profile);

  useEffect(() => { loadData(); }, []);

  async function loadData() {
    setCharacters(await loadCharacters(session.user.id));
    const { data: kids } = await supabase.from("children").select("*").eq("parent_id",session.user.id);
    setChildren(kids || []);
    if (kids?.length > 0) setSelectedChild(kids[0]);
    const sched = await loadScheduled(session.user.id);
    setUpcoming(sched.upcoming);
    setUnsent(sched.unsent);
  }

  // Same rule the scheduler applies at send time, so nothing is saved that would
  // already fail. $0.99 single messages cannot be scheduled.
  function isLocked(char) {
    return !canScheduleAt(profile, char, new Date());
  }

  const customFull = characters.filter(c => c.parent_id).length >= MAX_CUSTOM_CHARACTERS;

  // Un-archives a character. The database checks Premium and the limit too; a change
  // blocked by the Premium rule returns no error, only zero changed rows.
  async function bringBack(id, char) {
    setBringingBack(id);
    try {
      const { data, error } = await supabase.from("characters").update({ is_active:true }).eq("id", id).select("id");
      if (error || !data?.length) throw error || new Error("not changed");
      setToast(`${char.emoji} ${char.name} is back!`);
    } catch (_) {
      setToast("Sorry, that didn't work. Please try again.");
    }
    await loadData();
    setBringingBack(null);
  }

  // Puts an unsent message back through the date step with its text filled in.
  function pickNewTime(msg, char) {
    setSelectedChar(char); setMsgText(msg.body);
    setSelectedChild(children.find(c => c.id === msg.child_id) || null);
    setSchedDate(""); setReplacing(msg.id); setEditing(null); setStep(3);
    window.scrollTo({ top:0, behavior:"smooth" });
  }

  // Opens a message that is still waiting, with its words, date and time filled in.
  function startEdit(msg, char) {
    const due = new Date(msg.scheduled_for);
    setSelectedChar(char); setMsgText(msg.body);
    setSelectedChild(children.find(c => c.id === msg.child_id) || null);
    setSchedDate(localDateStr(due)); setSchedTime(due.toTimeString().slice(0, 5));
    setReplacing(null); setEditing(msg); setStep(2);
    window.scrollTo({ top:0, behavior:"smooth" });
  }

  function stopEdit() {
    setEditing(null); setStep(1); setSelectedChar(null); setMsgText("");
    setSchedDate(""); setSchedTime("08:00"); setSelectedChild(children[0] || null);
  }

  // Changes the same row, and only while it is still "scheduled". The scheduler flips a
  // row to "sending" as it picks it up, so an edit can never touch one on its way out.
  async function saveEdit(scheduledFor) {
    const { data, error } = await supabase.from("messages")
      .update({ body: msgText, scheduled_for: scheduledFor })
      .eq("id", editing.id).eq("status", "scheduled").select("id");
    if (error) throw error;
    if (!data?.length) {
      const { data: now } = await supabase.from("messages").select("status").eq("id", editing.id).maybeSingle();
      if (now?.status === "scheduled") throw new Error("your change wasn't saved. Please try again.");
      setToast("Too late to change: already sent.");
    } else {
      logEvent(session.user.id, "scheduled_message_edited", { character_id: editing.character_id });
      setToast("📅 Changes saved!");
    }
    stopEdit();
    loadData();
  }

  async function scheduleMessage() {
    if (!msgText.trim() || !schedDate || !selectedChar) return;
    if (isLocked(selectedChar)) {
      onGoToBilling();
      return;
    }
    if (TEST_MODE) {
      setToast(`[TEST] 📅 Message scheduling simulated — no SMS will be sent`);
      setStep(1); setSelectedChar(null); setMsgText(""); setSchedDate(""); setEditing(null);
      return;
    }
    const flagReason = screenMessage(msgText);
    if (flagReason) { setToast(`Blocked: ${flagReason}.`); return; }
    // A past time would text straight away, or be marked as missed.
    if (new Date(`${schedDate}T${schedTime}`) <= new Date()) { setStep(3); setToast("Please pick a time that's still ahead."); return; }
    setSaving(true);
    try {
      const scheduledFor = new Date(`${schedDate}T${schedTime}`).toISOString();
      if (editing) { await saveEdit(scheduledFor); return; }
      // Scheduled rows are sent by the send-scheduled-messages Edge Function
      // (pg_cron, every minute). It re-checks the plan, content filter and
      // expired-trial block at send time, since a trial can expire in between.
      const { error } = await supabase.from("messages").insert({
        parent_id: session.user.id,
        child_id: selectedChild?.id || null,
        character_id: selectedChar.id,
        body: msgText,
        status: "scheduled",
        scheduled_for: scheduledFor,
        flagged: !!flagReason,
        flagged_reason: flagReason || null,
      });
      if (error) throw error;
      // The new copy is saved, so the unsent one can go.
      if (replacing) { await supabase.from("messages").delete().eq("id", replacing); setReplacing(null); }
      logEvent(session.user.id, "message_scheduled", { character_id: selectedChar.id, flagged: !!flagReason });
      analytics.trackEvent("message_scheduled", { character: selectedChar.slug }); // HeyCatch funnel
      setToast(`📅 Scheduled for ${new Date(scheduledFor).toLocaleDateString()} at ${clockTime(new Date(scheduledFor))}!`);
      setStep(1); setSelectedChar(null); setMsgText(""); setSchedDate("");
      loadData();
    } catch (err) {
      setToast(`Error: ${err.message}`);
    } finally { setSaving(false); }
  }

  async function cancelScheduled(id) {
    await supabase.from("messages").delete().eq("id",id);
    setDeleteId(null);
    if (editing?.id === id) stopEdit();
    setToast(unsent.some(m => m.id === id) ? "Message deleted." : "Scheduled message cancelled.");
    loadData();
  }

  const STEPS = ["Character","Message","Schedule"];

  // iPhones add a date/time box's padding and border on top of its width, so
  // the sides live on a wrapper. Equal space above and below keeps the text centred.
  const dateBox = { padding:"0 13px", borderRadius:8, border:"1.5px solid rgba(201,147,58,0.2)", background:T.parchment, overflow:"hidden" };
  const dateInput = { display:"block", width:"100%", minWidth:0, boxSizing:"content-box", minHeight:24, lineHeight:"24px", margin:0, padding:"11px 0", border:"none", background:"transparent", WebkitAppearance:"none", appearance:"none", fontSize:14, color:T.ink, outline:"none" };

  return (
    <div style={{ minHeight:"100vh", position:"relative", overflow:"hidden", background:NIGHT_BG }}>
      <NightSky/>
      <PageNav onBack={onBack} title="Messages" menuItems={menuItems}/>
      <div style={{ position:"relative", zIndex:1, maxWidth:680, margin:"0 auto", padding:"40px 24px 80px" }}>
        <div className="fade-up" style={{ marginBottom:32 }}>
          <SectionLabel light>Plan ahead</SectionLabel>
          <DisplayTitle light style={{ fontFamily:"'Cinzel Decorative','Playfair Display', serif", fontSize:"clamp(24px,4.4vw,32px)" }}>{editing ? "Edit Your Message" : "Schedule a Message"}</DisplayTitle>
        </div>

        {getEffectivePlan(profile) === "free" && (
          <div style={{ marginBottom:28 }}>
            <UpgradePrompt state={trialState(profile)} onUpgrade={onGoToBilling}/>
          </div>
        )}

        <div className="fade-up-1" style={{ display:"flex", alignItems:"center", marginBottom:32 }}>
          {STEPS.map((s,i) => {
            const num=i+1, done=step>num, active=step===num;
            return (
              <div key={s} style={{ display:"flex", alignItems:"center", flex: i<2 ? 1 : "none" }}>
                <div style={{ display:"flex", flexDirection:"column", alignItems:"center", gap:6 }}>
                  <div style={{ width:32, height:32, borderRadius:"50%", background: done?T.success:active?T.gold:"rgba(255,255,255,0.08)", border:`2px solid ${done?T.success:active?T.gold:"rgba(232,201,122,0.28)"}`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:13, fontWeight:700, color: done||active?"#20140a":"rgba(244,238,226,0.6)" }}>{done?"✓":num}</div>
                  <span style={{ fontSize:11, color:active?T.goldLight:"rgba(244,238,226,0.55)", fontWeight:active?600:400 }}>{s}</span>
                </div>
                {i<2 && <div style={{ flex:1, height:2, background: done?T.success:"rgba(201,147,58,0.15)", margin:"0 8px", marginBottom:20 }}/>}
              </div>
            );
          })}
        </div>

        {step===1 && (
          <div style={{ animation:"fadeUp 0.35s ease" }}>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:18, fontWeight:700, color:T.warmWhite, marginBottom:16 }}>Who is sending this message?</h3>
            {characters.length === 0 ? (
              <div style={{ display:"flex", alignItems:"center", justifyContent:"center", gap:10, padding:"40px 24px", color:"rgba(244,238,226,0.6)", fontFamily:"'Lora',serif", fontSize:14 }}>
                <Spinner color={T.gold} track="rgba(201,147,58,0.25)"/> Summoning the characters ✨
              </div>
            ) : (
            <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12 }}>
              {characters.map(char => {
                const locked = isLocked(char);
                return (
                <button key={char.id} onClick={() => { if (locked) { onGoToBilling(); return; } setReplacing(null); setSelectedChar(char); setStep(2); }} style={{ position:"relative", padding:"22px 18px", borderRadius:16, textAlign:"center", cursor:"pointer", border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", background:T.warmWhite, transition:"all 0.2s" }}
                  onMouseEnter={e => e.currentTarget.style.borderColor=T.gold}
                  onMouseLeave={e => e.currentTarget.style.borderColor="rgba(201,147,58,0.5)"}
                >
                  {locked && <div style={{ position:"absolute", top:8, right:8, background:T.gold, color:T.midnight, fontSize:9, fontWeight:700, padding:"2px 6px", borderRadius:100 }}>UPGRADE</div>}
                  <EmojiBadge emoji={char.emoji} size={56} soft={locked} style={{ display:"flex", margin:"0 auto 10px" }}/>
                  <div style={{ fontSize:14, fontWeight:600, color:T.ink }}>{char.name}</div>
                </button>
                );
              })}
            </div>
            )}
          </div>
        )}

        {step===2 && selectedChar && (
          <div style={{ animation:"fadeUp 0.35s ease" }}>
            <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:20 }}>
              <EmojiBadge emoji={selectedChar.emoji} size={44}/>
              <div>
                <div style={{ fontSize:15, fontWeight:600, color:T.warmWhite }}>Message from {selectedChar.name}</div>
                <div style={{ fontSize:13, color:"rgba(244,238,226,0.55)" }}>To: your phone</div>
              </div>
            </div>
            <TemplateChips dark plan={plan} slug={selectedChar.slug} childName={selectedChild?.name} onPick={setMsgText} onUpgrade={onGoToBilling}/>
            <ScriptChips dark plan={plan} scripts={scripts} charId={selectedChar.id} childName={selectedChild?.name} onPick={setMsgText} onUpgrade={onGoToBilling}/>
            <textarea value={msgText} onChange={e => setMsgText(e.target.value)} placeholder={`Write your message as ${selectedChar.name}…`} rows={5}
              style={{ width:"100%", padding:14, borderRadius:12, border:"1.5px solid rgba(201,147,58,0.2)", fontSize:14, color:T.ink, background:T.warmWhite, resize:"vertical", fontFamily:"'Lora',serif", lineHeight:1.65, outline:"none" }}/>
            <div style={{ fontSize:12, color:"rgba(244,238,226,0.55)", textAlign:"right", marginTop:5 }}>{characterIntro(selectedChar).length + msgText.length}/320</div>
            {selectedChar.parent_id && (
              <div style={{ marginTop:4, fontSize:12, color:"rgba(244,238,226,0.6)", lineHeight:1.6 }}>
                Your message will start with: <strong style={{ color:T.warmWhite }}>{characterIntro(selectedChar)}</strong>
              </div>
            )}
            <SaveScript dark session={session} plan={plan} scripts={scripts} text={msgText} charId={selectedChar.id} childName={selectedChild?.name} onSaved={reloadScripts} setToast={setToast} onUpgrade={onGoToBilling}/>
            {editing ? (
              <>
                <div style={{ fontSize:13, color:"rgba(244,238,226,0.75)", marginTop:16 }}>
                  📅 Sends {new Date(`${schedDate}T12:00:00`).toLocaleDateString()} at {clockTime(new Date(`${schedDate}T${schedTime || "00:00"}`))}
                </div>
                <div style={{ display:"flex", flexWrap:"wrap", gap:10, marginTop:12 }}>
                  <Btn onClick={scheduleMessage} disabled={!msgText.trim() || !schedDate || !schedTime} loading={saving}>✦ Save changes</Btn>
                  <Btn variant="outline" onClick={() => setStep(3)} disabled={!msgText.trim()}>Change date or time →</Btn>
                  <Btn variant="outline" onClick={stopEdit}>Cancel</Btn>
                </div>
              </>
            ) : (
            <div style={{ display:"flex", gap:10, marginTop:16 }}>
              <Btn onClick={() => setStep(3)} disabled={!msgText.trim()}>Next: Set delivery time →</Btn>
              <Btn variant="outline" onClick={() => setStep(1)}>← Back</Btn>
            </div>
            )}
          </div>
        )}

        {step===3 && (
          <div style={{ animation:"fadeUp 0.35s ease" }}>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:18, fontWeight:700, color:T.warmWhite, marginBottom:20 }}>When should it arrive on your phone?</h3>
            <Card dark style={{ marginBottom:16 }}>
              <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit, minmax(165px, 1fr))", gap:16 }}>
                <div>
                  <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:6 }}>Date</label>
                  <div style={dateBox}>
                    <input type="date" value={schedDate} onChange={e => setSchedDate(e.target.value)} min={localDateStr()} style={dateInput}/>
                  </div>
                </div>
                <div>
                  <label style={{ fontSize:13, fontWeight:500, color:T.body, display:"block", marginBottom:6 }}>Time</label>
                  <div style={dateBox}>
                    <input type="time" value={schedTime} onChange={e => setSchedTime(e.target.value)} style={dateInput}/>
                  </div>
                </div>
              </div>
              <div style={{ marginTop:16 }}>
                <div style={{ fontSize:12, color:T.muted, fontWeight:500, marginBottom:8 }}>Quick occasions:</div>
                <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                  {[{ label:"🎄 Christmas Eve", date:nextOccasion(y => `${y}-12-24`, "20:00"), time:"20:00" },{ label:"🥚 Easter", date:nextOccasion(easterDate, "07:30"), time:"07:30" },{ label:"🌙 Tonight", date:localDateStr(), time:"20:00" },].map(s => (
                    <button key={s.label} onClick={() => { setSchedDate(s.date); setSchedTime(s.time); }} style={{ fontSize:12, padding:"6px 13px", borderRadius:100, border:"1px solid rgba(201,147,58,0.25)", background:T.parchment, color:T.body, cursor:"pointer" }}>{s.label}</button>
                  ))}
                </div>
              </div>
            </Card>
            {schedDate && (
              <div style={{ padding:"14px 18px", borderRadius:12, marginBottom:16, background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", display:"flex", gap:12, alignItems:"center", animation:"fadeUp 0.2s ease" }}>
                <EmojiBadge emoji={selectedChar?.emoji} size={38}/>
                <div>
                  <div style={{ fontSize:13, fontWeight:600, color:T.ink }}>{selectedChar?.name} → Your phone</div>
                  <div style={{ fontSize:12, color:T.muted }}>Scheduled for {new Date(`${schedDate}T12:00:00`).toLocaleDateString("en-US",{weekday:"long",month:"long",day:"numeric",year:"numeric"})} at {clockTime(new Date(`${schedDate}T${schedTime || "00:00"}`))}</div>
                </div>
              </div>
            )}
            {schedDate && selectedChar && !isLocked(selectedChar) && !canScheduleAt(profile, selectedChar, new Date(`${schedDate}T${schedTime || "00:00"}`)) && (
              <PlanWarning char={selectedChar} onUpgrade={onGoToBilling} style={{ marginBottom:16 }}
                text={`Your free trial ends before then. You can still schedule this, but it will only send if you have a plan that includes ${selectedChar.name}.`}/>
            )}
            <div style={{ display:"flex", gap:10 }}>
              <Btn onClick={scheduleMessage} disabled={!schedDate || !schedTime} loading={saving}>✦ {editing ? "Save changes" : "Schedule Message"}</Btn>
              <Btn variant="outline" onClick={() => setStep(2)}>← Back</Btn>
            </div>
          </div>
        )}

        {upcoming.length > 0 && (
          <div style={{ marginTop:48 }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:16 }}>
              <div><SectionLabel light>On Deck</SectionLabel><h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:18, fontWeight:700, color:T.warmWhite }}>Scheduled messages</h3></div>
              <span style={{ fontSize:12, color:"rgba(244,238,226,0.55)" }}>{upcoming.length} queued</span>
            </div>
            {upcoming.map((msg,i) => {
              const due = new Date(msg.scheduled_for);
              const archived = isArchived(msg.characters);
              const warn = !canScheduleAt(profile, msg.characters, due);
              const char = characters.find(c => c.id === msg.character_id); // missing if archived
              return (
              <div key={msg.id} style={{ background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:14, padding:"14px 16px", marginBottom:10, animation:`fadeUp 0.4s ${i*0.07}s ease both` }}>
                <div style={{ display:"flex", alignItems:"center", gap:14 }}>
                <EmojiBadge emoji={msg.characters?.emoji} size={42}/>
                <div style={{ flex:1, minWidth:0 }}>
                  <div style={{ fontSize:14, fontWeight:600, color:T.ink, marginBottom:3 }}>{msg.characters?.name}</div>
                  <div style={{ fontSize:13, color:T.muted, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{msg.body}</div>
                </div>
                <div style={{ textAlign:"right", flexShrink:0 }}>
                  <div style={{ fontSize:12, color:T.gold, fontWeight:500 }}>📅 {new Date(msg.scheduled_for).toLocaleDateString()}</div>
                  <div style={{ fontSize:11, color:T.muted, marginTop:2 }}>{clockTime(new Date(msg.scheduled_for))}</div>
                </div>
                <button aria-label="Cancel this message" onClick={() => setDeleteId(msg.id)} style={{ background:"none", border:"none", cursor:"pointer", color:T.muted, fontSize:16, padding:4, flexShrink:0 }}
                  onMouseEnter={e => e.currentTarget.style.color=T.danger}
                  onMouseLeave={e => e.currentTarget.style.color=T.muted}
                >✕</button>
                </div>
                {char && !isLocked(char) && (
                  <Btn variant="outline" small onClick={() => startEdit(msg, char)} disabled={editing?.id === msg.id} style={{ marginTop:12 }}>{editing?.id === msg.id ? "Editing above" : "✏️ Edit"}</Btn>
                )}
                {archived && !isLocked(msg.characters) ? (
                  <ArchivedWarning char={msg.characters} full={customFull} loading={bringingBack === msg.character_id} style={{ marginTop:12 }}
                    onBringBack={() => bringBack(msg.character_id, msg.characters)}
                    text={`This won't send because ${msg.characters.name} is archived. Bring them back before it's due and it will.`}/>
                ) : warn && (
                  <PlanWarning char={msg.characters} onUpgrade={onGoToBilling} style={{ marginTop:12 }}
                    text={archived
                      ? `This won't send: ${msg.characters.name} is archived and comes with Premium. Upgrade, then bring them back.`
                      : canScheduleAt(profile, msg.characters, new Date())
                      ? "Your free trial ends before this is due, so it won't send. Choose a plan before then and it will."
                      : `This won't send: ${msg.characters?.name} isn't in your current plan. Upgrade before it's due and it will.`}/>
                )}
              </div>
              );
            })}
          </div>
        )}
        {unsent.length > 0 && (
          <div style={{ marginTop:48 }}>
            <SectionLabel light>Saved for you</SectionLabel>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:18, fontWeight:700, color:T.warmWhite, marginBottom:16 }}>Didn't send</h3>
            {unsent.map(msg => {
              const locked = isLocked(msg.characters);
              const char = characters.find(c => c.id === msg.character_id); // missing if archived
              return (
                <div key={msg.id} style={{ background:T.warmWhite, border:"2px solid rgba(201,147,58,0.5)", boxShadow:"0 8px 24px rgba(0,0,0,0.3)", borderRadius:14, padding:"14px 16px", marginBottom:10 }}>
                  <div style={{ display:"flex", alignItems:"center", gap:14 }}>
                    <EmojiBadge emoji={msg.characters?.emoji} size={42}/>
                    <div style={{ flex:1, minWidth:0 }}>
                      <div style={{ fontSize:14, fontWeight:600, color:T.ink, marginBottom:3 }}>{msg.characters?.name}</div>
                      <div style={{ fontSize:12, color:T.muted }}>Was due {new Date(msg.scheduled_for).toLocaleDateString()}</div>
                    </div>
                  </div>
                  <p style={{ fontSize:13, color:T.body, lineHeight:1.6, margin:"10px 0 12px", overflowWrap:"anywhere" }}>{msg.body}</p>
                  {locked ? (
                    <PlanWarning char={msg.characters} onUpgrade={onGoToBilling}
                      text={isArchived(msg.characters)
                        ? `This didn't send. ${msg.characters.name} is archived and comes with Premium. Upgrade, then bring them back.`
                        : `This didn't send because your plan didn't include ${msg.characters?.name}. Upgrade, then pick a new time.`}/>
                  ) : char ? (
                    <Btn small onClick={() => pickNewTime(msg, char)} style={{ marginRight:10 }}>📅 Pick a new time</Btn>
                  ) : isArchived(msg.characters) ? (
                    <ArchivedWarning char={msg.characters} full={customFull} loading={bringingBack === msg.character_id}
                      onBringBack={() => bringBack(msg.character_id, msg.characters)}
                      text={`This didn't send because ${msg.characters.name} is archived. Bring them back, then pick a new time.`}/>
                  ) : (
                    <p style={{ fontSize:13, color:T.muted }}>This character isn't available any more.</p>
                  )}
                  <Btn variant="danger" small onClick={() => setDeleteId(msg.id)} style={{ marginTop:10 }}>Delete</Btn>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {deleteId && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, padding:24 }} onClick={() => setDeleteId(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.warmWhite, borderRadius:20, padding:32, maxWidth:360, width:"100%", textAlign:"center", animation:"fadeUp 0.3s ease" }}>
            <div style={{ fontSize:32, marginBottom:12 }}>📅</div>
            <h3 style={{ fontFamily:"'Playfair Display',serif", fontSize:20, color:T.ink, marginBottom:10 }}>{unsent.some(m => m.id === deleteId) ? "Delete" : "Cancel"} this message?</h3>
            <p style={{ fontSize:14, color:T.muted, lineHeight:1.7, marginBottom:22 }}>This message will be permanently removed.</p>
            <div style={{ display:"flex", gap:10, justifyContent:"center" }}>
              <Btn variant="danger" onClick={() => cancelScheduled(deleteId)}>Yes, {unsent.some(m => m.id === deleteId) ? "delete" : "cancel"} it</Btn>
              <Btn onClick={() => setDeleteId(null)}>Keep it</Btn>
            </div>
          </div>
        </div>
      )}

      <Footer menuItems={menuItems} dark/>
      {toast && <Toast message={toast} onDone={() => setToast(null)}/>}
    </div>
  );
}

/* ══════════════════════════════════════
   TEMPLATES
══════════════════════════════════════ */
// `plan` is the lowest plan that gets a template. Basic: 3 each for Santa and the Tooth
// Fairy (6). Standard and the trial: 20. Premium: all 34. The $0.99 message gets Basic's.
const TEMPLATES = {
  santa: [
    { plan:"basic", title:"Nice list", body:"Ho ho ho, {child}! 🎅 Your name is glowing on the nice list this year. See you Christmas Eve! 🎄" },
    { plan:"basic", title:"Elf report", body:"A little elf told me you have been extra helpful lately, {child}. That goes straight to the top of my list! ⭐" },
    { plan:"basic", title:"Letter received", body:"I received your letter, {child}! The elves are already working on it. Keep being wonderful! 🎁" },
    { plan:"standard", title:"Christmas Eve", body:"Ho ho ho, {child}! 🎅 The sleigh is packed and the reindeer are ready. Now I just need you fast asleep. See you soon! 🎄" },
    { plan:"standard", title:"Christmas morning", body:"Merry Christmas, {child}! 🎄 Your home was so full of love last night, I almost stayed for breakfast! 🎅" },
    { plan:"standard", title:"Thanks for the snack", body:"Thank you for the snack, {child}! 🍪 It was just what I needed on a busy night. The reindeer say thank you too! 🦌" },
    { plan:"standard", title:"Bedtime", body:"The North Pole is getting quiet, {child}. 🌙 The elves are brushing their teeth and climbing into bed. Your turn! Sweet dreams! 🎅" },
    { plan:"standard", title:"Kindness", body:"My elves saw you being kind, {child}! 🌟 Kindness is my favorite kind of magic. Keep sharing it! 🎅" },
    { plan:"premium", title:"Birthday", body:"Ho ho ho! Happy birthday, {child}! 🎂 The elves are singing to you, and one of them is very loud. Have a magical day! 🎅" },
    { plan:"premium", title:"Hard day", body:"Everyone has a hard day sometimes, {child}. 💛 Even my elves! Tomorrow is a brand new start, and I believe in you. 🎅" },
    { plan:"premium", title:"Be brave", body:"Rudolph was nervous before his first big flight, {child}. 🦌 He took a deep breath and did it anyway. You can do brave things too! ⭐" },
    { plan:"premium", title:"Summer hello", body:"Ho ho ho, {child}! ☀️ The reindeer are on vacation and I am practicing my cannonball. Have a wonderful summer! 🎅" },
  ],
  tooth_fairy: [
    { plan:"basic", title:"Lost a tooth", body:"Hello {child}! 🧚‍♀️ Word reached me that a very brave child lost a tooth tonight. I am on my way — expect some sparkle by morning! 💫" },
    { plan:"basic", title:"Beautiful tooth", body:"Oh my, {child} — what a beautiful tooth! I will add it to my collection. A little something will be waiting for you. ✨" },
    { plan:"basic", title:"Finest tooth", body:"{child}, I heard about your tooth! It was one of the finest I have collected all week. Sleep tight! 🌙" },
    { plan:"standard", title:"First tooth", body:"Your very first lost tooth, {child}! 🦷 I have waited years for this one. It is getting a special place in my castle. ✨" },
    { plan:"standard", title:"Wiggly tooth", body:"I hear there is a wiggly tooth at your house, {child}! 🦷 No rush. It will come out when it is ready, and so will I! 🧚‍♀️" },
    { plan:"standard", title:"Morning after", body:"Good morning, {child}! ☀️ I came by last night and you were sleeping so peacefully. Did you look under your pillow? 🧚‍♀️" },
    { plan:"standard", title:"Brush your teeth", body:"Quick fairy reminder, {child}! 🪥 Brush the tops, the backs and the ones way in the corners. Clean teeth sparkle the most! ✨" },
    { plan:"premium", title:"Can't find the tooth", body:"Lost your lost tooth, {child}! 🔍 Do not worry, it happens more than you think. Leave me a little note under your pillow instead. 💌" },
    { plan:"premium", title:"Running late", body:"I am so sorry, {child}! 🧚‍♀️ So many teeth last night, and my wings got tired. You are first on my list tonight. 💫" },
    { plan:"premium", title:"Dentist visit", body:"I heard you are visiting the dentist, {child}! 🦷 Dentists are good friends of mine. Open wide and show off that smile! ✨" },
    { plan:"premium", title:"Sleeping away from home", body:"Not in your own bed tonight, {child}! 🗺️ That is okay. My fairy map always knows which pillow is yours. Sleep tight! 🌙" },
    { plan:"premium", title:"New tooth", body:"Look at that, {child}! ✨ A brand new grown-up tooth is coming in. This one is yours to keep, so take good care of it! 🧚‍♀️" },
  ],
  easter_bunny: [
    { plan:"basic", title:"Planning Easter", body:"Hippity hoppity, {child}! 🐰 I am already planning something special for Easter. Keep your eyes peeled! 🥚" },
    { plan:"basic", title:"Something hidden", body:"Psst, {child} — I hid something extra special in a spot only you would think to look. Happy hunting! 🌸" },
    { plan:"basic", title:"Kindness", body:"{child}, the meadow grapevine tells me you have been very kind lately. That means extra treats this year! 🌷" },
    { plan:"standard", title:"Night before Easter", body:"The baskets are packed, {child}! 🧺 I have a lot of hopping to do tonight. Close your eyes and I will be there before sunrise. 🐰" },
    { plan:"standard", title:"Easter morning", body:"Happy Easter, {child}! 🐣 I hopped through while you were sleeping. Look high, look low, and check behind something green! 🥚" },
    { plan:"premium", title:"Thanks for the carrots", body:"Thank you for the carrots, {child}! 🥕 Crunchy, sweet and just what a tired bunny needed. You are very thoughtful! 🐰" },
    { plan:"premium", title:"Coloring eggs", body:"I hear you are coloring eggs, {child}! 🎨 Make one as silly as you can. Silly eggs are my favorite. 🥚" },
    { plan:"premium", title:"Rainy Easter", body:"A little rain can't stop this bunny, {child}! ☔ I found some very dry hiding spots inside. Happy hunting! 🐰" },
    { plan:"premium", title:"Hello spring", body:"Spring is here, {child}! 🌷 The flowers are waking up and so am I. Go outside and see what is blooming today! 🐰" },
    { plan:"premium", title:"After Easter", body:"What a wonderful Easter, {child}! 🌸 My paws are tired and my heart is full. I am off for a long nap. See you next spring! 🐰" },
  ],
  // Also used for a person's own characters, which are Premium already.
  mms_network: [
    { plan:"basic", title:"Magic on its way", body:"A message of magic is on its way to you, {child}. Believe in the wonder around you. ✨" },
    { plan:"basic", title:"Proud of you", body:"Hello {child}! I have been watching, and I am so proud of the person you are becoming. 🌟" },
  ],
};

// The "Quick templates" buttons on the dashboard composer and the schedule screen
// (`dark` = on the night-sky background), plus one line if a higher plan has more.
function TemplateChips({ plan, slug, childName, onPick, onUpgrade, dark=false }) {
  const all = TEMPLATES[slug] || TEMPLATES.mms_network;
  const rank = Math.max(PLAN_RANK[plan] || 0, PLAN_RANK.basic);
  const locked = all.filter(t => PLAN_RANK[t.plan] > rank);
  return (
    <div style={{ marginBottom:14 }}>
      <div style={{ fontSize:12, color: dark ? "rgba(244,238,226,0.6)" : T.muted, marginBottom:8, fontWeight:500 }}>Quick templates:</div>
      <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
        {all.filter(t => !locked.includes(t)).map(t => (
          <button key={t.title} onClick={() => onPick(fillChild(t.body, childName))} style={{
            fontSize:12, padding:"6px 12px", borderRadius:100, border:"1px solid rgba(201,147,58,0.25)",
            background:T.parchment, color:T.body, cursor:"pointer",
          }}>{t.title}</button>
        ))}
      </div>
      {locked.length > 0 && (
        <button onClick={onUpgrade} style={{ background:"none", border:"none", padding:"8px 0 0", cursor:"pointer", fontSize:12, color: dark ? T.goldLight : T.muted, textDecoration:"underline" }}>
          🔒 More templates come with {locked.some(t => t.plan === "standard") ? "Standard" : "Premium"}
        </button>
      )}
    </div>
  );
}

function getOhCrapTemplate(btnId, childName) {
  const t = {
    tooth_emergency: `Hello ${childName}! 🧚 Word just reached me that a very brave little one lost a tooth tonight — and what a beauty it is! My flight path is completely jammed this evening, but a tooth this special cannot be missed. Tuck it safely under your pillow and I'll be there tomorrow night, before morning light. Sweet dreams! 💫`,
    santa_watching:  `Ho ho ho, ${childName}! 🎅 A little elf just sent me a message about what is happening at your house right now. Remember — I see everything, and the nice list is still open. Sweet dreams! ⭐`,
    bunny_alert:     `Hippity hoppity, ${childName}! 🐰 Word reached my burrow that you're looking for me — and oh dear, I've hopped a little off course this morning! But don't you worry: I'm bounding your way right now, and your basket will be prepped and ready this afternoon. Keep your eyes peeled! 🥚🌸`,
    wishlist:        `Ho ho ho, ${childName}! 🎅 Great news from the North Pole — your wish list arrived safely in my mailroom just a little while ago! Mrs. Claus has already logged it in the Big Book and I have had a chance to look it over myself. The elves are taking notes as we speak. Keep being wonderful and we will take care of the rest! ⭐🎄`,
  };
  return t[btnId] || `A little magic is coming your way, ${childName}! ✨`;
}

// Accounts created before this (midnight US Central, Dec 6 2026) only fire
// signup_completed through the old mm_signup_pending note, so old users don't all fire at once.
const SIGNUP_TRACKING_START = Date.parse("2026-12-06T06:00:00Z");

/* ══════════════════════════════════════
   ROOT APP
══════════════════════════════════════ */
export default function App() {
  const [session, setSession]   = useState(null);
  const [profile, setProfile]   = useState(null);
  const [screen, setScreen]     = useState("auth");
  const [loading, setLoading]   = useState(true);
  const [prevScreen, setPrevScreen] = useState("dashboard");
  const [redeemOpen, setRedeemOpen]         = useState(false);
  const [showConsentOverlay, setShowConsentOverlay] = useState(false);
  const [consentChecked, setConsentChecked]         = useState(false);
  const [codeInput, setCodeInput]           = useState("");
  const [codeLoading, setCodeLoading]       = useState(false);
  const [codeError, setCodeError]           = useState(null);
  const [redeemToast, setRedeemToast]       = useState(null);
  const [recovering, setRecovering]         = useState(isRecoveryLink);

  function goTo(s) {
    setPrevScreen(screen);
    setScreen(s);
  }

  useEffect(() => { window.scrollTo(0, 0); }, [screen]);

  useEffect(() => {
    const ref = new URLSearchParams(window.location.search).get("ref");
    if (ref) localStorage.setItem("mm_ref_code", ref.trim().toUpperCase());
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      if (session) {
        _signupIntent = false; // already signed in; the CTA's signup intent no longer applies
        loadProfile(session.user.id);
      } else {
        setLoading(false);
      }
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (_event === "SIGNED_OUT") { analytics.resetIdentity(); setRecovering(false); }
      if (_event === "PASSWORD_RECOVERY") setRecovering(true);
      setSession(session);
      if (session) {
        _signupIntent = false; // an active session means the auth screen won't show; drop any pending CTA intent
        loadProfile(session.user.id);
      } else {
        setProfile(null);
        setScreen("auth");
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  // HeyCatch identity: runs when the signed-in user or their plan changes.
  // Email and name are deliberately not sent (pending a privacy policy decision).
  const signupTrackedFor = useRef(null); // user id already sent signup_completed in this tab
  useEffect(() => {
    const user = session?.user;
    if (!user || profile?.id !== user.id) return;
    analytics.setIdentity(user.id, { plan: profile.plan || "free" }, { signup_date: user.created_at });

    // signup_completed fires once per user, on any device. Two ways to qualify:
    // the note this browser saved at signup, or a confirmed account created on or
    // after SIGNUP_TRACKING_START. Both lead to the one trackEvent below, and the
    // signup_tracked flag saved on the account stops it from ever firing again.
    let pendingNote = false;
    try {
      pendingNote = localStorage.getItem("mm_signup_pending") === user.id;
      if (pendingNote) localStorage.removeItem("mm_signup_pending");
    } catch (_) {}
    const newConfirmed = !!user.email_confirmed_at && Date.parse(user.created_at) >= SIGNUP_TRACKING_START;

    if (user.user_metadata?.signup_tracked === true || signupTrackedFor.current === user.id) return;
    if (!pendingNote && !newConfirmed) return;

    signupTrackedFor.current = user.id;
    analytics.trackEvent("signup_completed");
    // Not awaited: a failed save must never break the app (worst case: one repeat on a later login).
    supabase.auth.updateUser({ data: { signup_tracked: true } })
      .then(({ error }) => { if (error) console.warn("signup_tracked save failed:", error.message); })
      .catch(() => {});
  }, [session?.user?.id, profile?.id, profile?.plan]);

  // Quietly re-reads the profile (no login event), e.g. after a send or a payment.
  async function refreshProfile() {
    if (!session?.user?.id) return;
    const { data } = await supabase.from("profiles").select("*").eq("id", session.user.id).single();
    if (data) setProfile(data);
  }

  // Coming back from Stripe checkout: the payment reaches us a moment later, so check again a few times.
  useEffect(() => {
    if (!session || loading) return;
    const q = new URLSearchParams(window.location.search);
    const result = q.get("checkout");
    if (result !== "success" && result !== "cancelled") return;
    window.history.replaceState({}, "", window.location.pathname);
    if (result === "cancelled") { setRedeemToast("No problem, you weren't charged."); return; }
    setRedeemToast("✨ Thank you! Your plan is updating…");
    [2000, 6000, 12000].forEach(ms => setTimeout(refreshProfile, ms));
  }, [session, loading]);

  async function loadProfile(userId) {
    const { data } = await supabase.from("profiles").select("*").eq("id", userId).single();
    setProfile(data);
    logEvent(userId, "login");
    if (!data?.phone_number) {
      setScreen("setup");
    } else if (data?.is_suspended) {
      setScreen("suspended");
    } else {
      setScreen(_goTarget || "dashboard");
      // Loading can run twice at startup, so forget the target a little later.
      if (_goTarget) setTimeout(() => { _goTarget = null; }, 5000);
      if (!localStorage.getItem("mm_sms_consent_v1")) {
        setShowConsentOverlay(true);
      }
    }
    setLoading(false);
  }

  async function handleConsentAgree() {
    localStorage.setItem("mm_sms_consent_v1", "true");
    if (session?.user?.id) {
      await supabase.from("profiles")
        .update({ sms_consent_at: new Date().toISOString() })
        .eq("id", session.user.id);
      logEvent(session.user.id, "sms_consent_given", { method: "returning_user_overlay" });
    }
    setShowConsentOverlay(false);
    setConsentChecked(false);
  }

  async function handleLogout() {
    await supabase.auth.signOut();
  }

  const navMenuItems = session ? [
    { label:"👤 My Account", action: () => goTo("account") },
    { label:"👨‍👩‍👧 Profiles",  action: () => goTo("profiles") },
    { label:"📅 Schedule",  action: () => goTo("schedule") },
    { label:"🕰 History",   action: () => goTo("history") },
    { label:"⭐ Plan",      action: () => goTo("billing") },
    { label:"✨ About",     action: () => goTo("about") },
    { label:"📜 Terms",     action: () => goTo("terms") },
    { label:"🔒 Privacy",   action: () => goTo("privacy") },
    { label:"Log out",     action: handleLogout },
  ] : [];

  useEffect(() => {
    if (redeemOpen) {
      setCodeInput("");
      setCodeError(null);
    }
  }, [redeemOpen]);

  async function redeemCode() {
    const code = codeInput.trim().toUpperCase();
    if (!code) return;
    setCodeLoading(true);
    setCodeError(null);
    try {
      const { data: result, error } = await supabase.rpc("redeem_invite_code", {
        p_code: code,
        p_user_id: session.user.id,
      });
      if (error) throw error;
      if (result === "invalid")   { setCodeError("That code doesn't look right — double-check and try again."); return; }
      if (result === "already_used") { setCodeError("Your account has already used an invite code. It's one per account."); return; }
      if (result === "exhausted") { setCodeError("That code has already been fully redeemed. Reach out if you think this is a mistake."); return; }
      if (result === "expired")   { setCodeError("That code has expired. Reach out if you need a fresh one."); return; }
      const firstName = (profile?.full_name || session?.user?.email || "").split(" ")[0];
      callFunction("send-welcome-email", {
        first_name: firstName,
        email: session.user.email,
      }).catch(() => {});
      setRedeemToast(`✨ Welcome to ${result.charAt(0).toUpperCase() + result.slice(1)}! Refreshing…`);
      setTimeout(() => window.location.reload(), 1600);
    } catch (err) {
      setCodeError("Something went wrong — try again in a moment.");
    } finally {
      setCodeLoading(false);
    }
  }

  if (loading) return (
    <>
      <FontLink/>
      <style>{G}</style>
      <LoadingScreen/>
    </>
  );

  if (recovering && session) return (
    <>
      <FontLink/>
      <style>{G}</style>
      <NewPasswordScreen onDone={() => setRecovering(false)} onCancel={handleLogout}/>
    </>
  );

  return (
    <>
      <FontLink/>
      <style>{G}</style>

      {/* ── Global banner (free users only). In the page flow, not fixed: its text wraps to
          different heights on phones, and a fixed banner covered the menu and Back buttons. ── */}
      {session && profile && (profile.plan === "free" || !profile.plan) && screen !== "auth" && screen !== "setup" && (
        <div style={{ background:T.navy, borderBottom:`1px solid rgba(201,147,58,0.3)`, color:"rgba(255,255,255,0.75)", fontSize:13, fontFamily:"'DM Sans',sans-serif", textAlign:"center", padding:"9px 16px", display:"flex", alignItems:"center", justifyContent:"center", gap:6, lineHeight:1.4, flexWrap:"wrap" }}>
          {TEST_MODE
            ? "Preview mode — no real SMS is sent yet."
            : trialState(profile) === "active"
              ? `✨ ${trialDaysLeft(profile)} ${trialDaysLeft(profile) === 1 ? "day" : "days"} left in your free trial — full magic unlocked.`
              : "✨ Your free trial has ended — pick a plan to keep the magic going."
          }{" "}
          <span
            onClick={() => setRedeemOpen(true)}
            style={{ color:"#e8b96a", fontWeight:700, textDecoration:"underline", letterSpacing:"0.02em", cursor:"pointer", whiteSpace:"nowrap" }}
          >Have an invite code? Redeem it here.</span>
        </div>
      )}

      {/* ── Global redeem-code modal ── */}
      {redeemOpen && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.82)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:300, padding:24 }} onClick={() => setRedeemOpen(false)}>
          <div onClick={e => e.stopPropagation()} style={{ background:T.midnight, border:`1.5px solid rgba(201,147,58,0.3)`, borderRadius:24, padding:"40px 32px", maxWidth:420, width:"100%", animation:"fadeUp 0.35s ease", boxShadow:"0 24px 64px rgba(0,0,0,0.4)" }}>
            <div style={{ fontSize:44, textAlign:"center", marginBottom:18 }}>🎟️</div>
            <h2 style={{ fontFamily:"'Playfair Display',serif", fontSize:22, fontWeight:700, color:T.warmWhite, marginBottom:12, lineHeight:1.3, textAlign:"center" }}>
              Have an invite code?
            </h2>
            <p style={{ fontFamily:"'Lora',serif", fontSize:14, color:"rgba(255,255,255,0.72)", lineHeight:1.8, marginBottom:24, textAlign:"center" }}>
              That's your key to extra magic. Enter it below to extend your free trial right now — no waiting.
            </p>
            <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
              <div style={{ display:"flex", gap:8 }}>
                <input
                  type="text"
                  value={codeInput}
                  onChange={e => { setCodeInput(e.target.value.toUpperCase()); setCodeError(null); }}
                  onKeyDown={e => e.key === "Enter" && redeemCode()}
                  placeholder="ENTER CODE"
                  style={{ flex:1, padding:"11px 14px", borderRadius:8, border:`1.5px solid rgba(201,147,58,0.3)`, background:"rgba(255,255,255,0.06)", color:T.warmWhite, fontSize:14, fontFamily:"'DM Sans',sans-serif", letterSpacing:"0.08em", outline:"none" }}
                />
                <button
                  onClick={redeemCode}
                  disabled={!codeInput.trim() || codeLoading}
                  style={{ padding:"11px 16px", borderRadius:8, background: codeInput.trim() ? T.gold : "rgba(201,147,58,0.15)", color: codeInput.trim() ? T.midnight : "rgba(201,147,58,0.4)", border:"none", fontSize:13, fontWeight:600, cursor: codeInput.trim() ? "pointer" : "default", fontFamily:"'DM Sans',sans-serif", display:"flex", alignItems:"center", gap:4, whiteSpace:"nowrap" }}
                >
                  {codeLoading ? <Spinner/> : "Redeem"}
                </button>
              </div>
              {codeError && <p style={{ fontSize:12, color:"#e8795a", fontFamily:"'Lora',serif", lineHeight:1.5 }}>{codeError}</p>}
              <button onClick={() => setRedeemOpen(false)} style={{ background:"none", border:"none", color:"rgba(255,255,255,0.35)", fontSize:13, cursor:"pointer", padding:"4px 0", fontFamily:"'DM Sans',sans-serif" }}>
                Never mind
              </button>
            </div>
          </div>
        </div>
      )}
      {redeemToast && <Toast message={redeemToast} ms={6000} onDone={() => setRedeemToast(null)}/>}

      {/* ── SMS consent overlay for returning users ── */}
      {showConsentOverlay && (
        <div style={{ position:"fixed", inset:0, background:"rgba(13,27,42,0.88)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:400, padding:24 }}>
          <div style={{ background:T.midnight, border:`1.5px solid rgba(201,147,58,0.3)`, borderRadius:24, padding:"40px 32px", maxWidth:420, width:"100%", animation:"fadeUp 0.35s ease", boxShadow:"0 24px 64px rgba(0,0,0,0.4)" }}>
            <div style={{ fontSize:44, textAlign:"center", marginBottom:18 }}>📱</div>
            <h2 style={{ fontFamily:"'Playfair Display',serif", fontSize:22, fontWeight:700, color:T.warmWhite, marginBottom:12, lineHeight:1.3, textAlign:"center" }}>
              A quick update
            </h2>
            <p style={{ fontFamily:"'Lora',serif", fontSize:14, color:"rgba(255,255,255,0.7)", lineHeight:1.8, marginBottom:24, textAlign:"center" }}>
              We've updated how we handle SMS consent. Please confirm you're happy to keep receiving messages.
            </p>
            <label style={{ display:"flex", gap:12, alignItems:"flex-start", cursor:"pointer", marginBottom:24 }}>
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={e => setConsentChecked(e.target.checked)}
                style={{ marginTop:3, accentColor:T.gold, width:16, height:16, flexShrink:0, cursor:"pointer" }}
              />
              <span style={{ fontSize:12, color:"rgba(255,255,255,0.55)", lineHeight:1.7 }}>
                I agree to receive recurring automated text messages from Mystical Messages to deliver the personalized holiday character messages I schedule (e.g., from Santa, the Tooth Fairy, or the Easter Bunny) at the number provided.
                Msg &amp; data rates may apply. Msg frequency varies. Reply STOP to cancel, HELP for help.{" "}
                <button type="button" onClick={() => { setShowConsentOverlay(false); goTo("terms"); }} style={{ background:"none", border:"none", padding:0, color:T.gold, fontSize:12, cursor:"pointer", textDecoration:"underline" }}>Terms of Service</button>
                {" · "}
                <button type="button" onClick={() => { setShowConsentOverlay(false); goTo("privacy"); }} style={{ background:"none", border:"none", padding:0, color:T.gold, fontSize:12, cursor:"pointer", textDecoration:"underline" }}>Privacy Policy</button>
              </span>
            </label>
            <button
              onClick={handleConsentAgree}
              disabled={!consentChecked}
              style={{ width:"100%", padding:"13px 0", borderRadius:8, background: consentChecked ? T.gold : "rgba(201,147,58,0.2)", color: consentChecked ? T.midnight : "rgba(201,147,58,0.4)", fontSize:14, fontWeight:600, border:"none", cursor: consentChecked ? "pointer" : "default", fontFamily:"'DM Sans',sans-serif", transition:"all 0.2s" }}
            >
              I agree — continue ✦
            </button>
          </div>
        </div>
      )}

      <div>

      {screen === "auth" && (
        <AuthScreen
          onGoToAbout={() => goTo("about")}
          onGoToTerms={() => goTo("terms")}
          onGoToPrivacy={() => goTo("privacy")}
        />
      )}

      {screen === "about" && (
        <AboutScreen onBack={() => setScreen(prevScreen)} menuItems={navMenuItems}/>
      )}

      {screen === "terms" && (
        <TermsScreen onBack={() => setScreen(prevScreen)} menuItems={navMenuItems}/>
      )}

      {screen === "privacy" && (
        <PrivacyScreen onBack={() => setScreen(prevScreen)} menuItems={navMenuItems}/>
      )}

      {screen === "suspended" && (
        <div style={{ minHeight:"100vh", background:T.midnight, display:"flex", alignItems:"center", justifyContent:"center", padding:24 }}>
          <div style={{ maxWidth:420, textAlign:"center" }}>
            <div style={{ fontSize:48, marginBottom:16 }}>🚫</div>
            <h2 style={{ fontFamily:"'Playfair Display',serif", fontSize:24, fontWeight:700, color:T.warmWhite, marginBottom:12 }}>Account suspended</h2>
            <p style={{ fontFamily:"'Lora',serif", fontSize:14, color:"rgba(255,255,255,0.6)", lineHeight:1.8, marginBottom:8 }}>
              {profile?.suspended_reason || "Your account has been suspended pending review for a content policy violation."}
            </p>
            <p style={{ fontSize:13, color:"rgba(255,255,255,0.4)", lineHeight:1.7 }}>
              To appeal, contact us at{" "}
              <a href="mailto:hello@mysticaltexts.com" style={{ color:T.gold }}>hello@mysticaltexts.com</a>.
            </p>
            <button onClick={handleLogout} style={{ marginTop:24, background:"transparent", border:`1px solid rgba(255,255,255,0.2)`, color:"rgba(255,255,255,0.5)", padding:"10px 24px", borderRadius:8, fontSize:13, cursor:"pointer", fontFamily:"'DM Sans',sans-serif" }}>
              Sign out
            </button>
          </div>
        </div>
      )}

      {screen === "setup" && session && (
        <SetupScreen
          user={session.user}
          onComplete={() => loadProfile(session.user.id)}
          onGoToTerms={() => goTo("terms")}
          onGoToPrivacy={() => goTo("privacy")}
        />
      )}

      {screen === "dashboard" && session && (
        <DashboardScreen
          session={session}
          profile={profile}
          onGoToBilling={()   => goTo("billing")}
          onGoToHistory={()   => goTo("history")}
          onGoToSchedule={()  => goTo("schedule")}
          onGoToProfiles={()  => goTo("profiles")}
          onGoToAbout={()     => goTo("about")}
          onGoToTerms={()     => goTo("terms")}
          onGoToPrivacy={()   => goTo("privacy")}
          onGoToAccount={()   => goTo("account")}
          onGoToReview={()    => goTo("review")}
          onLogout={handleLogout}
          onProfileUpdated={refreshProfile}
        />
      )}

      {screen === "account" && session && (
        <AccountScreen session={session} profile={profile} onBack={() => setScreen("dashboard")} menuItems={navMenuItems} onProfileUpdated={() => loadProfile(session.user.id)} onGoToBilling={() => goTo("billing")}/>
      )}

      {screen === "billing" && (
        <BillingScreen profile={profile} session={session} onBack={() => setScreen("dashboard")} onRedeemCode={() => setRedeemOpen(true)} menuItems={navMenuItems}/>
      )}

      {screen === "profiles" && session && (
        <ChildProfileScreen session={session} profile={profile} onGoToBilling={() => goTo("billing")} onBack={() => setScreen("dashboard")} menuItems={navMenuItems}/>
      )}

      {screen === "history" && session && (
        <HistoryScreen session={session} profile={profile} onGoToBilling={() => goTo("billing")} onBack={() => setScreen("dashboard")} menuItems={navMenuItems}/>
      )}

      {screen === "schedule" && session && (
        <ScheduleScreen session={session} profile={profile} onGoToBilling={() => goTo("billing")} onBack={() => setScreen("dashboard")} menuItems={navMenuItems}/>
      )}

      {screen === "review" && session && (
        <ReviewScreen onBack={() => setScreen("dashboard")} menuItems={navMenuItems}/>
      )}

      </div>
    </>
  );
}
