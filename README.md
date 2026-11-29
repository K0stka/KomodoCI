<img src="public/favicon.png" width="64" height="64" alt="">

# KomodoCI

KomodoCI maps GitHub events to actions on a Komodo Core. The dashboard manages flows and shows the last 50 runs, including their Komodo result. One Core can manage stacks across multiple servers. Choose the stack managed by that Core and Komodo handles the server selection.

## Run with Docker

1. Copy `.env.example` to `.env`. Set `KOMODO_URL` to a Core URL reachable **from the container**. The example container hostname requires both services to share a Docker network. A reachable internal DNS name works too.
2. Set `KOMODO_API_KEY` and `KOMODO_API_SECRET` from a Komodo service user with access to the resources you want to list and execute.
3. Configure one of the GitHub delivery methods below, then run `docker compose up -d --build`.
4. Open `http://localhost:8080`. Compose publishes on loopback by default. For direct intranet access, set `BIND_ADDRESS` to the host's private interface address, or leave the loopback binding and use an intranet reverse proxy.

The Compose volume stores flows, queued runs, delivery IDs, and activity in SQLite. Run one replica with this volume. Keep the `.env` file outside version control and back up the volume to preserve your flows.

## Private server with GitHub Actions

Use this mode for trusted repositories. GitHub schedules the workflow on a self-hosted runner that connects out to GitHub and can access the private KomodoCI address. Use a dedicated runner on a separate host or VM with a restricted runner group or repository scope. For public repositories, use signed webhooks below.

1. Set `ACTIONS_SECRET` in `.env` to a generated random master secret. `openssl rand -hex 32` generates one.
2. Register a self-hosted Linux runner with the custom label `komodoci` and access to KomodoCI. The runner needs Bash and curl.
3. Copy [the example workflow](examples/komodoci.yml) into the target repository at `.github/workflows/komodoci.yml`. It forwards event metadata without checking out code.
4. Set the repository Actions variable `KOMODOCI_URL` to the base URL the runner can reach. With Node.js 24 and the local `.env` file, run `node --env-file=.env repo-token.js OWNER/REPO`. Store its output as the repository Actions secret `KOMODOCI_TOKEN`. Keep the master secret on the KomodoCI side.

## Public HTTPS endpoint with GitHub webhooks

If you run KomodoCI on a VPS, the VPS needs a private route to the Komodo Core API. Leave the Docker port on loopback and route your HTTPS reverse proxy to it. Set both `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` to protect the dashboard and its API with HTTP Basic authentication. Webhook requests authenticate with their signature.

1. Set `GITHUB_WEBHOOK_SECRET` to a random secret.
2. In the GitHub repository or organization webhook settings, set the payload URL to `https://YOUR-HOST/hooks/github`, content type to `application/json`, and secret to the configured value.
3. Subscribe to **Pushes** for branch and tag pushes, **Pull requests** for merges, and **Releases** for published releases. Select the events your flows use.

Choose one delivery path per repository. Using both paths for the same event can run the same flow twice.

### One installation for a GitHub account or organization

A GitHub App sends events for all repositories covered by its installation to one webhook URL. Install it once per personal account or organization and select **All repositories** to include current and future repositories. Organization policy may require owner approval.

Register the app with read-only repository permissions for **Contents** and **Pull requests**. Subscribe to **Push**, **Pull request**, and **Release**. Point the app webhook at your public HTTPS endpoint and use the same secret as `GITHUB_WEBHOOK_SECRET` in KomodoCI. The webhook receiver handles the app's signed event payloads directly. An app private key is needed only if you add features that call the GitHub API, such as a repository picker.

For a public app, set `GITHUB_APP_INSTALLATION_IDS` to the comma-separated installation IDs you trust. Find each ID at the end of its installed app's **Configure** URL in GitHub. Signed events from other installations are ignored. An explicitly empty value trusts no installations. Leave the variable unset only when you intentionally accept ordinary repository or organization webhooks that carry no installation ID.

To populate the flow wizard with all available repositories and refs, set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_BASE64` in addition to the trusted installation IDs. Generate the key on the app's **General** settings page and encode the downloaded PEM as a single line, for example with `base64 -w 0 < app.private-key.pem` on Linux. Store the encoded key as a deployment secret. KomodoCI uses it server-side to mint short-lived read-only installation tokens. Without API credentials, the wizard offers repositories and refs from verified events it has seen and supports manual entry.

With a private KomodoCI instance, the public reverse proxy can forward only `POST /hooks/github` over a private network. Forward the original body and GitHub headers so KomodoCI can verify the signature. Dashboard and API routes stay private.

## Create flows

Choose **New flow** and enter the repository as `owner/repository`. Select the event, an optional ref glob, and the Komodo action and target. KomodoCI generates the flow name from the repository, event, and filter. The dashboard looks up available targets and also accepts names or IDs.

| Event | When it runs | Example ref |
| --- | --- | --- |
| Push | A branch receives a push. A push containing several commits fires once. | `main` |
| Tag | A tag ref is pushed. | `v*` |
| Release | A GitHub release is published. | `v*` |
| Merge | A pull request is merged into its base branch. | `main` |

A blank filter matches any ref for that event. `*` matches zero or more characters and `?` matches one. Deleted refs are ignored. A merge can generate both a merge event and a branch push, so configure only the trigger you want for that deployment.

Available actions are **Deploy stack**, **Run procedure**, **Run action**, and **Run build**. Komodo uses the chosen target's configuration for the source branch, image, and server. The filter controls when to execute the action.

The worker records which runs Komodo reports as successful or failed. If a restart or connection failure leaves the outcome uncertain, check the target's update history in Komodo. KomodoCI does not automatically repeat an execution request with an uncertain result.

## Self-update with Komodo

Configure the existing CI stack to deploy from this repository's `main` branch using `compose.komodo.yaml`. For a private repository, give Komodo a Git account with read access to this repository. Enable **Run build** and disable **Auto pull** so Komodo builds the checked-out source. Keep the dashboard and GitHub App settings in the stack environment.

Set `CI_STATE_DIR` to the stack's existing absolute state directory. Set `CI_DASHBOARD_PUBLISH` and `CI_RELAY_PUBLISH` to the existing published ports, using the `address:port` form to bind to a specific interface. Route the public webhook to the relay port. The relay forwards only `POST /hooks/github`.

Once the repo-backed stack is running, create a flow for this repository with **Push** on `main` and **Deploy stack** targeting the CI stack. The trusted GitHub App installation must cover this repository, and the KomodoCI service account needs execute permission on the CI stack. Restrict updates to `main` to users authorized to deploy. If KomodoCI is unavailable, deploy the stack directly from Komodo.

## Development

Run `npm test` with Node.js 24. The test suite uses a temporary SQLite database and a mock Komodo API. To run the app directly, copy the example environment file, set your values, and run `node --env-file=.env server.js`.

- [Komodo API and clients](https://komo.do/docs/ecosystem/api)
- [GitHub self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)
- [GitHub webhook delivery](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)

### Run a shell script

Protect the dashboard with authentication over HTTPS or restrict it to trusted operators with a private network policy such as a Tailnet grant. For the network-only setup, set `TRUST_PRIVATE_DASHBOARD_NETWORK=true`. Everyone who can reach a login-free dashboard can edit scripts.

Create a Komodo Action using [the script runner example](examples/komodo-script-action.ts), replace the server allowlist with the intended server names, and disable direct webhooks and schedules for that Action. Grant the KomodoCI account Execute on this Action and Read on the intended servers for the server picker. Set `KOMODO_SCRIPT_ACTION` to the Action's ID and redeploy KomodoCI.

Choose **Run script** in a flow and open **Configure script** to set the server, absolute working directory, and shell code. The runner uses Bash under the selected server's Periphery account. Script output appears in the Komodo update. For longer scripts, call a script file from the editor. Keep secrets out of inline scripts and their output.
