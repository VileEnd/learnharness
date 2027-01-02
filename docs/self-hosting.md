# Self-hosting (Docker, home network)

LearnHarness runs as one Docker image, the Next standalone server plus a Chromium for demo verification. You open it from any browser on the home network, and you can install it as an app (PWA). The app has no login of its own. The `deploy/` stack puts it behind Keycloak:

```
browser ──HTTPS──▶ Caddy ──forward_auth──▶ oauth2-proxy ──OIDC──▶ Keycloak (+ Postgres)
                     └─────────────────────▶ LearnHarness  (data + keys on ./volumes/learnharness)
```

- **Caddy** terminates HTTPS. With `CADDY_TLS=cloudflare` (this deployment), certificates come from Let's Encrypt via the Cloudflare DNS challenge, so every device trusts them with no setup. With `CADDY_TLS=internal`, Caddy uses its own local CA, and each device must trust that CA once.
- **Hardening.** The app container has a read-only root filesystem (it writes only `/data` and a `/tmp` tmpfs), no Linux capabilities beyond the four its entrypoint needs to hand `/data` to the `node` user and drop root, `no-new-privileges`, and memory and process limits; `ocr` has the same kind of block. Keycloak's database sits on its own network, shared only with Keycloak, and `ocr` on its own, shared only with the app. Caddy adds `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy` and a `frame-ancestors 'self'` Content-Security-Policy to both sites.
- **oauth2-proxy** lets a request through only if the user is logged in to Keycloak and is a member of the group `learnharness`.
- **One data set per user.** Each Keycloak user (identified by their stable `sub`) gets their own chats, knowledge graph, documents and settings under `users/<sub>/` in the data volume. API keys, prompt overrides and push keys are shared and global. Members of the Keycloak group `learnharness-admin` (who must also be in `learnharness`) are admins. The stack runs with `LH_MULTI_USER=1`; without it the app is single-user with no identity needed (dev, tests).
- **API keys** are entered in the browser under Settings → Providers. They're stored on the server in `volumes/learnharness/auth.json`, never in the browser.

## Hostnames

| | App | Keycloak |
|---|---|---|
| This deployment | `https://learnharness.home.example.com` | `https://auth.home.example.com` |

- **The records:** both names are public DNS records (Cloudflare, **DNS only**) pointing at the VM's **LAN** address. They resolve anywhere but only work at home. OpenTofu manages them in `deploy/proxmox/dns.tf`; the address is the variable `lan_ipv4`.
- **The router:** it must allow public names that resolve to private addresses. On the FRITZ!Box, go to Heimnetz → Netzwerk → Netzwerkeinstellungen → **DNS-Rebind-Schutz** and add `home.example.com`. The UniFi gateway needs no exception unless you turn on its own rebinding protection.
- **Hostname settings:** they're NixOS options (`services.learnharness.*` in the site file `~/.config/learnharness/site/site.nix`, see section 1), or `deploy/.env` on a manual host.
- **Without a domain:** use `CADDY_TLS=internal` with any local names, for example `learnharness.fritz.box` with Keycloak on `:8443`, and trust Caddy's root once per device (section 2).

## 1. Create the VM (OpenTofu + NixOS)

The VM is declared in code. **Since 2026-11-24 VM 104 `learnharness` itself is owned by the VileEnd/hetzner repo** (`tofu/home/vms.tf`), which manages the whole home Proxmox — change its CPU, RAM or disk there. `deploy/proxmox/` here still holds the boot image and the DNS records, and removes the VM from its own state (a `removed` block, never destroying it). Originally `deploy/proxmox/` created VM 104 `learnharness` on the home Proxmox. `deploy/nixos/` is a NixOS flake that declares the machine: Docker, the firewall, SSH (key only), and `learnharness-stack.service`, which checks out this repo and runs the compose stack. Nothing needs installing besides Nix; OpenTofu runs through `nix run`.

**One-time setup on the workstation (WSL):**
- `~/.config/learnharness/proxmox.env` (mode 600, never committed):
  ```bash
  export PROXMOX_VE_ENDPOINT=https://<proxmox-host>:8006/
  export PROXMOX_VE_API_TOKEN=terraform@pve!tofu=<secret>   # pveum user token add terraform@pve tofu --privsep 0 (role PVEAdmin on /)
  export PROXMOX_VE_INSECURE=true
  export TF_VAR_state_passphrase=<random>                   # back this up: it decrypts the committed state
  ```
- With `CADDY_TLS=cloudflare`, add the Cloudflare token to the same file as `export CLOUDFLARE_API_TOKEN=…`; OpenTofu uses it for the DNS records. Put it on the VM too, so Caddy can use it. Run this in your own terminal; it prompts without echoing:
  ```bash
  ssh -t root@learnharness.fritz.box 'umask 077; read -rsp "Cloudflare token: " t; echo; sed -i "/^CLOUDFLARE_API_TOKEN=/d" /var/lib/learnharness/secrets.env; echo "CLOUDFLARE_API_TOKEN=$t" >> /var/lib/learnharness/secrets.env'
  ```
- `~/.config/learnharness/site/site.nix` (never committed): this deployment's site values as a NixOS module: the hostnames, the WireGuard endpoint, DDNS name and zone, the LAN gateway and the root SSH key. Start from the template and replace every value:
  ```bash
  install -D -m 0644 deploy/nixos/site.example/site.nix ~/.config/learnharness/site/site.nix
  ```
  `deploy/nixos/rebuild.sh` and `deploy/proxmox/tofu.sh` hand it to the flake (`--override-input site`, directory overridable with `LEARNHARNESS_SITE`). Without it the flake only has the in-repo example and refuses to evaluate, as it does while any value is still a placeholder or the root key list is empty (the error names each one), so a plain `nixos-rebuild --flake ./deploy/nixos#learnharness` cannot deploy placeholders.
- `~/.config/learnharness/site.env` (never committed): the OpenTofu site values, which `tofu.sh` reads after `proxmox.env`:
  ```bash
  TF_VAR_cloudflare_zone_id=<zone id>
  TF_VAR_lan_ipv4=192.0.2.10
  TF_VAR_dns_names='["learnharness.home.example.com","auth.home.example.com"]'
  ```
- Nix must be allowed to build VM disk images (KVM):
  ```bash
  echo "extra-system-features = kvm" | sudo tee -a /etc/nix/nix.conf && for u in $(getent group nixbld | cut -d: -f4 | tr , ' '); do sudo usermod -aG kvm "$u"; done && sudo systemctl restart nix-daemon
  ```

**Create the VM:**
```bash
deploy/proxmox/tofu.sh init
deploy/proxmox/tofu.sh plan
deploy/proxmox/tofu.sh apply      # uploads the NixOS image, creates and starts VM 104
```

- **What happens on first boot:** the VM boots fully configured, gets its address by DHCP (hostname `learnharness`, so the FRITZ!Box serves `learnharness.fritz.box`), and builds and starts the stack from the newest release tag (`services.learnharness.ref`, default `latest`). The first image build takes 10–20 minutes. Follow it with `ssh root@learnharness.fritz.box journalctl -fu learnharness-stack`.
- **Pin the address:** in the FRITZ!Box, go to Heimnetz → Netzwerk → `learnharness` → *Diesem Netzwerkgerät immer die gleiche IPv4-Adresse zuweisen*.
- **Secrets** (Keycloak admin, database, OIDC client, cookie) are generated on the VM at first start. They live in `/var/lib/learnharness/secrets.env` and never leave it. App data, the Caddy CA and the Keycloak database live in `/var/lib/learnharness/volumes`.
- **The OpenTofu state** is committed to the repo, encrypted with `TF_VAR_state_passphrase`. If the passphrase is lost, `tofu import proxmox_virtual_environment_vm.learnharness pve/104` re-adopts the VM.
- **The image only bootstraps the VM.** `prevent_destroy` protects the VM, and rebuilt images never replace its disk.

**Change the machine** (NixOS options, packages, hostnames). Edit `deploy/nixos/` or the site file, then:
```bash
deploy/nixos/rebuild.sh switch --target-host root@learnharness.fritz.box
```

**Update the app** to the newest release tag (see Updating for tags, branches and rollback):
```bash
ssh root@learnharness.fritz.box systemctl start learnharness-deploy@latest
```

### Manual alternative (any Docker host)

On any Linux host with Docker, clone the repo, then:
```bash
cd learnharness/deploy && cp .env.example .env && nano .env && docker compose up -d --build
```

## 2. Trust the local CA on each device (only with `CADDY_TLS=internal`)

Skip this with `CADDY_TLS=cloudflare`: Let's Encrypt certificates are already trusted everywhere.


Copy Caddy's root certificate from the VM. On the NixOS VM it's `/var/lib/learnharness/volumes/caddy/data/caddy/pki/authorities/local/root.crt`; on a manual host it's under `deploy/volumes/`. From Windows: `scp root@learnharness.fritz.box:/var/lib/learnharness/volumes/caddy/data/caddy/pki/authorities/local/root.crt .`

- **Windows:** in PowerShell, run `Import-Certificate -FilePath root.crt -CertStoreLocation Cert:\CurrentUser\Root`. Chrome and Edge use the Windows store.
- **Android:** Settings → Security → Encryption & credentials → Install a certificate → *CA certificate*.
- **iPhone/iPad:** send the file to the device (AirDrop or mail) → Settings → *Profile downloaded* → Install. Then General → About → Certificate Trust Settings → turn the certificate on.
- **Linux (EndeavourOS):** `sudo trust anchor --store root.crt`. Firefox: about:config → `security.enterprise_roots.enabled` = true.

The CA stays the same when hostnames change, so you only do this once per device. Back up `volumes/caddy`.

## 3. Create users (Keycloak)

1. Open `https://auth.home.example.com/admin` and log in with `KC_ADMIN_USER` / `KC_ADMIN_PASSWORD`. On the NixOS VM: `ssh root@learnharness.fritz.box cat /var/lib/learnharness/secrets.env`.
2. Switch to the realm **learnharness**.
3. For each person: go to Users → *Create new user* and set a username and email. Under *Credentials*, set a password (*Temporary* off if you like). Under *Groups*, join **learnharness**. The first user must also join **learnharness-admin**: only admins can add provider keys (Settings → Providers answers 403 `admin_only` to anyone else).

Someone who can log in but is not in the group gets a 403 from oauth2-proxy.

To switch users, use **Sign out** at the bottom of the sidebar (under "Signed in as …"). It ends both the app session and the Keycloak session (you confirm once on Keycloak's page), so the next visit asks for a login. The plain `/oauth2/sign_out` URL only ends the app session, and Keycloak signs you straight back in.

## 4. Use it

- Open `https://learnharness.home.example.com` and log in.
- Add your provider API key under Settings → Providers, then pick the strong, cheap, and vision models.
- **Install as an app:**
  - Chrome or Edge: use the install icon in the address bar.
  - Android: Chrome menu → *Install app*.
  - iOS: Safari → Share → *Add to Home Screen*.
- **Notifications (optional, per device):** Settings → General → *Notifications on this device*. Tapping the switch asks the browser for permission and registers the device; you then get a push when the teacher replies while the app is not open on that chat, when a background task finishes or fails, and when a notes import finishes. On iOS and iPadOS (16.4+) push only works for the installed app: add it to the Home Screen first, then open it from there and enable the switch. Push needs HTTPS and a certificate the device trusts (see §3 for `CADDY_TLS=internal`). The server generates its VAPID keys on first use (`data/push/vapid.json`, mode 0600, kept on the data volume); no configuration is needed. If you delete that file, devices must switch notifications off and on again.
- **Add documents:** the graph's *Add documents…* button (or *Documents* in the sidebar) takes markdown, text, noweb (`.nw`), and PDF files. *Add folder* (desktop browsers) takes a whole folder, skipping dot-files, dot-directories and unsupported types; folder and file names never influence identity, title or topics. The dialog sends one file per request; a file may be up to 250 MiB (a runaway guard, read with a running byte count and refused with a 413 naming the file; Caddy refuses request bodies over 280 MB on `/api/*`). Each file is checked by its content, never its filename: a document you already imported shows *Already imported as …* and is skipped by default, a near-copy shows *92% similar to …* with *Skip / Replace / Import as new*. Everything you add is kept in the library (`/documents`, data in `data/documents/`) and fed into the knowledge graph; progress shows in the activity section and a push notification closes it. Markdown without a title or topics gets them from the cheap model. PDFs are scanned by the optional OCR service: set `OCR_URL` (and `OCR_TOKEN`) for the app container; without `OCR_URL`, PDFs are refused with a message and markdown still works. Scanning also needs an OpenRouter key under Settings → Providers, and the dialog shows the estimated scan cost before you confirm. A noweb file is converted on import, so its chapters and code chunks become sections and code blocks; one imported before that shows *Rebuild index…* in the reader, which converts it and extracts its concepts again (it says how much work that is first, and the old concepts stay until the whole run has succeeded).
- **Your documents in a session:** the tutor can search and read what you added (`search_documents` finds passages and concepts, then it opens the library file with `read`), so "help me with exercise 3 of the semaphore sheet" finds the sheet and cites it as "(title, p. 2)". The same search is the box on `/documents`. Settings → Agent → *Document tools* turns it off. Search is keyword-only until your documents are embedded; with an OpenRouter key (Settings → Providers) the app embeds them in the background (activity section, "Indexing …") using the model under Settings → Agent → Documents (default `google/gemini-embedding-2`, multilingual, 3072 dimensions) and search becomes hybrid. Indexing uses the OpenRouter *Batch API* by default (Settings → Agent → Documents → *Batch indexing*): about half the sync price, roughly $0.10 per million tokens for `gemini-embedding-2` ($0.20 sync; check the model page), so a library of a few hundred pages costs a cent or two. Results usually arrive within minutes and at most a day; the activity row reads "Indexing documents (batch) · waiting for OpenRouter" meanwhile, a bulk import is collected for about two minutes into one batch, and search is keyword-only for those documents until the batch returns. Pending batches are kept in `data/documents/pending-batches.json`, so a restart picks them up, and OpenRouter's copy is deleted once read. Turn the switch off for immediate, full-price indexing. Search queries always use the normal (sync) endpoint. Changing the model or pressing *Re-index* embeds everything again. Without a key, or if embedding fails, search still works on keywords and says so. Vectors live next to each document (`data/documents/<id>/vectors.f32`), so they belong in the same backups.
- Dictation (Deepgram) and clipboard copy need HTTPS, which the stack provides.

## 5. Migrate data from the Windows desktop app

The desktop app stored everything in `%APPDATA%\LearnHarness` (`C:\Users\<you>\AppData\Roaming\LearnHarness`). Its ChatGPT/Copilot/Grok subscription logins don't exist in the browser version. Its `*-credentials.json` files are **not** migrated, and any model that pointed at a subscription is rewritten to an API-key model you choose.

1. Quit the desktop app.
2. In WSL, copy the data and keys:
   ```bash
   mkdir -p ~/lh-migrate
   cp -r /mnt/c/Users/<you>/AppData/Roaming/LearnHarness/data ~/lh-migrate/data
   cp /mnt/c/Users/<you>/AppData/Roaming/LearnHarness/auth.json ~/lh-migrate/auth.json
   ```
3. Rewrite subscription model routes. Do a dry run first, then `--write`. Run this from a checkout of the repo, after `npm ci`:
   ```bash
   LH_DATA_DIR=~/lh-migrate/data npx tsx scripts/migrate-subscription-routes.ts --to <provider>/<modelId>
   LH_DATA_DIR=~/lh-migrate/data npx tsx scripts/migrate-subscription-routes.ts --to <provider>/<modelId> --write
   ```
   `<provider>/<modelId>` is the pi-ai catalog id, for example `anthropic/claude-sonnet-5-6` or `openrouter/z-ai/glm-5.3-flash`.
4. Copy the files to the VM. These commands are for the NixOS VM; on a manual host, copy into `deploy/volumes/learnharness/` with `sudo`. The container hands the files to its own user when it starts:
   ```bash
   scp -r ~/lh-migrate root@learnharness.fritz.box:/root/
   ssh root@learnharness.fritz.box 'docker stop learnharness-learnharness-1 && cp -r /root/lh-migrate/data /root/lh-migrate/auth.json /var/lib/learnharness/volumes/learnharness/ && chmod 600 /var/lib/learnharness/volumes/learnharness/auth.json && docker start learnharness-learnharness-1 && rm -rf /root/lh-migrate'
   ```
5. Check that your chats, graph, and keys are there. Once you're happy, uninstall the desktop app. `%APPDATA%\LearnHarness` stays behind as a fallback copy.

### Bringing over imports from the old app

The graph you migrated already holds the nodes the old app extracted from your notes, but the browser version has no stored documents for them yet. **Re-upload the original files once** (Add documents on the graph page). A file whose name matches an old import shows as "Already in your graph · imported <date> · N nodes — add to library (no re-extraction)", and Import attaches the file to the existing graph source: no model extraction runs, the document appears in the library, and a cheap model pass files the source's existing nodes under the document's topics so the graph's Topic grouping covers them too. Choose "Re-extract" for a file you want read again from scratch, or "Skip". Old imports of PDFs that were stored as raw text and produced no nodes are not adopted: upload the PDF again and it is scanned and extracted as a new document.

## PDF scanning service

The stack includes `ocr` (`services/ocr`), which turns uploaded PDFs into markdown through OpenRouter. It has no published port and no Caddy route: only the app reaches it at `http://ocr:8000`, over the `ocr-link` network that only the two of them share (the app's port is not open there: the app listens on `internal` only, `HOSTNAME=lh-app` in `compose.yaml`), and every call carries the shared secret `OCR_TOKEN` (generated into `secrets.env` on the NixOS VM, also for installs that predate it; on a manual host put the output of `openssl rand -hex 32` into `deploy/.env`). The OpenRouter key is the one in the app's Settings, sent per job. Results and cache live in `volumes/ocr/`, which belongs in the backups. OCR output is shared by content across users (deleting a document never deletes it) and is pruned after 30 days without use. It takes PDFs up to 200 MB and 1000 pages each (the app accepts files up to 250 MiB, see Add documents above); a larger one is refused before any scan is paid for.

## Claude Code (admin, experimental)

The stack includes `claude`, a locked-down container (`deploy/claude`) that runs the Claude Code CLI for admins. It has no `/data`, no app secrets, no published port, and runs as a non-root user with a read-only filesystem. The app reaches it over the private `claude-bridge` network with the shared secret `CLAUDE_RUNNER_TOKEN` (generated into `secrets.env` on the NixOS VM, also for installs that predate it; on a manual host put the output of `openssl rand -hex 32` into `deploy/.env` and create `deploy/volumes/claude` owned by uid 1000, mode 0700).

The claude container must not reach the app's port (the API trusts every caller): the app listens on the `internal` network only (`HOSTNAME=lh-app` in `compose.yaml`), and only the MCP bridge port is open on `claude-bridge`.

Off by default: an admin turns it on with the toggle in Settings. The models are `opus`, `sonnet`, `haiku` and `fable`: CLI aliases for the newest model of each family, not pinned versions. Log in once, after the stack is up:

```bash
ssh -t root@<vm-host> docker exec -it learnharness-claude-1 claude
```

then type `/login` and follow the prompts. The login lives in `deploy/volumes/claude` (on the VM `/var/lib/learnharness/volumes/claude`) and must never be backed up or copied: it is a personal Claude subscription credential. Using a subscription this way may conflict with Anthropic's Consumer Terms, so check them before you enable it.

An admin's new sessions start on Claude Code when they pick one of its models in the home page's model picker; picking any other model goes back to the strong slot.

"Build concepts with Claude Code" (same settings section, off by default) also moves the admin's own concept building there: finding, checking, sorting and describing the concepts of an import, and of what their sessions add. It runs on `sonnet`, one run at a time; the runner allows three, so two stay free for chats. Whatever Claude Code can't answer (plan limit, expired login, a refusal) is finished on the model slots and billed there. Page scans, search vectors and all other background work stay where they were, and other users never get Claude Code.

The runner starts every CLI with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and the default output style, so a `CLAUDE.md` or output style left in the login volume by your interactive `/login` session never reaches the tutor's prompt. It also raises the CLI's MCP idle timeout to 30 minutes, so a question the learner answers late is not dropped. The runner runs three CLIs at a time; when all are taken, the chat that has waited longest for its learner gives up its slot and continues from the record once the answer comes.

**Updating the CLI.** The image pins the CLI version, and its auto-updater is off. To update, bump the pinned `@anthropic-ai/claude-code@<version>` in `deploy/claude/Dockerfile` and rebuild: `docker compose up -d --build` on a manual host, or `systemctl start learnharness-deploy@latest` on the NixOS VM once the change is in a release tag (or `learnharness-deploy@main` before it is tagged). The login in `volumes/claude` survives the rebuild. When the installed CLI is below the minimum version the app needs, the Claude Code status in Settings shows "Needs an update" and turns are refused until you update.

**Upgrading an older install.** `docker compose up` refuses to start unless `CLAUDE_RUNNER_TOKEN` is set, even while Claude Code is off. The NixOS stack generates it into `secrets.env`. On a manual host, add `CLAUDE_RUNNER_TOKEN=$(openssl rand -hex 32)` to `deploy/.env` first (put the command's output in the file, not the command), and create `deploy/volumes/claude` as above.

## Users

Admins (members of `learnharness-admin`) see **Settings → Users**. There they can:
- list the users;
- create one (username, optional email, admin yes/no). The new user joins `learnharness` (and `learnharness-admin` when marked admin) and gets a **temporary password**, shown once. Keycloak asks for a new password at the first login;
- make a user admin or remove admin. You can't remove your own admin rights. Admin changes take effect at the person's next login (or within an hour);
- manage a user's WireGuard devices (see below).

The app does this through its own Keycloak client, `learnharness-admin-api`. That client has only a service account with the `realm-management` roles `view-users`, `query-users`, `query-groups` and `manage-users`; the Keycloak admin password never reaches the app. On the NixOS VM, `learnharness-stack` generates the client secret `KC_ADMIN_API_SECRET` into `secrets.env` once. On every start it creates the group, the client, its secret and the roles if any are missing (`deploy/nixos/bootstrap-keycloak.sh`). If Keycloak doesn't come up within 3 minutes, the journal says `keycloak bootstrap failed` and the stack runs anyway. The section then shows "User management isn't set up on this server yet." until the next `systemctl restart learnharness-stack`. On a manual host, set `KC_ADMIN_API_SECRET` in `deploy/.env` and run `deploy/nixos/bootstrap-keycloak.sh deploy/.env` once the stack is up (it needs `KC_ADMIN_USER`, `KC_ADMIN_PASSWORD` and `KC_ADMIN_API_SECRET` in that file).

### Per-user models and spending limits

Each non-admin user runs under a policy: which models they may use, which model fills each slot (strong, cheap, vision), and a monthly spending cap in USD (or none).

- **New user defaults.** The "New user defaults" box in Settings → Users applies to every user without their own policy. Until you save them, the defaults are built in: the cheapest recommended models from the live catalog, with a $5 monthly cap.
- **Per-user overrides.** Open a user's "Models & limit" editor to give them their own models and cap. Tick "Use defaults" and Save to put them back on the defaults.
- **Admins are unrestricted.** Members of `learnharness-admin` (and single-user installs) are never gated by models or caps.
- **The cap uses the request log.** A user's month is the sum of the priced calls in their own request log; calls without a known price count as zero. Raising a cap takes effect on the user's next request.
- **When it is checked.** Before every turn and every paid background job (extraction, document import, embeddings). A user at or over the cap is refused with "You've reached this month's spending limit", and no chat is created or saved. A running turn is also clamped to what is left of the month, so a user at $4.99 of $5 cannot start a turn that spends $20.
- **Where it lives.** The policy is `data/global/admin.json` (under the data directory, mode 0600, back it up with the rest of `data/`). If the file is damaged, restricted users are refused (their account shows "Your account settings can't be read right now. Ask your admin.") and Settings → Users refuses every change until the file is fixed or removed. Nothing overwrites a damaged file.

## New models between updates

Each LearnHarness release ships Pi's model list as it was at build time. An admin can add models that came out since, without an update: **Settings → Agent → Models → Refresh models** asks pi.dev for new models of every provider that has a key here. With **Refresh models daily** on (the default), the server does the same once a day.

- **Only new models are added.** A model the release already knows is never changed, and a new one must use exactly the same API and address as a model the release already has for that provider. Anything malformed makes the whole refresh fail, and the current list stays.
- **Your rules still apply.** Added models go through the same per-user allow-lists and caps as any other model (they are not in anyone's defaults until you add them), and their pi.dev prices count toward the caps like any other price.
- **What is sent.** Only the provider names (for example `openai`). No keys, no user names.
- **Where it lives.** `data/global/model-catalog.json` (`data/model-catalog.json` on a single-user install), shared by all users. Starting the server only reads this file; it never contacts pi.dev at startup. Delete the file and restart the server to go back to the release's list.

## Custom model provider

The admin can add one OpenAI-compatible endpoint (a local Ollama or LM Studio, vLLM, a hosted gateway) in Settings → Providers. It is global: one URL for the whole install, stored in `data/global/custom-provider.json` (mode 0600), and only admins can change it. Its models are probed from `GET <base URL>/models` and appear in the model pickers as `custom:<model id>`; each user sees them only if their allow-list (Settings → Users) includes them. Admins are unrestricted. An optional key is bound to the URL it was entered for; change the URL and the key must be entered again.

- **Free vs paid.** Mark the endpoint **free** (local compute) and every call is priced at $0 and logged as priced. Mark it **paid** and set per-model rates (USD per million input/output tokens). A paid model without rates is unpriced and is hidden from users who have a monthly spending limit; set rates, or remove the limit, to offer it to them.
- **Local model on the LAN (Ollama / LM Studio).** LAN isolation (see Remote access (WireGuard)) blocks new connections into private ranges, so allow the one address and port first. In `deploy/nixos/configuration.nix`:

  ```nix
  services.learnharness.wireguard.lanAllow = [ "<lan-ip>:11434" ];
  ```

  Then deploy with `deploy/nixos/rebuild.sh switch --target-host root@<vm-host>`, and enter the base URL `http://<lan-ip>:11434/v1` in Settings → Providers. Entries are `"<ipv4>:<port>"` only (strict IPv4, port 1-65535; no hostnames, ranges or wildcards; anything else fails the build) and open TCP to that one address and port for the VM and its containers. WireGuard devices still can't reach the LAN. The server must listen on the LAN (Ollama: `OLLAMA_HOST=0.0.0.0`).
- **Give the model a large context.** An unpinned model is assumed to have an 8192-token window, and conversations are compacted when they come within 16384 tokens of the window, so such a model would compress on every turn (the teacher prompt alone is about 14k tokens). Start Ollama with a larger context, above 32768, e.g. `OLLAMA_CONTEXT_LENGTH=65536`, and pin the same context for each model in the editor (Settings → Providers → Models). The editor warns on any model whose context is too small.

## Remote access (WireGuard)

Away from home, devices reach LearnHarness through a WireGuard tunnel that ends **on the VM**, not on the router. A tunnel can reach only the app: Caddy on 80/443, through which Keycloak's login still applies. It can't reach SSH, the VM's other ports, or anything else on the LAN. The client config sends only the VM's LAN address (`AllowedIPs = <VM LAN IP>/32`) through the tunnel. The usual names (`learnharness.home.example.com`, `auth.home.example.com`) already point there, so links, logins and certificates are the same as at home.

**On the VM** (`deploy/nixos/wireguard.nix`, `services.learnharness.wireguard.enable`):
- `wg0` is `10.66.0.1/24` on UDP 51820. The server key is generated once into `/var/lib/learnharness/wg/private` and never enters a container.
- `vpn.example.com` is an A record that a 5-minute timer (`learnharness-ddns`) keeps on the WAN IPv4, using `CLOUDFLARE_API_TOKEN` from `secrets.env` (the same token as for the certificates).
- `learnharness-wg-apply` reads the devices the app wrote (`data/global/wireguard/peers.json`), skips invalid entries and applies the rest with `wg syncconf`. It runs on every change and once a minute. It also writes `server.json` (public key, endpoint, the VM's current LAN IP) and `status.json` (last handshake per device) for the app.
- **LAN isolation:** the VM and its containers may not open new connections into private IPv4 ranges. The exceptions are the LAN gateway's DNS/NTP (`lanGateway`, set in the site file) and replies to connections that LAN devices open. Limits: IPv4 only (the VM host itself can still reach LAN hosts over IPv6; the containers have no IPv6), and containers may still reach `172.16.0.0/12`, because Docker's own networks live there. A local model server can be opened with `lanAllow` (exactly one `ip:port`; see Custom model provider). Access from home is unchanged: 22, 80, 443 and 8443 from the LAN, SSH and deploys from WSL. Logs: `journalctl -u learnharness-wg-apply -u learnharness-ddns`.

**FRITZ!Box (once):** Internet → Freigaben → Portfreigabe → the `learnharness` device → new share: UDP 51820 → 51820, IPv4.

**Devices:** in Settings → Users, choose the user, name the device (e.g. "phone") and click **Add device**. Scan the QR code with the WireGuard app, or download the `.conf` for a laptop. The private key is shown only once and is never stored. If it's lost, revoke the device and create a new one. Each device's "last seen" shows its last handshake.

**At home:** you don't need the tunnel on the home Wi-Fi. Switch it off there, or on iOS turn on *On Demand* with your home Wi-Fi excluded, so it connects only elsewhere.

**Move day:** the VM's LAN IP changes, and `server.json` picks up the new address by itself within a minute. Devices created before then are marked **outdated — re-create**: revoke each one and create it again, then scan the new QR code. Also set `services.learnharness.wireguard.lanGateway` to the new gateway (see Move-day switch).

## Updating

```bash
ssh root@learnharness.fritz.box systemctl start learnharness-deploy@latest   # NixOS VM: the newest vX.Y.Z tag
ssh root@learnharness.fritz.box systemctl start learnharness-rollback        # NixOS VM: back to the previous deploy
cd ~/learnharness && git pull && cd deploy && docker compose up -d --build   # manual host
```

**`systemctl restart learnharness-stack` does not deploy anything** on the NixOS VM: it starts what is already recorded. To deploy, use `systemctl start learnharness-deploy@<target>`.

On the NixOS VM, a deploy is always explicit (`deploy/nixos/learnharness-stack.nix`, `deploy/nixos/deploy.py`):

- **Deploy:** `systemctl start learnharness-deploy@<target>`. The target is one of:
  - `latest`: the newest `vX.Y.Z` tag on origin, by version order.
  - A tag such as `v1.2.3`.
  - A branch such as `main`, for changes that carry no release tag (stack configuration, docs).

  Unit names treat `-` and `/` specially, so pass a branch name that contains either through `systemd-escape`, on the VM. Over ssh, quote the whole command so the backslash survives: `ssh root@learnharness.fritz.box 'systemctl start "learnharness-deploy@$(systemd-escape ops/new-thing)"'`.

  The deploy fetches, checks out the target and builds images tagged with the commit's first 12 hex digits. It then starts the stack on them, reloads Caddy and waits up to 5 minutes for the app to report healthy. Only after that does it run the Keycloak bootstrap; a failed bootstrap logs `keycloak bootstrap failed` and does not fail the deploy. Each step has its own time limit, so a hung step fails the deploy rather than leaving it to run into the unit's timeout. A target that is already running and healthy is left alone (`already running <tag>; nothing to do`).

  The command returns when it is done; follow it with `journalctl -fu 'learnharness-deploy@*'`. Only one deploy, rollback or prune runs at a time: a second one is refused with a message, and a restart of `learnharness-stack` waits for it.
- **When a deploy fails:** if the build fails, the running stack is untouched. If the app is not healthy in time, or the stack does not start, the deploy goes back by itself, without pulling anything, to the deploy that was running before. The journal then says `deploy of <target> (<commit>) failed: … back on <previous>`. Either way the unit exits with an error and does not retry.
- **Rollback:** `systemctl start learnharness-rollback` goes back to the previous deploy without building and without pulling. It checks out the previous deploy's commit (its `compose.yaml` and Caddyfile) and starts that deploy's images. Rolling back twice returns to where you were.

  The rollback is refused when a third-party image differs between the two deploys (Keycloak, its Postgres, oauth2-proxy). An older Keycloak or Postgres may not start on data the newer one has migrated, and only the app's health is checked. The journal line names each image that differs. To roll back anyway, run `systemctl start learnharness-rollback-force`, then check the whole stack (`docker compose ps`, a login).

  The images of the current and the previous deploy are kept, third-party ones included, whatever their age. The weekly prune (`learnharness-prune.service`) holds them with stopped containers while it runs, and does not prune at all if it cannot hold one. Images of older deploys are removed after each successful deploy. So a rollback stays possible until the next deploy.
- **App data after a rollback:** the app refuses records stamped with a newer data format than its own build knows. Data written by a newer release can therefore be unreadable after a rollback or an automatic go-back. Every rollback and go-back writes a journal line that names both commits and the check to run: `git -C /var/lib/learnharness/src log --oneline <older>..<newer> -- tests/fixtures/golden-data`. Every on-disk format change updates those fixtures in the same commit, so any commit that command lists changed a format.
- **What a reboot does:** `learnharness-stack` starts the current deploy from its checkout and images. It does not fetch or build. `systemctl restart learnharness-stack` does the same and also applies changed hostnames. If a deploy or rollback was cut off between starting its images and recording them (a power cut, say), the journal says `a deploy or rollback to <target> was interrupted; starting the recorded <current>`, and the recorded deploy comes back. Only a machine where nothing was ever deployed (no deploy state, no images) deploys `services.learnharness.ref` once.
- **State:** `/var/lib/learnharness/deploy-state.json` holds the current and previous deploy (target, commit, image tag, time) and, while a deploy or rollback is starting, the pending one. Their commits are also pinned as `refs/learnharness/current` and `refs/learnharness/previous` in the checkout, so they stay available when a branch or tag goes away on origin. Do not re-clone the checkout: a fresh clone loses those pins.

  If the state file is unreadable, start, deploy and rollback refuse and change nothing, and the containers keep running under Docker's restart policy. Fix or move the file away, then deploy. A recorded commit missing from the checkout is refused the same way, without retrying.
- **Before the first tagged deploy**, the VM ran `:local` images with no deploy state, and `learnharness-stack` keeps starting that stack as it is. The first `learnharness-deploy@…` records it as the previous deploy, so it can be rolled back to; it does so only when every built service runs exactly its `:local` image. A target from before per-deploy image tags (its `deploy/compose.yaml` has no `LH_IMAGE_TAG`) is refused.
- **Known limits:**
  - While a build runs, the checkout already holds the new Caddyfile, so if Caddy restarted in that window it would read the new file.
  - A release that never becomes healthy is served for the length of the health wait (up to 5 minutes) before the deploy goes back.

### Moving an existing install to multi-user

With `LH_MULTI_USER=1`, an old single-user data dir makes `/api/health` answer 503 `legacy_layout`. Move it under its owner (their Keycloak `sub`) once:

1. **Create the admin group.** The realm file only applies on first start, so on a live install create `learnharness-admin` in the Keycloak admin console (Groups), and add yourself to it. You must stay in `learnharness` too.
2. **Find your `sub`.** In the Keycloak admin console, open Users, select yourself; the **ID** is the `sub` (a UUID).
3. **Take a VM snapshot first.** A Proxmox snapshot or vzdump backup of VM 104; the migration moves data in place and has no undo.
4. **Update and rebuild:** `git pull && cd deploy && docker compose up -d --build` (on the NixOS VM, `systemctl start learnharness-deploy@latest` does all of this; it waits up to 5 minutes for the app to be healthy and otherwise goes back to the previous deploy, so run step 5 while it waits). The app now answers `/api/health` with 503 `legacy_layout`, which is expected until the data is moved.
5. **Migrate inside the running new container.** Everything in the old data dir moves to `users/<sub>/`; the push keys and prompt overrides move to `global/`:

   ```bash
   docker exec -u node learnharness-learnharness-1 node scripts/migrate-to-tenants.mjs --owner <keycloak-sub>
   ```

   The container name is `<compose project>-learnharness-1`; the project name is `learnharness`, so `learnharness-learnharness-1`. Check with `docker ps --format '{{.Names}}' | grep learnharness`. Plain `docker exec` is used on purpose: `docker compose exec` aborts on the VM, where the required variables of `compose.yaml` come only from the `--env-file` flags of `learnharness-stack`.

6. **Check health** from inside the network; it should print `{"ok":true}`, not a `legacy_layout` error:

   ```bash
   docker exec learnharness-learnharness-1 node -e "fetch('http://lh-app:3000/api/health').then(r=>r.text()).then(console.log)"
   ```

   No restart is needed: the legacy check runs on every request.
7. **Everyone logs out and back in once.** oauth2-proxy now takes the user id from the `sub` claim (`OAUTH2_PROXY_USER_ID_CLAIM`), which changes the session, so existing sessions are refused until the next login. Anyone who lands on an error page should open `/oauth2/sign_out` once and sign in again.

### Running under Podman

Docker is the supported runtime (the NixOS module is Docker-based). If you move to Podman later: rootless Podman cannot bind ports 80 and 443 by default (lower `net.ipv4.ip_unprivileged_port_start` or run rootful); healthchecks need `--format docker` when the image is built with Podman's default OCI format; bind mounts on SELinux hosts need the `:Z` suffix; and "restart: unless-stopped" is not honoured without a service manager, so restart through Quadlet/systemd units.

## Backups

Back up the volumes (app data and keys, Caddy CA, Keycloak database; **not** `volumes/claude`, which holds the Claude Code login) and the secrets. On the NixOS VM that's `/var/lib/learnharness/volumes/` and `/var/lib/learnharness/secrets.env`; on a manual host, `deploy/volumes/` and `deploy/.env`. A Proxmox backup job (vzdump) of VM 104 covers everything, but a VM-level backup contains the Claude Code login, so treat those backups as being as sensitive as the login itself, or use file-level backups that skip `volumes/claude`.

## Move-day switch

When the UniFi gateway takes over the LAN (`<network migration plan>`), the VM moves to **192.0.2.70**. The hostnames and certificates stay the same; only the DNS records change:

1. **UniFi:** add a DHCP reservation `.70` for the VM's MAC (`deploy/proxmox/tofu.sh output mac`).
2. **Point the records at the new address:** run `deploy/proxmox/tofu.sh apply -var lan_ipv4=192.0.2.70`, or change `TF_VAR_lan_ipv4` in `~/.config/learnharness/site.env`.
3. That's it. Keycloak, redirect URIs and devices are unaffected; the TTL is 5 minutes.

With WireGuard enabled there are two more steps:
- Set `services.learnharness.wireguard.lanGateway` in the site file (`~/.config/learnharness/site/site.nix`) to the new gateway, then `deploy/nixos/rebuild.sh switch --target-host root@learnharness.fritz.box`. Until you do, the VM's DNS queries to the new gateway are refused, because isolation only lets the configured gateway through.
- Re-create the WireGuard devices marked **outdated** (see Remote access (WireGuard)).

With `CADDY_TLS=internal` and local names instead, change the hostnames (NixOS options or `deploy/.env`), update the Keycloak client's redirect URI, web origin and post-logout URI to the new app host, and restart the stack.

## Troubleshooting

- `docker compose logs -f oauth2-proxy keycloak caddy learnharness`
- **Redirect loop or 500 at login:** check that `AUTH_URL`, `KC_HOSTNAME` and the client's redirect URI all use the current hostnames.
- **403 after login:** the user isn't in the `learnharness` group.
- **Demos fail with "No render engine available":** the image is missing Chromium. Rebuild with `docker compose build --no-cache learnharness`.
- **Home graph opens blank or far off to one side (drifted before 0.95.1):** from a checkout, `npx tsx scripts/recenter-graph-positions.ts <data dir or data/users/<sub>> --dry-run` shows the shift; run it again without `--dry-run`, with the app idle, to move the layout back to the origin (it keeps a timestamped `positions.json.bak-*`).
