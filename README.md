# Online Questions

Anonymous questions for live events: create a room, share its link, collect questions and votes, and moderate them with an admin password. It runs on Cloudflare Workers.

Based on Thorsten Thormählen's original OnlineQuestions. The older PHP version is in the git history.

## How it works

- `cloudflare/worker.js` holds the backend and the pages, in English and Spanish.
- Each room is a Durable Object, so questions and votes are saved one at a time.
- Rooms created before that are read from the KV namespace `ONLINEQUESTIONS_ROOMS` the first time they are opened.
- Ten wrong admin passwords from one address lock it out of that room for 15 minutes.

## Run it locally

```bash
npm ci
npx wrangler dev
```

## Deploy

Pushing to `main` deploys to preguntas.icv.mx and ibacpreguntas.com through GitHub Actions. To deploy by hand, run `npm run deploy`.

## License

MIT
