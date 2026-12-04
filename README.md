# SB Stock Count

Offline barcode counting for NetSuite Physical Inventory Worksheets. Static files only: no server, no database.

## Deploy (GitHub Pages, free)

The app must be served over **https**, because phones block the camera on plain http.

1. Create a new GitHub repo, e.g. `sb-stockcount`, and push this folder's contents to its root.
2. Go to Repo → Settings → Pages → Source: "Deploy from a branch", then pick `main` / `(root)`.
3. Open `https://<user>.github.io/sb-stockcount/` on each phone and use "Add to Home Screen". From then on it works without internet.

From Claude Code: `gh repo create sb-stockcount --public --source=. --push`, then enable Pages as above (or run `gh api -X POST repos/<user>/sb-stockcount/pages -f source[branch]=main -f source[path]=/`).

Netlify Drop (drag the folder onto app.netlify.com/drop) also works.

**Updating:** bump `CACHE` in `sw.js` (and `VERSION` in `app.js`) whenever you change files. Phones pick up the new version the next time they open the app with signal.

## Live sync setup (Supabase, free tier, ~5 min)

1. Create a free project at supabase.com.
2. SQL Editor → New query → paste `supabase.sql` → Run. Run it again after app updates that add tables (it's safe to rerun; nothing is deleted).
3. Project Settings → API keys: copy the project URL and the publishable key (`sb_publishable_…`; the legacy anon key also works).
4. In the app on your PC: **Start a new count** (Count screen or Setup). Give it a name, choose the NetSuite worksheet, and the first time paste the URL and key. They're remembered, and only change if you move to another Supabase project. The app checks the connection before starting. The worksheet's item list is published to the count, so counters don't need the file.
6. "Invite other counters…" shows a QR code, a link and a join code. Counters open the app → Setup → **Scan join code** and point it at the QR, or open the link, or type the code under Setup → Join. On iPhone, use Scan join code inside the Home Screen app, because iOS keeps home-screen apps' storage separate from Safari.

How it works: every scan is saved on the phone first. Every 15 s, after each scan, and when the connection returns, the app pushes unsynced scans and pulls everyone else's. Each scan has a unique id, so a retry after a dropped connection can never double count. Undo is a soft delete, so it syncs too. The header shows `Synced`, `N waiting` or `Offline · N waiting`.

**Ending a count:** Setup → **End count…**. Every phone stops accepting scans for that count once it has signal. Nothing is deleted: review and download the filled worksheet under Merge as usual, and **Reopen count** if it was ended by mistake. Counters can then **Leave count**. For the next stock count, use **Start a new count** with a new name. Old counts stay in the database.

The worksheet is chosen only when starting a count, and it belongs to that count. A PC that didn't start the count can load the original .xlsx under Merge to download the filled worksheet.

Security: anyone with the app's key can read and add counts (not delete). That's fine for stock numbers, but don't put the key anywhere public.

## Workflow (without sync)

1. **Before the count (online):** export the Physical Inventory Worksheet from NetSuite and email it to the counters. Each counter opens the app, goes to Setup and loads the .xlsx, then sets their name.
2. **Counting (offline):** pick a rack, start the camera (or use a USB scanner on a PC, which types into the scan field and presses Enter). Each scan asks how many, in one of three ways:
   - **Loose:** number of pieces.
   - **Carton:** number of master cartons × pieces per carton.
   - **Weight:** total grams on the scale minus the bag/box, divided by the weight of one piece. "Weigh a sample" works out the piece weight the first time.

   Pieces per carton, piece weight, bag weight and the last method are remembered per SKU, shared with the team via sync, and kept for future counts. Edit them under Setup. To scan the same box type again, move the barcode out of view and back in.
3. **Unknown barcodes** (not a SKU in the worksheet, e.g. an EAN) can be linked to a SKU once, and the link is remembered and shared via the count files.
4. **After:** My counts → Send my counts (share sheet or download). Send the .json to the person merging.
5. **Merge (PC):** load the same worksheet in Setup, then Merge → add all .json files. Review variance and "counted by several" (possible double counts). Then download the filled worksheet: only the Physical Count cells are changed, and the rest is NetSuite's original file. Import as usual.

Uncounted items are left blank by default. Tick "Set uncounted items to 0" only if the count covered the whole warehouse.

## Racks and overview

The **Overview** tab has:
- **Racks:** add racks (ranges like `1-12` or `A1-A8` work), assign them to counters, and mark them Open, Counting or Done. Picking a rack on the Count screen makes it yours if nobody has it. Every scan is tagged with the current rack.
- **Items:** progress and the list of items not counted yet (or counted, or differing from on hand), filtered by text such as `SB2` and by rack. Save a filter, e.g. "SB2 spare parts", as a button. Tap an item to count it without scanning.

## Data

Stored in the browser's localStorage on each device. Uninstalling the app or clearing site data deletes unexported counts, so export before doing that. Each scan has a unique id, so loading the same file twice never double counts.
