# PromptForge

PromptForge helps developers test and improve prompts for large language models. A prompt edit can fix one example and break another, and manually rerunning examples makes those regressions easy to miss. PromptForge gives you a repeatable way to compare the original and revised prompts against answers you define, then check whether the improvement holds on examples the optimizer did not see.

**[Open the live app](https://promptforge-eight-green.vercel.app/)** or **[clone and run it locally](#run-locally)**. The first live request can take about a minute while the Render backend wakes up.

## Run locally

You’ll need Node.js 22.12 or later, npm, a MongoDB connection string, and a Gemini API key. This setup runs the live backend locally and uses your Gemini quota.

```sh
git clone https://github.com/sumitp0808/PromptForge.git
cd PromptForge
npm --prefix server ci
npm --prefix web ci
cp server/.env.example server/.env
```

In `server/.env`, add `MONGODB_URI` and `GEMINI_API_KEY`, and change `OPTIMIZATION_WORKER_ENABLED` to `true` so queued jobs are processed. Keep `SERVER_URL` and `FRONTENT_URL` unset for the local setup.

From the repository root, start the backend in one terminal.

```sh
npm --prefix server run dev
```

Start the frontend in a second terminal.

```sh
npm --prefix web run dev
```

Open [http://localhost:5173](http://localhost:5173). Vite forwards API requests to the backend on port 4000. The [health endpoint](http://localhost:4000/health) checks whether the backend can reach MongoDB.

## Workflow

### 1. Write the baseline prompt

Enter the instructions you want to improve. The **baseline prompt** is the original version used as the reference for scoring.

![PromptForge run form with the baseline prompt editor](docs/images/Main-page-prompt.png)

### 2. Build the evaluation suite

An **evaluation suite** is a set of inputs paired with the answers you expect. Add at least two examples yourself. A classification case expects a label such as `Billing`. A structured extraction case expects a JSON object such as `{"orderId":"ORD-123"}`. You can also review, edit, and accept extra examples from **Suggest cases**.

PromptForge divides the suite into two groups. **Optimization cases** guide revisions and help select the best prompt. **Held-out cases** are examples you wrote that PromptForge sets aside until after it selects the prompt. They help you check whether a revision works on examples it did not use to make its decision. Suggested examples are used only during optimization.

![Evaluation case editor with case types, inputs, and expected answers](docs/images/main-page-Eval_cases.png)

### 3. Queue the optimization

Select **Queue optimization**, then **View run status**. A background worker processes the run, and the page updates as its status changes. You can bookmark the page and return to it later.

![Run status page with a bookmarkable run ID and current status](docs/images/Run-status-page.png)

### 4. Review the scores and selected prompt

The **target model** is the model that answers the evaluation cases for both the original and revised prompts. Compare their scores on both groups of examples. The held-out difference shows the gain or loss in percentage points. A change from 50% to 75%, for example, is a gain of 25 percentage points.

Select **Compare models** to try the selected prompt with a second model, called the **swap model**. Both models get the same prompt and the same held-out cases, so the comparison shows how well the prompt transfers between them.

![Score comparison across both splits and the selected prompt with a Copy button](docs/images/score_comparison-selected_prompt.png)

### 5. Inspect the changes and export the run

Select **Compare prompts** for a line-by-line diff or copy the selected prompt. **Download JSON** exports the examples and which group they were assigned to, both prompts, the model and run settings, and the scores. Fields absent from older records are marked unavailable.

![Line-by-line diff between the baseline and selected prompts](docs/images/selected_prompt-baseline_prompt-diff.png)

## Engineering approach

- **Repeatable scoring.** The same suite and seed produce the same case groups. Code grades the answers by comparing labels or counting matching JSON fields. A prompt must score strictly higher on the optimization cases to replace the current prompt.
- **Persistent runs.** The React frontend talks to a TypeScript Express API. MongoDB saves each suite and run. A worker claims queued jobs atomically, renews a time-limited claim while working, and records interruptions. The browser receives status changes over an event stream.
- **Managed model calls.** A shared gateway checks the response cache before making a vendor call. It spaces requests, retries temporary failures within limits, and counts each vendor attempt against the model’s daily quota. Target scoring also has a per-run attempt limit. The usage panel shows vendor attempts and cache hits separately.

## Deployment

For separate frontend and backend deployments, set `SERVER_URL` to the backend base URL before building the frontend. Set `FRONTENT_URL` on the backend to the exact public frontend origin, alongside its MongoDB, Gemini, and worker settings. Rebuild the frontend or restart the backend after changing its respective setting.

Configure the frontend host to serve `index.html` for direct run links such as `/runs/<runId>`. On Vercel, set the project root to `web` to use the included [rewrite configuration](web/vercel.json).

## Tests and builds

Run from the repository root.

```sh
npm --prefix server test
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix web test
npm --prefix web run build
```

The test suites use fakes for database and model operations.
