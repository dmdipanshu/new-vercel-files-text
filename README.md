# QuickShare 2.0 — Vercel-hosted, local-storage + peer-to-peer

QuickShare is a small Next.js website for sharing text and files between two browsers without a database, cloud storage bucket, login, or application backend.

## How it works

- **Vercel hosts only the website.** There are no API routes, database tables, upload endpoints, or cloud file buckets.
- **Local draft:** each browser saves its own text draft in `localStorage`. This storage is private to that browser/device; it is not a cross-device database.
- **Direct connection:** the two browsers establish a WebRTC data channel. One browser creates an offer code, the other creates an answer code, and the codes are exchanged by copy/paste once.
- **Text sync:** when connected, text changes are sent directly between the browsers. If both users edit at almost the same time, the most recent edit wins.
- **File transfer:** files are sent in 16 KB chunks over the same direct connection. Received files are held in the receiving page until downloaded. Refreshing or closing the page clears the received-file list; downloaded files remain on the device.
- **Encryption:** WebRTC data channels use DTLS encryption between the browsers.

## No database / no environment variables

There is no Supabase, Firebase, Redis, Vercel KV, Vercel Blob, or other database/storage dependency. No Vercel environment variables are required.

## Deploy to Vercel

1. Extract this ZIP.
2. Push the `quickshare-vercel` folder contents to a GitHub repository.
3. In Vercel, select **Add New → Project** and import the repository.
4. Keep the framework as **Next.js** and leave environment variables empty.
5. Click **Deploy**.
6. Open the deployed URL on both laptops.

You can also run it locally with Node.js 20.9+:

```bash
npm install
npm run dev
```

Then open `http://localhost:3000`.

## Pair two laptops

1. Open the same deployed QuickShare URL in both browsers. Keep both tabs open.
2. On laptop A, click **Create offer code** and copy the generated code.
3. On laptop B, paste laptop A's offer code into **Join on laptop B**, then click **Create answer**.
4. Copy the answer code from laptop B.
5. On laptop A, paste that answer code into **Back on laptop A?** and click **Connect**.
6. When the status says connected, type in the text pad or choose a file to send. Transfers work in both directions.

You can exchange the codes using a local messenger, email, a USB stick, or any method you trust. The codes are temporary pairing data; do not post them publicly.

## Important limitations

- `localStorage` is **not shared** between laptops. Cross-device synchronization only works while the two browsers are connected over WebRTC.
- The offer/answer exchange is manual because this version intentionally has no shared signaling database or signaling server.
- A public STUN service is used to help the browsers discover a direct network path. STUN is not a database and does not carry the text or file contents. The configured STUN host is `stun.l.google.com` with `stun1.l.google.com` as a secondary option.
- There is no TURN relay fallback. Some corporate networks, restrictive firewalls, mobile carriers, or VPNs block direct peer-to-peer connections. On those networks, pairing can fail. A TURN relay would require an external relay service/server and is intentionally not included.
- Both tabs must remain open and online during a transfer. Closing or refreshing either tab ends the connection; pair again to reconnect.
- Maximum file size is 25 MB per file. The recipient can download received files to the device. The browser's in-page received list is cleared when the page is closed/refreshed.
- The text pad saves locally in each browser. When devices first connect, the newer local draft timestamp is shared. If both users edit concurrently, the latest timestamp wins; this is a simple shared notepad, not a collaborative editor with merge support.
- WebRTC peers can learn network connection metadata such as IP-related candidate information needed to establish the direct connection. The STUN service can observe a request from the connecting network.

## Privacy

Vercel serves the app files. It does not store shared text or uploaded files. The text draft is saved in the browser's `localStorage`; files are transferred directly over the encrypted WebRTC data channel and are not uploaded to Vercel. The public STUN service is used only for connection discovery.
"# new-vercel-files-text" 
