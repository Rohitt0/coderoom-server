# GitHub setup and deployment

## Identity and repository access are separate

The `/login` page adds GitHub to existing Base44 login options. No account linking or
email-based merging occurs. `VITE_AUTH_PROVIDER=github` is an explicit GitHub-only option;
leave it unset to retain Base44. Backend `GITHUB_AUTH_ENABLED=true` enables GitHub sessions.
Guest room links still work. Only a server-authenticated GitHub identity may use repository
APIs, even if a guest or Base44 user has access to the collaborative room.

Both OAuth flows use server-side authorization-code exchange, state, PKCE S256 and a
ten-minute authorization window. Login discards its identity token. Repository grants
are encrypted with AES-256-GCM in server sessions; tokens never reach browser JavaScript.

## GitHub registrations

Create a dedicated **identity OAuth App** with no repository scopes, or an identity-only
GitHub App with no repository permissions. Do not reuse an OAuth App previously granted
broad repository scopes. Set its Client ID/secret as GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET.

Create a **different GitHub App for repository access**:

| Setting | Required value |
| --- | --- |
| Repository Contents | Read and write |
| Repository Pull requests | Read and write |
| Repository Metadata | Read (automatic) |
| Account permissions | None |
| Webhooks | Disabled; no webhook endpoint required |
| Request user authorization during installation | Disabled; CodeRoom starts this separately |
| Expire user authorization tokens | Enabled |
| Setup URL | Optional frontend homepage; return to the room tab afterward |

Use its Client ID, client secret and slug for GITHUB_APP_CLIENT_ID,
GITHUB_APP_CLIENT_SECRET and GITHUB_APP_SLUG. No private key or installation token is
needed: all repository requests use a GitHub App **user access token**. GitHub applies
the intersection of user and App permissions; CodeRoom also checks the current installation
repository selection and the user's push permission before publishing.

Use separate registrations for development and production. Callback URLs must match exactly:

| Flow | Local callback | Production callback |
| --- | --- | --- |
| Identity | `http://127.0.0.1:5174/room-api/api/auth/github/callback` | `https://YOUR-FRONTEND/room-api/api/auth/github/callback` |
| Repositories | `http://127.0.0.1:5174/room-api/api/github/callback` | `https://YOUR-FRONTEND/room-api/api/github/callback` |

In a room, open Source control, authorize repository access, then select repositories
on GitHub. Choose **Only select repositories** during installation. Return to the room
and Refresh connection. Organization approval/SAML policies still apply. Repository
authorization must use the same GitHub numeric user ID as login; mismatches are rejected.
Grants expire after at most eight hours; use Renew repository authorization. Refresh
tokens are deliberately not retained. Disconnect removes the local grant; revoke the
App in GitHub settings to revoke GitHub-side access too.

## Backend environment and persistent storage

Copy `.env.example` to `.env` without committing it. Configure:

```dotenv
GITHUB_AUTH_ENABLED=true
FRONTEND_URL=http://127.0.0.1:5174
FRONTEND_ORIGINS=http://127.0.0.1:5174
GITHUB_CLIENT_ID=identity-client-id
GITHUB_CLIENT_SECRET=identity-secret
GITHUB_CALLBACK_URL=http://127.0.0.1:5174/room-api/api/auth/github/callback
GITHUB_APP_CLIENT_ID=repository-app-client-id
GITHUB_APP_CLIENT_SECRET=repository-app-secret
GITHUB_APP_SLUG=your-repository-app
GITHUB_APP_CALLBACK_URL=http://127.0.0.1:5174/room-api/api/github/callback
SESSION_SECRET=at-least-32-random-characters
TOKEN_ENCRYPTION_KEY=64-random-hex-characters
MONGO_URI=mongodb-connection-string
LIVEBLOCKS_SECRET_KEY=existing-liveblocks-key
```

Generate separate cryptographically random session and encryption keys using your secret
manager; keep them stable across restarts and identical across replicas. Changing the
session secret invalidates sessions; changing the encryption key requires repository
reauthorization. Never paste secrets into chat or commit them.

MongoDB stores seven-day sessions in `sessions` (connect-mongo handles expiry), immutable
import baselines in `repositorysnapshots`, and retry records in `repositorypublications`.
Baselines contain private source: use TLS, authentication, restricted access and backups.
Baselines/publication records persist until administratively removed; deleting a baseline
prevents future publication from that import. Liveblocks still stores file metadata and
Yjs collaborative contents. No keystroke pushes to GitHub occur.

Cookies are HttpOnly, SameSite=Lax, seven-day, and Secure in production. Login rotates
session IDs. Logout destroys the server session and clears its cookie. Mutating repository
and logout endpoints validate the exact frontend Origin. Run Node 20+ with `npm ci` and
`npm start`. Production requires `NODE_ENV=production`, HTTPS and one trusted reverse
proxy. Adjust Express trust-proxy configuration for other topologies; prevent untrusted
direct clients from forging forwarding headers.

## Frontend and deployment routing

Frontend `.env.local` (no secrets):

```dotenv
VITE_SERVER_URL=/room-api
VITE_DEV_SERVER_URL=/room-api
CODEROOM_DEV_SERVER_URL=http://localhost:5000
# Leave VITE_AUTH_PROVIDER unset to preserve Base44 options.
```

Use the **updated local backend** during development. The currently deployed Render
server does not gain these endpoints until deployed. Restart Vite after changes.
Do not mix localhost and 127.0.0.1; their cookies differ.

For production, build with VITE_SERVER_URL=/room-api and proxy `/room-api/*` to the
updated backend, stripping `/room-api`, **before** the SPA fallback. Preserve Origin,
Set-Cookie and X-Forwarded-Proto. OAuth callbacks must use the frontend proxy URL as well.
Cross-site requests directly to an unrelated Render domain will not reliably carry
SameSite=Lax cookies. Set FRONTEND_URL and FRONTEND_ORIGINS to the real HTTPS frontend.

Vercel rewrite example (merge before the existing SPA rewrite):

```json
{ "source": "/room-api/:path*", "destination": "https://coderoom-server-mvba.onrender.com/:path*" }
```

Never put GitHub secrets/tokens, session/encryption keys or Liveblocks secret keys in
VITE variables. `.env` files are ignored. Set Render secrets in its environment settings.

## Import, review and publish

Import adds a folder, retaining existing room files. One repository snapshot per room
is supported; use another room for a different repository or a fresh upstream import.
The panel explains that all room-link holders can read/edit imported code. Room membership
never grants publish permission. Only files inside the imported folder are reviewed;
moving a file outside counts as deletion. Empty folders are not tracked by Git.

Supported UTF-8 extensions: js, jsx, ts, tsx, mjs, cjs, py, json, md, txt, css, html,
yml, yaml, toml, svg, sql, sh; also Dockerfile, Makefile, LICENSE, .gitignore, .editorconfig.
Limits: 200 files, 128 KiB per file, 1 MiB total. Binary/invalid UTF-8 files, symlinks,
submodules, oversized files and `.github/` files are skipped and retained remotely.
Truncated GitHub trees and imports exceeding total limits fail explicitly. The existing
JavaScript/Python browser execution stays in place; other text is editable.

Review captures shared text; subsequent room edits invalidate it. Publishing creates a
**new** `coderoom/name` branch and a PR, preserving skipped files and executable modes.
The signed-in publisher is the author and committer using their GitHub noreply address.
Collaborators are not automatically credited as coauthors.

If the source branch head changed since import, publication stops with 409 and explains
recovery. Import latest upstream in another room, compare and reconcile your changes;
automatic merging is absent. The backend never force-pushes or updates an existing ref.
The source can advance after the final check, but it is never overwritten; GitHub then
reports PR mergeability/conflicts normally. If PR creation fails after branch creation,
the response names the branch/commit. Retry the same reviewed files/message/branch to
finish. Recovery records prevent duplicate commits/PRs. A process crash before recording
its commit leaves a reservation that fails safely; choose a new branch if interrupted.

## Verification

Backend: `npm test`. Frontend: `npm run lint`, `npm run build`, and
`node --test src/lib/roomAuth.test.js src/lib/repositoryFiles.test.js tests/fileTree.test.mjs`.
HTTP tests use an injected session store and controlled GitHub responses. They cover
state/PKCE/replay/session rotation/logout, encrypted tokens, installation/write checks,
expired grants, import validation, upstream conflicts, attribution and partial PR retries.

Live acceptance needs configured credentials and MongoDB: complete consent, refresh and
restart the backend to verify Mongo session persistence; cancel/expire consent; logout
and refresh; verify guest joining; import a disposable selected repository; edit, rename,
delete and drag files with two clients; run JS/Python; publish a PR; advance the base and
verify conflict rejection; remove installation access and verify denial. Automated tests
do not create live GitHub repositories, branches or pull requests.

References: [App user authorization](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app),
[PKCE support](https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication/),
[Git commit API](https://docs.github.com/en/rest/git/commits).
