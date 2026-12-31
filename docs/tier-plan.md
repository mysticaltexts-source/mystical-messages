# Tier plan (target)

Saved Dec 4, 2026 at Melissa's request. These are the differences between plans as
stated on the pricing page before it was trimmed (commit 4b57be5). Goal: build the app
to enforce and deliver them, then restore them on /pricing.

| | Basic | Standard (Best value) | Premium |
|---|---|---|---|
| Monthly | $1.99 | $4.99 | $9.99 |
| Yearly | $19.99 | $44.99 | $74.99 |
| Characters | Santa, Tooth Fairy | Santa, Tooth Fairy, Easter Bunny | All three, plus your own |
| Templates | 6 | 20 | 34 |
| Scheduling | Basic | Advanced | Advanced |
| Child profiles | 1 | Multiple | Multiple |
| Oh-Crap!! Buttons | No | Yes | Yes |
| Message history | No | Yes | Yes |
| Build your own character | No | No | Yes |
| Saved message scripts | No | 10 | Unlimited |
| Priority support | No | No | Yes |

Free trial: everything in Standard for 14 days.

## Decisions that still apply
- Big three each text from their own number. Custom characters send from the shared
  Mystical Messages Network number and introduce themselves in the message.
- $0.99 single message: one message from Santa, the Tooth Fairy or the Easter Bunny.

## To define before building
- Advanced scheduling, agreed Dec 31, 2026, built one at a time in this order:
  1. Edit a scheduled message: every plan.
  2. Repeat every year (birthday, Christmas Eve): Standard and Premium.
  3. Holiday countdown, a short series set up in one go: Premium.

## Restore when built
- public/pricing/index.html (plan cards and comparison table)
- The in-app billing list in src/App.jsx still shows these claims today.

## Reminder: after templates and advanced scheduling are done
Melissa asked for this on Dec 31, 2026. Bring it up as soon as both are finished.
- [ ] Review the icons on the price cards and make sure each one represents what that
  tier offers. They are `public/badge-trial.png`, `badge-basic.png`, `badge-standard.png`
  and `badge-premium.png`, shown on the in-app billing screen (`BADGE_DATA` in `src/App.jsx`).
