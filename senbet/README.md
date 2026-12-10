<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/451e2684-9c31-438e-9c1f-8996e3a3b0db

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`


## Workers Free upload and Telegram relay

- Upload requests choose the configured primary Google Drive from environment configuration. They do not scan every Drive account, refresh quota endpoints, or write per-drive reservations during the upload request; scheduled maintenance remains responsible for quota telemetry.
- Google Drive upload/registration completes first. The browser then calls `POST /api/files/relay` as a separate request, so Telegram relay receives a fresh Workers subrequest budget.
- The relay endpoint verifies the authenticated upload owner and upload stage, then makes one Worker-to-Apps-Script call for the Drive-to-Telegram relay. Telegram status is stored on the upload stage; a relay failure does not undo the Drive upload.
- Files larger than 20 MiB are not relayed. Both the Worker and `Code.gs` enforce the 20 MiB limit using the actual recorded/Drive file size. Segmented uploads continue to use the separate Telegram-part endpoint.
