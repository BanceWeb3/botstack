# Company OS bridge: hosting settings

Botstack runs as Eoss Labs' one shared runtime for Company OS. Company OS keeps every ops record; Botstack runs the agents,
their Slack and Telegram channels and model calls, and writes back only through the Company OS agent API.

Settings the runtime reads (set them in the Vercel project, never in code or chat):

| Setting | What it is for |
| --- | --- |
| `DATABASE_URL`, `REDIS_URL` | Botstack's own database and queue (separate from Company OS) |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | Botstack sign-in |
| `COS_RUNTIME_SECRET`, `COS_ALLOWED_ORIGINS` | Signed calls between Company OS and this runtime |
| `COMPOSIO_API_KEY` (or `COMPOSIO_KEY`), `COMPOSIO_SLACK_AUTH_CONFIG_ID`, `COMPOSIO_WEBHOOK_SECRET` | Slack through Composio |
| `PHOTON_PROJECT_ID`, `PHOTON_API_KEY`, `PHOTON_WEBHOOK_SECRET`, `PHOTON_TELEGRAM_BOT_USERNAME` | Telegram through Photon |
| `BOTSTACK_DEFAULT_MODEL`, `AI_GATEWAY_API_KEY` (optional) | Included models; workspaces can bring their own provider key instead |

Changing a setting takes effect on the next deployment of the `cos-bridge` branch.
