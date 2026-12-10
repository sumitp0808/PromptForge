# PromptForge

PromptForge improves a prompt against an eval suite and compares the baseline and winner on held-out cases.

## Manual demo

With Node.js 20.19+ and npm installed, run these commands from the repository root.

```powershell
npm.cmd --prefix server ci
npm.cmd --prefix web ci
npm.cmd --prefix server run demo
```

Open [PromptForge Demo](http://127.0.0.1:4173). The demo uses simulated model responses and stores runs in memory until it stops.

1. Use the prefilled support-ticket cases. Optionally click **Suggest cases** and accept the suggestion.
2. Click **Queue optimization**, then **View run status**. The status page updates while the worker runs.
3. Compare the baseline and winner scores. Open **Compare prompts**, copy the selected prompt, or download the run JSON.
4. Click **Compare models** to score the winning prompt with the simulated swap model.

The fixture demonstrates a better held-out score and a lower swap score. It uses one held-out case. Press Ctrl+C in the demo terminal to stop it.

## Live development

Copy `server/.env.example` to `server/.env` and configure MongoDB and Gemini. Set `OPTIMIZATION_WORKER_ENABLED=true` to process queued optimizations. Run `npm.cmd --prefix server run dev` and `npm.cmd --prefix web run dev` in separate terminals.

## Separate frontend and backend deployments

| Service | Environment variable | Example |
| --- | --- | --- |
| Frontend build | `SERVER_URL` | `https://api.promptforge.example.com` |
| Backend runtime | `FRONTENT_URL` | `https://promptforge.example.com` |

Set `SERVER_URL` before running the frontend build. Rebuild the frontend after changing it. Set `FRONTENT_URL` to the exact public frontend origin and restart the backend after changing it. Configure the frontend host to serve `index.html` for client routes such as `/runs/<id>`.

On Vercel, set the frontend project's Root Directory to `web` so it loads `web/vercel.json` and serves direct run links.

Set `MONGODB_URI`, `GEMINI_API_KEY`, and `OPTIMIZATION_WORKER_ENABLED=true` on the backend service. Keep the local URL variables unset to use the development proxy and the same-origin demo.
