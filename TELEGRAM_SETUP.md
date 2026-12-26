# Telegram downloads setup

The ECE app and web version read a public file catalog from a Cloudflare Worker. Files stay in your Telegram channel; Cloudflare stores course details, material names, and Telegram post IDs in KV. In the bot, people choose a course and then a material. The bot copies the selected channel post into the requesting user's private chat. The bot token is only stored as a Cloudflare Worker secret.

## 1. Create the Telegram bot and channel

1. Your public archive already exists as **@ECEFilesArchive**. Anyone can view its posts.
2. Since the earlier bot token was pasted into chat, revoke it in **@BotFather** and generate a replacement. Do not paste the new token into chat, the app, or a public message.
3. Add the bot to **@ECEFilesArchive** and **@PPTsArchive** as an administrator so it receives posts from both channels. It does not need permission to post, edit, or delete messages.
4. Post course materials in order. Start each course with a text-only heading containing its course code and title, for example:

   `ECEg 3202 | Introduction to Communication Systems`

   Then post the course's files and materials. They will be assigned to that course until the next recognized course heading. A material post can have a caption; otherwise the bot uses its filename as the material name. The bot also accepts the older per-file caption format `COURSE_CODE | TYPE | TITLE`.

   Course codes must match a course in the app. Text headings without a valid course code are ignored, and materials posted before the first recognized heading are not cataloged.

## 2. Add the bot secrets and connect Telegram

The Cloudflare Worker is already deployed at **https://ece-downloads.yidotakele.workers.dev** and its `FILES` binding is connected to the `ECE_FILES` KV namespace. It is configured for **@ECEFilesArchive** and **@PPTsArchive**. The catalog endpoint currently returns an empty list until files are posted.

In Cloudflare, open **Workers & Pages → ece-downloads → Settings → Variables and Secrets**. Add these as **Secrets** under the Production environment:

- `BOT_TOKEN`: the replacement token from BotFather.
- `WEBHOOK_SECRET`: a private random string containing only letters, numbers, `_`, or `-`.

To generate the webhook secret in PowerShell and copy it for the Cloudflare secret field, run this locally:

```powershell
$webhookSecret = [guid]::NewGuid().ToString('N')
Set-Clipboard $webhookSecret
```

Paste it into the Cloudflare `WEBHOOK_SECRET` field, save and deploy. Keep the PowerShell window open; the same value is needed to register Telegram's webhook. Never send either secret to me.

Then register the webhook from the same PowerShell window. This prompts for the replacement bot token without adding it to command history:

```powershell
$secureBotToken = Read-Host 'Bot token' -AsSecureString
$botToken = [System.Net.NetworkCredential]::new('', $secureBotToken).Password
$workerUrl = 'https://ece-downloads.yidotakele.workers.dev'
$secureWebhookSecret = ConvertTo-SecureString $webhookSecret -AsPlainText -Force
$plainWebhookSecret = [System.Net.NetworkCredential]::new('', $secureWebhookSecret).Password
$body = @{
  url = "$workerUrl/webhook"
  secret_token = $plainWebhookSecret
  max_connections = 40
  allowed_updates = @('message', 'channel_post', 'edited_channel_post', 'callback_query')
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$botToken/setWebhook" -ContentType 'application/json' -Body $body
```

The response should show `ok: true`. Include `callback_query` in `allowed_updates`; the bot uses callback queries for its browse buttons. A request to `$workerUrl/api/files` returns an empty JSON array until the Worker processes course headings and their following materials.

## 3. Publish the web version

The Worker discovers the bot's public username through Telegram, so website links can open the bot without putting a token in the site. On a course page, **Open Course Archive** opens the bot directly to that course's material list; **Get file** sends the selected item. `botUsername` in `telegram-config.js` is an optional override; leave it blank normally. The Worker URL and archive channel are already filled in:

```js
window.ECE_DOWNLOAD_CONFIG = {
  apiBaseUrl: 'https://ece-downloads.yidotakele.workers.dev',
  botUsername: ''
};
```

Never add the bot token to this file. Publish the same static assets used by Android as the web version. In Cloudflare, use **Workers & Pages → Create application → Upload your static files**, and upload the contents of `app/src/main/assets` as a Pages project named `ece-map`.

After changing any static asset, including `app.js` or `telegram-config.js`, upload the static assets again. To use downloads in the Android app, build and install a new APK after that change:

```powershell
cd ..
./gradlew.bat assembleDebug
```

## 4. Keep the catalog current

The bot sends books from the static `telegram-worker/src/book-index.js` index.
Each chat has its own background delivery queue. Telegram may still delay sends
when its message limits are reached.

To refresh the book index after adding books, save the JSON returned by the
Worker's `/api/files` endpoint as `telegram-worker/catalog-snapshot.json`, then
run `node telegram-worker/build-book-index.mjs` from the workspace root and
deploy the Worker. Explicit slides and installers are excluded by the importer.
Unlabelled PDF and ebook entries are treated as books. PPT and software delivery
can be added separately when ready.

Post each new course heading before its materials in the appropriate archive. The Worker indexes new and edited channel posts in order. In the bot, `/start` opens the course list; choosing a course shows its materials, and choosing a material sends it privately. On a course web page, **Get books** sends book files and **Get PPT** sends presentations privately through the bot. If this is the user's first time, they must press **Start** once and Telegram sends the requested material privately. The public channel remains available as the archive.

The Telegram Bot API does not replay a channel's earlier history when a webhook is registered. Materials that were posted before this Worker version can only be added to the catalog if they are reposted after the new Worker is deployed, in the intended heading-then-material order.

If a file is removed from the channel, remove its catalog entry by deleting its KV key named `file:<message_id>` in the Cloudflare dashboard. Telegram does not send bots a channel-post deletion update.

## Worker configuration reference

- `CHANNEL_ID` in `telegram-worker/wrangler.toml`: public channel username, including the leading `@`.
- `FILES` in `telegram-worker/wrangler.toml`: Cloudflare KV binding for the catalog.
- `BOT_TOKEN` Worker secret: replacement token from BotFather. The Worker also recognizes the existing `ECEFileBot_TOKEN` secret name during migration.
- `WEBHOOK_SECRET` Worker secret: value used when registering the Telegram webhook.
- `apiBaseUrl`, `botUsername`, and `channelUsername` in `telegram-config.js`: public settings consumed by the app and web page.
