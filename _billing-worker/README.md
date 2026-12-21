# Financial Health Overview: Stripe billing setup

The Financial Health Overview tool (`/financial-health/`) runs entirely in the browser. Paid plans need a small backend: the Cloudflare Worker in this folder (`worker.js`). It does four jobs:

- **Checkout:** creates the Stripe Checkout session ($10/month, with Stripe Tax).
- **Subscription status:** receives Stripe webhooks so it always knows who is subscribed, renewed or cancelled.
- **Sign-in on a new device:** emails a one-time magic link.
- **Customer portal:** opens Stripe's portal so customers can cancel or update their card.

This folder starts with `_`, so GitHub Pages does not publish it. The worker holds no secrets in code; all keys live in Cloudflare.

Do everything in **Stripe test mode** first. Switch to live mode only once the full flow works.

---

## 1. Stripe account (about 30 min, plus verification time)

1. Sign up at stripe.com.
   - Choose **Portugal** as the country.
   - Choose the business type that matches how you invoice: sole trader (*trabalhador independente*) or company.
2. Complete **Activate payments**.
   - Stripe asks for your identity, your NIF, your business address and a bank account (IBAN) for payouts.
   - Verification can take a day or two.
3. **Product catalog → Add product**.
   - Name: **Financial Health Overview Pro**.
   - Price: **Recurring, $10.00 USD, monthly**.
   - Tax behavior: choose **exclusive** (tax added at checkout) or **inclusive** (price includes tax). Inclusive is more common for consumers in the EU; exclusive is simpler for B2B.
   - Copy the price ID (`price_…`).
4. **Settings → Tax**.
   - Turn on **Stripe Tax** and set your origin address in Portugal.
   - Add the tax registrations you hold. For EU consumer sales of digital services above €10k a year across the EU, you need EU VAT OSS (registered through the Portuguese tax portal, *Portal das Finanças*).
   - Stripe calculates and collects the tax. You still file the returns, so confirm your registrations with your accountant.
5. **Settings → Billing → Customer portal**.
   - Enable: cancel subscription, update payment method, view invoices.
   - Business link: `https://yuvalis.xyz/financial-health/`.
6. **Settings → Emails**: turn on receipts and failed-payment emails.

## 2. Email sending for sign-in links (Resend, free tier)

1. Sign up at resend.com and add the domain **yuvalis.xyz**.
2. Add the DNS records Resend shows (SPF, DKIM) at your DNS provider. Wait until the domain shows **Verified**.
3. Create an API key (`re_…`) with "Sending access" only.

## 3. Cloudflare Worker (about 15 min)

Use either the dashboard (no tools needed) or wrangler. Both give the same result.

**Dashboard route:**

1. Sign up at cloudflare.com (free plan).
2. Go to **Workers & Pages → Create → Worker**. Name it `fho-billing` and deploy the default Hello World.
3. Click **Edit code**, replace everything with the contents of `worker.js`, and click **Deploy**.
4. Go to **Storage & Databases → KV → Create** and name the namespace `fho-subs`.
5. Open the worker, then **Settings → Bindings → Add → KV namespace**.
   - Variable name: `SUBS`
   - Namespace: `fho-subs`
6. Under **Settings → Variables and Secrets**, add these as plain text variables:

   | Name | Value |
   |---|---|
   | `APP_URL` | `https://yuvalis.xyz/financial-health/` |
   | `APP_ORIGIN` | `https://yuvalis.xyz` |
   | `FROM_EMAIL` | `Yuvalis Finance <billing@yuvalis.xyz>` |

   Then add these as **Secret** type:

   | Name | Value |
   |---|---|
   | `STRIPE_SECRET_KEY` | Stripe → Developers → API keys. Use a **restricted key** with write access to Checkout Sessions, Customer portal, Customers and Subscriptions. |
   | `STRIPE_PRICE_ID` | The `price_…` from step 1.3 |
   | `STRIPE_WEBHOOK_SECRET` | From step 4 below |
   | `TOKEN_SECRET` | Any long random string, e.g. run `openssl rand -hex 32` |
   | `RESEND_API_KEY` | The `re_…` key from step 2.3 |

7. Note the worker URL, e.g. `https://fho-billing.<your-subdomain>.workers.dev`.

**wrangler route** (if you have Node installed): `cd _billing-worker`, then:

1. `npx wrangler login`
2. `npx wrangler kv namespace create SUBS`, then paste the returned id into `wrangler.toml`.
3. `npx wrangler secret put STRIPE_SECRET_KEY`, and repeat for each secret in the table above.
4. `npx wrangler deploy`

## 4. Stripe webhook

1. In Stripe, go to **Developers → Webhooks → Add endpoint**.
   - URL: `https://fho-billing.<your-subdomain>.workers.dev/webhook`
2. Select these events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
3. Copy the **Signing secret** (`whsec_…`) into the worker secret `STRIPE_WEBHOOK_SECRET`.

## 5. Switch paid plans on in the app

In `financial-health/index.html`, set the worker URL and merge:

```js
const BILLING_API='https://fho-billing.<your-subdomain>.workers.dev';
```

While `BILLING_API` is empty, the app keeps the free tier plus the 14-day trial, and shows the "paid plans open soon" message.

## 6. Test (in Stripe test mode)

1. Open `/financial-health/`, click **Free · Upgrade**, enter your email and click **Subscribe**.
2. Pay with card `4242 4242 4242 4242`, any future date and any CVC.
3. You should land back on the dashboard with **Pro** in the header.
4. Open the site in a private window and click **Email me a sign-in link**. The link should unlock Pro.
5. Click **Manage subscription → Cancel**. After the webhook arrives, reloading the app should show Free.

When everything works:

1. Create the same product and price in **live mode**.
2. Create a live webhook endpoint.
3. Replace `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` and `STRIPE_WEBHOOK_SECRET` with their live values.

## Notes

- **Access during payment retries:** status `past_due` keeps Pro while Stripe retries a failed card. Access ends when Stripe cancels the subscription.
- **Device tokens:** last 30 days. The app re-checks status on every load. If the worker is unreachable, it keeps Pro from a cache for up to 3 days.
- **Limits of client-side features:** the Pro features (PDF, PowerPoint, email copy) are generated in the browser. The paywall stops ordinary users, but someone editing the page's code could bypass it. Server-side features, like the transaction email alerts, can't be bypassed that way.
