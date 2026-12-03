# CodeRoom server

Install dependencies with `npm ci`, copy `.env.example` to `.env`, and set
`LIVEBLOCKS_SECRET_KEY` there. Never put this secret in a frontend `VITE_` variable.
Start the server with `npm start` (port 5000 by default).

In the frontend, use `VITE_SERVER_URL=/room-api`, `VITE_DEV_SERVER_URL=/room-api`
and `CODEROOM_DEV_SERVER_URL=http://localhost:5000` in `.env.local`.
Restart Vite after changing environment variables. Use a same-origin production proxy.

Local development accepts HTTP loopback origins on any port. In production,
set `NODE_ENV=production` and `FRONTEND_ORIGINS` to a comma-separated list of
your actual frontend origins, with no trailing slashes.

`MONGO_URI` is optional for guest Liveblocks collaboration; it is required by GitHub login and
the legacy `/save-code` and `/load-code/:roomId` endpoints. Missing services
return HTTP 503 instead of hanging. `/` is the server health endpoint.

Run `node --test cors-options.test.js` to verify the origin policy.

Enable GitHub alongside existing login with `GITHUB_AUTH_ENABLED=true` (the legacy
`AUTH_PROVIDER=github` also works). See [GITHUB-SETUP.md](GITHUB-SETUP.md) for identity
and repository App credentials, callback URLs, first-party cookie routing, permissions,
storage, limitations and live deployment checks. Run `npm test` for the controlled
OAuth and repository integration checks. Keep package-lock.json with the deployment
and install using `npm ci`.
