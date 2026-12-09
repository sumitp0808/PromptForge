# PromptForge

PromptForge is a TypeScript backend for an LLM prompt optimization app. This slice adds MongoDB connectivity and `GET /health`.

1. Install Node.js 20.19+ and run `cd server` and `npm install --no-package-lock`.
2. Copy `.env.example` to `.env` and set `MONGODB_URI` to your MongoDB connection string.
3. Run `npm run dev` and visit `http://localhost:4000/health` (default port).
4. Run `npm test` for the tests. To run the compiled server, use `npm run build` and `npm start`.
