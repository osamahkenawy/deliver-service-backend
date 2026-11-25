# Traseallo user guide (English)
Traseallo is a delivery management platform for courier companies and businesses with their own drivers: orders, dispatch, drivers, merchants, cash on delivery and money, reports and settings, plus a driver app for iPhone and Android and a portal for merchants.

# What changed after this guide was written
The chapters below were checked against the live product on 14 Nov 2026. Notes added here are newer than the chapters and win.
- Chapter 16 was rewritten on 15 Nov 2026 for store integrations (Shopify, WooCommerce, Google Sheets, Salla on request); the API keys and webhooks are the API and webhooks page.
- Since 16 Nov 2026 chapter 16 also covers Zoho Books (invoices, payments, credit notes, cash on delivery with an account for every driver and hub, driver expenses as Zoho Books expenses, and driver closings and pay). E-invoicing is Zoho Books' own feature, not Traseallo's. Integration activity lists keep the last 24 hours (problems with Retry stay up to 30 days).
- 16 Nov 2026: payment methods Credit card, Payment link and Bank transfer (only Cash on delivery asks the driver to collect the item's cash); driver closings show the period counts, who paid whom and expenses with who paid them (chapters 3 and 13).
- Since 16 Nov 2026 Integrations is its own item in the sidebar (Manage group, above Settings), no longer a Settings tab; the API and webhooks page opens from it.
- Since 16 Nov 2026 new order numbers start with the company's own letters, then the day and a number (such as DEM-20261116-4821), set in Settings › Company and country › Order numbers; older orders keep their TRS numbers. The same day a city filter (Emirate in the UAE, the country's own division where listed, else City) came to the Orders page, Dispatch, the full screen map, Reports and Cashflow (chapters 3, 4, 5, 13, 14 and 15).
- Chapter 21, Traseallo AI (the assistant itself: your numbers, cards you confirm, orders from a WhatsApp chat or screenshot, column matching, voice) was added on 15 Nov 2026.
- Since 18 Nov 2026 automatic assignment uses a driver's last position only for the company's Minutes without a location (60 by default) and skips drivers it counts as Offline right away; a driver with no zone is picked by where they are, and a zone driver with no position no longer comes before drivers whose distance is known (chapters 4 and 15). With a zone rule on, a driver with no zone now competes with the zone's own drivers and the nearest gets the order (chapters 4 and 6).
- Since 17 Nov 2026 a driver can work in several zones, picked in Zones on Add or Edit driver and when approving a join request. The first is the main zone: lists show it first and a move changes it (a move to No zone clears them all). With a zone rule on they get orders in all of their zones, and Drivers › By zone counts them in each. Add a driver opens full screen. Chapters 4, 6 and 12 say this since 19 Nov 2026.
- Since 18 Nov 2026 Print label in a row's menu on the Orders page opens the same Print labels window as the order panel and the bulk bar (pick the paper: 4 x 6 in or 4 x 4 in for a thermal printer, A6, A5, A4 with 1, 2 or 4 labels, or Letter with 4; then Print or Download PDF). Since 19 Nov 2026 the tabs across the top of a page (such as Settings, Zones, Pricing, Warehouses, Notifications) are a white bar and the open tab is filled dark blue.
- Since 19 Nov 2026 the dashboard says Shippers for merchants and Finance for Cashflow (Arabic keeps التجار for Shippers and says المالية for Finance; the other languages keep their own word for merchant). The chapters below still say merchant and Cashflow in places: they mean the same pages.
- Since 19 Nov 2026 a Delivered or Returned order can be closed once its delivery and cash are checked: Close order in its row menu on the Orders page, a button in the bar for ticked orders, or Close order in the order panel. It keeps its status, shows a navy Closed chip and can't be opened again; Completed and Incomplete filter on Closed or not. Settings › Finance rules › Finance waits for Closed (off by default) makes an order's invoice at Close and lets payouts take only closed orders' cash. Dispatch and the Dashboard say done today for orders delivered, failed, returned or cancelled today (chapters 2, 3, 4, 13, 15 and 20).
- Since 19 Nov 2026 Finance › Driver cash › Collect cash has Paid by on each order (Cash, Credit card, Payment link, Bank transfer) and a total for each way; only the cash is counted and goes to the hub. An invoice can be paid From the shipper's balance in Record payment (on Every order invoice, Mark as Paid opens Record payment); the next payout takes it and the statement shows Taken from the balance. On Shippers, tick shippers and press Send statements to send each one a link to their statement PDF on WhatsApp; links work for 30 days (chapters 7 and 13).

# Chapter 1: Getting started
Where: dispatch.traseallo.com
Who: Everyone on your team. The setup steps are for administrators.
Sign in, learn the screen, and get your first delivery on the road.
## Sign in

Your administrator adds you to the team and gives you a username and password, or has them emailed to you. Drivers and merchants sign in elsewhere: see the chapter "Driver app" and the chapter "Shipper portal".

1. Go to dispatch.traseallo.com.
2. Enter your Username or Email and your Password.
3. On a shared computer, untick Remember me. You are then signed out when the browser closes.
4. Click Sign In. The first page of your sidebar opens, usually the Dashboard.

Screen: The sign in page.
  (1) Choose your language here, even before you sign in.
  (2) Start here if you forgot your password.
  (3) For merchants only.

### Forgot your password

1. Click Forgot password? on the sign in page.
2. Enter your account email and click Send Reset Link.
3. Open the email and click the link within 1 hour. Nothing there? Check your spam folder.
4. Enter your New Password twice. It needs at least 8 characters, with a letter and a number. Very common passwords are refused.
5. Click Set New Password, then sign in.

Tip:
Want a new password while you still know the old one? Sign out and follow the same steps.

### If sign in fails

| You see | What to do |
|---|---|
| Invalid email or password | Check your spelling and Caps Lock. |
| **Too many failed login attempts** | Wait 15 minutes, then try again. |
| **Account is inactive** | Ask your administrator to reactivate you. |
| Email Verification Required | Your company account is not verified yet. Click Resend verification email. |

## Know your screen

Every page has the same frame around it.

Screen: The frame around every page.
  (1) The sidebar: your pages, in three groups.
  (2) Collapse or expand the sidebar.
  (3) Search.
  (4) Live status.
  (5) Language.
  (6) Traseallo AI, your assistant.
  (7) Notifications.
  (8) Help.
  (9) Your name, role and user menu.

### The sidebar

| Group | Pages |
|---|---|
| Work | Dashboard, Dispatch, Orders |
| Manage | Drivers, Shippers, Finance, Reports, Integrations, Settings |
| Help | Support |

Some items hold more than one page, and tabs across the top move between them. The tab you are on is filled dark blue. Finance holds Overview, Driver cash, Hub cash, Shipper payouts, Invoices, Driver pay and All activity. Settings has Zones, Pricing, Warehouses and Notifications as tabs. Integrations is an item of its own, and the API and webhooks page opens from it.

The live map, returns and imports live in Dispatch: its Map view, its Returns tab and its Import button.

A number on an item asks for your attention: orders waiting for a driver on Dispatch, merchant sign ups waiting for your OK on Shippers, tickets on Support.

Click Collapse menu at the top of the sidebar to shrink it to icons, and Expand menu to open it again. Your browser remembers this. Smaller screens always show icons. On a phone, tap the menu button in the top bar.

### Search

1. Click Search orders, drivers, shippers…, or press ⌘K on a Mac or Ctrl K on other computers.
2. Type a page name, or at least 2 characters of an order number, reference number, package barcode, phone number or name.
3. Click a result, or use the arrow keys and Enter. An order opens in its panel in Dispatch. Esc closes the search.

Screen: Search works from every page. It only shows what you are allowed to open.

### The top bar

- Live status: green means your data refreshed in the last 90 seconds. Grey means it has gone quiet. Red, Offline · retrying, means a refresh failed and the page keeps trying.
- Notifications: a dot means something is unread. Click the bell for your latest alerts, such as delivered or failed orders and support replies. Click an alert to open it, or click Mark all read.
- Help: Open a support ticket, Help centre, Chat with support on WhatsApp or Email support.

### Your user menu

Your name sits at the foot of the sidebar. Click it to see your email and role, your plan and its usage, and Logout. Administrators also get a link to Settings.

Screen: The user menu.
  (1) Who you are.
  (2) Your plan, with orders used this month and users against the plan limit.
  (3) Sign out here.

## Ask Traseallo AI

Stuck on a step? Ask in your own words.

1. Click the sparkle button in the top bar. Traseallo AI opens at the side of the screen.
2. Type a question, or pick one of the suggested questions.
3. Read the answer. When it points to a page, a button under it opens that page, if you are allowed to open it.

Chat history shows your earlier chats, and New chat starts a fresh one. Answers come from the Traseallo guide, so check important steps. If it cannot answer, Talk to support opens a support ticket.

Your company has a monthly number of AI questions. When 20 or fewer are left, the panel shows the count.

Note:
The button is there for administrators and dispatchers while Traseallo AI is on for your company. A new company's administrator sees the panel open once by itself, after the welcome window.

## Change the language

1. Click the globe in the top bar. It shows your language code, such as EN.
2. Pick one of the 12 languages. The screen changes at once. Arabic and Urdu read right to left.

Your choice stays in this browser. On another computer, pick it again.

## Who sees what

Your role decides what your sidebar and search show.

| Role | What you get |
|---|---|
| Administrator | Every sidebar item. Only administrators can open Settings and its Zones, Pricing and Notifications tabs, open Integrations, or pay for a plan. |
| Dispatcher | By default, every other page. Their Settings item opens Warehouses only. |
| Custom role | The pages switched on for that role in Settings › Team and roles › Roles, plus Support. The administrator pages stay closed. |
| Driver | The driver app. On the website, only their own deliveries and scanning tools. |
| Merchant (some screens say client) | The merchant portal. |

Note:
On a custom role, if the sidebar looks wrong right after you sign in, refresh the page once.

## Your first day

After a new company signs up, the administrator lands on the full screen map with a short welcome window:

1. One thing before you start: choose Logistics company or Shipper, or Decide later.
2. Where do you send orders from?: your company phone, your dispatch address on the map, and any warehouses.
3. Ready to create your first order: Create your first order, or See what you can do for a short tour.

Until your first real order, the map shows sample orders. They are never saved.

After that, administrators see Get your delivery operation running in Dispatch, in the column beside the map. A step shows Done as soon as you have added one, and the guide goes away when all six are done.

Screen: The setup guide beside the Dispatch map, with two steps done.
  (1) Your progress.
  (2) The next step to do. Click its button to open the page.
  (3) Hide the guide in this browser.

Work in this order:

1. Add your company phone: in Settings › Company and country. Customers see it on the tracking page.
2. Create a delivery zone: on the Zones tab, mark where you deliver. See the chapter "Zones".
3. Set your pricing: on the Pricing tab, add a rule so fees are worked out for you.
4. Add a driver: in Drivers. The driver gets a login for the app. See the chapter "Drivers".
5. Add a shipper: in Shippers. Merchants are the businesses you deliver for. See the chapter "Shippers".
6. Create your first order: the New order form opens. See the chapter "Orders".

Tip:
Before step 2, check your country, currency and time zone in Settings › Company and country. The Dashboard and Finance use them.

Then add your staff in Settings › Team and roles › Users with Add User. See the chapter "Settings".

## Trial and plan messages

A strip at the top of every page tells you when your plan needs attention. Only an administrator can pay. See the chapter "Settings".

Screen: The strip during a trial.

| You see | It means | What to do |
|---|---|---|
| Amber strip with the days left | Your trial ends within 7 days. | Click View plans. The × hides it until the next day or your next browser session. |
| Red Trial Expired strip, then a full screen message | Your trial has ended. Staff cannot use the dashboard until you subscribe. Your data is kept. | Click Upgrade now. The × on that screen signs you out. |
| Full screen message that your subscription is suspended | A billing problem stopped your access. Your data is kept. | Click Update Billing. |
| Red Payment Past Due strip | Your last payment failed. | Click Update Billing. |
| Amber Cancellation Scheduled strip | Your plan ends on the date shown. | Click Reactivate to keep it. |

If you reach your plan's limit for orders or users, the plan window opens and tells you.

# Chapter 2: Dashboard
Where: Work › Dashboard
Who: Administrators, dispatchers and custom roles with access to Dashboard. Each card shows only what your role can open.
Your whole business on one page: what is moving now, what money is out, and how the last 30 days went.
## The page at a glance

The Dashboard is the first page you see after you sign in. It gathers the numbers from your other pages, so you see the whole business before you open Dispatch.

Screen: The Dashboard on a working day.
  (1) Today's date where your company is.
  (2) The numbers strip. Click a number to open its page.
  (3) Live map: your drivers and open orders.
  (4) Right now: open orders and drivers.
  (5) Orders over time for the last 30 days.
  (6) Money.
  (7) Delivery outcomes.

- Live numbers refresh every minute while the page is on screen, and when you come back to it after a minute or more. The charts refresh every 5 minutes.
- Days follow your company's time zone. Money is in your company's currency. Both are set in Settings › Company and country.
- If some numbers fail to load, a short line says so with Retry. Everything else stays on screen.
- A new company sees Your numbers fill in as orders come in and a Create your first order button.

Each card shows only for roles that can open the page it comes from. The charts need Reports, the money card needs Finance, the map needs Dispatch, and Setup is for administrators.

## The numbers strip

| Number | What it counts | Click to open |
|---|---|---|
| Open orders | Open orders for today and earlier: waiting for a driver, or with a driver now. | Dispatch |
| Unassigned | Open orders with no driver, including picked up orders that still need a delivery driver. Coral when above 0. | Dispatch, showing only those |
| In progress | Orders a driver has now. | Dispatch, showing only those |
| Delivered today | Orders delivered today, out of all orders done today: delivered, failed, returned or cancelled. | Reports |
| On time, 30 days | The share of deliveries on time in the last 30 days, with the change in points against the 30 days before. | Reports |
| Cash with drivers | Cash your drivers hold, and how many drivers hold it. | Driver cash |
| Owed to shippers | What you owe your merchants, and how much of it is ready to pay. | Shipper payouts |

On time means delivered by the estimated or scheduled time, or within 3 hours of pickup when neither is set.

## Live map and right now

The Live map card shows your drivers as circles in their status colour, orders Waiting for a driver as numbered coral pins, and orders On the way as navy dots. Your main address and pickup places are on it too. The card is for looking: click a driver, a pin or Open Live map to open Dispatch with its map. See the chapter "Live map".

Tip:
The page scrolls over the map. To zoom, hold Ctrl or Cmd while you scroll, use the zoom buttons, or open the map full screen.

Right now has two blocks:

- Open orders, split into Unassigned and In progress. Two more lines appear when they are above 0: Unpriced, orders with a delivery fee of 0, and Waiting for your OK, orders held because a merchant is over their credit limit.
- Drivers: every active driver, split into Available, Busy, On break and Offline.

Click a line to open that list. Open Dispatch and Open Drivers sit at the bottom.

## Money

Screen: The Money card.
  (1) Cash with drivers and in hubs.
  (2) Owed and billed.
  (3) Open Finance.

Under its title, the card says which currency the amounts are in. Each line opens its tab in Finance. See the chapter "Finance".

| Line | What it shows |
|---|---|
| COD to collect | Cash on delivery still to collect on open orders. Opens Orders. |
| With drivers | Cash drivers collected and have not handed in yet. |
| Over the limit | Drivers holding more cash than your limit, or No limit if you set none. Coral when above 0. |
| Oldest cash | How many days the oldest cash has been with a driver, with their name and the amount. |
| Handed in today | Cash handed in today, and by how many drivers. |
| In your hubs and Not closed | Cash in your hubs' cash boxes, and hub days not closed yet. These show once you use the cash box. |
| Owed to shippers | What you owe merchants, with the part ready to pay. |
| Unpaid invoices and Overdue invoices | Fee invoices merchants still have to pay. Overdue turns coral. |
| Driver pay and Expense claims | Driver pay for this week, and expense claims waiting for your OK. Administrators only. |

## The last 30 days

For roles that can open Reports, the page shows the same cards as the chapter "Reports", for the last 30 days compared with the 30 days before.

- Orders over time: each day split into Delivered, Failed or returned and Cancelled or still open, with Previous period as a line. Switch between Daily and Weekly.
- Delivery outcomes: the share of orders delivered, failed, returned, cancelled or still in progress.
- Why deliveries failed: the five most common reasons.
- Busiest hours: orders created by weekday and hour.
- Top shippers and Top drivers, with Shippers report and Drivers report.

## Returns and setup

Returns splits every return request into Requested, In progress, Completed and Rejected. Open Returns opens the returns tab in Dispatch. See the chapter "Returns".

Setup, for administrators, shows how many zones and Pricing rules you have, and how many of them are active. With none yet, it says to add one in Settings. Open Settings takes you there.

# Chapter 3: Orders
Where: Work › Orders
Who: Administrators, dispatchers and any team role that includes Dispatch.
Every delivery starts here. Create it, give it a driver, follow it to the door.
## Find any order

The Orders page keeps every order in one list, and refreshes it by itself every 30 seconds.

Screen: The Orders page on the Current tab.
  (1) Search by order number, reference number, customer name, phone or tracking token.
  (2) Upload brings in a file of orders. New order opens the New order sheet.
  (3) The five tabs, with how many orders each one holds.
  (4) Show one merchant, one driver or one area.
  (5) The cash the driver collects, with the order total under it.
  (6) Assign gives an open order its driver.
  (7) The totals of what the list shows, and Export CSV.

| Tab | What it lists |
|---|---|
| Current | Open orders for today or earlier. |
| Scheduled | Open orders planned for a later day, the soonest first. |
| Completed | Orders delivered today, or on the days you pick. |
| Incomplete | Orders that failed, came back or were cancelled today, or on the days you pick. |
| History | Every order placed in the last 30 days, or on the days you pick. |

An order is planned for a later day when you chose a later day for it, or gave it to its driver for a later day. On the tabs with days, choose a range such as Last 7 days or set the first and last day, up to a year. Clear filters removes every filter.

Each row shows the order and its merchant, the customer and address, the cash to collect with the Order total under it, a time that fits the tab, the driver and the status. A chip on the status flags an order that needs you, such as Unpriced or To return. At the end of the row are a link to the customer's tracking page and a menu with Open, Print label, and Cancel order on an open order or Close order on a delivered or returned one.

Under the list are the totals of what it shows: orders, cash, fees, VAT and the order total. With more pages they cover this page, and Current adds the cash to collect on all pages. Export CSV saves the list with its tab and filters as a CSV file of up to 50,000 orders.

### Filter by city

Beside the merchant, driver and area filters, the city filter shows only the orders going to one city. Its name follows your country: Emirate in the United Arab Emirates, the country's own division where Traseallo lists them, such as State or Province, else City.

- An order's city is the region on its drop off. An order without one takes its zone's.
- Not set finds the orders that have no city.
- The tab counts, the totals and Export CSV follow it, and the page address keeps it, so a link opens the same list.

The same filter is on Dispatch (the chapter "Dispatch"), the full screen map (the chapter "Live map"), Reports (the chapter "Reports") and Finance (the chapter "Finance").

## Create an order

Press New order. The New order sheet opens on One order and works out the fee as you type. New order in the chapter "Dispatch" opens the same sheet.

Screen: The New order sheet, with a merchant chosen.
  (1) One order or Many orders.
  (2) Who sends it? A merchant, or a person who is not one.
  (3) The merchant and the pickup address.
  (4) The customer, found by phone.
  (5) The drop off, with its pin, area, region and zone.
  (6) The buttons that save the order.

1. Under Shipper and pickup, search for the merchant by name, company or phone. Their saved addresses fill Pickup address. For your own orders leave it at Our company (no shipper): the pickup is your Main office or another of your places.
2. Type the merchant's own Reference number if they have one. For a label you printed before, scan or type its code under Printed barcode label (optional).
3. Under Customer, type the phone first. A number you delivered to before fills in the name, address and pin. Add a Second phone or the Customer language if you need them.
4. Under Drop off, search for the address, or tap the map to drop the pin and drag it to adjust.
5. Under Parcel and payment, choose the type, the payment and the Cash to collect. Each package is a row with its parcel type, weight and description. Add a package adds another.
   - The payment is Cash on delivery, Prepaid, Credit, Wallet, Credit card, Payment link or Bank transfer. The same choices are on Many orders, Edit order, bulk upload (the file can say credit card, visa, payment link or bank transfer), the API and the merchant portal, and the label prints how it was paid (for example PAID BY CARD).
   - Only Cash on delivery asks the driver to collect the item's cash. When the customer pays the delivery fee, the driver still collects the fee at the door, whatever the payment.
6. Under When, keep As soon as possible or choose Choose a day and time. Notes holds the Note for the driver and an Internal note (your team only).
7. Press Create, Create and assign or Save and add another.

Create and assign also opens the assign window. Save and add another keeps the merchant, pickup, type and payment for the next one. A new order starts as Pending.

The region box follows the country of the pin: Emirate in the United Arab Emirates, the country's own division elsewhere, such as State or Province, else City. The customer language sets the language of this customer's WhatsApp messages. Left empty, it is your company's.

A merchant not on your list can be added from the merchant search, if your role includes Shippers. A line warns you when the merchant's new orders are paused or this order takes them over their credit limit: saving counts as your OK. See the chapter "Shippers".

### Fees and zones

When the pin falls inside one of your active zones, Delivery Zone shows From the pin with that zone. To choose another, open the list and search by zone, city or region. Administrators also see the price each zone starts from. A pin in none of your zones shows Outside your delivery areas.

The fee comes from your pricing rules, using the zone, order type, merchant, weight, cash and the two pins. The line under Delivery fee names the rule, the zone's area price when no rule matches, or No price matches yet. A fee you type stays when other details change, and a button with the rule's price puts it back.

Screen: The money at the end of the New order sheet.
  (1) The fee, and where its price came from.
  (2) Your extra charges, to add to the fee.
  (3) The discount, the VAT and Fee with VAT.
  (4) What the driver collects, and the Order total.

- Press one of your Extra charges to add it to the fee. The discount comes off the whole fee, and cannot be more than it.
- When your company charges VAT on the fee, the rate and amount show, then Fee with VAT. A tax exempt merchant shows No VAT for this shipper (tax exempt).
- The Order total is the cash plus the fee with its VAT. The driver collects only the cash: the fee is billed apart.

A pin outside all your zones asks Outside your delivery zones before saving: press Create anyway or fix the pin. An order with no price asks No price for this order. Press Save anyway and it shows under Unpriced in the chapter "Dispatch" until it has a fee. See the chapter "Zones". When your plan's monthly order limit is reached, the order is not saved and a window offers a bigger plan.

### A person sends it

For a parcel from someone who is not a merchant, choose A person. Type Sender phone and Sender name: someone who sent before fills in. Under Pickup, choose From the sender’s address or one of your places they bring it to. Enter Item price, for the sender when the receiver pays for what is sent, and answer Who pays the delivery fee?.

When the sender pays (The sender, now), take the fee from them: it goes into Hub cash. When the receiver pays (The receiver, at the door), the driver collects it with the item price. Cashflow keeps the item price for the sender until you pay it back: see the chapter "Finance". An order from a person has one stop.

### Several stops

Press Add a stop under the drop off for each more recipient. Each stop has its own phone, name, address, region, zone, cash, fee, note and packages, and is priced by your rules. One order holds up to 100 packages. If your plan does not include several stops, saving says so: make each stop its own order, or upgrade.

### Many orders at once

Switch the sheet to Many orders to type orders like a spreadsheet. Under For every row, set the merchant, pickup, type, payment, parcel type, when and Phone code once. Then type one row per order, or paste rows copied from Excel: reference, phone, customer, address, area, cash and note. Each row is found on the map and priced as you type. When an address is not found, press Set the pin.

Tick or clear Send tracking links, then create the ready rows, or create them and tick them in the list for the bar. For a whole file, use Upload: see the chapter "Upload orders".

## The order panel

Click a row, or Open in its menu, and the order panel opens at the side. the chapter "Dispatch" opens the same panel.

Screen: The order panel.
  (1) Edit order, the tracking link, the label and a WhatsApp message to the customer.
  (2) The order number and its status.
  (3) Next step: the moves this order can make now.
  (4) Tabs: Details, Chat, Packages, Timeline, Assignment history, Items and Stops.

Order numbers start with your company letters, then the day and a number, such as DEM-20261116-4821. Older orders keep the numbers they were given, which start with TRS. To change the letters, see the chapter "Settings".

Details holds the sender, the customer, the money and the drivers. Photos and signatures from the driver show under Proof & Evidence. Timeline lists every status change with its time, who made it and any note. Chat is the WhatsApp conversation with the customer.

### Edit an order

1. Press Edit order.
2. Change the reference number, the customer, the address, region, zone, payment, cash, fee, discount, weight or notes.
3. Press Save Changes.

An edit saves the fee you see: it does not price the order again. The merchant, pickup and packages stay as they are. To change the merchant, cancel the order and create it again.

Careful:
An edit is saved at any status, even on a delivered or cancelled order. Check that you have the right order before you change its money.

### Cancel an order

You can cancel until the order is picked up. In the list, open the row's menu and press Cancel order. In the panel, press Cancelled next to A problem?. Then confirm.

The order leaves the driver's queue, its pickup is called off and any unpaid invoice is voided. To reopen it, press Pending in Next step.

## Change a status

Next step shows the status Now and only the moves the order can make from there. The big button takes it to the next step. A problem? holds Failed, Returned or Cancelled when the order can take them. Type a note first if you like. the chapter "Order statuses" has every rule.

| Status | What you do |
|---|---|
| Assigned, Assigned Pickup, Assigned Delivery | The assign window opens: choose the driver and the day. |
| In Transit | If your company has warehouses, choose one. Later, the warehouse chip under the order number offers Move to another warehouse. See the chapter "Warehouses". |
| Failed | Choose a reason, or Other reason… and describe it. Press Confirm Failure. |
| Delivered | The window offers Received by (name), optional and Add a delivery photo, optional. Confirm. Cash on delivery counts as collected. |
| Returned, Cancelled | Confirm. A returned order also shows in the chapter "Returns". |

Screen: A failed delivery always needs a reason.
  (1) The usual reasons.
  (2) Your own reason.

Screen: Asked when an order goes In Transit and your company has warehouses.
  (1) Your warehouses, with what each holds now.

A Failed order can go to Returned, or back to Confirmed to try again, which removes its driver. Once it has used all its delivery tries, or waited too long after the last one, it goes back to the merchant, and only an administrator can allow one more try.

Careful:
Delivered and Returned are final. Nothing can change them afterwards.

## Close an order

Closed is the last check after Delivered or Returned: someone in your team makes sure the delivery and its cash are right, then closes the order. Its status stays, so the driver app, reports and the tracking page don't change.

- In the list, open the row's menu and press Close order.
- For several, tick them. The bar gets a button that closes every ticked order that can be closed, with their number.
- In the order panel, press Close order under Close the order.

A closed delivery shows a navy Closed chip in place of its status. A closed return keeps Returned, with the chip beside it. Point at the chip to see when it was closed. On Completed and Incomplete, choose Waiting to close or Closed in the Closed or not list.

Only delivered and returned orders can be closed, and a closed order can't be opened again. When Finance waits for Closed is on in Settings › Finance rules, closing is when an order's invoice is made and when its cash on delivery can be paid to the shipper. See the chapter "Settings".

## Assign drivers

One driver can do the whole trip, or one can collect and another deliver. Assign on a row, Assign Driver or Reassign in the panel's driver box, and Create and assign all open the assign window.

Screen: The assign window for one order.
  (1) Search by name, phone or zone.
  (2) All, Available now, In this zone and Near.
  (3) Sort by Best match, Nearest, Fewest jobs or Name.
  (4) The driver you picked: a map, their jobs now and what to know first.
  (5) The day, and the button that assigns.

1. The best drivers for this order come first: free now, near the job, with few jobs, in its zone. Pick one, or search.
2. Check their jobs and any warning, such as offline, on a break or holding too much cash.
3. Set Delivery day: Today, Tomorrow or another day.
4. Press the button with the driver's name.

A Pending or Confirmed order moves to Assigned. A Picked Up or In Transit order moves to Assigned Delivery. A driver who is offline or on a break can still get it after you confirm. A driver whose licence has ended cannot. With a zone rule on, drivers in the order's zone come first: see the chapter "Dispatch".

### Pickup driver

In the panel's driver box, press Choose a pickup driver, then choose the driver and Pickup day. The order moves to Assigned Pickup, and its delivery driver gets it after the pickup. To undo this, choose No pickup driver. You can set a pickup driver until the order is picked up. Orders with several stops are collected by their delivery driver.

## Print labels

Press the printer in the order panel, tick orders and press Print labels, or pick Print label in a row's menu on the Orders page. The same Print labels window opens each time and asks for your paper: 4×6 in or 4×4 in for a thermal printer, A6, A5, A4 with 1, 2 or 4 labels on a page, or Letter with 4. Press Print or Download PDF. Each package gets its own label.

The window remembers your choice in this browser. The first time, it starts on the label size set in Settings › Labels and documents. If your browser can't print from the window, the labels open in a new tab. If nothing opens, allow pop ups for this site.

## Print a run sheet

A run sheet is the paper list a driver takes for a day, or for up to 31 days.

1. Tick any order and press Run sheet in the bar. the chapter "Drivers" and the chapter "Dispatch" have the same button.
2. Choose Driver, then Deliveries or Pickups, and the days under From and To.
3. Check the count. Tick the box to add finished orders.
4. Press Print run sheet. The PDF opens in a new tab, or downloads if your browser blocks the tab.

Screen: The run sheet window.
  (1) Deliveries are listed by zone, pickups by merchant.
  (2) Pick a shortcut, or set the first and last day.
  (3) What the sheet will hold.

The sheet lists all that driver's orders for those days, not only the ones you ticked. A sheet of several days adds a Day column. Open orders with no day count as today's. Each sheet keeps its number, such as DR0001, when you print it again. Remarks show the note for the driver. Your internal notes stay off the sheet.

## Work on many orders at once

Tick the box on each row, or the box in the heading for the whole page. Ticks stay as you change pages, and clear when you change tab. A bar appears above the list:

Screen: The bar for ticked orders. the chapter "Dispatch" has the same one.
  (1) One driver and one day for all of them, as delivery or pickup driver.
  (2) A new status for all of them, from the steps they can take next.
  (3) Labels and the run sheet.
  (4) A WhatsApp message to the customers.

- Change status lists only the statuses every ticked order can move to now. When they are at different steps, a line asks you to pick orders at the same step. Failed takes one reason for all, and In Transit one warehouse.
- WhatsApp sends one message to each recipient from your company's number: Delivery day, Order received, On the way or Not delivered. Only messages marked Approved can go, and an order cannot get the same message twice in 10 minutes. The number is connected in the chapter "Settings".

Each action takes up to 200 orders. Orders that cannot change are skipped: a list says why, such as the step they must take first, and they stay ticked.

# Chapter 4: Dispatch
Where: Work › Dispatch
Who: Administrators, dispatchers and custom roles with access to Dispatch. Only administrators can change the auto assign rules.
Your hub for the day. Every open order and every driver on one live map, and a driver for each order in a click.
## The page at a glance

Dispatch opens in Map view: your orders in a list beside the live map. The line under the title shows today's date, the open orders and the orders done today.

Screen: The top of Dispatch: the header, the quick filters and the tabs.
  (1) Today's date and counts. Live shows while the map updates as drivers move.
  (2) Warehouse: show one warehouse's orders. It appears once you have two warehouses, or when you work with only some of them.
  (3) Switch between Map, Board and List.
  (4) Scan and the More menu.
  (5) Import and New order.
  (6) The quick filters.
  (7) The tabs, with search and filters on the other side.

Scan holds Scan a barcode, Scan a QR code and, with a warehouse, Scan to receive here. More holds Run sheet, Export the board (CSV), Print Report and Full screen map (control room) (the chapter "Live map"). Import and New order work as in chapters the chapter "Upload orders" and the chapter "Orders".

### Work on one city

The pill with a pin in the header, beside Warehouse, shows only the orders going to one city. Its name follows your country: Emirate in the United Arab Emirates, the country's own division where Traseallo lists them, else City. Pick All to see every city again, or Not set for orders without one.

Like the warehouse switch, it narrows the whole page: the numbers in the header, the map, the board, List view, Pickups, Export the board (CSV), Print Report and Auto Assign All. The page address keeps it. An order's city is the region on its drop off, or its zone's when it has none (see the chapter "Orders").

### Quick filters

Click a chip to filter the lists and the map. Click it again to see everything.

| Chip | What it shows |
|---|---|
| All | Every open order. |
| Unassigned | Orders with no delivery driver, including orders already collected that still need one. |
| In progress | Orders that have a driver and are not finished. |
| Unpriced | Open orders with a delivery fee of 0. |
| Waiting for your OK | Merchant orders over their credit limit, to approve or cancel. |
| To return | Failed orders to take back to the merchant, in the List view. |
| Late | Open orders past their due time. |
| Failed today | Orders that failed today. |

The last five show only while they have orders. An order is late once the time chosen under When has passed, on your company's clock. Orders sent As soon as possible are never late.

### The tabs

Deliveries holds your open orders. Pickups holds orders waiting to be collected, see below. Returns works as in the chapter "Returns". At warehouse appears once you have a warehouse, and Chats once customers can write to you on WhatsApp.

### Find an order

- The search box matches order number, reference, recipient, sender, phone, area, barcode, tracking code and the stops. Type a package barcode and press Enter to find its order and tick it.
- Scan uses your camera. Without one, type the code under Or enter barcode manually.
- Zone, Shipper, Driver and Date (the day the order was created) narrow the lists. Filters adds Status, Payment and Sort By. Clear All resets them.

Choosing a merchant also opens their panel. The merchant filter works on Pickups too. The other filters work on Deliveries and At warehouse only.

Keyboard shortcuts: R reloads, M switches between Map and Board, F opens Filters, 1 and 2 open Deliveries and Pickups, Shift + A runs Auto Assign All and Esc closes the open order.

The board reloads every 30 seconds, and the map also updates as orders change and drivers move. A short sound plays when new unassigned orders arrive.

## Map view

Screen: Map view: the order list, the live map and an open order.
  (1) Search, then three lists: Unassigned, In progress and Drivers.
  (2) An order waiting for a driver. Its number is the number on its pin.
  (3) Assign opens the assign window.
  (4) The map tools: Select, Draw area and Map options.
  (5) What the pins mean.
  (6) The panel of the order you opened.

A card shows the merchant, the area, the cash to collect, the service and the due time, in red when late. Point at a card and its pin lifts. Click it to open the order in the column beside the map, and the map moves to it.

| On the map | What it is |
|---|---|
| Coral pin with a number | An order waiting for a driver. The number matches its card. |
| Small navy dot | An order on the way. |
| Red pin | A late order. |
| Small green dot | An order done today. Hidden until you switch it on. |
| Round driver marker | A driver with a known position, in the colour of their status. Grey when the position is older than 30 minutes. Offline drivers are not shown. |
| Name tag | Your main address, and each warehouse with how many orders wait there now. |
| Outline with a name | A zone, with its Zone fee when it has one. |

Click a pin, a driver or a warehouse to open its panel. Map options chooses what the map shows: Waiting for a driver, On the way, Done today, Drivers, Warehouses (with waiting counts), Zones and their prices and Driver routes, and the Map style. Your choices stay in this browser.

The Drivers list shows each driver's status, load, zone, last signal and cash held. Their panel shows Today, Route now, Cash (the chapter "Finance") and Run sheet.

One panel shows at a time. The order panel does everything an order page does, see the chapter "Orders". In the other views it slides in over the page.

## Board view

Screen: Board view: waiting orders, orders under way and every active driver.
  (1) Unassigned, with Select All, Auto Assign All and the gear for the rules.
  (2) In Progress: orders with a driver.
  (3) Drivers: the count shows who can take orders, out of all active drivers.
  (4) A driver who can't take orders stays grey, with the reason.

Order columns show 20 cards at a time: click Show More for more. The eye button opens the order. Collected orders that still need a delivery driver come first, marked Picked up, needs a delivery driver.

Under both views, Done today lists what was delivered, failed, returned or cancelled today.

List view is a table of every order, open and finished, with its own filters and an Export button.

## Assign one order

1. Find the order under Unassigned or Unassigned.
2. Click Assign.
3. Pick a driver. Their details show beside the list.
4. Check the Delivery day, then press the button with the driver's name.

Double click a driver, or press Enter, to assign at once.

Screen: Assign a driver, with the best match picked.
  (1) Search by name, phone or zone.
  (2) Narrow the list: All, Available now, In this zone and Near.
  (3) The sort, Best match first.
  (4) The picked driver: a small map, their jobs now, Call and WhatsApp.
  (5) The Delivery day and the button that assigns.

Best match puts first the drivers who are free now, close to where the job starts, with few jobs, in the order's zone and under your cash limit. Distances are in a straight line, and Near means within 5 km.

- A driver whose driving licence has ended is greyed out with the date. Add the new licence first, see the chapter "Drivers".
- An Offline or On Break driver can be picked after you confirm. They get the order when they open the app.
- With a zone rule on, the list starts with In this zone (or In this zone or with no zone when drivers with no zone are there too, since they work in every zone), then Other drivers, and a driver from another zone is marked in amber. You can still pick anyone, and the order's history records it.

A Pending or Confirmed order becomes Assigned, planned for the day you chose, and the driver is told in the app. A collected order becomes Assigned Delivery.

By default, an order not accepted within 30 minutes goes back to Unassigned. This counts only for orders planned for today or earlier. Administrators set it in Settings › Automation, under Take back orders a driver doesn’t accept.

### Change or remove the driver

On a card under In Progress:

- Reassign opens the same window, with the day.
- Unassign asks first, then the order returns to Unassigned. An order already collected stays collected and waits for a new delivery driver.

In Map view, change the driver in the order's panel.

## Drag and drop

In Board view, drag a card from Unassigned onto a highlighted driver and let go. It assigns the order for today. Only Available and Busy drivers take a drop.

## Auto Assign

In Board view, Auto Assign on a card picks a driver for that order. Auto Assign All above the column does it for every Pending and Confirmed order, oldest first, after you confirm. With a warehouse or a city chosen in the header, only their orders. In Map view, a link at the top of the Unassigned list does the same.

### What it really weighs

1. It looks only at active drivers set to Available whose licence has not ended. With a zone rule on, Busy drivers under the limit count too. On Break and Offline drivers are never picked. With Set drivers offline when their app goes quiet on, neither is a driver whose app has sent no location for longer than its Minutes without a location (60 by default).
2. It removes drivers who break a rule below.
3. With a zone rule on, it tries the groups under Zones in turn.
4. It scores the rest: kilometres to the pickup point, plus 10 for every open order. The lowest score wins.

So one open order weighs the same as 10 km. Distance is by road where your region has road routes, otherwise a straight line, from the last position the driver's app sent. A position counts for the Minutes without a location set in Settings › Automation (60 by default), never longer. Drivers whose distance is known always come first. When a distance can't be known (no position that counts, or an order without a pin), a driver who works in the order's zone counts as being there, and the rest come last. With equal scores, fewer open orders wins, then the driver added first. A driver with no zone works anywhere and is picked by where they are. Rating is only a minimum. Traffic and time windows play no part.

| Rule | Default | Effect |
|---|---|---|
| Max orders per driver | 5 | A driver with this many open orders gets no more. |
| Min driver rating (0 = off) | 0 | Lower rated drivers are left out. |
| Max distance to pickup (km, 0 = unlimited) | 0 | Drivers farther from the pickup are left out. |
| Enforce vehicle capacity by weight | On | Up to 5 kg, any vehicle. Over 5 kg at least a motorcycle, over 20 kg at least a car, over 50 kg at least a van, over 200 kg a truck. |

To change the rules, click the gear beside Auto Assign All, edit them and click Save. They are also in Settings › Automation, next to Assign new orders automatically. That switch starts off. Turned on, it gives new orders a driver every minute by the same rules, an hour ahead for orders scheduled later, and never back to a driver the order already had.

Careful:
Only administrators can save these rules. For a dispatcher, the gear panel shows the default values, not your company's.

A driver given an order by Auto Assign turns Busy, so the next click skips them, unless a zone rule is on. Auto Assign All can give one driver several orders, up to the limit, and lists what it left out under View skipped orders. Orders waiting for your OK get no driver until you approve them. Collected orders, and orders with their own pickup driver, need a driver chosen by hand.

### Zones

Zones in Settings › Automation decides how much an order's zone counts. An administrator sets it. The order's zone comes from its delivery pin, see the chapter "Zones".

| Setting | Who gets the order |
|---|---|
| Off | Zones play no part. This is how it starts. |
| Prefer the order’s zone | Drivers in the zone and drivers with no zone first, and the nearest of them gets it. Then anyone. |
| Only the order’s zone | Drivers in the zone and drivers with no zone, and the nearest of them gets it. If none is free, the order waits. |

- Rating, vehicle and the order limit apply first. Inside each group, the score above decides.
- A driver with no zone works in every zone, so they compete with the zone's own drivers and the nearer one wins.
- A driver with several zones counts in each of them. A zone you switched off doesn't count, so a driver whose zones are all off works anywhere.
- With Prefer the order’s zone, a group too far from the pickup is skipped for the next one.
- An order with no zone, or in a zone you switched off, can go to anyone.
- A waiting order shows No free driver in this zone on its card. With Assign new orders automatically on, it is tried again until a driver fits.
- Distance is still measured to the pickup, so a driver in the zone can be far from it.

Tip:
Before you turn this on, check your drivers' zones, see the chapter "Drivers".

## Work on many orders at once

Tick orders on their cards, or use Select All on a list. A dark bar appears, the same bar as in the chapter "Orders". It takes up to 200 orders at a time.

On the map, Select lets you click pins to add them. With Draw area, drag around the orders and let go: the orders inside are selected. Clear removes the area and the selection.

Screen: The bar for selected orders.

| Button | What it does |
|---|---|
| Assign driver | The assign window for all of them, with the Delivery day. Busy, On Break and Offline drivers ask you to confirm first. |
| Assign pickup driver | Choose who collects the orders. No pickup driver clears it. |
| Change status | Offers only the statuses every selected order can move to next. Failed asks for one reason, and In Transit asks for the warehouse if you have any. |
| Print labels | Opens the Print labels window: pick the paper, then print or download. |
| Run sheet | Opens the run sheet window. |
| WhatsApp | Messages the customers, once WhatsApp is connected in Settings › WhatsApp. |

Orders that can't change are listed with the reason and stay selected.

## Pickups

Normally the delivery driver collects the order from the merchant. Use this tab when another driver should collect it, or to set a time.

Chips at the top count pickups by state. The box Orders needing pickup lists up to 10 unassigned orders with no pickup yet: click one to request it. With a city chosen in the header, the chips and lists show that city's orders only.

Screen: The Pickups tab in Board view.
  (1) The day for the pickup drivers you choose below.
  (2) A pickup card, with Schedule and the driver list.

The cards with buttons are in Board view. Map view shows the pickup points with a plain list.

To give an order its own pickup driver:

1. Set the day at the top of the tab.
2. On the card, choose a driver in the Assign Driver... list.

The order moves to Assigned Pickup and the driver is told. A delivery driver chosen early hears only after the pickup. With no delivery driver, the collected order waits under Unassigned, marked Picked up, needs a delivery driver. Orders with several stops have no list: their delivery driver collects them.

To set a time, click Schedule, fill in Pickup Time (Start), then click Schedule Pickup. The scheduled date becomes the pickup day.

If a pickup fails, the card shows Pickup failed with the reason, and your team gets a notification. Click Reschedule or choose another driver to try again. Remove hands the pickup back to the delivery driver.

Note:
This tab loads when you open it and after your changes: to see new pickups, open another tab and come back. Drivers confirm pickups in the app.

## Warehouses and chats

At warehouse shows the orders waiting in a warehouse now, with Scan to receive here above them. Click a warehouse on the map to open its panel: what waits there, who takes parcels from there and today's totals, and a button that lists its orders in List view to send them out. See the chapter "Warehouses".

Chats appears once customer replies are on in Settings › WhatsApp, or a chat exists. Choose Needs reply, Answered or All chats, then open a chat to read and reply from your WhatsApp number, or to open its order.

## Routes on the map

Dispatch has no route planner of its own. Driver routes in Map options draws a line from each driver to where they head next: the pickup, the next stop or the drop off. A dashed line is straight, where there is no road route. Orders given by Auto Assign show estimated minutes and kilometres on their Board cards. The full screen map can look for a shorter order of a driver's stops with Optimize Route (the chapter "Live map").

Note:
Road routes work in some regions only. Routes never look at traffic, time windows or vehicle capacity.

## Run sheets

A run sheet is the paper list a driver takes for a day, or for up to 31 days.

1. Open More › Run sheet. It is also on the bar for selected orders and in the driver panel.
2. Choose the Driver, then Deliveries (by zone) or Pickups (by merchant).
3. Choose the days: a shortcut, or From and To. Tick the box below them to list finished orders too.
4. Check the totals, then click Print run sheet.

Screen: The run sheet window, with totals for the chosen driver and days.

The PDF opens in a new tab, with your logo (or company name), the totals, a barcode per order and signature lines. Printing the same sheet again keeps its number. Different days make a different sheet with its own number.

An order counts on the day chosen when its driver was assigned. Open orders with no day count as today. The Pickups sheet lists only orders with their own pickup driver.

## Export and print

More › Export the board (CSV) saves a CSV file, and Print Report opens a report to print. Both list Unassigned, In Progress and orders done today, ignore your search and filters but follow the warehouse and city chosen in the header, and use English headings. Collected orders still waiting for a delivery driver are left out. For a filtered file, use Export in List view.

# Chapter 5: Live map
Where: Work › Dispatch › Map
Who: Administrators, dispatchers and custom roles with access to Dispatch.
See where your drivers are, where they are heading, and which orders still wait.
## Where to find it

Dispatch opens on its Map view: the order list on one side, the live map in the middle, and the panel of whatever you open on the other side. See the chapter "Dispatch".

The Dashboard has a copy for looking only. For a big screen, More › Full screen map (control room) opens the map on the whole page.

Screen: The map in Dispatch, with a driver open.
  (1) The order list. The numbers on the cards match the pins.
  (2) A driver. The colour is their status.
  (3) An order Waiting for a driver.
  (4) Select, Draw area and Map options.
  (5) Map style, fit everything, zoom and full screen.
  (6) What the pins mean.
  (7) The driver's panel.

## What the map shows

Each driver with a position is a truck in a circle: green for Available, orange for Busy, light blue for On Break. An arrow shows which way they are heading, when the phone sends it. Point at a driver for their status and the age of their position. A position older than 30 minutes turns the circle grey. Offline drivers are not on the map.

| Pin | Order |
|---|---|
| Coral, with a number | Waiting for a driver. The number matches its card in the list. |
| Small navy dot | On the way |
| Red | Late: past its scheduled time |
| Small green dot | Done today, when you switch it on |

Your main address and each warehouse have their own pin, with the number of orders waiting there. Zones show as dashed outlines with their name and base fee.

## Click to act

- A pin opens the order's panel beside the map.
- A driver opens their panel: status, when the app was last seen, today's jobs and the cash to hand in.
- A warehouse shows its orders and opens its panel.
- Shift, Ctrl or Cmd and click adds a pin to your selection. Or switch on Select and click pins.
- Draw area: draw around an area, and its orders join the selection, ready to assign.

## Map options

Map options chooses what is On the map: orders Waiting for a driver, On the way and Done today, Drivers, Warehouses (with waiting counts), Zones and their prices and Driver routes. Pick a Map style: Street, Light, Dark or Satellite. Your browser remembers both.

With Driver routes on, each driver with an order gets a line to their next stop: the pickup until they collect it, then the active stop of a multi stop order, then the delivery address. A solid line follows the roads. A dashed straight line means there is no road route for that trip. Point at a line for its distance and time.

## How fresh the positions are

The driver app sends a position about every 30 seconds, unless the driver is Offline. The map loads new positions every 15 seconds, or every 10 seconds when its live connection drops. While the connection is up, order changes show up within seconds and Live shows in the Dispatch header.

## The full screen map

New companies land here after sign up. The bar across the top opens the Orders, Drivers and Routes panels, and has a search, Select on map and New order.

Administrators and dispatchers also have a city choice in that bar, with a pin. Its name follows your country: Emirate in the United Arab Emirates, the country's own division where Traseallo lists them, else City. Pick one and the orders on the map, in the panels and in the counts are only the ones going there. Not set shows orders without a city. The page address keeps your choice. In Dispatch, the same choice sits in the header and narrows the map there too (the chapter "Dispatch").

Each waiting order has Assign and Auto. Click a driver for their phone, speed and next stop, with Call, Navigate for Google Maps directions to them and, for a busy driver, Optimize Route.

A banner shows for a few seconds when a driver reaches a pickup, a stop or a drop off point.

# Chapter 6: Drivers
Where: Manage › Drivers
Who: Administrators, dispatchers and team roles that include Drivers. Driver pay is for administrators.
Everyone who drives for you: who is on the road, how they are doing, their papers and their pay.
## The list at a glance

Screen: The Drivers list, with the cards that need you on top.
  (1) The tabs, each with its count.
  (2) Search, the filters and List or By zone.
  (3) Needs attention: what needs you now, with a button for each.
  (4) The status list in the Now column.
  (5) Edit, Move to zone and Run sheet for this driver.

The tabs split your team: All drivers, On the road now, Needs attention, Joining and Not active. Search by name, phone or plate, or filter by zone, vehicle or status.

| Column | What it shows |
|---|---|
| Now | The status, and the orders in hand or when they were last seen. |
| Based at | Their main zone, with any other zones they work in under it. During a cover, the zone they go back to. |
| Today | Orders done out of the orders given today. |
| On time | Deliveries on time in the last 30 days. Under 85% is red. |
| Rating | The customers' average. New until the first rating. |
| Cash | Cash on delivery they hold now. Red over your limit. |
| Papers | All good, a paper ending or ended, or None yet. |

Drivers on the road come first. Click a column title to sort by it, or a row to open the driver's page. Show all shows more than 100 rows.

### Needs attention

Up to three cards sit above the list, the most urgent first:

- Cash over your limit. Collect opens Finance › Driver cash.
- A driving licence has ended. Add licence opens their papers.
- A paper has ended, or ends within 30 days.
- A 1 or 2 star rating this week. See review opens their reviews.

The rest are behind the Needs attention tab. An administrator sets the cash limit in Settings › Finance rules. With no limit, no cash card shows.

## Add a driver

1. Click Add Driver. The sheet Add a driver opens over the whole screen.
2. Enter the Full name and Mobile number. The country code starts on your company's country. Check it before you type.
3. Pick the vehicle and add the Plate number and Driving licence number. Auto Assign uses the vehicle type, see the chapter "Dispatch".
4. Under Work, pick their zones in Zones (see Zones below) and choose the Status. It starts on Available.
5. Under Pay, leave the amounts empty to pay the company rates.
6. Leave Password (optional) empty for a random one, or type your own: at least 8 characters, with a letter and a number.
7. Click Add driver.

Screen: The Add a driver sheet.
  (1) The country code of the mobile number.
  (2) The vehicle types.
  (3) Pay. Empty means the company rates.
  (4) Empty means a random password.

The window Driver Account Created shows the Username and Password once. Copy them now. If you entered an email, the window says whether they went by email; otherwise pass them on yourself. The driver signs in to the Traseallo Driver app, see the chapter "Driver app".

- A phone number already in use is refused, even if that driver is switched off. Switch that driver back on instead.
- Drivers count as users on your plan. At the limit, an upgrade window opens.
- A driver with no zone can work anywhere.
- Import adds many drivers from a spreadsheet, see the chapter "Upload orders".

## Drivers who join with a link

New drivers can sign up themselves and send their papers. You check and approve.

1. Click Join link and share Your join link with Copy, QR code or Send on WhatsApp.
2. The driver checks their mobile with a code sent on WhatsApp, then adds their vehicle and photos of their papers. The papers follow your company's country: driving licence, ID and vehicle registration, and in some countries a visa.
3. Your team gets a notice and the request shows in the Joining tab. Click it and open each paper to check the number and date.
4. Pick their zones in Zones, choose the Pay and tick the checks you did.
5. Click Approve and send the login. The driver is added with their papers approved.
6. Click Send the login on WhatsApp. WhatsApp opens on your phone with the login and the app links.

Screen: The Joining tab with one request open.
  (1) The join link, with its switch.
  (2) The requests.
  (3) The papers. Click one to see the photo.
  (4) Approve and send the login, Ask for a paper and Reject.

- A paper missing or not clear? Click Ask for a paper, tick the papers, click Ask for these and send the message. The driver finishes with the same link and number.
- Reject takes a reason that only your team sees.
- While the switch is on Paused, nobody can sign up.
- Approving needs a free user on your plan.

## A driver's page

Click a row to open the driver's own page. The top shows their status, rating, vehicle and zone, with WhatsApp, call, Open in Dispatch, Edit and, when they hold cash, Collect cash.

Screen: A driver's page on the Overview tab.
  (1) The status, rating and the buttons.
  (2) The tabs.
  (3) The last 30 days in numbers.
  (4) Deliveries per day, on time and late.

| Tab | What is on it |
|---|---|
| Overview | The last 30 days, deliveries per day, where they deliver, recent jobs, today, pay this week and papers. |
| Jobs | Every order they had. Filter by In hand, Delivered or Failed or returned. |
| Performance | On time, first try, failed and returned, 8 weeks in a chart and the Customer reviews. |
| Cash and pay | The cash they hold against your limit, and their pay this week with its rule. |
| Papers | Their papers with the end dates. |
| Vehicle | Type, plate, model, colour, licence and ID number. |
| Settings | Work: zone, pay rule, joined date and status. Login: username, phone, email and the login buttons. |

On time means delivered by the time promised, else by the scheduled time, else within 3 hours of pickup, as in Reports. First try means no failed try before.

## Edit a driver

Edit at the top of the page, or the pencil in the list, opens the whole sheet. The cards on the page open only their part: Edit vehicle on the Vehicle tab, and Edit on the Work and Login cards. Change what you need and click Save changes. A part saves only its own fields, so editing the vehicle never touches the zone or status.

A new main zone chosen here works like a permanent move, see Zones below. The password is not on this sheet: use Reset login.

## Papers and licences

1. On the Papers tab, click Add a paper.
2. Choose the paper, add its end date if it has one, and pick a photo or PDF of up to 8 MB.
3. Click Save paper. A paper your team adds is approved at once.

Papers a driver sends show Waiting for your check: click Approve or Reject. A paper that has ended, or ends within 30 days, shows in Needs attention, and your administrators get an email before papers end.

Careful:
When a driver's driving licence has ended, no new orders reach them: assigning by hand, Dispatch, Auto Assign and pickups all refuse. The page shows No new orders: the driving licence has ended. Add the new licence with its end date to lift it. A driver with no licence paper, or one without an end date, is not stopped.

## Zones

A driver works in one zone or several, or has No zone, which means anywhere. Only your team changes this. Zones matter when your company turns on a zone rule: orders then go to drivers who work in the order's zone or have no zone, the nearest first, see the chapter "Dispatch". With the rule off, zones are only labels.

### Several zones

When you add or edit a driver, or approve a join request, type in Zones to search by zone or region, and click each zone they work in. Each one shows as a chip.

The first chip is the main zone, marked Main. Lists show it first, and a move changes it. Click another chip's name to make it the main zone, or its × to take it off. Leave the box empty for No zone.

### Move a driver

1. Click the pin in the list, or Move to zone on the Settings tab. For several drivers, tick them and click Move to zone in the bar.
2. Under Move to, choose the zone, or No zone (works anywhere).
3. Under For how long, choose Permanently, Until the end of today or Until a date and time.
4. Read What happens to their orders, add a reason if you like, and click Move.

Screen: Moving a driver until the end of the day.
  (1) How long the move lasts.
  (2) What happens to this driver's orders.
  (3) Nothing changes until you click here.

| The driver's order is | What happens |
|---|---|
| Collected | It stays with the driver. |
| Not collected yet | It stays with the driver, unless you tick Send these back to Dispatch. It then goes back to Unassigned, just like Unassign. |
| A pickup only this driver can do | It stays. Change the pickup driver in Dispatch. |

The driver gets a notification with the new zone. Their pay, cash and past orders don't change.

A move changes the main zone only, so the driver keeps their other zones. A move to No zone (works anywhere) takes them all away.

### Lend a driver for a while

A move with an end is a cover. Until then, the driver counts as part of the new zone. When the time is up they go back by themselves, keep their open orders and get a notification. Times are on your company's clock.

- The list and the driver's page show when and where they go back.
- During a cover, their other zones stay as they are.
- To extend a cover, move them to the same zone with a later time. To keep them there, choose Permanently.
- A permanent move to any other zone cancels the way back.
- If the zone they came from is gone by then, the first of their other zones that is still on becomes the main zone. If there is none, they get No zone and your team is told.

### See where drivers are short

Click By zone. Each row is a zone with its free, busy and offline drivers and the orders with no driver yet. A driver with several zones counts in each of them. A zone with more orders waiting than free drivers shows Needs drivers. Orders waiting for their own pickup driver are left out.

Screen: The By zone view.
  (1) More orders are waiting than drivers are free.
  (2) Orders with no driver yet.

Click a zone to see its drivers, Add drivers or Move selected. The numbers refresh by themselves.

## Statuses

| Status | Meaning | Who sets it |
|---|---|---|
| Available | Ready for orders. | The driver, going online or signing in to the app. Automatic when their last open order ends. |
| Busy | Working on orders. | Automatic: when you assign an order on Dispatch or use Auto Assign, or when the driver accepts an order. |
| On break | Not taking orders. | The driver, in the app. |
| Offline | Not working. | The driver, going offline or signing out. Automatic when the app sends no position for 60 minutes, and when you switch the driver off. |

An administrator can change the 60 minutes, or turn it off, in Settings › Automation. The check runs every 10 minutes and counts drivers who never sent a position, so a new driver soon shows Offline until they go online in the app.

Set a status yourself in the Now column or on the Settings tab. For several drivers, tick them and click a status after Set status to. Offline for a busy driver, or one with orders on the way, asks you to confirm with Proceed anyway. Their orders stay with them. The bar for several drivers skips anyone with open orders.

## Switch a driver off or back on

On the Settings tab, click Deactivate on the Login card and confirm.

The driver leaves Dispatch and the Live Map, gets no new orders and goes Offline. Their app login stops at once and they no longer count as a user on your plan. Nothing is deleted: they move to the Not active tab, marked Switched off. To bring them back, open them there and click Switch back on. This needs a free user on your plan.

Careful:
Switching a driver off does not take back their open orders. Reassign them first, see the chapter "Dispatch".

A driver can also delete their account in the app. Their name and contact details are removed and they are switched off, but their orders, earnings, cash records and ratings stay with you. Your team is told how many open orders still need a new driver. Switching them back on gives them no login.

## Reset a login

Use this when a driver loses their password. On the Login card, click Reset login, or Resend credentials when the driver has an email, and confirm.

A new random password is made and the old one stops working at once. The window New login created shows it once, and it goes by email if the driver has an address. A driver who never had a login gets one. Switched off drivers don't have this button.

## Pay

A driver can have their own rate. Click Edit on the Work card and go to Pay.

| Field | What it sets |
|---|---|
| Paid per delivery as | An amount or A percent of the fee. |
| Amount per delivery or Percent per delivery | The amount, or the percent, for each delivery. |
| Amount per pickup | Paid once per order to the driver who collects it. |

Empty means the company rates. A driver's own rate replaces the company rule for them, a rate per km included, and counts for work done from then on. The Work card shows which rule a driver is on.

Collect the cash a driver holds in Finance › Driver cash. Pay is worked out and paid by the week in Finance › Driver pay, where the company rates are set. See the chapter "Finance".

## Run sheets

Click the notes button in the list, or Run sheet on the Settings tab. It is the same window as on Dispatch. Choose the type and the days, then click Print run sheet. See the chapter "Dispatch".

## Ratings and rankings

- Customers rate the driver on the tracking page once the order is delivered, see the chapter "Tracking". The rating is the average of all their rated orders, worked out again after each new one.
- A 1 or 2 star rating rings your team's bell and shows in Needs attention for a week.
- The Performance tab lists the reviews with their stars, tags and comments.
- For rankings, open Reports › Drivers and its Driver leaderboard. See the chapter "Reports".

# Chapter 7: Shippers
Where: Manage › Shippers
Who: Administrators, dispatchers and team roles that include Merchants. Only administrators change prices or record payouts. Money needs Cashflow in the role.
The businesses you deliver for: how they are doing, their prices, pickups, money and portal, in one place.
## The list at a glance

A merchant is a business you deliver for. Some screens, such as Pricing, say client for the same thing.

Screen: The Merchants list with its alerts.
  (1) The tabs, each with its count.
  (2) Search and the filters.
  (3) Merchants who need you, with a button for each.
  (4) One row per merchant. Click it to open their profile.

The tabs are All shippers, Needs attention, New this month and Not active. Each row shows orders in 30 days and the trend, the share delivered and returned, the price list, the portal and the status. Roles with Cashflow also see Money: what you owe them, or what they owe you.

| Alert | When |
|---|---|
| Waiting for your OK | They signed up through your link and confirmed their email. |
| Over credit limit | They owe more than their credit limit and you hold orders over it. |
| Claim open | A case about money is open. |
| Orders dropping | Orders down 30% or more on the 30 days before, from at least 10. |
| High returns | Over 10% of the last 30 days' orders came back, from at least 10. |
| Quiet | No order for 14 days. Remind opens WhatsApp. |
| Overdue | An invoice of theirs is past its due date. |

Export downloads the merchants, with your search and type filter, as a spreadsheet. Import adds many merchants at once, see the chapter "Upload orders".

## Add a merchant

1. Click Add shipper. The sheet Add a shipper opens.
2. Enter the Business name and Phone and WhatsApp. The country code starts on your company's country. The contact person and email are optional.
3. Pick What they sell: Online shop, Shop, Restaurant, Pharmacy, Marketplace seller, Business documents or Individual. This sets the type your pricing rules read.
4. Search the Pickup address or tap the map, and choose when they want collections.
5. Keep Your standard prices, or, as an administrator, choose Same as another shipper. Choose how they are Paid by.
6. Leave Send a portal invite on WhatsApp and email on to invite them to their portal.
7. Click Add, or Add and book the first pickup to go straight to a new order for them.

Screen: The Add a shipper sheet.
  (1) Your sign up link, to let them sign up themselves.
  (2) What they sell. It sets their type.
  (3) The pickup address and its pin.
  (4) The portal invite.

The last screen says where the invite went. Send the invite on WhatsApp opens WhatsApp on your phone with a link to set their password, valid for 7 days. A phone or email that already belongs to a merchant says who has it. Merchants your team adds can send orders right away.

You can also add one while making an order: type a name under Shipper in the New order sheet and choose Add a new shipper. No portal invite goes out from there. For a parcel from a private person, choose A person instead; no merchant is made. See the chapter "Orders".

## Sign ups through your link

1. Click Invite by link, then Copy link, and share the link.
2. The merchant signs up and confirms their email. Your team gets a notice and an email.
3. Open them and check their details. Their phone is not checked, so call or WhatsApp them first.
4. Click the OK button with their name, pick What do they sell? and click OK them. Or click Decline with a reason only your team sees.

Until you decide, they can sign in and add pickup addresses, but nobody can make orders for them. A declined merchant can't sign in. Nothing is deleted, and OK them instead still opens their account.

## A merchant's profile

Click a row to open the profile. The top shows their status and health, with Open in Dispatch, WhatsApp, Statement and a new order button.

Screen: A merchant's profile on the Overview tab.
  (1) The status and health chips.
  (2) The buttons.
  (3) The tabs.
  (4) This merchant in numbers.

| Tab | What is on it |
|---|---|
| Overview | Their numbers for 30 days, orders per day, where orders go and why some did not arrive first time. |
| Orders | Their orders, newest first. |
| Customers | The people they send to, with last address and notes for drivers. Other merchants never see them. |
| Prices | Their price per area against your standard, and their extras. |
| Pickups | Pickup addresses, the next pickups and the last 14 days. |
| Money | Their statement. |
| Performance | On time to their promise, first try, came back and why orders were late. |
| Cases | Problems they report, such as missing cash or a damaged parcel, with messages and the money fix. |
| Settings | Details, status, portal and the rules for this merchant. |

Customers and Performance need Merchants in your role, Money needs Cashflow, Cases either. To change their details, click Edit on the Details card.

## Their prices

Administrators change prices on the Prices tab:

1. Click Delivery fees per area.
2. Enter one fee in Same fee in every zone (optional), or a fee per zone under This shipper’s fee. A blank box keeps the Standard fee, and a zone's own fee beats the fee for every zone.
3. Click Save fees.

These fees apply to orders from the dashboard, their portal, the API and imports. Surge pricing still multiplies them. See the chapter "Zones".

- Copy from another shipper gives them another merchant's prices.
- Change beside their extras sets their own failed delivery charge and return trip fee.
- Send a price change notice warns them of new fees: pick the fees and a start day at least 14 days away, Save draft, then Review and send. It goes by email and opens WhatsApp on your phone. The fees change by themselves on that day.

## Rules for one merchant

| Card on Settings | What it does |
|---|---|
| Failed deliveries | Tries before it goes back and Days kept after a failed try. Empty uses your company's. |
| Delivery promise | By when their orders should arrive. Only administrators change it. |
| New orders | Pause new orders: their portal and the API refuse new orders, and your team can still make them. Resume new orders opens them again. |
| Credit limit | With Hold new orders over the limit on, orders they send that take them over the limit wait for your OK, and no driver gets them until then. A limit of 0 means prepaid. |

The reason for a pause is only for your team. Orders your team makes never wait for the credit limit.

## Give portal access

The Shipper portal card shows where they stand: No Access, Invite Sent, Temporary password or Portal Active.

- Send Portal Invite via Email shows when they have an email and no password yet.
- Set portal password or Reset portal password opens a password ready to use. Keep Ask them to choose their own password the first time they sign in ticked, click Set password, then Copy sign-in details and send it privately. A phone alone is enough: they sign in with their mobile.
- Share Portal Access via WhatsApp sends the portal link and their sign in name, never a password.

Careful:
The password is shown only once. If it is lost, set a new one. See the chapter "Shipper portal".

## Read their statement

1. Click Statement at the top of their profile.
2. Choose This month, Last month, This year or Custom.
3. Click Export CSV or Download PDF to keep a copy.

A positive balance is owed to the merchant; a negative one is what they owe you. When the period runs to today, What makes up the balance now splits the balance into its parts. The merchant sees the same statement in their portal.

An invoice paid from the shipper's balance shows twice: its payment, then Taken from the balance, so the balance stays right. Until the next payout takes it, What makes up the balance now lists it as Invoices paid from the balance, taken at the next payout.

Screen: A merchant's statement on the Money tab.
  (1) The balance at the start and the end of the period.
  (2) Every line, with the balance after it.
  (3) What makes up the balance now.

## Send statements to several shippers

People who see Finance get a box on each row of the list.

1. Tick the shippers, or the box in the heading for all shown. A bar says how many you chose.
2. Press Send statements in the bar.
3. Choose the period: This month, Last month, This year or Custom.
4. Choose the Language of the PDF and the message, then press Make the links.
5. For each shipper, press Send on WhatsApp. Your company's WhatsApp opens with the message and the link ready: press send there.

Screen: The links are ready for each shipper.
  (1) How many you have opened in WhatsApp so far.
  (2) Send on WhatsApp, Copy message and PDF for each shipper.
  (3) Change the period.

The message greets the shipper, names the period and their balance, and links to their statement PDF. Each link works for 30 days, and the PDF shows the statement as it is when opened. A shipper with no phone number gets Copy message only. You can choose up to 200 shippers at a time.

## Pay them

Cash on delivery belongs to the merchant and your delivery fees belong to you. A payout settles both. In Finance › Shipper payouts, administrators click Pay shippers, or tick the merchants to pay, choose how they are Paid by and confirm. See the chapter "Finance".

Careful:
This only records the payout. It does not send money, so make the transfer yourself.

## Switch a merchant off

Click Deactivate on the Status card. Nothing is deleted: they can't sign in to their portal and are not offered on new orders, while their orders and money stay. Activate brings them back.

# Chapter 8: Tracking
Where: The search at the top of every page, and Work › Dispatch or Orders.
Who: Everyone on your team who can open Dispatch or Orders. The customer's tracking page is public. Its setting is for administrators.
Find any shipment in seconds, and see the page your customer sees.
## Find a shipment

Search from any page:

1. Click Search… at the top of the page, or press Ctrl K (⌘K on a Mac).
2. Type or paste an order number, tracking code, reference, phone, name or package barcode.
3. Press Enter to open the first result in Dispatch's order panel, or click the one you want.

A barcode scanner works here too: it types the code and presses Enter for you.

Screen: The search window with an order and a package found.
  (1) What you typed.
  (2) The orders that match.
  (3) The package barcodes that match.

- In Dispatch, the List view has its own search: Order number, barcode, phone or name. Scan opens the camera with Scan a barcode or Scan a QR code and puts the code in that search.
- Orders has Search orders.
- Old links to the Tracking page open Dispatch's List view with the search filled in.

## Share the tracking link

Every order has a public tracking page. No sign in is needed to open it.

- In the order panel, Track Live opens the page. WhatsApp Recipient opens WhatsApp with a message that includes the link.
- Copy tracking link copies the order's tracking code. To send the whole link, use WhatsApp or copy the address of the open page.
- On the Orders page, the arrow on a row opens the tracking page.
- The order emails your customers and merchants get carry the link, and the QR code on a printed label opens it.

## What your customer sees

The page leads with your company: your logo, your name and a button to call you. Traseallo shows only as a small line at the bottom. The customer can switch the page's language.

Screen: The customer's page for an order on its way.
  (1) The status in customer words, with the four steps.
  (2) When it should arrive.
  (3) The delivery area and the driver on the map.
  (4) The driver's first name and vehicle.
  (5) Every step with its time.

- **Status**: a short title and message, and the steps Received, Picked up, On the way and Delivered.
- **When**: Arriving around with the minutes left, Expected by, or Scheduled for. A time that has passed is not shown.
- **Map**: the delivery area from the start. Once the parcel is on its way, the driver's position and how far away they are, marked Live while it is fresh.
- **Driver and cash**: the driver's first name and vehicle, and Cash to pay on delivery with the amount.
- **Journey**: each step with its time. Full history shows every change.
- **Order Details**: From the shop, Deliver to with the name and area, and Payment. Each parcel shows when there are several.
- **Help**: Share and Call.

Assigned Pickup shows as Driver Assigned and Assigned Delivery as In Transit. Your own status names do not show here. The page updates every 15 seconds while the parcel moves, and every minute before that.

After delivery, the page shows the time, and the name of who received it when your team entered one while marking it delivered.

The page never shows the street address, the delivery fee, your internal notes or the driver's full name. The delivery point on the map is rounded.

Careful:
Notes on Failed, Returned and Cancelled changes show to the customer as the Reason, with a button to call you. Write them for the customer's eyes.

## Ratings after delivery

Once an order is delivered, the page asks How was your delivery?

1. The customer taps 1 to 5 stars.
2. They can tick quick tags under What went well? or What went wrong?, and add a Comment (optional).
3. They tap Send rating.

Screen: The rating card on a delivered order.
  (1) The stars.
  (2) The quick tags.
  (3) The comment and Send rating.

Each order can be rated once, within 14 days of delivery. After that the page shows the rating given. The rating counts towards the driver's average, and a 1 or 2 star rating rings your team's bell. See the chapter "Drivers".

## Tracking page settings

By default customers call your company number, not the driver. To show the driver's mobile, with a call button, and the plate, an administrator turns on Show the driver’s mobile and plate under Public tracking page in Settings › Customer messages › Emails and tracking page, then saves. Your logo, name and phone come from Settings › Company and country. Without a company phone, the page has no call button.

## Labels and printed barcodes

- Print Label in the order panel opens the Print labels window for an order's label. What a label shows is set in Settings › Labels and documents, see the chapter "Orders".
- Merchants print barcode labels ahead of time on their Barcodes page, see the chapter "Shipper portal". Unused ones expire after 30 days.
- Scan or type such a label into Printed barcode label (optional) in the New order sheet, or into the barcode column of an import. It becomes the order's tracking code. An unknown, used or expired code is refused.

# Chapter 9: Upload orders
Where: Work › Orders › Upload, or Dispatch › Import
Who: Administrators, dispatchers and any team role that includes Dispatch. Only administrators see Past orders and Opening balances.
Bring in a file of orders, or your merchants, drivers and balances from your previous system. Every row is checked before anything is saved.
## Choose what to import

Press Upload on the Orders page, or Import in Dispatch. The window opens on its first tab.

| Tab | What it brings in |
|---|---|
| Open orders | Orders still to deliver. They are priced and wait for a driver like any new order. |
| Shippers | Contacts, addresses, zones, delivery fees and portal access. |
| Drivers | Vehicles, zones and commissions, with a driver app login each. |
| Past orders | Finished orders, for your reports and search. Administrators only. |
| Opening balances | What you and each merchant owed each other when you left your previous system. Administrators only. |

Files can be CSV or Excel (.xlsx). The first sheet is read, and its first row holds the column names. Any column names work, in English or Arabic: you match them to ours.

Tip:
Start with merchants and drivers. Orders and balances look them up, and a row that names a merchant who is missing needs a fix. Zones named in a file must exist too.

## Upload open orders

The Open orders tab has four steps: Upload, Match columns, Check and fix and Done. Nothing is created until the check is done.

1. Drop your file, press Choose a file, or press Paste from Excel and paste rows copied with their column names. Download the template gives you a file to start from.
2. Under Goes to, match each of your columns to ours, or choose Leave out. A star marks the three you must have: Customer phone, Customer name and Address. With no merchant column, choose the Shipper for every row (leave empty for your own orders).
3. Press the check button. Addresses are found on the map first, then each row is checked like a typed order: its phone, merchant, zone and price.
4. Fix what the check found, then press the create button.

Screen: The check of a file of open orders.
  (1) How many rows are ready, need a fix, need your decision or were uploaded already.
  (2) A row that needs a fix, with a box to correct it.
  (3) Each row's zone and price.
  (4) The cash and fees of the ready rows, and what is left in your plan this month.

| Answer | What you do |
|---|---|
| Ready | Nothing. It will be created. |
| A fix | Correct the value in the row and press Check again. |
| A decision | A merchant spelled differently, an address not found on the map, a drop off outside your zones, or no price. Press Yes, use it or Create anyway. |
| Already uploaded | Left out. |

Show only problems hides the ready rows. Download problems gives you the rows still open, to fix and upload again. With Remember this matching for files with these columns ticked, a file with the same columns is matched for you next time.

- A row is already uploaded when its reference number is in Traseallo, or an order went to the same phone and address today.
- The zone comes from the Zone column, else the pin, else an area named like one of your zones. An empty Delivery fee is priced by your pricing rules.
- Pickup place is for orders your company sends, not for rows with a merchant. Printed barcode links a label you printed before, one per order.
- For several packages in one order, write one row per package with the same reference number. The customer and address can stay empty after the first row, and another address becomes another stop. Untick Rows with the same reference number are one order if the repeats are copies.

Careful:
The template has the column names twice, in English and in Arabic. Keep one line of names, or the other line is checked as an order and needs a fix.

The new orders start as Pending. Done shows how many were created, and its button ticks them in the list for the bar. Customers get no message until you send one. Uploaded orders count toward your plan's monthly orders: when the file holds more than your plan has left, the create step stops and says so.

## Import merchants, drivers, past orders or balances

These tabs have five steps.

1. Press Template if you want our file with every column. Then drop your file, or press Choose a file.
2. Check Match the columns. Pick the right column where a match is wrong, or Not in my file. A star marks the columns you must have.
3. Set the Options, then press the check button.
4. Read the answer for each row. Nothing is saved yet.
5. Press the import button and keep the window open until it finishes.

| Answer | What it means |
|---|---|
| Will be created or Will be updated | This row will be imported. |
| Skipped | Already in Traseallo, or repeated in the file. Left out. |
| Needs fixing | Details says why. Left out. Rows that need fixing (CSV) gives you these rows to correct. |

Screen: The check for a file of merchants.
  (1) Press a card to see only those rows.
  (2) The row number in your own file.
  (3) Why a row needs fixing.

### Merchants

A row needs a mobile number and a contact or company name. For one with the same mobile number or email, choose Leave them as they are or Update them with the columns filled in the file. For new ones, choose No access for now, Email each one an invite or Give each one a temporary password. A fee in Delivery fee in every zone, or in the fee column of one zone, becomes their own delivery fee.

### Drivers

A row needs a name and a mobile number. For one already in Traseallo, choose Leave them as they are or Update them with the columns filled in the file: their app login stays as it is. Each new driver gets an app login with a temporary password, and Also email each driver their login (drivers with an email in the file) sends it to those with an email. Drivers count as users, so rows above your plan's limit are refused. The number of a deactivated driver is skipped: restore that driver instead.

Careful:
Temporary passwords are shown once. Press Download the logins before you close the window.

### Past orders

A row needs a status (delivered, failed, returned or cancelled), the recipient's name, phone and address, and a date. Past orders are saved as they were: no messages, invoices, wallet entries or commissions, and they do not count toward your plan's monthly orders. Cash on delivered orders counts as already paid out, so carry money still owed with Opening balances.

An order number already imported is skipped, so a file can be imported again safely. Rows with no order number have no such protection.

### Opening balances

Use one row per merchant, found by name, mobile number, email or ID. A plus balance is money you owe them. A minus balance is money they owe you. Their next payout settles it, and it shows on their statement. One already there stays unless you choose Replace it with the one in the file, and only while no payout has settled it.

## Limits

| Tab | Rows in one file |
|---|---|
| Open orders, Shippers, Drivers, Opening balances | 5,000 |
| Past orders | 20,000 |

A file can be up to 30 MB. Old .xls files and password protected files are refused: save them as .xlsx or CSV.

## Phone numbers without a country code

On every tab with phone numbers, a number without a code gets your company's country code. For a company in the United Kingdom:

| In your file | Saved as |
|---|---|
| 07700 900123 | +447700900123 |
| 7700 900123 | +447700900123 |
| 0034 600 123 456 | +34600123456 |

A number that starts with + keeps its own code.

## See what was imported

On Open orders, Recent uploads lists the last three uploads with how many orders each created and who ran it. On the other tabs, Recent imports lists the last five imports of that tab with the counts, the date and who ran them.

# Chapter 10: Returns
Where: Work › Dispatch › Returns
Who: Administrators, dispatchers and any team role that includes Dispatch.
Parcels coming back, followed from the request to the refund.
## Where returns live

Returns are a tab in the chapter "Dispatch", next to the deliveries and pickups. The tab shows how many return pickups are open. Inside it, the tabs All Returns, Requested, In Progress, Completed and Rejected sort the returns, and the search finds one by order number, customer or reason. Click a row to see its details.

## How a return moves

| Status | What it means | Your next step |
|---|---|---|
| Requested | The return is waiting for a decision. | Approve or Reject |
| Approved | You accepted it. | Schedule Pickup |
| Pickup Scheduled | A pickup order is waiting for a driver. | Assign a driver in Dispatch |
| Picked Up | The driver has the parcel. | Wait for delivery back to the sender |
| Received | The parcel is back with the sender. | Refund |
| Refunded | The refund is recorded. The return is closed. | None |

A rejected return is closed and cannot be reopened.

## Create a return

Create a return when a customer sends back an order they received. Only a delivered order can be returned this way, and an order has one open return at a time.

1. Press New Return.
2. Find the order by its number, tracking token, or the customer's name or phone.
3. Choose the Reason *.
4. Check Pickup Address. It starts with the address the order went to.
5. Add a Preferred Pickup Date and Notes if you need them.
6. Press Submit Return.

The search lists orders in any status. An order that was not delivered is refused when you submit, with a message that says so.

Careful:
If you change the pickup address, the driver gets the new address as text, with no map pin.

Screen: A new return, with the order found by the customer's name.
  (1) Search for the order.
  (2) The customer's details, filled in from the order.

## Send a driver

1. In the row of a Requested return, press the tick to Approve, or the cross to Reject.
2. Press the truck to Schedule Pickup.

This creates a pickup order, from the customer back to whoever sent the parcel: the order's sender, else the merchant's address, else your company. It waits in Dispatch like any other order, planned for the preferred day if you gave one. Its fee is the merchant's own return fee when they have one, else your pricing rules. The return row shows the pickup order, its status and its driver.

The return now follows that order. It becomes Picked Up when the driver collects the parcel, and Received when the order is delivered. If the pickup order is cancelled, the return goes back to Approved, so you can schedule again.

## Parcels that were not delivered

Mark the order Returned and it appears here by itself, already at Picked Up, because you hold the parcel. No pickup order is made. Press the tick to Mark Received when it is back with the sender.

A failed stop of an order with several stops arrives as Requested instead.

Note:
A returned order is billed like a failed delivery: its unpaid delivery invoice is voided, and your failed delivery charge is billed instead if you set one.

## Record the refund

1. On a Received return, press Refund.
2. Enter the Amount refunded to the customer. On a cash on delivery order it starts at the amount the customer paid.
3. Answer Who refunded the customer? and press Record refund.

| Choice | What it does |
|---|---|
| The shipper | Recorded only. No money moves in your books. |
| We did, in cash | Leaves your balance now and comes off the merchant's next payout. Only for cash on delivery orders with a merchant, up to the cash collected. |

The refund shows in the row, with who paid it. A parcel that was never delivered needs no refund. Leave it at Received: it already counts under Completed.

# Chapter 11: Warehouses
Where: Manage › Settings › Warehouses
Who: Everyone who can open Orders can see this page. Only administrators add or change warehouses.
Where your orders leave from, and the hubs where shipments wait between pickup and delivery. See what each hub holds today.
## Add a warehouse

1. Press Add warehouse and enter a Name. Each warehouse needs its own name.
2. Under Location on the map, search or click the map. The address fields fill in, and you can change them.
3. Under What is it for?, switch on one use or both, then press Save.

| Use | What it does |
|---|---|
| Orders leave from here | Offered as the pickup place in New order when your company sends an order itself. It needs a pin. |
| Parcels wait here between pickup and delivery | A hub: offered when an order goes In Transit, and counted in the report. A new warehouse starts as one. |

The locked first row is your Main address, set in Settings › General.

To change a warehouse, press the pencil in its row. Switch off In use to stop offering it. A hub with shipments inside can't be switched off or stop being a hub. Warehouses can't be deleted.

## How In Transit uses hubs

Once your company has a hub in use, every order put In Transit from the dashboard needs one.

1. Change the order to In Transit, alone or with several selected.
2. Choose the hub under Which warehouse is it in?.
3. Press Put it here.

The order then shows its hub. To move it, click the hub in the order panel, or choose Move to another warehouse in the bar for selected orders.

Screen: Choosing the hub for an order going In Transit.
  (1) How many shipments each hub holds now.

An order at a hub goes Out for Delivery before it can be Delivered. It stays counted in the hub until then, even after it gets its delivery driver. Going out, from the dashboard or the driver app, is logged against that hub. With no hubs, In Transit works without asking.

In Dispatch, Scan to receive here puts parcels into a hub one scan at a time, see the chapter "Dispatch". In Settings › Users you can limit a team member to some warehouses: Dispatch then shows them only those warehouses' orders and orders tied to none.

## Read the report

Choose a period: Today, This week, This month, Last month or Choose dates.

| Column | What it counts |
|---|---|
| In it now | Shipments there at this moment, with their cash on delivery. This one ignores the period. |
| Came in | Shipments put in this hub during the period. |
| Out for delivery | Shipments that left it for delivery during the period. |
| Delivered | Shipments delivered during the period after being there. |

Under In it now you also see how long the oldest shipment has waited. It turns to a warning at three days. Rows that are not hubs have no numbers.

Screen: The report for today.
  (1) Totals for all your hubs.
  (2) Open the shipments of one hub.

## List the shipments and download a CSV

1. Press Shipments in a hub's row.
2. Choose In it now, Came in or Out for delivery. The last two follow the period you chose. In it now shows the oldest first.
3. Click an order number to open the order.
4. Press Download CSV to save the list you are looking at.

The file adds the AWB number, your own order number, the recipient's phone and the pickup driver. Its column names are always in English.

# Chapter 12: Zones
Where: Manage › Settings › Zones
Who: Administrators only. Pricing is the next tab.
Mark where you deliver and decide what it costs. Every order finds its zone and its fee here.
## Create a zone

A zone is an area on the map: a circle, or a shape you draw. The editor has four steps beside a large map.

1. Press Add Zone.
2. Name and color: type the name and pick a colour.
3. Area on the map: choose Circle or Draw the area, and mark the area (see below).
4. Delivery price: choose what deliveries here cost (see below).
5. More settings: set the Usual delivery time (minutes) if you like, and check that the zone is Active.
6. Press Create Zone.

Screen: The zone editor, with a drawn area.
  (1) Search for a place, right on the map.
  (2) The four steps.
  (3) Choose the shape.
  (4) The price choice.
  (5) The map style button.

### Mark the area

- For a circle, search for a place or click the map, then drag the pin to adjust. Set the Radius, from 0.5 to 50 km.
- To draw, choose Draw the area and click the map to add points around the area. Search first to move the map there. Undo removes the last point. Click the first point or press Finish to close the shape. A circle you placed before turns into points you can move instead.

A drawn area needs at least 3 points and at most 500, its edges cannot cross, and it must stay within 500 km. Once drawn, drag the white squares to move a point, drag a midpoint to add one, or click a square to remove it. Redraw starts again, and Clear removes the shape.

City and the region beside it fill in from the map, and the region's name follows the country. Countries with a fixed list need one chosen. Your other zones show faintly on the map, so you can see overlaps.

### Set the zone's price

Delivery price offers two choices.

| Choice | What happens |
|---|---|
| The first one | Its name says what applies today: Use the general price (your rule for every zone), Keep the current fee (the zone's own fee from before), or Set it later (orders here get no fee yet). |
| Set a price for this zone | Enter the Delivery fee, and if you like a Per km and an Express extra. |

A price for the zone is saved on the Pricing tab as a rule for this zone and every client type. The per kg charge, cash on delivery fee, minimum and maximum come from the price that applied before, widened so the fee you typed fits. Choosing the first option again switches that rule off. Merchants with their own price in the zone keep it, and the step says how many there are.

Usual delivery time (minutes) gives the arrival estimate on the tracking page once the parcel is on its way.

## The zones list

Each card shows the area, the price a standard delivery starts from with where it comes from (Zone price, General price, Zone fee or No price yet), and how many drivers and orders the zone has. Click a card to see the zone on the map. Search and the region chips narrow the list.

- Edit opens the zone in the editor. Press Save Changes, or Discard to leave it as it was. Reshape, on circles only, opens it as a drawn area.
- The switch on the card turns a zone off. New orders stop matching it, and it leaves the map. If it is a driver's main zone, you are asked to move them first.
- The bin deletes a zone. This is refused while any order uses it. If it is a driver's main zone, you are asked to move them first. Drivers who have it as one of their other zones just lose it. It also deletes the zone's pricing rules and cannot be undone.

Note:
All prices and fees are in your company's own currency, set in Settings.

## Drivers in a zone

Click the driver count on a zone's card, or Manage in the editor, to see who works there.

Screen: The drivers of one zone.
  (1) Tick the drivers you want to change.
  (2) Bring in drivers from other zones.
  (3) Take the ticked drivers out, or send them to another zone.

- Add drivers lists drivers from other zones. Tick them and press Add selected. This zone becomes their main zone.
- Move selected sends the ticked drivers to another zone.
- Remove from zone takes away all their zones and leaves them with No zone, so they can work anywhere.

Each one opens the same window, where a move can be for good or for a while. See the chapter "Drivers". Dispatchers can't open this page: they do the same from Drivers › By zone.

Drivers who have this zone besides their main one are listed greyed out, and you can't tick them. Change their zones with Edit in Drivers.

## How an order finds its zone

The delivery pin decides.

- A pin inside an active zone takes that zone. When zones overlap, the smallest wins.
- In New order, the zone field says From the pin and names the zone under the pin. Pick another zone from the list by hand and it stays, even if the pin moves. A pin outside every zone shows Outside your delivery areas.
- Merchant portal orders take the zone from the pin. API orders use the zone they name, else the pin. Imports use the zone column, else the pin, else an area whose name matches a zone.
- With no pin and no zone named, the order has no zone.

With a zone rule on, the order's zone also decides who gets it. See the chapter "Dispatch".

## Set your prices

Open the Pricing tab. A rule prices an order. A zone's fee from before is only a fallback.

1. Press + Add Rule and enter a Rule Name.
2. Choose a Zone, or leave All Zones.
3. Choose a Client Type, or a merchant under Only for one shipper.
4. Enter Base Price and any extras, then press Create.

The fee is worked out in this order:

1. Base Price.
2. Plus Price per KM times the road distance from pickup to delivery.
3. Plus Price per KG times the weight.
4. Plus Express Surcharge on Express and Same Day orders.
5. Plus COD Fee (%) of the cash on delivery amount.
6. Times any surge multiplier.
7. Held between Min Price and Max Price.

The pickup point is the sender's pin, else the merchant's location, else your company's. If the distance cannot be worked out, the per km part is left out.

Careful:
A rule saved without Max Price gets a maximum of 500 in your currency. If your fees can go higher, set it yourself.

Screen: Your pricing rules.
  (1) Sort by Sort: which rule wins first.
  (2) How specific each rule is.
  (3) Edit, duplicate or delete a rule.

## Which rule wins

One rule prices an order. It must be active and fit the order's zone and client type. Then:

1. A merchant's own rule comes first: their rule for the zone, then their rule for All Zones.
2. A rule for the zone beats All Zones.
3. A rule for the exact client type beats All Clients.
4. The higher Priority wins.
5. Then the newest rule.

The client type comes from Shipper Type on the merchant. Orders with no merchant, and merchants of type **Other**, match only All Clients.

If no rule fits, the zone's fee from before is used. With none either, New order asks before it saves the order with a fee of 0, and orders from anywhere else are saved with a fee of 0. They show under Unpriced in Dispatch.

## Add surge pricing

1. In Surge Pricing, press + Add Surge.
2. Enter a Rule Name, then choose the Day of Week and Zone.
3. Set Start Hour and End Hour, from 0 to 23, in your company's time zone. Both hours count in full. A window cannot cross midnight.
4. Set the Multiplier, from 1 to 5, and press Create.

Surge multiplies the fee of every rule, merchant fees included. When several fit, the highest applies. It does not touch a zone's fee from before.

## Test a price

In Calculator, fill in the order and press Calculate Price. You see the fee, the rule used and the rules that lost.

Note:
When no rule fits, the calculator shows a default of 15. A real order uses the zone's fee from before instead, or 0.

History shows who changed which rule.

## Orders outside every zone

| The order comes from | What happens |
|---|---|
| New order | It shows Outside your delivery areas, and Outside your delivery zones asks you to confirm. Press Create anyway to go on. |
| Merchant portal, API | Accepted. With Don’t accept orders outside our zones on, refused. |
| Open orders import | Accepted. |

That switch is in Settings › Delivery. An order without a pin still gets through.

Unless a zone was picked by hand, such an order has no zone, so only All Zones rules can price it.

# Chapter 13: Finance
Where: Manage › Finance
Who: Administrators, dispatchers and custom roles with Cashflow pages. Only administrators pay merchants and senders, close a hub's day, record cash box moves, close a driver's week, add bonuses, fines and advances, and change the rules.
Every payment, from the customer's door to the merchant's bank. See where the cash is, collect it, bank it and pay it on.
## How the money moves

Finance is one page with tabs along the top. A number beside a tab counts what is there: drivers holding cash, your hubs, merchants owed, invoices to chase and drivers to pay.

| Tab | What you do there |
|---|---|
| Overview | See where the money is now and what needs you. |
| Driver cash | Collect the cash drivers took at the door. |
| Hub cash | Count each hub's cash at the end of the day and bank it. |
| Shipper payouts | Pay merchants their cash on delivery, less your fees. |
| Invoices | Bill merchants for your fees, once a week. |
| Driver pay | Pay drivers by the week. |
| All activity | Read every entry in your ledger. |

Take one order with 100 in cash on delivery, a delivery fee of 20, and a driver who earns 8 for it.

1. The driver delivers and takes 100. It shows under With drivers.
2. You collect it in Driver cash. The 100 moves to your hub's cash and the order is settled.
3. On a payout day you pay the merchant. The payout keeps your fee of 20 and pays 80.
4. On the pay day you close the driver's week and pay the 8.

Your balance ends at 12: the fee less the driver's pay.

Note:
These pages are records. Nothing here sends or collects real money. Move the money yourself, then record it.

## The overview

Open Finance. It starts on Overview.

Screen: Finance › Overview.
  (1) The tabs, with their counts.
  (2) Export downloads this page as a CSV file. Pay shippers opens Shipper payouts.
  (3) Where the money is now: four steps, each with its button.
  (4) Your fees, your invoices and driver pay.
  (5) Needs you now, and the cash in and out of the last 7 days.

Where the money is now follows the cash in four steps:

| Step | What it counts |
|---|---|
| With drivers | Cash taken at the door and not handed in yet, with the age of the oldest. |
| In your hubs | Cash handed in and not banked yet. It starts once you start the cash box. |
| Owed to shippers | What you owe merchants: ready to pay, plus their cash still with drivers. With senders to pay back, they are added and it reads Owed to shippers and senders. |
| Paid to shippers | Payouts of the last 30 days. |

Your earnings · last 30 days adds up the fee invoices of the last 30 days and splits them: Taken from COD before payouts, Paid on invoices and Still unpaid. Invoices shows what merchants owe, what is overdue and Due in the next 7 days. Administrators also see Driver pay.

Needs you now lists up to five things, each with a button: a driver over the cash limit, a hub with a day not closed, cash short at the door in the last 7 days, a customer refund waiting, and a sender to pay back.

## Collect cash from a driver

Driver cash lists every driver holding cash, the most first: Cash held, Oldest, their share of the cash limit and Last handed in.

The city filter at the top (Emirate in the United Arab Emirates, the country's own division where Traseallo lists them, else City) lists only the drivers holding cash from orders going to that city. Each amount stays whole, all the cash that driver holds, because collecting takes all of it. A line under the header says so.

1. Click a driver. The panel beside the list shows each order, the cash planned and the cash taken.
2. Under Paid by, set how each customer paid: Cash, Credit card, Payment link or Bank transfer. Each order starts on Cash.
3. If you have hubs, pick the one that receives the cash. With more than one, you must choose.
4. Count the cash and type it in Counted at the desk. It starts at the orders paid in cash.
5. Check each short (see below).
6. Click the confirm button, which shows the amount.

Screen: Collecting cash from a driver.
  (1) Drivers holding cash. The bar shows their share of the limit.
  (2) Each order, planned and taken, and how it was paid.
  (3) Counted at the desk.
  (4) A short, with the driver's reason and its switch.
  (5) Confirm the amount, or Print a draft first.

Every order in the panel is handed in together, and the orders turn settled. The hub's cash gets what you counted. The driver gets a receipt in the driver app. After confirming you can Send the receipt on WhatsApp or Print it.

Only the cash is counted at the desk. Orders paid by Credit card, Payment link or Bank transfer are settled with the rest, but that money went to your company's bank, not the hub. The panel shows a total for each way of paying, and the receipt lists the other ways under the cash. When nothing was paid in cash, the button reads Confirm, no cash to hand in. The shipper is still owed the goods of every order.

### Short cash

A short at the door is cash the driver took below the planned amount, with their reason. A short at the handover is a count below the cash of the orders paid in cash. Each one has a switch to take it from the driver's pay at the next closing. The switch starts on. Turn it off to let the short go. A short already handled in a merchant case shows a line instead of a switch.

Tip:
Set the most cash a driver may hold in Settings › Finance rules › Driver cash. A driver over it shows in red here and in Needs you now, and your team's bell rings once. Leave it empty for no limit.

### Cash that was not recorded

An order delivered with no cash on record does not show in Driver cash. Find it in All activity, on the uncollected tab. Once you know the driver has the cash, click Mark Collected, check the amount and click Confirm. The order then shows under the driver.

## Hub cash and closing the day

Hub cash keeps the cash in each hub. With no hub, it is one place called Main office.

### Start the cash box

Before anything else, an administrator counts the cash in the office once.

1. Open Hub cash and click Start the cash box.
2. Type the Cash in the office now and click Start the cash box.

From then on the cash adds up for you: hand ins and driver closings paid in cash come in; merchants, senders and drivers paid in cash, expenses and bank deposits go out. Bank transfers never touch it.

### Close a day

Each hub has a card with the cash in the safe and its last closing. A day not closed shows in red. Administrators close each day that had cash moves.

1. Click the close button on the hub's card. The panel shows what to expect and where it comes from.
2. Count the cash and type it in Counted. The Difference fills in.
3. If there is a difference, say why in Reason for the difference.
4. To bank the cash, pick the Bank account, check the Amount and add the slip photo with Add the deposit slip photo. Then click Close the day.
5. To keep the cash, click Keep in safe.

Screen: Closing a hub's day.
  (1) Each hub's cash and its last closing.
  (2) The closings of the last 14 days, and the days not closed.
  (3) Expected, counted and the difference.
  (4) The bank deposit, or Keep in safe.

Days close oldest first, and a closed day is final. The count becomes the hub's cash. A deposit can't be more than the cash counted.

Note:
Add your bank accounts and, with several hubs, your Main hub in Settings › Finance rules › Hub cash. The main hub keeps cash recorded before hubs had their own, and any move that names no hub.

Click a hub's name to open its Cash box: every move in and out with the balance after it. Administrators record an expense with Add expense or a deposit with Bank deposit. A wrong one is kept and marked with Undo. Export downloads the moves of the period.

## Pay merchants

A payout gives a merchant the cash on delivery you received for them, less what they owe you. Shipper payouts lists every merchant with something open.

The city filter at the top lists only the merchants owed cash from orders going to that city. Each amount is still the merchant's whole balance, because a payout takes everything open. A line under the header says so. The payout rules and Payouts made stay for your whole company.

| Column | What it shows |
|---|---|
| COD in | Cash handed in for their orders. |
| Fees and Refunds | What the payout takes back. |
| To pay | What you pay them now. Cash still with drivers is under it and waits for the next payout. When Finance waits for Closed is on, cash of orders not closed yet waits too, and a line says for how many orders. |
| Status | Ready, on hold, Waiting for a second admin, Cash with drivers, Nothing to pay, or what they owe you. |

The Payout rules above the list show your payout days and the next one. Administrators set them with Change, along with the amount above which a second administrator must confirm. Until you set it, that amount is 10,000 in your currency. 0 turns it off. Nothing pays by itself on a payout day.

To pay one merchant:

1. Click the merchant. Their statement opens with what the payout takes and Every line.
2. Click the pay button, which shows the amount.
3. Make the transfer yourself.
4. Choose Paid by, add a reference and click the record button. With several hubs, a cash payout asks which hub the cash leaves.

Screen: A merchant's statement before you pay.
  (1) Cash collected, then each kind of charge taken off.
  (2) To pay now.
  (3) Cash still with drivers, paid next time.
  (4) Pay, PDF, Send on WhatsApp, Hold payouts and Full statement.

To pay several, tick the ready merchants, or click Pay shippers at the top. Choose one method for all and record them together.

The payout first settles open delivery fees, failed delivery charges and return trips, oldest first. One the cash can't fully cover is part paid. Then refunds you paid their customers, invoices paid from their balance and old balances the merchant owes you come off, each whole, oldest first. One that does not fit waits for the next payout. Credits, case credits and old balances you owe the merchant are added to the cash. The fee invoices it covers show Taken from COD. What is left leaves your balance; the fees stay in it as your revenue.

A payout takes everything open for that merchant. You can't pay part of it, and it has no undo. Payouts made lists your latest payouts, each with its number and a PDF statement. The merchant sees it in their portal (see the chapter "Shipper portal").

### Hold or confirm a payout

Hold payouts stops a merchant's payouts, with a reason such as a claim open. They can't be paid until an administrator clicks Release payouts. What they are owed does not change.

A payout above the second admin amount waits as Waiting for a second admin. Another administrator opens the statement and confirms it. Either can Cancel it. A company with one administrator pays straight away.

### Senders

People who are not merchants can send a parcel with cash to collect at the door. When there is cash to pay back, they show below the merchants. Once the driver has handed the cash in, an administrator clicks Pay back and pays in cash at a hub or by bank transfer. The sender gets a receipt on WhatsApp.

## Invoices

Each merchant gets one invoice a week for the fees of their orders, issued by itself the day after the week ends. An administrator can switch a merchant to one a month from the invoice with Invoice monthly. An order's fee joins the period it was delivered in, or the day it failed or came back. Its fee includes any extra charges on the order (see the chapter "Orders"). When Finance waits for Closed is on, an order is billed only once your team closes it; one closed after its week's invoice was made goes on the next one.

Screen: The Invoices tab.
  (1) Invoice rules: weekly or monthly, days to pay, VAT and reminders.
  (2) The invoice, its period and the merchant, with how they pay.
  (3) Due date or paid date, and the status.
  (4) Send, Remind or PDF.

Under each merchant you see how they pay: COD shipper, Monthly credit or Prepaid orders.

| Status | Meaning |
|---|---|
| Issued | Issued and unpaid. |
| Part paid | Part paid, with what is left. |
| Overdue | Past its due date, with the days late. |
| Taken at the next payout | The merchant's cash on delivery covers it. The next payout takes it, so it asks for nothing. |
| Taken from COD | A payout paid it from the cash on delivery. |
| Paid by bank, Paid in cash | Paid, and how: by bank, in cash, by card or by cheque. |

Merchants paid from cash on delivery never pay an invoice: the payout takes the fees. Invoices to chase are for prepaid and credit merchants.

### Rules and reminders

An invoice is due 15 days after it is issued, unless an administrator changes Days to pay an invoice with Change. Reminders go by email by themselves: 3 days before the due date, on the day, then every week while it is overdue. They go from 9 in the morning, with the PDF, to merchants with an email, and never for what cash on delivery covers. Turn them off in the same rules. VAT follows your settings in Finance rules.

### Send, record a payment, or bill a charge

- Click Send to email the invoice with its PDF to the merchant's email, or another one. After that the button reads Remind.
- Open an invoice and click Record payment when the merchant pays you. Enter the amount, how they paid and a reference. It pays the oldest orders first, and a part payment leaves the rest due.
- To pay it from the money you hold for the shipper, choose From the shipper’s balance under Paid by. It shows only when their balance holds something, and takes at most that. Their next payout takes the amount from their cash, and their statement shows it.
- New invoice invoices a merchant now, before the week ends, with an optional charge such as packing boxes. Your VAT is added to the charge.

Careful:
Recording a payment marks the invoice paid only. It does not add money to your balance or to a hub's cash.

Invoices made for single orders before weekly invoices started stay on their own list. Open it with Every order invoice under the list. There you can view them and download the PDF. Mark as Paid opens Record payment: the amount, Paid by (with From the shipper’s balance when their balance holds something) and a reference. A part payment leaves the rest due, and a payment has no undo.

## Pay drivers by the week

Drivers are paid by the week, Monday to Sunday. Each week can be closed from your pay day on. Until you set a pay day it is Sunday. The tab opens on the latest week whose pay day has come. Use the arrows to move between weeks.

The Pay rules show how drivers earn: per delivery or a share of the fee, per pickup, a share of the cash on delivery, per km for each vehicle type, a weekly bonus, and the pay day. Administrators change them with Change. A driver with their own rate keeps it (see the chapter "Drivers"). With no rate, a delivery adds no earning.

Each driver has a row: Jobs, Earned, Added (bonuses, expenses, credits), Taken (short cash, fines, advances) and To pay, or what they owe you.

1. Click a driver. The panel lists every line of the week, and open lines from earlier weeks.
2. If the driver still holds cash, collect it in Driver cash first. Or turn on Take it from this pay instead of collecting.
3. Choose how you pay with Paid by and add a reference. With several hubs, cash asks which hub it leaves or reaches.
4. Click the close button. It reads close and pay, or close and collect when the driver owes you.

Screen: Closing one driver's week.
  (1) The week and its pay day.
  (2) Pay rules.
  (3) One row per driver.
  (4) Every line of the week, and what to pay.
  (5) The close button, and what you can add.

The closing gets a number, a PDF statement and a Send on WhatsApp button. The PDF shows the period (deliveries, pickups, failed attempts, returns, the cash on delivery taken with its orders, and the cash handed in), one line saying who paid whom, how and the reference, and an expenses table with who paid each; the company's expenses are listed but are not in the balance. A closed week shows the same counts. The driver gets a notice in the driver app. A closed week is locked. An administrator can Undo a driver's latest closing only, and not once its cash has gone to a merchant. Close the week at the top closes every driver with pay or a debt at once, one closing each. The cash drivers hold stays in Driver cash.

### Add to the week

Administrators add a Bonus, a Fine, an Expense, or an Advance. An expense asks who paid it: the driver (it is added to their pay) or the company (it shows beside the pay, marked as paid by the company, and is not in the pay). An advance is paid now and comes off the next closing, or a part each week. With several hubs, a cash advance names the hub it leaves. Other staff add an Expense claim, with a receipt photo if there is one. It waits for an administrator to approve it.

Earnings from before weekly closings started show apart. Turn on Pay them in this closing to include them, or an administrator clicks They were paid outside the system.

Note:
Earnings, statements and past closings, under the list, opens the earlier pages: each earning, statements for any period, and past closings. A driver with pay waiting there has a Close the week button that brings you back here. Its Closing tab can still close everything a driver has open at once, cash included. Pay by closing the week instead, so each closing matches a week.

## Read the ledger

All activity is your ledger: every amount that went into or out of your balance. Its heading reads Wallet & COD.

Screen: The All activity tab.
  (1) Settle COD and + Top Up.
  (2) The ledger tab, then two lists of delivered cash orders.
  (3) Balance After on each entry.

The two tabs of cash on delivery orders, uncollected and collected, have the city filter: pick a city to see only the orders going there. The Transactions tab has no city filter.

The Transactions tab shows your latest 50 entries, each with its Balance After. The newest entry's Balance After is your balance now. Reference ties an entry to its order, hand in, closing or payout. For totals over a period, see the chapter "Reports".

| Entry | What happened |
|---|---|
| COD Collected | A driver took cash. It waits outside the balance until it is handed in. |
| COD Settled | Cash handed in. It joins the balance. |
| Cash from driver closing, Paid to driver at closing | A driver closing paid by or to the driver. |
| Advance to driver, Advance removed | An advance given, and an advance removed. |
| Paid to shipper | A merchant payout. |
| Paid back to a sender | Cash paid back to a sender. |
| Customer refund | Cash you refunded on a return. See the chapter "Returns". |
| COD back to pending | A closing was undone. The cash is back with the driver. |
| Top-up | Money added by hand. |

Settle COD here records a hand in for chosen orders, with no count, hub or receipt. Use Driver cash instead. + Top Up adds money to the balance by hand. No screen takes it out again, so check the amount first.

## When a delivery fails

When an order turns Failed or Returned:

- Its unpaid fee is voided.
- If you charge for failed deliveries, a charge is billed for that share of the fee. Set it in Settings › Finance rules › Charge for failed deliveries (%), or per merchant on their profile. Empty means the merchant is not billed.
- A fee with a payment on it stays. So does the fee of an order with some parcels delivered.
- The driver earns no delivery pay. A pickup commission already earned stays.
- If a retry is delivered, the order is billed in full. Any failed delivery charge stays.

The unpaid fee of a Cancelled order is voided too, with no charge.

# Chapter 14: Reports
Where: Manage › Reports
Who: Administrators, dispatchers and custom roles with access to Reports. Only administrators see the Finance tab and can put it in report emails.
Every tab fills in from your own orders. Read it here, export it, or have it emailed.
## Choose what you see

Screen: The controls at the top of every report.
  (1) The period. Reports open on 30 days.
  (2) Download the report or email it on a schedule.
  (3) Narrow the report. You can tick more than one in each filter.
  (4) Turn the comparison on or off.
  (5) The tabs.

1. Click a tab.
2. Pick 7 days, 30 days, 90 days, 12 months or Custom. A custom range offers quick picks such as Last month.
3. Open a filter, tick what you want and apply it. Reset filters clears them all.

The filters are Shipper, Driver, Zone, the city, Order type and Payment. The city filter is named for your country: Emirate in the United Arab Emirates, the country's own division where Traseallo lists them, else City. Tick one city or several, or Not set for orders without one. An order's city is the region on its drop off, or its zone's when it has none. Every tab, the files you download and the reports emailed on a schedule follow it.

An order belongs to the day it was created, on your company's clock. An order created on the last day of a period and delivered the next day still counts in that period. Beside the tabs, the report shows which clock it uses and the time of its data.

The page address keeps your tab, period and filters, so you can bookmark a report or send the link to a colleague.

### Compare with the previous period

Compare with previous period starts switched on. Headline numbers show their change against the same number of days just before your period, and the charts draw that period as a dashed line. With the switch off, or with nothing earlier to compare, the header says Not compared.

### How far back you can look

Your plan sets how many days of history reports can show. When a period reaches further back, the report starts at the limit and a notice gives the date, with See plans. Another notice tells you when the comparison covers less time. The Custom box also shows how many days your plan keeps.

The limit applies to reports, exports and report emails. Older orders stay in Orders.

## What each tab shows

| Tab | What you get |
|---|---|
| Overview | Headline numbers, Orders over time, Highlights, Delivery outcomes, Why deliveries failed, Busiest hours, top merchants, drivers and zones, and Revenue projection. |
| Deliveries | The delivery numbers in more depth, plus Delivery time and Order types. |
| Drivers | Driver leaderboard with each driver's cash held, earnings and grade, Speed by zone and Follow ups. |
| Shippers | Orders, success, revenue and cash on delivery due for each merchant. |
| Zones | Orders, success, speed and share for each zone. |
| Finance | Revenue, driver pay, cash on delivery and money checks. Administrators only. |
| Scheduled | Your report emails. |

Click a column heading on the Drivers, Shippers and Zones tables to sort them. Charts switch between Daily and Weekly. A period over 92 days shows weeks only. On a phone, a wide table scrolls sideways and keeps room for its name column.

What the main numbers mean:

- Success rate: delivered orders out of all that finished, meaning delivered, failed or returned.
- On time: delivered by the promised or scheduled time. With neither, within three hours of pickup.
- Avg delivery: pickup to drop off.
- Revenue: delivery fees less discounts on delivered orders. Extra charges on an order are part of its fee. Tax and failed delivery charges are not in it.
- Grades follow success rate: Excellent from 85%, Good from 60%, Needs support below that.

Revenue projection draws a straight line through the last 90 days of revenue to estimate the next 30. It starts after 7 days with delivered orders, and it does not know about holidays or promotions.

## Read your finances

Only administrators see the Finance tab.

Screen: The Finance tab.
  (1) Revenue, driver pay and cash at a glance.
  (2) Your Profit and loss for the period.
  (3) Where the cash on delivery has got to.

Profit and loss starts from Delivery fees charged, takes off discounts and driver earnings, and ends at Kept after driver pay. If you charge VAT, it shows apart from these figures. Driver earnings are the earnings made in the period, by the day they were earned, paid or not. A bonus with no order is not in them.

Cash on delivery follows the cash in three steps: Collected from customers, Handed in to the office and Still with drivers. Below them you see who holds cash and how old their oldest order is.

Note:
Collected from customers and Handed in to the office cover orders created in the period. Still with drivers, COD not settled and the drivers holding cash count every delivered cash order not settled yet, whatever the period. The filters still apply. COD due is cash still with drivers, not what you owe a merchant: see the chapter "Finance". In the merchants tables it counts orders created in the period.

Things to check looks at your wallet, invoices and order payouts each time the report loads. The invoice and payout checks cover the orders of your period and filters; the wallet check covers everything.

Careful:
The wallet check leaves out merchant payouts, sender paybacks, customer refunds and undone closings, so once you have any of these it reports a difference. The invoice check flags any invoice that differs from its order, such as a failed delivery charge.

Export for accountant downloads the same order file as CSV data.

## Export a report

1. Set the tab, period and filters.
2. Click Export. The menu tells you what the file will cover.
3. Choose PDF report or CSV data.

| File | What you get |
|---|---|
| PDF | The tab you are on, with its tables and a chart where it has one. The words follow your dashboard language. Hindi, Japanese and Chinese come out in English. |
| CSV | One row per order for the period and filters, whichever tab you are on, up to 50,000 rows. Column names are in English. |

When a file stops at 50,000 orders, the page says so. Pick a shorter period to get the rest.

## Email a report on a schedule

1. Open Scheduled and click New schedule. Or use Email this on a schedule in the Export menu, which starts from your current tab and filters.
2. Enter a Name and pick the Reports to include.
3. Choose How often, then the day and time. They follow your company's clock.
4. Pick the Format.
5. Under Send to, add up to 10 email addresses. They do not need a login.
6. Set any filters, such as one city.
7. Click Send me a test to get a copy at your own email, then click Save.

Screen: A new scheduled report.
  (1) Each report becomes a section of the email and the PDF.
  (2) How often, and what each email covers.
  (3) Who gets it.
  (4) Try it before you save.

| How often | Each email covers |
|---|---|
| Daily | The day before |
| Weekly | The previous Monday to Sunday |
| Monthly | The previous calendar month |

The email lists each report's headline numbers and attaches the file. It reads in the language of the person who saved the schedule, with the same rule as the PDF. You can keep up to 20 schedules. Only administrators can pick Finance; it is left out when someone else saves the schedule.

In the list, the On switch pauses a schedule, and each row has Send now, Edit and Delete. Recent sends shows the last emails as Sent, Partly sent or Not sent, with any refused addresses. Classic summary marks an older schedule that sends a plain summary with no file. Edit it to turn it into a normal one.

# Chapter 15: Settings
Where: Manage › Settings
Who: People with the Admin role, which includes the company owner. For a dispatcher, the Settings item opens Warehouses only.
Set your rules once and every order follows them. Your company, orders, customer messages, money rules, team and plan all live here.
## Find your way around

Only people with the Admin role open Settings. The person who signed your company up is an admin. Anyone else who tries goes back to their start page. A dispatcher, or a custom role that includes Dispatch, still sees Settings in the menu, but for them it opens Warehouses only.

The tabs across the top are the setup pages under Settings, and the one you are on is filled dark blue: Zones and Pricing (the chapter "Zones"), Warehouses (the chapter "Warehouses"), Notifications (the end of this chapter). Integrations has its own item in the sidebar (the chapter "Integrations").

The page itself has eight sections down the side: Company and country, Orders, Customer messages, Finance rules, Team and roles, Automation, Labels and documents and Plan and billing.

Screen: Settings open on Company and country.
  (1) The setup pages under Settings.
  (2) Type the name of a setting to jump straight to it.
  (3) What is still missing. Click a link to go there.
  (4) The eight sections of this page.
  (5) Saves your edits.

- **Find a setting.** Type its name in the Find a setting box, such as "currency", and pick a result. The page opens on that field.
- **To finish.** Shows only what is missing: company phone, office pin, logo, VAT number, a delivery area or driver pay, and a warning near your monthly order limit.

Tip:
Save Changes keeps your edits from Company and country, Limits and proof of delivery, Emails and tracking page, Finance rules and Labels and documents together, so you can move between them before you save. Automation, Order statuses and Order numbers have their own buttons. Everything else saves as you go.

## Company and country

Fill this in first. Your name and logo go on invoices, labels and customer messages, and your name and phone show on the customer tracking page.

1. Enter your Company Name, Country, Company Phone and Company Email. Choosing a country also sets the currency.
2. Under Company Location, search for your address and pick a result, or click the map. This pin is your main office: your own orders are picked up and priced from there, and your maps open there. The address details below it are optional.
3. Upload your logos: PNG, JPG or WEBP, up to 2 MB. The Colored Logo (for light backgrounds) goes on invoices, labels, run sheets, customer emails, WhatsApp messages and the merchant portal. The White Logo (for dark backgrounds) goes on the dark sidebar.
4. Under Regional Settings, check Timezone and Currency. Dates on your screens follow this time zone.
5. Click Save Changes.

Careful:
Changing the currency only changes the code shown beside your amounts. Nothing is converted.

Language is personal: everyone picks their own in the top bar. Default Language is only used for some emails to merchants and your team when no other language is known.

### Order numbers

New orders are numbered with your company letters, then the day and a number, such as DEM-20261116-4821. The letters come from your company name, such as DEM for Demo Express. If your name has no Latin letters, for example a name in Arabic, Traseallo picks other letters, and you can type your own.

1. Under Order numbers, Starts with shows your letters. The line under the box shows what the next number looks like.
2. Type 2 to 6 letters or digits. The first one must be a letter.
3. Click Save beside the box, or press Enter. This box saves on its own: Save Changes does not save it.

- Only new orders get the new letters. Orders made before keep their numbers, so older orders still start with TRS.
- Every new order follows them: orders made in the dashboard, by merchants in their portal, from a file, as returns, through the API and from your connected stores.
- Until your first new order, the letters follow your company name. That order saves them, so renaming your company later does not change them. Change them here instead.
- Tracking links, AWB numbers and package barcodes keep their own codes.
- Another company may use the same letters. A number is still never given twice.

## Orders

Three tabs: Limits and proof of delivery, Order statuses and Categories.

### Limits and proof of delivery

| Block | What you set |
|---|---|
| Order limits | The most COD a driver collects at one stop, and the heaviest package. Orders above these are refused in the dashboard, the merchant portal and the API. Empty means no limit. |
| Failed deliveries | Tries before it goes back: 1 to 10, empty means 2. Days kept after a failed try: 1 to 60, empty means 7. After that the order goes back to the merchant. A merchant's profile can have its own numbers (the chapter "Shippers"). |
| Delivery promise | Same day or Next day for orders that come in by your time. On time aim (%): 50 to 100, empty means 95. Each merchant's on time is measured against it, unless their profile has its own. |
| Feature Toggles | Don’t accept orders outside our zones: merchant portal and API orders outside your zones are refused. In the dashboard you're asked to confirm first. |
| Driver App Requirements | Require Photo Proof and Require Signature: proof the driver app can ask for before a delivery is confirmed. On a lower plan this block is locked and shows Growth plan required. |

### Order statuses

Use your own words for the steps of an order.

1. In Names in, pick a language.
2. Type your word under Your name, up to 40 characters. An empty box keeps the default.
3. Click Save names.

Screen: Your own names beside the defaults.
  (1) The tabs of Orders.
  (2) The language these names are for.
  (3) Your words.

Names are saved per language, so repeat this for each language your team uses. Back to the default names clears that language at once. Your names show to your team in the dashboard and to merchants in their portal. The customer tracking page, customer emails, WhatsApp messages and the driver app keep their own wording. The chapter "Order statuses" explains each status.

### Categories

Categories describe what is in a package. You start with eight standard ones. Add Category adds your own, the pencil renames one or changes its colour, and the bin deletes it. Switch one off to hide it from the new order window.

Careful:
Orders keep only the eight standard categories. Pick one you added yourself and the order is saved as Parcel. To use your own word, rename a standard category instead.

## Customer messages

Three tabs: Emails and tracking page, WhatsApp and WhatsApp messages.

### Emails and the tracking page

Customers get order emails with your company name and logo, and you have no email system to set up. You switch them on or off in Automation.

- Sender name: who the email is from. Empty uses your company name.
- Replies go to: where customer replies land. Empty uses your company email.
- Show the driver’s mobile and plate: off, customers call your company number. On, the tracking page also shows the driver's mobile and plate.

### Connect WhatsApp

Send order updates from your own WhatsApp Business number. Meta bills you directly for each message. The tab lists the steps at Meta, and Download the step-by-step guide (PDF) gives you the same steps as a file.

1. At Meta, create a WhatsApp app, add your business number, create a permanent access token and add a payment method. Use a number that isn't on the WhatsApp app.
2. Paste the Phone number ID, the WhatsApp Business Account ID and the Permanent access token.
3. If the number isn't registered yet, enter a 6-digit PIN. New number: choose any 6 digits and keep them safe. If it already has a PIN, enter that one.
4. Tick your Message languages, then click Connect WhatsApp. You can add more languages later.

Screen: Before you connect.
  (1) The tabs of Customer messages.
  (2) The steps at Meta, and the guide as a file.
  (3) Your three values.

Your messages now go to Meta for approval, usually within minutes. Send WhatsApp messages automatically is the main switch, and each message has its own, with Meta's answer per language: Approved, Waiting for Meta, Not approved, Needs a change or Not created yet. Only approved messages go out. Check approval asks Meta again, and Create missing templates sends any that are missing.

To test, enter a number with its country code under Send a test message to and click Send test. Disconnect stops all messages and leaves your Meta account as it is.

Screen: After you connect.
  (1) The main switch.
  (2) Customer replies.
  (3) One switch for each message, with Meta's answer beside it.
  (4) Send yourself a test first.

### Customer replies

Let customers write back. Their messages show in Dispatch › Chats and on the Chat tab of each order, where anyone whose role includes Dispatch can answer.

1. On the WhatsApp tab, under Customer replies, paste the App secret of your Meta app.
2. Click Turn on replies, then send a message to your number from any phone to check it arrives.

Turn off stops new replies. Your chats stay.

### Write your WhatsApp messages

Once your number is connected, WhatsApp messages lets you write each message in your own words, in any language WhatsApp supports. Under Languages your customers get, choose Your default, add a language with Add a language or remove one with its cross. Twelve languages come with ready text; any other, you write yourself. Each customer gets the order's language, else the one they last wrote to you in, else your default.

1. Click Edit on a message, then pick the language tab.
2. Write the Message, up to 1,024 characters. Insert a field adds the customer name, order number and more. A field can't start or end the message.
3. Choose Top of the message: None, Text or Your logo. Add Small text under the message and up to three Buttons if you like. Talk to us needs customer replies turned on.
4. Check the preview and the checks, then click Send to Meta.

Screen: Writing one message in one language.
  (1) The languages you use.
  (2) Your text, with fields.
  (3) Checks before it goes to Meta.
  (4) Sends this version to Meta.

Each send is a new version. Customers keep getting the current one until Meta approves the new one, so nothing stops. Reset to Traseallo text sends Traseallo's ready text again.

Tip:
On a language other than English, Draft with AI writes the message from your English text. Nothing goes to Meta until you read it and click Send to Meta. The box shows how many AI drafts you have left this month.

### What the customer receives

| Message | When it goes |
|---|---|
| Order received | The order is created |
| On the way | In Transit or Out for Delivery, whichever comes first, once per order |
| Delivered | Delivered |
| Not delivered | Failed |
| Delivery day | Only when your team sends it from Orders (the chapter "Orders") |
| Follow up | A team reply in a chat after WhatsApp's 24 hour window closed. The customer taps Show reply to read it. |

The first four have their own switch. Messages go to the recipient phone on the order. Numbers without a country code count as numbers in your company's country.

## Finance rules

| Block | What you set |
|---|---|
| Driver cash | The most cash a driver may hold before handing it in. Drivers over it show on Finance › Driver cash and your team is told. Empty means no limit. |
| Hub cash | The Bank accounts your hubs bank cash into: type the bank and the account number, then click Add account. It saves at once. With several hubs, also pick the Main hub. |
| Driver Earnings | A Fixed Amount or a Percentage of the delivery fee, plus an optional COD Handling Bonus (%) and Pickup Commission. With no rate, deliveries add no earnings. A rate on a driver's own profile comes first (the chapter "Drivers"). |
| Tax & VAT Configuration | Switch on Enable VAT, choose whether to Apply VAT on Delivery Fee, then enter your VAT Rate (%) and VAT Registration Number (TRN). |
| Billing | Finance waits for Closed, off at first: when on, an order's invoice is made only once your team closes it, and payouts take only the cash of closed orders. Invoices already made stay (the chapter "Orders"). Commission (%) and Payment Gateway Fee (%) are recorded on orders and in reports, not charged to anyone. Invoice payment terms (days): empty means 15. Charge for failed deliveries (%): the share of the fee billed when a delivery fails or comes back. Empty means not billed. |

The same driver pay rules, plus pay per km and a weekly bonus, are also on Finance › Driver pay (the chapter "Finance").

## Team and roles

Two tabs: Users and Roles.

### Your team

Users lists everyone who signs in. Drivers and merchants show here too, but you add them on Drivers and Shippers.

- The bin deactivates a person, who can then no longer sign in. Reactivate brings them back. You can't deactivate yourself or the owner.
- When you have warehouses, the button beside each dispatcher, or person with a custom role, picks the warehouses they work with in Dispatch.
- People can't be edited or deleted from the list. Forgotten password? Use Forgot password? on the sign in page.

### Add a team member

Add User opens the page Add a team member. The panel on the right shows exactly what the person will see.

1. Under Who is joining, enter the Full name, the Work email and, if you like, a phone. The Username is made from the email.
2. Under What they do, pick Dispatcher, Admin or one of your own roles. None fits? Pick New role, name it and switch on its pages. It is saved for the next person too.
3. If you have warehouses, choose All warehouses or Only some under Which warehouses. Admins always see every warehouse.
4. Under How they sign in, keep the strong password made for you or type your own: 8 characters or more, with a letter and a number. Leave Email the sign in details on to email the details.
5. Click the button at the bottom to add the person.

Screen: Adding a team member on one page.
  (1) Who is joining.
  (2) The role cards, with New role last.
  (3) What they will see.
  (4) Seats used on your plan, drivers included.

The next screen shows where to sign in, the username and the password. Copy them with Copy all sign in details: the password shows only on this screen. At your plan's limit, Add User opens the plan window instead.

### Roles

A role decides which pages a person opens. Four System roles come with every company: Admin, Dispatcher, Driver and Client, which means your merchants. Admins open every page. Drivers and merchants use their own app and portal, so they have no pages to set.

1. Click Add Role.
2. Enter the Role Name (English) and, if you like, a description.
3. Under What this role can open, switch on the pages: Dispatch, Drivers, Shippers, Finance and Reports. Dispatch also opens Dashboard, Orders and Warehouses.
4. Click Create Role.

Screen: A new role.
  (1) One switch for each page in the menu.
  (2) Pages only admins open.

Note:
A custom role works at dispatcher level. Settings, Zones, Pricing, Notifications and Integrations open only for admins. A page a role leaves out is closed to that person, not just missing from the menu.

The pencil changes a role. Everyone with it gets the change after they refresh the page. You can delete a custom role only when nobody holds it, deactivated people included.

## Automation

Choose what runs by itself. Each number must stay inside its limits, or the section won't save.

| Setting | What it does | Starts at | Limits |
|---|---|---|---|
| Assign new orders automatically | Gives new orders to drivers every minute. | Off | |
| Most open orders per driver | A driver with this many open orders gets no more. | 5 | 1 to 100 |
| Lowest driver rating | 0 means any rating. | 0 | 0 to 5 |
| Farthest distance to the pickup (km) | 0 means any distance. | 0 | 0 to 1000 |
| Zones | How much the order's zone counts: Off, Prefer the order’s zone or Only the order’s zone. See the chapter "Dispatch". | Off | |
| Match the vehicle to the parcel weight | Over 20 kg needs a car, over 50 kg a van, over 200 kg a truck. | On | |
| Take back orders a driver doesn’t accept | After Minutes to accept, the order goes back to Unassigned and your team is notified. | On, 30 | 5 to 1440 |
| Set drivers offline when their app goes quiet | After Minutes without a location, the driver is set to Offline. Automatic assignment skips them as soon as that time passes. | On, 60 | 10 to 1440 |
| Late order alerts | Set Hours assigned without a pickup and Hours picked up without a delivery. Orders past their scheduled time alert too. | On, 6 and 3 | 1 to 72 |
| Email customers about their delivery | Recipients with an email address get updates with the tracking link. | On | |

Screen: The Automation section.
  (1) The main switch for automatic assignment.
  (2) These rules also drive the Auto Assign buttons in Dispatch.
  (3) How much the order's zone counts.

With automatic assignment on:

- Only Available drivers who fit the rules get orders. With a zone rule on, Busy drivers under the limit can too. The nearest one wins, and a driver's open orders count against them.
- Orders scheduled for later get a driver an hour before.
- A driver never gets back an order they already had.
- Orders older than 7 days are left to your team.
- If nobody fits, the order waits and is tried again.

Note:
Take back runs every 5 minutes, offline every 10 and late alerts every 30, so they can act a few minutes after your limit. An order planned for a later day stays with its driver until that day. An order gets four late alerts at most, none after 48 hours.

## Labels

Labels and documents decides how your shipping labels look.

1. Pick the Label Size: **A6**, **A5** or **4 × 6 in**.
2. Under Label Content, switch off what you don't want printed. All nine parts start on.
3. Choose a COD Badge Color if you like.
4. Click Save Changes, then Preview Label. The label of your most recent order opens in a new tab.

The print window starts at this size, then remembers the paper last chosen on that browser (the chapter "Orders").

## Plan and billing

See your plan, its status, your next billing date, this month's usage and what the plan includes. During a trial, the card also shows the days left. Drivers count as users. Merchant sign ins don't.

Screen: Your plan at a glance.
  (1) Your plan, status and next billing date.
  (2) Opens the plan window.
  (3) This month so far.

### Choose or change a plan

1. Click Upgrade plan, or Manage plan on the top plan.
2. Pick Yearly or Monthly. The badge beside each shows any offer you get.
3. Compare the plans and click the button on the one you want.
4. For a first subscription you pay on a secure payment page, then come back here. If you already subscribe, a window shows what is due today. Confirm it and the change applies right away.

Screen: The plan window.
  (1) Yearly or monthly, with any offer you get.
  (2) Limits and features side by side.

Prices show in the currency you are charged in, which can differ from your company currency. To move to a lower plan, use Contact support to downgrade. At your monthly order limit, new orders pause until you upgrade or the month resets. Nothing is deleted. When a free trial ends, a full screen asks you to choose a plan, and everything you set up stays saved.

### Invoices and your card

Manage billing appears once you pay by card. It opens your billing page, with your invoices and your card. If a payment fails, a red strip appears on every page. Update your card in Manage billing.

## The Notifications page

Click Notifications in the tabs at the top for a log of the messages your company sent.

- All lists every channel, WhatsApp included. Email lists emails only. Each list holds your latest 50.
- Search, click a status to filter, and use Export CSV to download what you see.
- Templates holds ready wording. Use copies it into a new message.

To email someone yourself, click Send Notification, keep only Email selected, fill in the form and click Send Notification.

Screen: The log.
  (1) Totals.
  (2) Lists and templates.
  (3) Filter by status.

# Chapter 16: Integrations
Where: Integrations (its own item in the sidebar)
Who: People with the Admin role only.
Bring your online store's orders in by themselves, and let your other systems create and track orders.
## What this page is for

Integrations lists everything Traseallo connects to, in tabs: All, Stores, Messages, Sheets and automation, Accounting and Developers. Search at the top, and see how many store integrations your plan uses.

- **Shopify and WooCommerce:** connect your store and its orders come into Traseallo by themselves.
- **Salla:** shows On request. Ask us and we set it up with you.
- **Google Sheets:** connect a sheet and its new rows become orders, with the status written back (below).
- **Zoho Books:** your invoices, payments, credit notes, cash on delivery and driver pay go to your Zoho Books by themselves (below).
- **Zid and Zapier:** Coming soon. Click Request to tell us you want one; it opens a support ticket.
- **WhatsApp:** shows your connected number; Manage opens Settings › Customer messages.
- **Excel and CSV files:** opens Imports (see the chapter "Bulk import").
- **API and webhooks:** opens the API and webhooks page, for your developer (below).
- **Missing one?** at the bottom: ask for any other app.

## Connect Shopify or WooCommerce

1. On the store's card, click Connect (or Connect another for a second store).
2. Follow the 3 steps in the window to make a key in your store, then enter the Store address and the key: an access token for Shopify, or the Consumer key and Consumer secret for WooCommerce.
3. Choose who the orders belong to: your company (sent from one of your pickup places) or A shipper.
4. Choose Create automatically, or wait for your review before each order is made. For WooCommerce, choose which order statuses come in.
5. Tick Also bring open orders from the last 3 days if you want the ones already waiting.
6. Click Check and connect. If something is wrong, the window says what to fix: a refused key, a missing permission, a wrong address or a full plan.

How it works once connected:

- Traseallo checks the store for new and changed orders every 2 minutes. Each store order becomes one Traseallo order, never two, with the store's order number as its reference.
- The price comes from your price rules. A cash on delivery order brings in the amount the store says is due; a paid one comes in as prepaid.
- When the driver picks it up, the store gets the tracking link (Shopify marks it fulfilled; WooCommerce gets a note). When it is delivered, the store is told too (WooCommerce: Completed).
- If the store cancels an order that isn't picked up yet, Traseallo cancels it too. If it is already picked up, it stays and your admins get an alert.
- Plans: Starter connects 1 store, Growth and the free trial 3, Enterprise as many as you like.

Click a connected store to open its page: its state, Check now, Pause or Turn on, and Disconnect (the history stays). The **Activity** tab lists the last 24 hours in plain words, newest first, with Retry on anything that failed; a problem with Retry stays until you retry it, for up to 30 days. Check now shows its result in a message. **Waiting** holds orders for your review (Accept, Skip, Accept all) and the ones your rules refused, with Try again. **Settings** changes how the store works. If the store stops answering, the page and the bell say "Integration needs attention": change the key there.

## Connect a Google sheet

For merchants, or your own team, who already keep orders in a Google sheet.

1. On the Google Sheets card, click Connect.
2. In Google Sheets, open the sheet and click Share. Add Traseallo's address, orders@traseallo.iam.gserviceaccount.com, as **Editor** (the window shows it too), so Traseallo can write the status back. A Viewer share is refused.
3. Copy the sheet's link from the address bar, paste it in Sheet link and click Read the sheet. No sheet yet? Download the starter file the window offers and open it in Google Sheets.
4. Match the columns once: pick the sheet's column for each Traseallo field. Name, phone and address are required. Column names in English or Arabic are matched by themselves.
5. Choose whose orders they are: A shipper, or Our company sent from one of your pickup places.
6. Choose Create automatically or Wait for my review, and the Status words in the sheet: English or Arabic.
7. If you want orders from the rows already in the sheet too, tick that box. Then click Connect the sheet.

How it works once connected:

- Every 2 minutes, each new row that has a name, phone and address becomes an order, with your zones, prices and customer messages, like any other order. The cash to collect comes from the amount column, unless the payment column says it is paid.
- Traseallo adds 3 columns at the end of the sheet: Traseallo order, Traseallo status and Tracking link. It keeps the status up to date: Driver assigned, Picked up, On the way, Out for delivery, Delivered, Not delivered with the reason, Returned or Cancelled.
- A row missing a required value shows "Missing:" and the column's name; fill it in and the row becomes an order. A refused row shows "Not made:" and the reason. With Wait for my review, a row shows "Waiting for review" until you accept it on the sheet's page.
- Sorting or moving rows never makes a second order.
- If the sheet stops being shared, or is deleted, the integration shows Needs attention and your admins get a bell. Share it again and it works again.
- A sheet counts as one store integration on your plan.
- The sheet's page works like a store's page, with Open the sheet; its Settings change the columns and the status language.

## Salla

Salla shows On request while it finishes Salla's app review. Click it and send the request: our team replies in Support and by email and switches it on for your company. Then you make a link code (TRS-XXXX-XXXX) for yourself or for one of your merchants, the store owner installs Traseallo from the Salla App Store and types the code, and the shipments they create with Traseallo come in as orders. Every status goes back to Salla.

## Zoho Books

Zoho Books is on the Accounting tab. If its card shows On request, ask us and we switch it on for your company. Only admins connect it, and it does not count as a store integration on your plan. It works with Zoho's data centers outside China: the US, Europe, the UK, India, Australia, Japan, Canada, Saudi Arabia, the UAE and Singapore.

Connect it:

1. On the Zoho Books card, click Connect, then Go to Zoho. Sign in to Zoho with a user who is an admin in your Zoho Books, and approve Traseallo.
2. Back in Traseallo, the last step: choose the Organization, the VAT on delivery fees, the tax for Shippers without VAT, the account Payments go into and Send invoices issued from. A company in the UAE also chooses the Emirate for shippers without one.
3. Click Start sending.

What goes to Zoho Books, within 2 minutes of happening in Traseallo:

- Invoices, with the same numbers and one line per order (above 100 orders, one line per day): each weekly or monthly invoice a merchant gets, and order invoices issued on their own. Each merchant is found in Zoho Books by email or name, or made.
- With weekly or monthly invoices, Zoho Books gets the merchant's weekly or monthly invoice, not each order's. The page says how many order invoices are waiting for theirs; to send them now, issue the merchant's invoice from Invoices.
- Payments you record, and the fees taken from COD when you pay a merchant out.
- Credit notes, changes and voids. An invoice already paid in Zoho Books is not changed; the activity says so, and you make a credit note instead.
- Anything Zoho Books refuses shows in the activity with Zoho's reason and Retry. If the connection stops, the page and the bell say so, with Connect again.
- The activity shows the last 24 hours, newest first. A problem with a Retry button stays until you retry it, for up to 30 days. Check now shows its result in a message. What was sent is remembered, so nothing goes twice.
- Traseallo only reads its own invoices, payments and cash, and changes nothing in Traseallo. In Zoho Books it adds customers, items, a few accounts, invoices, payments, credit notes, expenses and journals. It changes only what it sent (an unpaid invoice, a void of its own invoice) and a customer's emirate when Zoho asks for the place of supply, and it never deletes anything. You can disconnect any time, and what was sent stays in Zoho Books.
- E-invoicing is Zoho Books' own feature: if your Zoho Books plan does e-invoicing in your country (such as ZATCA in Saudi Arabia), it applies to the invoices Traseallo sends, just like any other invoice. You set it up in Zoho Books.

### Cash on delivery, with an account for every driver and every hub

On the Zoho Books page in Traseallo, open its settings and go to Cash on delivery (COD):

1. Turn on Send COD and shipper payouts to Zoho Books. Choose the account for COD owed to shippers (liability) and where Bank payouts leave from. That bank account is also used for advances and driver closings paid by bank, and for bank deposits whose bank name matches no account in Zoho Books.
2. Under An account for every driver and every hub, every driver and every hub gets an account of its own in Zoho Books. Traseallo finds a driver's existing account by name, or you choose one, or it makes "Driver cash: <name>" or "Hub cash: <hub>". Two drivers or hubs can't share an account, and the lists offer cash and bank accounts only.
3. Before you start, At the start shows the amounts the opening journal will carry:
   - for each driver, what the driver owes the company right now, counted the way a closing counts it: the COD they hold, plus what was carried from their last closing and open deductions, less open pay, expenses and credits
   - advances not yet paid back show apart (+ advance) and go to one "Driver advances" account
   - for each hub, its Hub cash balance; if the cash box isn't started yet, the COD received and not yet paid out goes to the main hub
   - anything that doesn't match goes to an account "Traseallo opening balances"
4. Saving the settings sends that one opening journal. Saving them again later keeps the same start; no second opening journal is sent.
5. From then on, every move is a journal of its own. COD taken at the door goes into the driver's account, as one journal per driver and day (up to 50 orders) with a line per order naming its merchant, and a hand in moves it to the hub's account. A merchant payout's COD line names that merchant too. Advances, merchant payouts, hub expenses, counting differences and bank deposits follow too. If the cash box is started later, each hub's account is set to its count.
6. Each driver expense, once approved, goes to Zoho Books as a Zoho Books expense, dated the day it was spent:
   - the expense account follows its kind: your own account when exactly one expense account's name says fuel (or petrol, diesel), toll (or Salik, Darb), parking or maintenance (or repair); otherwise Traseallo makes "Driver fuel", "Driver tolls", "Driver parking" or "Vehicle maintenance"; anything else goes on "Driver expenses"
   - it is paid through the driver's account when the driver paid it, or through the payouts bank when the company paid it
   - a claim waiting for approval is not sent; one removed after it was sent is reversed with a journal
   - this needs Zoho Books' expenses permission: a connection made before it shows "Driver expenses need one more Zoho Books permission"; click Connect again
7. Each driver closing sends a journal as well:
   - pay and credits go on "Driver pay"
   - fines and deductions on "Driver deductions"
   - advances paid back come off "Driver advances"
   - the cash received goes into the hub's account, or the payouts bank when the closing is paid by bank
   - a voided closing is reversed
8. A hub's account in Zoho Books matches its Hub cash page. A driver's account shows what the driver owes the company: the COD they hold plus what they owed at the start, less hand ins, with the expenses they paid recorded once approved, and pay and fines recorded when a closing is made. After a closing it equals what the driver carries forward. So it is not the same number as the Driver cash page, which shows only the COD the driver holds.
9. A move undone in Traseallo is reversed in Zoho Books. COD never goes on an invoice or into VAT.
10. If you change an account later, new journals go to it, and what was already sent stays where it is.

## API and webhooks

The API and webhooks page (from the API and webhooks card, or type API keys or Webhooks in the Find a setting box on the Settings page) is for when your own system or your CRM works with Traseallo. You set things up here, and your developer does the rest.

- An **API key** lets your system create and look up orders.
- A **webhook** sends your system a message when something happens, such as an order being delivered.

Screen: The API Keys tab.
  (1) API and webhooks.
  (2) The four tabs of this page.
  (3) Create a new key.
  (4) Click a key to see its details and buttons.

## Get an API key

1. On API Keys, click Generate Key.
2. Enter a Key Name *, such as the system that will use it.
3. Choose its Permissions, from the table below.
4. Set Expires At (optional) if the key should stop on a date. Left empty, it never expires.
5. Click Generate Key.
6. Copy the key now. It is shown only once.

| Level | What it can do |
|---|---|
| Read Only | Look up orders and tracking |
| Read and Write | Also create and cancel orders |
| Full Access | Everything above, plus the lists of your merchants and webhooks |

Careful:
Treat a key like a password. Pick the lowest level that does the job, and never share a key in an open message.

Once you have keys, the top of the tab counts them: Total Keys, Active, Revoked and Total Requests. Each key shows its level, how many requests it made and when it was last used. Click a key to manage it:

| Button | What it does |
|---|---|
| Edit | Changes its name and description |
| Revoke | Refuses all requests until you click Enable |
| Regenerate | Gives you a new key. The old one stops at once |
| Delete | Removes the key |

## Send events to your system

1. On Webhooks, click Add Endpoint.
2. Enter an Endpoint Name * and the Endpoint URL * your developer gives you.
3. Under Subscribe to Events, switch on the events you need, then click Create Webhook.
4. Choose an event beside Send test and click the button, to check that it reaches your system.

Each endpoint has a Signing secret. Give it to your developer: it proves a message really came from Traseallo. Pause stops the messages without deleting anything.

Screen: One endpoint on the Webhooks tab.
  (1) Send a test message.
  (2) How the last message went.
  (3) The secret for your developer.
  (4) The Zoho guide.

### Which events fire

| Group | Events |
|---|---|
| Orders | New order, Confirmed, Assigned pickup, Assigned, Picked up, In transit, Assigned delivery, Out for delivery, Delivered, Failed, Returned, Cancelled |
| Drivers | Driver assigned |
| Returns | Return requested, Return approved, Return collected, Refunded |
| Cash on delivery | Cash settled |

An event fires for each status in the table, wherever the change was made: the dashboard, the driver app, the merchant portal or the API. A driver accepting an order sends no event. Further down the tab, View sample shows what each event looks like.

## Check what was sent

Delivery Log lists every message we sent and the answer your system gave. A failed message is tried twice more by itself, after 5 seconds and after a minute.

Filter by result, event or endpoint. Open a row to see what went out and what came back. Retry sends a failed message again.

## Hand over to your developer

Send your developer three things:

- The API key.
- The Signing secret, if you use webhooks.
- The API Docs tab. There is also a reference at traseallo.com/api-docs.

The tab gives the address to use, how to send the key, and examples for listing, creating, cancelling and tracking orders and for listing merchants. It calls merchants clients. The limit is 500 requests every 15 minutes from each IP address.

## Connect Zoho CRM

Webhooks has a guide called Connect Zoho CRM. Zoho Flow links the two systems.

1. In Zoho Flow, create a flow that starts with a webhook trigger and copy its address.
2. Add an endpoint here with that address and pick the events you need.
3. Send a test event so Zoho Flow receives a sample order, then match its fields to your CRM record.
4. To create orders from Zoho CRM, click Generate API key in the guide. The key window opens with Read and Write already chosen. Your developer then calls the API from Zoho.

The guide also lists the API address and the two headers your developer needs, and Open API docs jumps to API Docs.

# Chapter 17: Support
Where: Help › Support
Who: All your office staff: administrators, dispatchers and custom roles. Drivers and merchants don't see it.
Something not working? Open a ticket and follow the answer right here.
## Open a ticket

1. Click New ticket on this page, or Open a support ticket in the Help menu.
2. Write a Subject and choose a Topic.
3. If it is about one order, enter its Order number. It must be an order in your account.
4. Set the Priority. Keep Urgent for when deliveries are stopped.
5. Under What happened?, say what you did, what you expected and what happened instead.
6. Click Add files to attach screenshots, or drop them on the window. You can add up to 5 files of 5 MB each: images, PDF, CSV, TXT, XLSX or DOCX.
7. Click Send ticket.

The ticket opens with its number, and a confirmation email goes to you.

Screen: A new ticket.
  (1) What it is about.
  (2) How urgent it is.
  (3) Your screenshots and files.

Tip:
For a quick how to question, try Traseallo AI first: the sparkle button in the top bar answers at once. If it cannot help, its Talk to support button opens this same form. See the chapter "Getting started".

## Follow a ticket

Support lists every ticket your office staff opened, and all your staff can see them. Use the tabs Open, Waiting for you, Resolved and All, or search by subject, number or order.

Screen: Your company's tickets.
  (1) Tickets by state.
  (2) Search.
  (3) A dot means a new reply from support.

When support replies, you see it on the ticket. The bell and the email go to the person who opened the ticket and to colleagues who wrote on it. The email is in the language the ticket was opened in. You also get an email when support marks the ticket resolved.

Answer on the ticket, not by email, so everything stays in one place. You can attach files to a reply too. A ticket about an order links to it, and the link opens the order in Dispatch.

| Status | What it means |
|---|---|
| Open | With our team |
| In progress | Our team is working on it |
| Waiting for your reply | Our team needs your answer. The ticket says so at the top. |
| Resolved | Our team finished it |
| Closed | The ticket is finished |

Replying to a ticket that waits for you, or to a resolved or closed one, makes it Open again. On a resolved or closed ticket you can also click Reopen ticket.

Screen: One ticket.
  (1) Its number, status and details.
  (2) The conversation and its history.
  (3) Your reply and files.

## The sidebar count

The number beside Support shows the tickets that need you: those waiting for your reply, and those with a reply nobody in your company has read yet. It updates about once a minute. Opening a ticket marks its reply as read for everyone in your company.

## Other ways to reach us

Click the question mark at the top right to open the Help menu.

- Open a support ticket: the form above.
- Help centre: our help pages on the website.
- Chat with support on WhatsApp: opens a WhatsApp chat with our team.
- Email support: writes to support@traseallo.com.

# Chapter 18: Shipper portal
Where: Its own sign in page, separate from your dashboard sign in.
Who: Merchants you added, and merchants who signed up through your link once you OK them.
Your merchants book, track and check their money themselves, under your brand. Fewer phone calls for your team.
## Get a merchant started

The portal is a separate area for the businesses you deliver for. It shows your logo and your company name, never Traseallo's. A merchant sees only their own orders and their own money. They never see your other merchants, your drivers' pay or your company's cash.

There are two ways in:

- You add the merchant and send a portal invite on WhatsApp and email, or set a password for them. See the chapter "Shippers".
- You share your sign up link with Invite by link on the Shippers page. The merchant signs up, confirms their email, then waits for your OK.

A merchant who got a password from you must choose their own the first time they sign in, if you left that ticked. Merchants reset a lost password themselves from the sign in page.

Note:
A merchant needs your company's link to sign up. The page explains this when the link is missing.

### While a sign up waits for your OK

Until you OK them, they see a waiting page with a way to call or WhatsApp you. Only Addresses and Settings open, and they can't send orders. Once you OK them, the whole portal opens. A merchant you decline can't sign in.

## What a merchant can do

Screen: The merchant's own Dashboard, with your logo in the menu.
  (1) The menu. Every page below is here.
  (2) Today's orders at a glance.

| Page | What it is for |
|---|---|
| Dashboard | Today's orders, cash on delivery and spend this month. |
| My Orders | All their orders. Open one, download its label, or cancel it. |
| New Order | Book one delivery. The delivery fee shows before they confirm. |
| Bulk Import | Book many orders from a spreadsheet saved as CSV. |
| Barcodes | Print barcode labels in advance, up to 100 at a time, and see package barcodes. |
| Tracking | Find a shipment by order number, tracking code or package barcode. |
| Invoices | Invoices from your company, with a PDF of each. |
| Statement | Their statement of account for a period. |
| Wallet & COD | Cash collected for them, what is still on the way and what was settled. |
| Analytics | Charts of their own orders. |
| Addresses | Saved pickup addresses, with a default. |
| Settings | Business details, password, and your rules for Failed deliveries. |

## Orders from the portal

A merchant's order lands in your Orders like any other order, and your team takes it from there. The fee comes from your own pricing, so it matches what you would charge in the dashboard.

A merchant can cancel an order only while it is Pending or Confirmed. A cancelled order is not billed: its unpaid invoice is voided. Once a driver has it, they need to contact you.

Three things stop or hold new orders from the portal:

- **Paused**: every portal page shows a banner, with the day orders open again if you set one, and new orders are refused. Orders already made carry on.
- **Credit limit**: with the hold on, an order that takes them over their limit waits for your OK, with a badge in their list. No driver gets it until then.
- **Your plan**: portal orders count towards your plan's monthly order limit. At the limit, the portal stops taking new orders.

See the chapter "Shippers" for pausing and credit limits.

Tip:
Ask merchants to save their pickup addresses. On a new order they pick one from Use Saved Address.

# Chapter 19: Driver app
Where: Google Play and the App Store.
Who: Drivers you added in Drivers, or approved through your join link.
Everything your driver needs, in one pocket. Help them start right and your day runs smoother.
## Get a driver started

Your driver needs a sign in from you first, in one of two ways. See the chapter "Drivers".

- Add the driver yourself in Drivers with Add Driver and give them app access.
- Or share Your join link from Drivers › Joining. The driver sends their details and papers from their phone. Click Approve and send the login, then Send the login on WhatsApp to send their username and password from your own WhatsApp.

Once they have a login:

1. The driver installs Traseallo Driver from Google Play on Android, or the App Store on iPhone.
2. They sign in with Email or Username and Password. A phone number works too.
3. They allow location and notifications when the phone asks. Location is how you see them on the map.
4. They press Go Online on the home screen. Their status changes in your dashboard.

The app's own screens are in English and Arabic. The driver changes the language in Settings under Language. The tabs along the bottom are Home, Orders, Map, Notifications and Profile.

Careful:
A driver who taps Join as a Driver on the sign in screen sends an application to Traseallo. That does not add them to your company. Use your join link, or add them yourself.

## A delivery, step by step

Screen: The driver's orders in the app.

1. A new order arrives with a notification. In Orders the driver presses Accept Order, or Reject to hand it back.
2. At the sender, they press Pick Up Order from Client.
3. Start Delivery, on the order in the Orders tab, tells you it is on its way.
4. Navigate opens the phone's maps: Google Maps on Android, Apple Maps on iPhone. Call, WhatsApp and SMS reach the recipient.
5. At the door, they press the delivery button at the bottom of the order, then finish with Confirm Delivery.

An order that nobody accepts goes back to your queue, if it is due today or earlier. You choose the time in Settings › Automation. See the chapter "Settings".

Note:
A driver whose driving licence on file has ended cannot be given new orders until you add the new licence in Drivers.

## Proof and cash

The order screen shows the delivery fee, the cash to collect on a cash order, and the order total.

The delivery screen is where the driver can take photos, add a signature and notes and, on a cash order, enter the amount collected.

The driver sees what they collected and earned under Earnings, and what customers said under Ratings. Your team settles the cash in the chapter "Finance".

## When something goes wrong

If a delivery cannot be done, the driver presses Report Failure, picks a reason such as Recipient not available, and can add a photo and notes. The order shows as Failed in your dashboard. Before pickup, the same button reads Report Problem. After pickup, Return Order starts a return.

- Forgotten password: Forgot password? on the sign in screen, which needs an email on file, or you can reset the login from Drivers.
- New password: Change Password in Settings.
- Questions for support: Support in the driver's profile.
- Leaving: Delete Account in Settings. This removes their personal details for good and they cannot sign in again.

Note:
The app has no camera scanning. Drivers find an order or package by typing its number.

# Chapter 20: Order statuses
Where: Work › Orders
Who: Everyone who works with orders. Only administrators can rename statuses.
Thirteen statuses say where every order stands. Here is what each one means and which step can come next.
## What each status means

| Status | Meaning |
|---|---|
| Pending | Created, not checked yet. |
| Confirmed | Checked, and waiting for a driver. |
| Assigned Pickup | Its own pickup driver will collect it. |
| Assigned | A driver has it but has not accepted yet. |
| Accepted | The driver said yes in the app. |
| Picked Up | Collected from the sender. |
| In Transit | Between pickup and delivery, waiting in a warehouse if your company has them. |
| Assigned Delivery | Collected and given its delivery driver, but not out yet. |
| Out for Delivery | On the way to the recipient. |
| Delivered | The recipient has it. Final. |
| Failed | The delivery did not work. |
| Returned | Going back to the sender. Final. |
| Cancelled | Called off before pickup. It can be reopened. |

Closed is a mark, not a status. Once a Delivered or Returned order and its cash are checked, your team closes it, and it keeps its status. See the chapter "Orders".

## The normal paths

One driver does everything:

Pending › Confirmed › Assigned › Accepted › Picked Up › In Transit › Out for Delivery › Delivered

One driver collects, another delivers:

Pending › Confirmed › Assigned Pickup › Picked Up › In Transit › Assigned Delivery › Out for Delivery › Delivered

A failed delivery goes to Returned, or back to Confirmed to try again.

Some steps are optional. An Assigned order can go straight to Picked Up, because Accepted is only the driver's answer in the app. Most parcels go from Picked Up straight to Out for Delivery: In Transit and Assigned Delivery are for parcels that wait in a warehouse or change driver.

## What can follow what

Your team moves an order one step at a time. The order panel and the bar for ticked orders offer only these moves:

| From | Can move to |
|---|---|
| Pending | Confirmed, Cancelled |
| Confirmed | Assigned, Assigned Pickup, Picked Up, Cancelled |
| Assigned Pickup | Picked Up, Confirmed, Cancelled |
| Assigned | Accepted, Picked Up, Assigned Pickup, Confirmed, Cancelled |
| Accepted | Picked Up, Assigned Pickup, Assigned, Cancelled |
| Picked Up | In Transit, Assigned Delivery, Out for Delivery, Failed, Returned |
| In Transit | Assigned Delivery, Out for Delivery, Delivered, Failed, Returned |
| Assigned Delivery | Out for Delivery, In Transit, Failed, Returned |
| Out for Delivery | Delivered, In Transit, Failed, Returned |
| Failed | Returned, Confirmed |
| Cancelled | Pending |

Nothing can follow Delivered or Returned. A move that skips a step is refused, and the message names the step to take first. An order cannot be set to the status it already has.

Some moves need more:

- Assigned, Assigned Pickup and Assigned Delivery need a driver. Choosing one moves the order for you: assigning a driver also takes a Pending order to Assigned, and choosing a pickup driver takes an order not yet collected to Assigned Pickup.
- In Transit needs a warehouse once your company has one. Choosing it again with another warehouse moves the parcel there. From a warehouse, the order goes Out for Delivery before Delivered.
- Failed needs a reason.
- Back to Confirmed removes the driver. Back to In Transit removes the delivery driver.
- A Failed order that used all its delivery tries, or waited too long after the last one, cannot go back to Confirmed. Only an administrator can allow one more try.

Note:
The driver app has its own steps. A driver who rejects an order, or does not accept it in time, sends it back to Pending for another driver.

## Use your own names

1. Go to Settings › Orders › Order statuses.
2. Choose the language under Names in.
3. Type your names under Your name, up to 40 characters each. An empty box keeps the default.
4. Press Save names.

Back to the default names clears your names for that language. Your names show in the dashboard, on the driver pages of the website and in your merchants' portal. The driver app, the customer tracking page and the messages sent to customers keep their own wording. This manual uses the default names.

# Chapter 21: Traseallo AI
Where: The Traseallo AI button in the top bar (the Claude mark), or the round button in the bottom corner
Who: Administrators and dispatchers. Each person sees only answers about pages their role can open and orders in their warehouses.
Ask how to do anything, check your numbers, let it prepare changes for you to confirm, and turn a WhatsApp chat into an order.
Traseallo AI is the assistant built into Traseallo, powered by Claude (Claude is made by Anthropic). It answers in the language you write in. It never changes anything by itself: anything that changes your data waits for you to press Confirm.

## Open it and ask

1. Click Traseallo AI in the top bar, or the round Traseallo AI button in the bottom corner (it is not shown on Dispatch, the Live map and Add team member, where the top bar button is).
2. Type your question in the box and press Enter, or pick one of the questions under Ask about this page. They change with the page you are on.
3. The answer comes in as it is written. Press Stop to stop it. When an answer points to a page, a button under it opens that page.

On a wide screen the panel sits beside the page and the page moves over, so you can keep working. Full screen shows your chats on the side.

- **Your chats:** every chat is kept for you only. Search them, open one to carry on, or delete one.
- **New chat:** starts a clean chat.
- **Under each answer:** Copy answer, and thumbs up or down to tell us if it helped.
- **Talk to support:** turns the chat into a support ticket with your note, and opens the ticket.

## Your own numbers

Ask about your company as it is right now, for example "Which orders are late right now?", "Which orders still need a driver?", "Why did orders fail today?", "Who still holds cash?", "Which drivers are free right now?" or "How are we doing today?". You can also ask about one order by its number.

While it reads your data the panel shows Checking your data, and the answer ends with the time the data is from. The numbers come from the same place as your screens: the Dashboard, Dispatch, Cashflow › Driver cash and Drivers. Amounts are in your company's currency.

The card Today at a glance at the top of an empty chat shows yesterday's delivered and failed orders, the orders late now and the cash with drivers.

Note:
Answers about your company never include customer names, phone numbers or addresses. A person whose role can't open a page (Cashflow, for example) gets no answers about it and is told to ask an administrator.

## Changes you confirm

Ask for one of these three changes and Traseallo AI prepares a card. Nothing happens until you press Confirm on the card. Cancel closes it.

- **Give orders to a driver:** "Give TRS-1001 and TRS-1002 to Omar for tomorrow." The card lists each order with its zone and cash, the driver with their vehicle and open orders, and warnings: the driver is offline or on a break, an order is planned for another day, or an order already has a driver. Confirm assigns them, the same as Assign driver on Dispatch.
- **Take a driver's cash in:** "Collect the cash from Ahmed." The card shows the amount Driver cash expects and the orders. Count the cash, type the amount under Counted at the desk, choose the hub if you have more than one, and confirm. You get a receipt number. If the count is different, or some orders have short cash or an open case, the card opens the full count on Cashflow › Driver cash instead.
- **WhatsApp the customers:** "Send an update to the customers of the late orders." The card shows the message as the customer gets it and the orders. It uses your approved WhatsApp messages: On the way (with the live tracking button), Delivery day, Not delivered and Order received. There is no separate "running late" message: On the way fits late orders on their way, Delivery day fits orders moving to another day. Your WhatsApp number must be connected in Settings › WhatsApp.

A card works once, only for the person who asked, for 30 minutes. After that, ask again for fresh numbers. The result shows on the card, for example "Done. 4 orders assigned to Omar at 09:44".

## A new order from a WhatsApp chat or a screenshot

In the New order sheet:

1. Click Fill from a WhatsApp chat or screenshot at the top of the Customer part.
2. Paste the chat, or drop or paste a screenshot of it (JPG, PNG, WEBP or GIF, up to 5 MB).
3. Click Fill the order.

It fills the customer's name and mobile, the address with its landmark, the area, the cash to collect (or Prepaid), what is being delivered, the note for the driver and your reference number. Each filled field gets a small AI tag. Lines under the button say what was not in the message, what was hard to read, the delivery day the message asked for, and that you still need to search the address to set the pin and the zone. Check every field before you save.

From the panel: click the paperclip, choose Order from a chat or screenshot, paste the chat or add a screenshot and send. The answer is a card with what was found; Open in New order opens the New order sheet with it filled in.

Tip:
Arabic chats and screenshots work too, including Arabic numbers and Gulf landmarks. If the message has several orders, it fills the first one and tells you.

## Match the columns of any spreadsheet

When you upload orders (Dispatch › Import › Upload orders) or import merchants, drivers, past orders or balances, Traseallo first matches the columns by their names. If some are left, click Match with Traseallo AI: it reads the headers and the first 5 rows and matches the rest, even with short, misspelled or Arabic headers. Columns it matched get an AI tag. Check them before you go on.

From the panel: the paperclip's Match a spreadsheet’s columns opens Upload orders.

## Talk instead of typing

Click the microphone in the message box (Talk instead of typing) and speak. The words appear in the box as you speak; check them, then send. Click the microphone again to stop. It listens in your dashboard's language.

Voice uses your browser's own speech recognition (Google in Chrome, Apple in Safari), so the sound goes to that company and Traseallo AI receives only the words. Browsers without speech recognition, such as Firefox, don't show the microphone.

## Draft with AI

In Settings › Customer messages › WhatsApp messages, open a message in another language and use the Draft with AI box: it writes that language's version from your English text, for you to check and save.

## Privacy and limits

- **What is sent to Anthropic:** your question, the Traseallo guide, and for answers about your company the records needed, such as order numbers, statuses, drivers and amounts. A chat, screenshot or spreadsheet you attach is sent with what is in it, only to read it. Anthropic does not train its models on this data and deletes it within 30 days. The privacy policy explains it in full.
- **Monthly AI actions:** every answer, every message read and every column match counts as one. The panel shows how many are left when few remain. The number depends on your plan.
- **Switching it off:** your company can ask us to switch Traseallo AI off at any time.
