# Sonu — sonu.org.uk

Booking website: customers browse treatments, create an account, book by postcode; staff manage areas and availability.
Node 22, no npm dependencies, SQLite storage. `npm start` → http://localhost:3000. `npm test` runs all tests.

## What it does
- **Postcode matching**: a booking goes only to staff covering that postcode (`SW1` = district incl. SW1A; `SW` = whole area).
- **No overlaps**: staff can't be double-booked, customers can't overlap themselves, availability windows can't overlap.
- **Auto-sorting**: least-busy free technician is chosen. If staff change availability or hand an appointment back, it is re-matched
  automatically (never to someone who declined it); if nobody is free it waits and is placed when someone becomes available. Customers are told each time.
- **Accounts**: customers sign up/in (scrypt-hashed passwords, password reset by email). Staff register with an invite code.
- **Sessions** are stored in SQLite (hashed), so a restart signs nobody out. Rate limits cover sign-in, booking, reset and general traffic.
- **Notifications**: email (Resend) and SMS (Twilio) for confirmation, cancellation, re-matching, and a reminder the day before (from 09:00).
  Without credentials they are logged to the `outbox` table and console instead.
- **Time**: all "now" checks use `SALON_TZ` (Europe/London), regardless of server timezone.
- **Press-Ons**: instant orders (no appointment), listed for staff on the staff page.

## Payment links
After booking (or ordering Press-Ons) the customer sees a **Pay online** button and the same link goes in the confirmation email and text.
Create one link per treatment in your payment provider and set `PAYMENT_LINKS` (JSON of treatment name to https link), plus optional `PAYMENT_LINK`
as a fallback. With none set, the button doesn't appear and customers pay at the appointment. Payments aren't tracked by the app: the booking is
confirmed whether or not the link is used, and you check payments in your provider's dashboard. (Tracking them needs a Stripe webhook, a later step.)
`CONTACT_EMAIL` (support@sonu.org.uk) shows on the booking page and footer, is added to every email, and is the reply-to address.

## Going live on sonu.org.uk
1. Put this folder in a Git repo and push to GitHub. Create a Render *Blueprint* from it (uses `render.yaml`: Docker, 1 GB persistent disk at `/data`).
2. In Render, fill the secret env vars (see `.env.example`). Note the **staff invite code** you choose; give it only to your team.
3. Render → Settings → Custom Domains: add `sonu.org.uk` (and `www.sonu.org.uk`). At your domain registrar add the DNS records Render shows
   (an `A`/`ALIAS` record for the apex and a `CNAME` for `www`). HTTPS is issued automatically.
4. Email: in Resend add and verify `sonu.org.uk` (adds SPF/DKIM DNS records), then set `MAIL_FROM`.
5. SMS: buy a Twilio number (or alphanumeric sender ID for UK) and set the three `TWILIO_*` variables.
6. Open `/staff.html`, register the first technician(s) with the invite code, set areas and availability.

Back up `/data/bookings.db` regularly (Render disk snapshots, or copy the file).

## Known limits
- UK postcodes only. Single timezone. Staff passwords can't be reset by email yet (the owner can delete the staff row and re-invite).
- Payments aren't taken online; prices are shown and paid at the appointment.

## Christmas offer (30% off)
Every bookable treatment shows its regular price crossed out beside the sale price, with a banner at the top of the site. The sale price is what is
charged and recorded on the booking. It runs to `SALE_END` (default `2026-12-31`, inclusive, UK time) for bookings *made* by then, and ends by itself:
from 1 January the regular prices apply and the banner disappears. Set `SALE_END=` (empty) to switch it off, or a new date to extend it
(`SALE_LABEL`, `SALE_PERCENT` change the banner wording; the real discount is whatever the two prices say).
Remember to change your payment links to the regular amounts when the sale ends, since they are fixed amounts at your payment provider.

## Netlify in front of Render

`netlify.toml` makes Netlify serve the website files from `public/` and forward `/api/*` to the booking server on Render. Connect the repo in Netlify (no build command, publish directory `public`), add `sonu.org.uk` as the Netlify domain, and in Render set `CLIENT_IP_HEADER=x-nf-client-connection-ip` and `BASE_URL=https://sonu.org.uk`. Do not add the domain to Render as well. The Render address still works directly, so the rate limits can be dodged by anyone who finds it; keep that address private.
