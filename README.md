[README (8).md](https://github.com/user-attachments/files/36268910/README.8.md)
[README (6).md](https://github.com/user-attachments/files/36195931/README.6.md)
# Delivery by Lokaal

Instant-price pickup and delivery for Lokaal towns (pilot: Seminole, 432).

- **Price** = the larger of the class minimum or (miles × per-mile rate), plus any extras the customer checks
- Classes (Food, Small package, Large item, Truck & trailer) and all rates are edited in **Admin > Classes & rates**
- "Count miles to pickup" adds the miles from the town's base address to the pickup (on by default for Large item and Truck & trailer)
- Trips past a class's instant limit become "request a price" jobs; you set the price in Dispatch and text the pay link

## Map pins (v1.1)

- Customers and businesses can type an address **or** tap **Drop a pin** (street or satellite view, "Use my location"). Price uses the exact pin.
- Drivers' Directions go to the exact pin.
- The Dispatch tab shows a live map: filled dot = pickup, hollow dot = drop-off, colored by class.
- Maps use Mapbox (satellite-streets, same account and look as the Lokaal store map). Set each town's map center in **Towns**.

## Look (v1.2)

- Every page has a **Ranch / Dark** switch in the header (the shared look from ContractorPOS / Farm & Ranch). Each person's choice is remembered on their device. Ranch is the default.
- **Logo:** `public/logo.png` (Lokaalapp logo, see-through background) and it appears in the header on every page.

## Delivery on / off (v1.3)

- **Admin > On / Off**: turn delivery on or off for each town, with a message customers see (e.g. "Coming soon to Andrews").
- **Pause all towns**: one switch for bad weather or no drivers. Each town keeps its own setting underneath.
- A town that's off stays in the Town list marked "paused", shows the message, and can't get a price or take a request. Jobs already in progress keep going.
- The Lokaal app reads `/api/service` and hides its "Get it delivered" buttons in towns that are off.
- Links from the app fill in the form: `/?type=food|small|large|trailer&town=Seminole&pickup=...&name=...`

## New job alerts (v1.4)

- **Driver page:** drivers tap **Turn on alerts** once. When a new job they can take shows up: a beep, a buzz, a phone notification and a flashing tab title. The page has to stay open (it keeps the screen awake where the phone allows).
- **Text messages (Twilio):** when a job is paid (or you Mark paid / unassign it), every driver who can take it - their town, a big enough vehicle, **Texts** ticked in Admin > Drivers - gets a text with a link to the driver page. First to tap **Take this job** gets it.
- Set up in Render > Environment: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (your Twilio number like `+14325551234`, or a Messaging Service SID starting `MG`), and `PUBLIC_URL` = `https://lokaal-delivery.onrender.com`. Use **Test text** next to a driver to check it.
- US texting needs a registered number (Twilio walks you through toll-free verification or A2P 10DLC registration). Drivers can reply STOP to stop texts.

## Drive with Lokaal (v1.5)

- **/drive.html** - anyone can apply to drive: name, phone, town, vehicle, when they can drive, and three checkboxes (18+, license, insurance). Linked from the price page ("Drive with us") and the driver sign-in page.
- **Admin > Applicants** shows new applications (with a count on the tab). Call them, check their license and insurance, then **Approve** - it makes their driver account and a sign-in code, and texts the code to them if texting is set up. Or **Decline**.
- If `CONTACT_PHONE` and Twilio are set, you get a text when someone applies.

## Pages

| Page | Who | Address |
|---|---|---|
| Price checker + request | Customers | `/` |
| Business sign-in + request | Businesses (code) | `/business.html` |
| Driver page | Drivers (code) | `/driver.html` |
| Tracking | Customers | link given after request |
| Dispatch & Admin | You (password) | `/admin` |

Job flow: **Waiting for payment → Open (paid) → Assigned → Picked up → Delivered**.
Drivers only see open jobs in their town that their vehicle can haul. A business's own staff only see that business's jobs.

## Files

```
package.json
server.js
public/style.css
public/request-form.js
public/index.html
public/business.html
public/driver.html
public/track.html
private/admin.html          <- admin stays in private/, never public/
wix-velo/...                <- copy into Lokaalhome1.com (not used by Render)
```

## Step 1 - GitHub

1. Go to github.com, click **+** (top right) > **New repository**.
2. Name it `lokaal-delivery`, keep it **Private**, click **Create repository**.
3. Click **uploading an existing file**. Upload `package.json`, `server.js`, `README.md`. Click **Commit changes**.
4. Click **Add file > Create new file**. Type `public/` in the name box (the slash makes the folder), then any name like `x.txt`, type anything, commit. Then open the `public` folder, **Add file > Upload files**, upload the 6 public files, commit. Delete `x.txt`.
5. Do the same for `private/` with `admin.html`.
6. (Optional) Do the same for `wix-velo/` and `wix-velo/backend/` so the Wix code is saved with the project.

## Step 2 - Render database

1. Render dashboard > **New + > Postgres**. Name `lokaal-delivery-db`, free or starter plan, **Create Database**.
2. When it's ready, copy the **Internal Database URL**.

## Step 3 - Render web service

1. **New + > Web Service** > connect the `lokaal-delivery` repo.
2. Branch `main`, Runtime **Node**, Build command `npm install`, Start command `npm start`.
3. Under **Environment Variables** add:

| Key | Value |
|---|---|
| `DATABASE_URL` | the Internal Database URL from Step 2 |
| `ADMIN_PASSWORD` | a strong password for /admin |
| `SESSION_SECRET` | a long random string (keep it the same forever - changing it logs everyone out and voids codes) |
| `PAYMENT_SECRET` | another long random string (also goes into Wix, Step 5) |
| `GOOGLE_MAPS_KEY` | your Google Maps key (Step 4) |
| `PAY_PAGE_URL` | `https://www.lokaalhome1.com/delivery-pay` |
| `CONTACT_PHONE` | the phone number customers should call |

4. **Create Web Service**. When it says Live, open `https://YOUR-APP.onrender.com/admin`, sign in with any username and your ADMIN_PASSWORD.

## Step 4 - Google Maps key

1. Go to console.cloud.google.com, create a project (e.g. "Lokaal Delivery"), and add billing.
2. **APIs & Services > Library**, search **Routes API**, click **Enable**.
3. **APIs & Services > Credentials > Create credentials > API key**. Copy it.
4. Click the key > **API restrictions > Restrict key > Routes API** > Save.
5. Paste it into Render as `GOOGLE_MAPS_KEY`.

## Step 5 - Wix payment page on Lokaalhome1.com

1. In the Wix editor turn on **Dev Mode** (Velo).
2. **Secrets Manager** (Developer Tools): add a secret named `DELIVERY_PAYMENT_SECRET` with the same value as `PAYMENT_SECRET` in Render.
3. Backend: add a file `delivery.web.js` and paste `wix-velo/backend/delivery.web.js`. Change `DELIVERY_APP_URL` to your Render address.
4. Backend: `events.js` - if it doesn't exist, add it and paste `wix-velo/backend/events.js`. If it already exists, add the import line at the top and the function at the bottom.
5. Add a page named **Delivery Pay** with URL `/delivery-pay`. Add a Text element with ID `statusText` and a Button with ID `payButton`. Paste `wix-velo/delivery-pay-page.js` into the page code.
6. Publish the site.

## Step 6 - First setup in Admin

1. **Classes & rates**: set your real minimums and per-mile rates (starting numbers are placeholders).
2. **Towns**: Seminole is already there; set its base address to where the trucks start.
3. **Businesses**: add each pilot business and give them their code.
4. **Drivers**: add drivers (type, biggest vehicle, town) and give them their code.
5. Do one test delivery end to end.
